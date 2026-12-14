import {cleanMemoryReason, cleanReplyChoices, cleanReplyReferences, cleanTaskProgress} from './assistantReply.js';
/**
 * Pure-JS SessionStore persistence engine (Stage C1, zero GJS dependencies).
 *
 * Guarantees:
 * 1. Strict sessionId validation and root-directory containment (blocks relative/symlink escapes).
 * 2. Immutable record/compaction/meta snapshots captured synchronously at enqueue time —
 *    eliminating the 201+ message compaction race where queued compaction read live `this.messages`.
 * 3. Stable message fields (`id`, `turnId`, `revision`, `role`, `createdAt`, `ts`, `backend`,
 *    `modelId`, `replyTo`, `status`) and order-preserving ID deduplication on load.
 * 4. Single-flight `load()` and cross-instance per-`sessionId` write queue coordination.
 * 5. Recoverable commit order (`messages.jsonl` committed before `meta.json`), bounded write
 *    retries, observable `onSaveError` callbacks (`历史未保存`), corrupt JSONL line isolation
 *    (never overwriting sole history copy on parse error), and whole-turn compaction.
 */

import {
    isLegacyPiSessionMeta,
    parseLegacyPiSessionContent,
} from './configMigration.js';

export const DEFAULT_HOT_MESSAGE_LIMIT = 200;
export const DEFAULT_COMPACT_TARGET_RATIO = 0.8;
export const MAX_SINGLE_JSONL_RECORD_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap per record
export const MAX_SESSION_META_BYTES = 256 * 1024; // 256 KiB cap for meta.json
export const MAX_SESSION_LINE_BYTES = 512 * 1024; // 512 KiB cap per line on load
export const MAX_SESSION_HOT_FILE_BYTES = 8 * 1024 * 1024; // 8 MiB cap for hot messages.jsonl
export const MAX_SESSION_ARCHIVE_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB cap for archive.jsonl
export const MAX_SESSION_ARCHIVE_MESSAGES = 5000; // Max retained compacted messages in archive.jsonl
export const MAX_SESSION_REWOUND_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB cap for rewound.jsonl
export const MAX_SESSION_REWOUND_MESSAGES = 500; // Max retained rewound branch messages
export const MAX_SESSION_CORRUPT_BACKUP_BYTES = 512 * 1024; // 512 KiB cap for corrupt backup files
export const VALID_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const UTF8_ENCODER = new TextEncoder();

// Shared cross-instance write chain keyed by canonical `sessionsRootDir::sessionId`
// so old and new client instances never write to the same session files concurrently.
const sharedSessionWriteChains = new Map();
// R3: Shared cross-instance in-memory revision/state coordinator so two loaded SessionStoreEngine
// instances for the same sessionId cannot clobber each other's revisions or messages.
const sharedSessionCoordinatorState = new Map();
// Versions identify snapshots across stores, including after the writer is released.
let nextSnapshotVersion = 0;

const sessionHolders = new Map();
const deletingSessions = new Set();
const recordLineBytes = new WeakMap();
const RECOVERY_BYTES = 64 * 1024 * 1024;
const RECOVERY_LINES = 25000;
// The leading comma joins these ASCII fields to an existing JSON object.
const ARCHIVE_LINE_OVERHEAD = ',"archiveKind":"compacted","archivedAt":"2000-01-01T00:00:00.000Z"'.length;

function jsonlRecordBytes(record) {
    let bytes = recordLineBytes.get(record);
    if (bytes === undefined) {
        bytes = UTF8_ENCODER.encode(JSON.stringify(record)).byteLength + 1;
        if (Object.isFrozen(record)) recordLineBytes.set(record, bytes);
    }
    return bytes;
}

function freezeStoredRecord(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        for (const child of Object.values(value)) freezeStoredRecord(child);
        Object.freeze(value);
    }
    return value;
}

function evictReleasedCoordinator(key) {
    const coord = sharedSessionCoordinatorState.get(key);
    if (!sessionHolders.has(key) && !sharedSessionWriteChains.has(key) &&
        coord && !(coord.activeOps > 0) && !coord.failedWritesMap?.size &&
        !coord.lastWriteError && !coord.archiveDisk?.pending?.size) {
        sharedSessionCoordinatorState.delete(key);
    }
}

function pinCoordinatorOp(coord) {
    if (!coord) return () => {};
    coord.activeOps = (coord.activeOps || 0) + 1;
    let released = false;
    return key => {
        if (released) return;
        released = true;
        coord.activeOps = Math.max(0, (coord.activeOps || 1) - 1);
        if (key) evictReleasedCoordinator(key);
    };
}

// Plan retention across (archive + hot) without severing or silently discarding the newest turn.
function planCombinedTurnRetention(archiveRecords, hotRecords, {
    maxHotMessages,
    maxHotBytes,
    maxArchiveMessages,
    maxArchiveBytes,
    maxRetainedLines = maxHotMessages,
    targetHotCount = Math.max(2, Math.floor(maxHotMessages * DEFAULT_COMPACT_TARGET_RATIO)),
    keepArchive = true,
    maxLineBytes = MAX_SESSION_LINE_BYTES,
} = {}) {
    const archive = Array.isArray(archiveRecords) ? archiveRecords : [];
    const hot = Array.isArray(hotRecords) ? hotRecords : [];
    const archiveSize = entry => Number(entry?.lineBytes) || jsonlRecordBytes(entry);
    const evictedArchiveBytes = record => {
        const base = jsonlRecordBytes(record);
        return record?.archiveKind === 'compacted' && record?.archivedAt ? base : base + ARCHIVE_LINE_OVERHEAD;
    };

    const hotFitsBudget = (list, countLimit = maxHotMessages) => {
        if (list.length > Math.min(countLimit, maxRetainedLines)) return false;
        let bytes = 0;
        for (const r of list) bytes += jsonlRecordBytes(r);
        return bytes <= maxHotBytes;
    };

    if (hotFitsBudget(hot, maxHotMessages)) {
        return {ok: true, compacted: false, retainedHot: hot, evictedToArchive: [], retainedArchive: archive};
    }

    const hotTurns = groupMessagesIntoCompleteTurns(hot);
    // If hot has multiple turns and no latest-turn split is needed, move whole earlier turns only.
    if (hotTurns.length > 1) {
        const {start} = boundedTurnSuffix(hot, targetHotCount, maxHotBytes, jsonlRecordBytes, false, maxRetainedLines);
        if (start > 0) {
            const retainedHot = hot.slice(start);
            const evictedToArchive = hot.slice(0, start);
            if (!keepArchive) {
                return {
                    ok: true,
                    compacted: true,
                    retainedHot,
                    evictedToArchive: [],
                    retainedArchive: [],
                };
            }
            for (const r of evictedToArchive) {
                if (evictedArchiveBytes(r) > maxLineBytes + 1) {
                    return {ok: false, error: '当前回合历史记录单条超出归档行大小上限'};
                }
            }
            const projected = [...archive, ...evictedToArchive];
            const {start: archStart} = boundedTurnSuffix(
                projected,
                maxArchiveMessages,
                maxArchiveBytes,
                entry => entry?.id && entry?.lineBytes ? archiveSize(entry) : evictedArchiveBytes(entry)
            );
            return {
                ok: true,
                compacted: true,
                retainedHot,
                evictedToArchive,
                retainedArchive: projected.slice(archStart),
            };
        }
    }

    // Single turn in hot or newest turn exceeds hot budget: verify the newest turn fits intact across archive+hot.
    const combined = [...archive, ...hot];
    const combinedTurns = groupMessagesIntoCompleteTurns(combined);
    const latestTurn = combinedTurns.at(-1) || hot;
    const latestInHotStart = Math.max(0, hot.length - latestTurn.length);
    const earlierHotBeforeLatest = hot.slice(0, latestInHotStart);

    // Keep as many trailing records of latestTurn in hot as fit hot budget.
    let hotKeepFrom = hot.length;
    let hotBytes = 0;
    const maxHotCap = Math.min(maxHotMessages, maxRetainedLines);
    while (hotKeepFrom > latestInHotStart && hot.length - hotKeepFrom < maxHotCap) {
        const b = jsonlRecordBytes(hot[hotKeepFrom - 1]);
        if (hotBytes + b > maxHotBytes) break;
        hotBytes += b;
        hotKeepFrom--;
    }
    if (hotKeepFrom === hot.length) {
        return {ok: false, error: '最新消息超出热存储文件上限，请新建会话后继续'};
    }

    const retainedHot = hot.slice(hotKeepFrom);
    const evictedToArchive = [...earlierHotBeforeLatest, ...hot.slice(latestInHotStart, hotKeepFrom)];
    if (evictedToArchive.length === 0) {
        return {ok: true, compacted: false, retainedHot, evictedToArchive: [], retainedArchive: archive};
    }
    if (!keepArchive) {
        return {ok: false, error: '当前对话回合超出单文件保留上限，请新建会话后继续'};
    }
    for (const r of evictedToArchive) {
        if (evictedArchiveBytes(r) > maxLineBytes + 1) {
            return {ok: false, error: '当前对话回合包含超出归档行上限的消息，请新建会话后继续'};
        }
    }

    const latestArchLen = Math.max(0, latestTurn.length - retainedHot.length);
    const projectedAll = [...archive, ...evictedToArchive];
    const latestPrefix = projectedAll.slice(projectedAll.length - latestArchLen);
    let prefixBytes = 0;
    for (const entry of latestPrefix) {
        prefixBytes += entry?.lineBytes && entry?.id && archive.includes(entry)
            ? archiveSize(entry)
            : evictedArchiveBytes(entry);
    }
    if (latestPrefix.length > maxArchiveMessages || prefixBytes > maxArchiveBytes) {
        return {ok: false, error: '当前对话回合总大小超出存储保留上限，请新建会话后继续'};
    }

    const earlierEntries = projectedAll.slice(0, projectedAll.length - latestArchLen);
    const earlierTurns = groupMessagesIntoCompleteTurns(earlierEntries);
    const keptEarlier = [];
    let earlierCount = 0;
    let earlierBytes = 0;
    for (let i = earlierTurns.length - 1; i >= 0; i--) {
        const turn = earlierTurns[i];
        const tb = turn.reduce((sum, entry) => sum + (
            entry?.lineBytes && entry?.id && archive.includes(entry) ? archiveSize(entry) : evictedArchiveBytes(entry)
        ), 0);
        if (latestPrefix.length + earlierCount + turn.length > maxArchiveMessages ||
            prefixBytes + earlierBytes + tb > maxArchiveBytes) {
            break;
        }
        earlierCount += turn.length;
        earlierBytes += tb;
        keptEarlier.unshift(...turn);
    }

    return {
        ok: true,
        compacted: true,
        retainedHot,
        evictedToArchive,
        retainedArchive: [...keptEarlier, ...latestPrefix],
    };
}

// Keep a suffix of whole turns. An archive can be empty when its newest turn
// exceeds the retention budget. Hot writes may spill a prefix of that turn.
function boundedTurnSuffix(records, maxCount, maxBytes, sizeOf, spillLatest = false, hardCount = maxCount) {
    let start = records.length;
    let bytes = 0;
    const turns = groupMessagesIntoCompleteTurns(records);
    for (let i = turns.length - 1; i >= 0; i--) {
        const turn = turns[i];
        const turnBytes = turn.reduce((sum, record) => sum + sizeOf(record), 0);
        const count = records.length - start + turn.length;
        if (bytes + turnBytes > maxBytes || count > hardCount ||
            ((!spillLatest || bytes > 0) && count > maxCount)) {
            if (spillLatest && i === turns.length - 1) {
                while (start > 0 && records.length - start < hardCount &&
                    bytes + sizeOf(records[start - 1]) <= maxBytes) {
                    bytes += sizeOf(records[--start]);
                }
            }
            break;
        }
        bytes += turnBytes;
        start -= turn.length;
    }
    return {start, bytes};
}

function cloneDeepJson(value) {
    if (value === null || value === undefined) return value;
    return JSON.parse(JSON.stringify(value));
}

function normalizePosixDir(rawPath) {
    const raw = String(rawPath || '').trim();
    if (!raw.startsWith('/')) {
        throw new Error(`会话根目录必须为绝对路径：${raw}`);
    }
    const parts = [];
    for (const seg of raw.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
            throw new Error(`会话路径禁止包含相对上级目录 (..)：${raw}`);
        }
        parts.push(seg);
    }
    return `/${parts.join('/')}`;
}

export function validateSessionId(sessionId) {
    const clean = String(sessionId ?? '').trim();
    if (!clean || clean.includes('\u0000') || clean.includes('/') || clean.includes('\\') || clean.includes('..')) {
        throw new Error(`非法的会话 ID 格式：${String(sessionId)}`);
    }
    if (!VALID_SESSION_ID_RE.test(clean)) {
        throw new Error(`非法的会话 ID 字符或长度：${clean}`);
    }
    return clean;
}

export function resolveSafeSessionPaths(sessionsRootDir, sessionId) {
    const validId = validateSessionId(sessionId);
    const rootDir = normalizePosixDir(sessionsRootDir);
    const prefix = rootDir === '/' ? '/' : `${rootDir}/`;

    const dir = `${prefix}${validId}`;
    const metaPath = `${dir}/meta.json`;
    const jsonlPath = `${dir}/messages.jsonl`;
    const archivePath = `${dir}/archive.jsonl`;
    const rewoundPath = `${dir}/rewound.jsonl`;
    const corruptPath = `${dir}/corrupt.jsonl`;
    const legacyPath = `${prefix}${validId}.qc.json`;

    for (const candidate of [dir, metaPath, jsonlPath, archivePath, rewoundPath, corruptPath, legacyPath]) {
        if (!candidate.startsWith(prefix) || candidate === rootDir) {
            throw new Error(`会话路径越界保护已拦截：${candidate}`);
        }
    }

    return {
        sessionId: validId,
        rootDir,
        dir,
        metaPath,
        jsonlPath,
        archivePath,
        rewoundPath,
        corruptPath,
        legacyPath,
    };
}

function coerceIsoTimestamp(rawCreatedAt, fallbackTs) {
    if (typeof rawCreatedAt === 'string' && rawCreatedAt.trim()) {
        const parsed = Date.parse(rawCreatedAt);
        if (!Number.isNaN(parsed)) {
            return new Date(parsed).toISOString();
        }
    }
    if (typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt) && rawCreatedAt > 0) {
        return new Date(rawCreatedAt).toISOString();
    }
    const ts = typeof fallbackTs === 'number' && Number.isFinite(fallbackTs) && fallbackTs > 0
        ? fallbackTs
        : Date.now();
    return new Date(ts).toISOString();
}

function truncateContentToByteBudget(content, maxBytes) {
    const encoded = UTF8_ENCODER.encode(JSON.stringify(content ?? ''));
    if (encoded.byteLength <= maxBytes) {
        return {content, truncated: false};
    }

    const marker = '\n… [单条记录超出本地存储上限，尾部已截断]';
    if (typeof content === 'string') {
        const ratio = Math.max(0.1, (maxBytes - 512) / encoded.byteLength);
        const keepChars = Math.max(256, Math.floor(content.length * ratio));
        return {content: `${content.slice(0, keepChars)}${marker}`, truncated: true};
    }
    if (Array.isArray(content)) {
        const cloned = [];
        let remainingChars = Math.max(512, Math.floor(maxBytes / 4));
        for (const part of content) {
            if (!part || typeof part !== 'object') continue;
            if (part.type === 'text' && typeof part.text === 'string') {
                const slice = part.text.slice(0, remainingChars);
                remainingChars = Math.max(0, remainingChars - slice.length);
                cloned.push({...part, text: slice.length < part.text.length ? `${slice}${marker}` : slice});
            } else if (part.type === 'thinking' && typeof part.thinking === 'string') {
                const slice = part.thinking.slice(0, Math.min(remainingChars, 16384));
                remainingChars = Math.max(0, remainingChars - slice.length);
                cloned.push({...part, thinking: slice.length < part.thinking.length ? `${slice}…` : slice});
            } else {
                cloned.push(part);
            }
        }
        return {content: cloned, truncated: true};
    }
    return {content: String(content ?? '').slice(0, 4096) + marker, truncated: true};
}

export function normalizeStoredMessage(raw, {
    fallbackIndex = 0,
    nextRevision = 1,
    defaultBackend = '',
    defaultModelId = '',
    defaultEndpoint = '',
    previousUserMessageId = '',
    maxRecordBytes = MAX_SINGLE_JSONL_RECORD_BYTES,
} = {}) {
    if (!raw || typeof raw !== 'object') return null;
    const role = ['user', 'assistant', 'system', 'toolResult'].includes(raw.role)
        ? raw.role
        : 'assistant';

    const ts = typeof raw.ts === 'number' && Number.isFinite(raw.ts) && raw.ts > 0
        ? raw.ts
        : (typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
            ? Date.parse(raw.createdAt)
            : Date.now());

    const createdAt = coerceIsoTimestamp(raw.createdAt, ts);
    const revision = Number.isInteger(raw.revision) && raw.revision > 0
        ? raw.revision
        : nextRevision;

    const id = typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim()
        : `legacy_msg_${ts}_${fallbackIndex + 1}`;

    const turnId = typeof raw.turnId === 'string' && raw.turnId.trim()
        ? raw.turnId.trim()
        : '';

    const replyTo = typeof raw.replyTo === 'string' && raw.replyTo.trim()
        ? raw.replyTo.trim()
        : (role === 'assistant' && previousUserMessageId ? previousUserMessageId : '');

    const status = typeof raw.status === 'string' && raw.status.trim()
        ? raw.status.trim()
        : (raw.partial ? 'interrupted' : (raw.errorMessage ? 'failed' : 'completed'));

    const backend = typeof raw.backend === 'string' && raw.backend.trim()
        ? raw.backend.trim()
        : String(defaultBackend || '').trim();

    const modelId = typeof raw.modelId === 'string' && raw.modelId.trim()
        ? raw.modelId.trim()
        : String(defaultModelId || '').trim();

    const endpoint = typeof raw.endpoint === 'string' && raw.endpoint.trim()
        ? raw.endpoint.trim().slice(0, 512)
        : String(defaultEndpoint || '').trim().slice(0, 512);

    const bounded = truncateContentToByteBudget(cloneDeepJson(raw.content ?? ''), Math.max(4096, maxRecordBytes - 1024));

    const finishReason = typeof raw.finishReason === 'string' && raw.finishReason.trim()
        ? raw.finishReason.trim().slice(0, 40)
        : '';

    const displayText = typeof raw.displayText === 'string' && raw.displayText.trim()
        ? raw.displayText.slice(0, 65536)
        : '';

    const archiveKind = raw.archiveKind === 'rewound_branch'
        ? 'rewound_branch'
        : (raw.archiveKind === 'compacted' ? 'compacted' : '');
    const archivedAt = typeof raw.archivedAt === 'string' && raw.archivedAt.trim()
        ? raw.archivedAt.trim().slice(0, 48)
        : '';
    const rewoundAt = typeof raw.rewoundAt === 'string' && raw.rewoundAt.trim()
        ? raw.rewoundAt.trim().slice(0, 48)
        : '';
    const rewindFromMessageId = typeof raw.rewindFromMessageId === 'string' && raw.rewindFromMessageId.trim()
        ? raw.rewindFromMessageId.trim().slice(0, 128)
        : '';
    const rewindRevision = Number.isInteger(raw.rewindRevision) && raw.rewindRevision > 0
        ? raw.rewindRevision
        : 0;

    const memoryReferences = cleanReplyReferences(raw.memoryReferences);
    const memoryReason = cleanMemoryReason(raw.memoryReason);
    const taskChoices = cleanReplyChoices(raw.taskChoices);
    const taskProgress = cleanTaskProgress(raw.taskProgress);
    const record = {
        id,
        ...(memoryReferences.length ? {memoryReferences, ...(memoryReason ? {memoryReason} : {})} : {}),
        ...(taskChoices.length >= 2 ? {taskChoices} : {}),
        ...(taskProgress ? {taskProgress} : {}),
        ...(turnId ? {turnId} : {}),
        revision,
        role,
        content: bounded.content,
        ...(displayText ? {displayText} : {}),
        createdAt,
        ts,
        backend,
        modelId,
        ...(typeof raw.selectedModelId === 'string' && raw.selectedModelId ? {selectedModelId: raw.selectedModelId.slice(0, 160)} : {}),
        ...(typeof raw.reportedModelId === 'string' && raw.reportedModelId ? {reportedModelId: raw.reportedModelId.slice(0, 160)} : {}),
        ...(endpoint ? {endpoint} : {}),
        replyTo,
        status,
        ...(raw.partial || bounded.truncated ? {partial: true} : {}),
        ...(bounded.truncated ? {truncated: true} : {}),
        ...(finishReason ? {finishReason} : {}),
        ...(typeof raw.errorMessage === 'string' && raw.errorMessage ? {errorMessage: raw.errorMessage} : {}),
        ...(archiveKind ? {archiveKind} : {}),
        ...(archivedAt ? {archivedAt} : {}),
        ...(rewoundAt ? {rewoundAt} : {}),
        ...(rewindFromMessageId ? {rewindFromMessageId} : {}),
        ...(rewindRevision > 0 ? {rewindRevision} : {}),
    };

    return record;
}

function isRewoundRecord(raw) {
    if (!raw || typeof raw !== 'object') return false;
    return raw.archiveKind === 'rewound_branch' || Boolean(raw.rewoundAt);
}

function buildArchiveIndexDescriptor(msg, archiveIndex = 0) {
    if (!msg || typeof msg !== 'object') return null;
    const textPreview = extractReadableMessageBody(msg).slice(0, 240);
    return {
        id: String(msg.id || ''),
        revision: Number(msg.revision || 0),
        role: msg.role || 'assistant',
        turnId: String(msg.turnId || ''),
        replyTo: String(msg.replyTo || ''),
        createdAt: String(msg.createdAt || ''),
        ts: Number(msg.ts || 0),
        backend: String(msg.backend || ''),
        modelId: String(msg.modelId || ''),
        status: String(msg.status || 'completed'),
        ...(msg.partial ? {partial: true} : {}),
        ...(msg.finishReason ? {finishReason: msg.finishReason} : {}),
        previewText: textPreview,
        archiveIndex,
        lineBytes: jsonlRecordBytes(msg),
    };
}

/**
 * Deduplicates loaded records by `id` (and explicit positive `revision` when the same revision
 * was replayed) while strictly preserving original conversation order.
 * If a later JSONL entry updates an existing `id` with an equal or higher `revision`,
 * it updates that slot in place without duplicating the message.
 */
export function deduplicateMessagesPreservingOrder(rawRecords, metaDefaults = {}) {
    const ordered = [];
    const indexById = new Map();
    const indexByExplicitRev = new Map();
    let maxRev = 0;
    let lastUserId = '';

    for (let i = 0; i < rawRecords.length; i++) {
        const candidate = rawRecords[i];
        if (!candidate || typeof candidate !== 'object') continue;
        const hasExplicitRev = Number.isInteger(candidate.revision) && candidate.revision > 0;
        const nextRev = maxRev + 1;
        const normalized = normalizeStoredMessage(candidate, {
            fallbackIndex: i,
            nextRevision: nextRev,
            defaultBackend: metaDefaults.backend || '',
            defaultModelId: metaDefaults.modelId || '',
            previousUserMessageId: lastUserId,
        });
        if (!normalized) continue;
        if (normalized.revision > maxRev) {
            maxRev = normalized.revision;
        }
        if (normalized.role === 'user') {
            lastUserId = normalized.id;
        }

        if (indexById.has(normalized.id)) {
            const existingIdx = indexById.get(normalized.id);
            const existing = ordered[existingIdx];
            if (normalized.revision >= existing.revision) {
                ordered[existingIdx] = normalized;
                if (hasExplicitRev) {
                    indexByExplicitRev.set(normalized.revision, existingIdx);
                }
            }
        } else if (
            hasExplicitRev &&
            indexByExplicitRev.has(normalized.revision) &&
            ordered[indexByExplicitRev.get(normalized.revision)]?.role === normalized.role &&
            extractReadableMessageBody(ordered[indexByExplicitRev.get(normalized.revision)]) === extractReadableMessageBody(normalized)
        ) {
            const existingIdx = indexByExplicitRev.get(normalized.revision);
            ordered[existingIdx] = normalized;
            indexById.set(normalized.id, existingIdx);
        } else {
            const newIdx = ordered.length;
            indexById.set(normalized.id, newIdx);
            if (hasExplicitRev) {
                indexByExplicitRev.set(normalized.revision, newIdx);
            }
            ordered.push(normalized);
        }
    }

    return {messages: ordered, maxRevision: maxRev};
}

function capJsonlRecordsToBudget(records, {
    maxMessages = MAX_SESSION_ARCHIVE_MESSAGES,
    maxBytes = MAX_SESSION_ARCHIVE_FILE_BYTES,
} = {}) {
    const list = Array.isArray(records) ? records : [];
    const safeMaxCount = Math.max(1, Number(maxMessages) || MAX_SESSION_ARCHIVE_MESSAGES);
    const safeMaxBytes = Math.max(4096, Number(maxBytes) || MAX_SESSION_ARCHIVE_FILE_BYTES);

    const countSliced = list.length > safeMaxCount ? list.slice(list.length - safeMaxCount) : [...list];
    const keptReversed = [];
    let usedBytes = 0;
    let truncated = list.length > countSliced.length;

    for (let i = countSliced.length - 1; i >= 0; i--) {
        const line = JSON.stringify(countSliced[i]) + '\n';
        const lineBytes = UTF8_ENCODER.encode(line).byteLength;
        if (keptReversed.length > 0 && usedBytes + lineBytes > safeMaxBytes) {
            truncated = true;
            break;
        }
        keptReversed.push({record: countSliced[i], line});
        usedBytes += lineBytes;
    }

    keptReversed.reverse();
    return {
        records: keptReversed.map(item => item.record),
        body: keptReversed.map(item => item.line).join(''),
        usedBytes,
        truncated,
        droppedCount: Math.max(0, list.length - keptReversed.length),
    };
}

function serializeBoundedArchive(records, maxMessages, maxBytes) {
    const {start, bytes} = boundedTurnSuffix(records, maxMessages, maxBytes, jsonlRecordBytes);
    const retained = records.slice(start);
    return {
        records: retained,
        body: retained.map(record => JSON.stringify(record) + '\n').join(''),
        usedBytes: bytes,
    };
}

/**
 * Groups messages into atomic conversation turns (`user` + associated `assistant`/`toolResult` replies)
 * so compaction NEVER deletes one half of a turn, and NEVER drops the latest turn even if oversized.
 */
export function groupMessagesIntoCompleteTurns(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return [];
    const turns = [];
    let currentGroup = [];

    for (const msg of messages) {
        if (!msg) continue;
        if (msg.role === 'user') {
            if (currentGroup.length > 0) {
                turns.push(currentGroup);
            }
            currentGroup = [msg];
        } else {
            currentGroup.push(msg);
        }
    }
    if (currentGroup.length > 0) {
        turns.push(currentGroup);
    }
    return turns;
}

/**
 * Compacts messages along whole-turn boundaries down to `targetMessages` (e.g. 160 when exceeding 200),
 * always retaining at least the latest complete turn regardless of message size.
 * Returns `{retained, evicted}` as deep-cloned immutable arrays.
 */
export function compactMessagesByWholeTurn(messages, {
    maxMessages = DEFAULT_HOT_MESSAGE_LIMIT,
    targetMessages = Math.max(2, Math.floor(DEFAULT_HOT_MESSAGE_LIMIT * DEFAULT_COMPACT_TARGET_RATIO)),
} = {}) {
    if (!Array.isArray(messages) || messages.length <= maxMessages) {
        return {
            compacted: false,
            retained: messages ? messages.map(cloneDeepJson) : [],
            evicted: [],
        };
    }

    const turnGroups = groupMessagesIntoCompleteTurns(messages);
    if (turnGroups.length <= 1) {
        // Single turn (even if > maxMessages or oversized): never split half a turn!
        return {
            compacted: false,
            retained: messages.map(cloneDeepJson),
            evicted: [],
        };
    }

    const keptGroupsReversed = [];
    let keptCount = 0;

    for (let i = turnGroups.length - 1; i >= 0; i--) {
        const grp = turnGroups[i];
        if (keptGroupsReversed.length === 0 || keptCount + grp.length <= targetMessages) {
            keptGroupsReversed.push(grp);
            keptCount += grp.length;
        } else {
            break;
        }
    }

    const keptGroupCount = keptGroupsReversed.length;
    const splitGroupIdx = turnGroups.length - keptGroupCount;
    const evicted = turnGroups.slice(0, splitGroupIdx).flat().map(cloneDeepJson);
    const retained = keptGroupsReversed.reverse().flat().map(cloneDeepJson);

    return {
        compacted: evicted.length > 0,
        retained,
        evicted,
    };
}

function sleepMs(ms) {
    if (!ms || ms <= 0) return Promise.resolve();
    return new Promise(resolve => setTimeout(resolve, ms));
}

export class SessionStoreEngine {
    constructor(sessionIdOrOptions, maybeOptions = {}) {
        const isFirstObj = sessionIdOrOptions && typeof sessionIdOrOptions === 'object';
        const sessionId = isFirstObj ? sessionIdOrOptions.sessionId : sessionIdOrOptions;
        const {
            sessionsRootDir,
            io,
            maxHotMessages = DEFAULT_HOT_MESSAGE_LIMIT,
            maxLineBytes = MAX_SESSION_LINE_BYTES,
            maxHotBytes = MAX_SESSION_HOT_FILE_BYTES,
            maxArchiveBytes = MAX_SESSION_ARCHIVE_FILE_BYTES,
            maxHotFileBytes = maxHotBytes,
            maxArchiveFileBytes = maxArchiveBytes,
            maxArchiveMessages = MAX_SESSION_ARCHIVE_MESSAGES,
            maxRewoundFileBytes = MAX_SESSION_REWOUND_FILE_BYTES,
            maxRewoundMessages = MAX_SESSION_REWOUND_MESSAGES,
            maxCorruptBackupBytes = MAX_SESSION_CORRUPT_BACKUP_BYTES,
            maxRetainedLines = 600,
            keepArchive = true,
            maxWriteRetries = 2,
            retryDelayMs = 20,
            onSaveError = null,
            buildContextSignature = null,
        } = isFirstObj ? sessionIdOrOptions : (maybeOptions || {});

        if (!io || typeof io !== 'object') {
            throw new Error('SessionStoreEngine 需要有效的异步 I/O 适配器');
        }
        const paths = resolveSafeSessionPaths(sessionsRootDir, sessionId);
        this.sessionId = paths.sessionId;
        this.rootDir = paths.rootDir;
        this.dir = paths.dir;
        this.metaPath = paths.metaPath;
        this.jsonlPath = paths.jsonlPath;
        this.archivePath = paths.archivePath;
        this.rewoundPath = paths.rewoundPath;
        this.corruptPath = paths.corruptPath;
        this.legacyPath = paths.legacyPath;

        this._io = io;
        this._maxHotMessages = Math.max(4, Number(maxHotMessages) || DEFAULT_HOT_MESSAGE_LIMIT);
        this._maxLineBytes = Math.max(512, Number(maxLineBytes) || MAX_SESSION_LINE_BYTES);
        this._maxHotFileBytes = Math.max(4096, Number(maxHotFileBytes) || MAX_SESSION_HOT_FILE_BYTES);
        this._maxArchiveFileBytes = Math.max(4096, Number(maxArchiveFileBytes) || MAX_SESSION_ARCHIVE_FILE_BYTES);
        this._maxArchiveMessages = Math.max(10, Number(maxArchiveMessages) || MAX_SESSION_ARCHIVE_MESSAGES);
        this._maxRewoundFileBytes = Math.max(4096, Number(maxRewoundFileBytes) || MAX_SESSION_REWOUND_FILE_BYTES);
        this._maxRewoundMessages = Math.max(4, Number(maxRewoundMessages) || MAX_SESSION_REWOUND_MESSAGES);
        this._maxCorruptBackupBytes = Math.max(2048, Number(maxCorruptBackupBytes) || MAX_SESSION_CORRUPT_BACKUP_BYTES);
        this._maxRetainedLines = Math.max(this._maxHotMessages, Number(maxRetainedLines) || 600);
        this._keepArchive = Boolean(keepArchive);
        this._maxWriteRetries = Math.max(0, Number(maxWriteRetries ?? 2));
        this._retryDelayMs = Math.max(0, Number(retryDelayMs ?? 20));
        this._onSaveError = onSaveError;
        this._buildContextSignature = buildContextSignature;
        this._coordKey = `${this.rootDir}::${this.sessionId}`;
        if (deletingSessions.has(this._coordKey)) throw new Error('会话正在移至回收站，请稍后重试');
        sessionHolders.set(this._coordKey, (sessionHolders.get(this._coordKey) || 0) + 1);
        this._hotBytes = 0;
        this._recoveryRequired = false;
        this._recoveryIncomplete = false;

        this.meta = {
            schemaVersion: 2,
            backend: '',
            modelSignature: '',
            contextSignature: '',
            remoteSessionId: '',
            remoteSyncedRevision: 0,
            committedRevision: 0,
            archivedMessageCount: 0,
            rewoundBranchCount: 0,
            updatedAt: 0,
        };
        this._messages = [];
        this._archiveIndex = [];
        this._messagesVersion = ++nextSnapshotVersion;
        this._archiveIndexVersion = ++nextSnapshotVersion;
        this._released = false;
        this._historyRewriteVersion = 0;
        this._syncingCoord = false;
        this._revision = 0;
        this._durableRevision = 0;
        this._loaded = false;
        this._loadPromise = null;
        this.lastWriteError = null;
        this._pendingWrites = new Map();
        this._failedWrites = new Map();
        this._failedWritesVersion = 0;
        this._nextWriteSeq = 0;
        this.corruptLineCount = 0;
        this.truncatedHotFileOnLoad = false;
        this._initialCorruptSnapshot = null;
        this._needsLeadingNewlineOnAppend = false;
    }

    get messages() {
        if (this._loaded && !this._syncingCoord) {
            this._syncFromCoordinator();
        }
        return this._messages;
    }

    set messages(next) {
        this._messages = Array.isArray(next) ? next.map(freezeStoredRecord) : [];
        this._hotBytes = this._messages.reduce((sum, record) => sum + jsonlRecordBytes(record), 0);
        this._messagesVersion = ++nextSnapshotVersion;
    }

    get archiveIndex() {
        if (this._loaded && !this._syncingCoord) {
            this._syncFromCoordinator();
        }
        return this._archiveIndex.map(cloneDeepJson);
    }

    get archivedMessageCount() {
        if (this._loaded && !this._syncingCoord) {
            this._syncFromCoordinator();
        }
        return this._archiveIndex.length;
    }

    get totalLogicalMessageCount() {
        return this.archivedMessageCount + this.messages.length;
    }

    /**
     * Builds a fast revision lookup index across both archived and hot messages (Stage R8).
     */
    getRevisionIndex() {
        if (this._loaded && !this._syncingCoord) {
            this._syncFromCoordinator();
        }
        const map = new Map();
        for (let i = 0; i < this._archiveIndex.length; i++) {
            const entry = this._archiveIndex[i];
            const rev = Number(entry?.revision || 0);
            if (rev > 0) {
                map.set(rev, {
                    location: 'archive',
                    index: i,
                    id: entry.id,
                    revision: rev,
                    role: entry.role,
                    turnId: entry.turnId || '',
                });
            }
        }
        for (let i = 0; i < this._messages.length; i++) {
            const msg = this._messages[i];
            const rev = Number(msg?.revision || 0);
            if (rev > 0) {
                map.set(rev, {
                    location: 'hot',
                    index: i,
                    id: msg.id,
                    revision: rev,
                    role: msg.role,
                    turnId: msg.turnId || '',
                });
            }
        }
        return map;
    }

    lookupByRevision(revision) {
        const rev = Number(revision || 0);
        if (rev <= 0) return null;
        return this.getRevisionIndex().get(rev) || null;
    }

    get revision() {
        if (!this._syncingCoord) {
            this._syncFromCoordinator();
        }
        return this._revision;
    }

    get remoteSyncedRevision() {
        if (!this._syncingCoord) {
            this._syncFromCoordinator();
        }
        return Number(this.meta?.remoteSyncedRevision || 0);
    }

    get durableRevision() {
        return this._durableRevision;
    }

    get pendingWriteCount() {
        return this._pendingWrites.size;
    }

    get failedWrites() {
        if (!this._syncingCoord) {
            this._syncFromCoordinator();
        }
        return Array.from(this._failedWrites.values()).map(item => ({
            key: item.key,
            operation: item.operation,
            revision: item.revision,
            messageId: item.messageId,
            message: item.message,
            timestamp: item.timestamp,
        }));
    }

    get failedRevisions() {
        if (!this._syncingCoord) {
            this._syncFromCoordinator();
        }
        return Array.from(this._failedWrites.values())
            .map(item => Number(item.revision || 0))
            .filter(rev => rev > 0);
    }

    get hasUnsavedChanges() {
        if (!this._syncingCoord) {
            this._syncFromCoordinator();
        }
        return this._failedWrites.size > 0 || Boolean(this.lastWriteError);
    }

    setSaveErrorListener(fn) {
        this._onSaveError = fn;
    }

    _getOrCreateCoordinator() {
        let coord = sharedSessionCoordinatorState.get(this._coordKey);
        if (!coord) {
            const failedMap = new Map();
            for (const [k, v] of this._failedWrites.entries()) {
                failedMap.set(k, {...v});
            }
            coord = {
                historyRewriteVersion: this._historyRewriteVersion,
                revision: this._revision,
                hotBytes: this._hotBytes,
                archiveBytes: this._archiveIndex.reduce((sum, record) => sum + (record.lineBytes || 0), 0),
                recoveryRequired: this._recoveryRequired,
                recoveryIncomplete: this._recoveryIncomplete,
                archiveDisk: {bytes: this._archiveDiskBytes, newline: this._archiveDiskNewline, pending: new Map()},
                durableRevision: this._durableRevision,
                messagesVersion: this._messagesVersion,
                archiveVersion: this._archiveIndexVersion,
                failedWritesVersion: this._failedWritesVersion,
                failedWritesMap: failedMap,
                failedWrites: Array.from(failedMap.values()).map(item => ({...item})),
                lastWriteError: this.lastWriteError ? {...this.lastWriteError} : null,
                messages: this._messages.slice(),
                archiveIndex: this._archiveIndex.map(cloneDeepJson),
                meta: cloneDeepJson(this.meta),
                needsLeadingNewlineOnAppend: this._needsLeadingNewlineOnAppend,
                lastWriter: this._released ? null : this,
                activeOps: 0,
            };
            sharedSessionCoordinatorState.set(this._coordKey, coord);
        } else if (!coord.failedWritesMap) {
            coord.failedWritesMap = new Map();
            for (const item of coord.failedWrites || []) {
                if (item?.key) coord.failedWritesMap.set(item.key, {...item});
            }
        }
        return coord;
    }

    _syncCoordinatorFailuresToSelf(coord) {
        if (!coord) return;
        this._failedWrites.clear();
        for (const [k, item] of (coord.failedWritesMap?.entries?.() || [])) {
            this._failedWrites.set(k, {...item});
        }
        this.lastWriteError = coord.lastWriteError ? {...coord.lastWriteError} : null;
        this._durableRevision = Math.max(this._durableRevision, Number(coord.durableRevision || 0));
        this._failedWritesVersion = Number(coord.failedWritesVersion || 0);
    }

    _publishToCoordinator({forceOverwrite = false, replacesHistory = false} = {}) {
        const existing = sharedSessionCoordinatorState.get(this._coordKey);
        if (!forceOverwrite && existing && existing.revision > this._revision) {
            return;
        }
        const coord = this._getOrCreateCoordinator();
        this._historyRewriteVersion = replacesHistory
            ? ++nextSnapshotVersion : (coord.historyRewriteVersion ?? this._historyRewriteVersion);
        sharedSessionCoordinatorState.set(this._coordKey, {
            ...coord,
            historyRewriteVersion: this._historyRewriteVersion,
            revision: this._revision,
            hotBytes: this._hotBytes,
            archiveBytes: coord.archiveVersion === this._archiveIndexVersion ? coord.archiveBytes
                : this._archiveIndex.reduce((sum, record) => sum + (record.lineBytes || 0), 0),
            recoveryRequired: this._recoveryRequired,
            recoveryIncomplete: this._recoveryIncomplete,
            durableRevision: Math.max(this._durableRevision, coord.durableRevision || 0),
            messagesVersion: this._messagesVersion,
            archiveVersion: this._archiveIndexVersion,
            messages: coord.messagesVersion === this._messagesVersion ? coord.messages : this._messages.slice(),
            archiveIndex: coord.archiveVersion === this._archiveIndexVersion
                ? coord.archiveIndex : this._archiveIndex.map(cloneDeepJson),
            meta: cloneDeepJson(this.meta),
            needsLeadingNewlineOnAppend: this._needsLeadingNewlineOnAppend,
            lastWriter: this._released ? null : this,
        });
    }

    _snapshotMenuMeta(overrides = {}) {
        let preview = '';
        for (const records of [this._archiveIndex, this._messages]) {
            for (const record of records) {
                if (record.role !== 'user') continue;
                preview = formatSessionPreview(record.previewText ?? extractReadableMessageBody(record));
                if (preview) break;
            }
            if (preview) break;
        }
        return cloneDeepJson({
            ...this.meta,
            ...overrides,
            hotMessageCount: this._messages.length,
            archivedMessageCount: this._archiveIndex.length,
            preview,
        });
    }

    get _archiveIndexVersion() {
        return this._archiveVersion;
    }

    set _archiveIndexVersion(version) {
        this._archiveVersion = version;
        this._archivePageSnapshots = new Map();
    }

    pinHistoryRead() {
        if (this._released) throw new Error('会话存储实例已释放');
        const unpin = pinCoordinatorOp(this._getOrCreateCoordinator());
        return () => unpin(this._coordKey);
    }

    release() {
        if (this._released) return;
        this._released = true;
        this._archivePageSnapshots.clear();
        const remaining = (sessionHolders.get(this._coordKey) || 1) - 1;
        if (remaining) sessionHolders.set(this._coordKey, remaining);
        else sessionHolders.delete(this._coordKey);
        const coord = sharedSessionCoordinatorState.get(this._coordKey);
        if (coord?.lastWriter === this) coord.lastWriter = null;
        evictReleasedCoordinator(this._coordKey);
    }

    _syncFromCoordinator() {
        if (this._syncingCoord) return false;
        const coord = sharedSessionCoordinatorState.get(this._coordKey);
        if (!coord) {
            return false;
        }
        const hasNewerRewrite = Number(coord.historyRewriteVersion || 0) > Number(this._historyRewriteVersion || 0);
        const hasFailedWriteChange = Number(coord.failedWritesVersion || 0) !== Number(this._failedWritesVersion || 0);
        if (coord.lastWriter === this && !hasNewerRewrite && !hasFailedWriteChange &&
            coord.recoveryRequired === this._recoveryRequired) {
            return false;
        }
        if (!hasNewerRewrite && !hasFailedWriteChange && coord.revision < this._revision) {
            return false;
        }
        if (
            coord.revision === this._revision &&
            !hasNewerRewrite &&
            !hasFailedWriteChange &&
            coord.recoveryRequired === this._recoveryRequired &&
            coord.messagesVersion === this._messagesVersion &&
            coord.archiveVersion === this._archiveIndexVersion
        ) {
            return false;
        }

        this._syncingCoord = true;
        try {
            this._recoveryRequired ||= coord.recoveryRequired;
            this._recoveryIncomplete ||= Boolean(coord.recoveryIncomplete);
            if (Array.isArray(coord.archiveIndex) && coord.archiveVersion !== this._archiveIndexVersion) {
                this._archiveIndex = coord.archiveIndex.map(cloneDeepJson);
                this._archiveIndexVersion = coord.archiveVersion;
            }
            // A store may miss a rewind or rollback if a rewrite version changed across stores.
            if (hasNewerRewrite || coord.historyRewriteVersion !== this._historyRewriteVersion ||
                coord.revision >= this._revision) {
                this._historyRewriteVersion = coord.historyRewriteVersion;
                this._messages = coord.messages.slice();
                this._messagesVersion = coord.messagesVersion;
                this._revision = coord.revision;
                this._hotBytes = coord.hotBytes;
                this._needsLeadingNewlineOnAppend = coord.needsLeadingNewlineOnAppend;
            }

            if (hasFailedWriteChange) {
                this._syncCoordinatorFailuresToSelf(coord);
            }

            if (hasNewerRewrite || coord.revision >= this._revision) {
                this.meta = {
                    ...this.meta,
                    ...cloneDeepJson(coord.meta || {}),
                    archivedMessageCount: this._archiveIndex.length,
                    committedRevision: this._revision,
                };
            }
            this._durableRevision = Math.max(this._durableRevision, Number(coord.durableRevision || 0));
            return true;
        } finally {
            this._syncingCoord = false;
        }
    }

    _computeSignature(backend, config) {
        if (!backend || backend === 'unconfigured') return '';
        if (typeof this._buildContextSignature === 'function') {
            return this._buildContextSignature(backend, config);
        }
        return `${backend}:${config?.provider || ''}:${config?.model || config?.openaiModel || ''}`;
    }

    async _readJsonlFileBoundedInternal(filePath, {
        maxLineBytes = this._maxLineBytes,
        maxTotalBytes = this._maxHotFileBytes,
        maxRetainedLines = this._maxRetainedLines,
    } = {}) {
        if (!filePath || !(await this._io.exists(filePath))) {
            return {
                exists: false,
                rawParsed: [],
                corruptLines: [],
                endsWithNewline: true,
                truncatedFile: false,
                linesRawSnapshot: '',
            };
        }

        const rawParsed = [];
        const corruptLines = [];
        let linesRawSnapshot = '';
        let endsWithNewline = true;
        let truncatedFile = false;
        let bytesRead = 0;
        let droppedLines = false;

        if (typeof this._io.readJsonlBounded === 'function') {
            const bounded = await this._io.readJsonlBounded(filePath, {
                maxLineBytes,
                maxTotalBytes,
                maxRetainedLines,
            });
            bytesRead = bounded.totalBytesRead;
            droppedLines = Boolean(bounded.droppedLines);
            if (bounded.truncatedFile || bounded.truncatedTotalBytes) {
                truncatedFile = true;
            }
            if (Array.isArray(bounded.corruptLines) && bounded.corruptLines.length > 0) {
                corruptLines.push(...bounded.corruptLines);
            }
            for (const entry of (bounded.lines || [])) {
                const trimmed = String(entry.raw || entry.text || '').trim();
                if (!trimmed) continue;
                try {
                    const obj = JSON.parse(trimmed);
                    if (obj && typeof obj === 'object') {
                        rawParsed.push(obj);
                    } else {
                        corruptLines.push({lineNumber: entry.lineNumber, raw: trimmed.slice(0, 65536)});
                    }
                } catch (_) {
                    corruptLines.push({lineNumber: entry.lineNumber, raw: trimmed.slice(0, 65536)});
                }
            }
            if (bounded.totalBytesRead > 0 && !bounded.endsWithNewline) {
                endsWithNewline = false;
            }
        } else {
            const linesRaw = String((await this._io.readText(filePath, maxTotalBytes)) || '');
            linesRawSnapshot = linesRaw;
            const encodedTotal = UTF8_ENCODER.encode(linesRaw);
            bytesRead = encodedTotal.byteLength;
            let boundedRaw = linesRaw;
            if (encodedTotal.byteLength > maxTotalBytes) {
                truncatedFile = true;
                boundedRaw = new TextDecoder('utf-8', {fatal: false}).decode(
                    encodedTotal.subarray(0, maxTotalBytes)
                );
            }
            const rawLines = boundedRaw.split(/\r?\n/);

            for (let idx = 0; idx < rawLines.length; idx++) {
                const trimmed = rawLines[idx].trim();
                if (!trimmed) continue;
                const lineByteLen = UTF8_ENCODER.encode(trimmed).byteLength;
                if (lineByteLen > maxLineBytes) {
                    corruptLines.push({
                        lineNumber: idx + 1,
                        raw: trimmed.slice(0, 4096),
                        reason: 'line_too_large',
                    });
                    continue;
                }
                try {
                    const obj = JSON.parse(trimmed);
                    if (obj && typeof obj === 'object') {
                        rawParsed.push(obj);
                        if (rawParsed.length > maxRetainedLines) {
                            droppedLines = true;
                            rawParsed.shift();
                        }
                    } else {
                        corruptLines.push({lineNumber: idx + 1, raw: trimmed});
                    }
                } catch (_) {
                    corruptLines.push({lineNumber: idx + 1, raw: trimmed});
                }
            }
            if (linesRaw && !linesRaw.endsWith('\n')) {
                endsWithNewline = false;
            }
        }

        return {
            exists: true,
            rawParsed,
            corruptLines,
            endsWithNewline,
            truncatedFile,
            bytesRead,
            droppedLines,
            linesRawSnapshot,
        };
    }

    async _writeBoundedCorruptIsolation(corruptLines = [], sourceTag = 'messages.jsonl') {
        if (!Array.isArray(corruptLines) || corruptLines.length === 0) return;
        const newEntries = corruptLines.map(item => ({
            isolatedAt: new Date().toISOString(),
            source: sourceTag,
            lineNumber: item.lineNumber,
            ...(item.reason ? {reason: item.reason} : {}),
            raw: String(item.raw || '').slice(0, 16384),
        }));

        let existingEntries = [];
        try {
            if (await this._io.exists(this.corruptPath)) {
                const rawExisting = String((await this._io.readText(this.corruptPath, this._maxCorruptBackupBytes)) || '');
                for (const line of rawExisting.split(/\r?\n/)) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;
                    try {
                        const parsed = JSON.parse(trimmed);
                        if (parsed && typeof parsed === 'object') {
                            existingEntries.push(parsed);
                        }
                    } catch (_) {}
                }
            }
        } catch (_) {}

        const combined = [...existingEntries, ...newEntries];
        const capped = capJsonlRecordsToBudget(combined, {
            maxMessages: 200,
            maxBytes: this._maxCorruptBackupBytes,
        });
        if (!capped.truncated && typeof this._io.appendLine === 'function') {
            const newLinesBody = newEntries.map(entry => JSON.stringify(entry)).join('\n') + '\n';
            await this._io.appendLine(this.corruptPath, newLinesBody);
        } else {
            await this._io.replaceFile(this.corruptPath, capped.body);
        }
    }

    async _ensureBoundedCorruptBackup(corruptOriginalSnapshot = null) {
        const backupPath = `${this.jsonlPath}.corrupt-backup`;
        if (await this._io.exists(backupPath)) return;
        const rawOrig = corruptOriginalSnapshot !== null
            ? String(corruptOriginalSnapshot)
            : ((await this._io.exists(this.jsonlPath))
                ? String((await this._io.readText(this.jsonlPath, this._maxCorruptBackupBytes)) || '')
                : '');
        const encoded = UTF8_ENCODER.encode(rawOrig);
        const boundedStr = encoded.byteLength > this._maxCorruptBackupBytes
            ? new TextDecoder('utf-8', {fatal: false}).decode(encoded.subarray(0, this._maxCorruptBackupBytes))
            : rawOrig;
        await this._io.replaceFile(backupPath, boundedStr);
    }

    /**
     * Single-flight loader: concurrent `load()` calls share the exact same Promise,
     * and wait for any prior instance's pending writes on the same `sessionId` first!
     */
    load(currentBackend = '', currentConfig = {}) {
        if (this._released) {
            return Promise.reject(new Error('会话存储实例已释放'));
        }
        if (this._loaded) {
            this._syncFromCoordinator();
            this._reconcileRuntimeContext(currentBackend, currentConfig);
            return Promise.resolve();
        }
        if (this._loadPromise) {
            return this._loadPromise.then(() => {
                if (this._released) throw new Error('会话存储实例已释放');
                this._syncFromCoordinator();
                this._reconcileRuntimeContext(currentBackend, currentConfig);
            });
        }

        const coord = this._getOrCreateCoordinator();
        const unpin = pinCoordinatorOp(coord);
        const pendingPriorWrites = sharedSessionWriteChains.get(this._coordKey) || Promise.resolve();
        const task = (async () => {
            try {
                await pendingPriorWrites;
            } catch (_) {}

            await this._loadFromDiskInternal();
            this._loaded = true;
            this._reconcileRuntimeContext(currentBackend, currentConfig);
        })();

        this._loadPromise = task.finally(() => {
            unpin(this._coordKey);
            if (!this._loaded) {
                this._loadPromise = null;
            }
        });
        return this._loadPromise;
    }

    async _readRecoverableHistory(path, maxTotalBytes, maxRetainedLines) {
        const options = {maxLineBytes: this._maxLineBytes, maxTotalBytes, maxRetainedLines};
        const initial = await this._readJsonlFileBoundedInternal(path, options);
        const exceededFileBudget = initial.truncatedFile || initial.droppedLines;
        // Previous releases could write a record larger than the default reader's line budget.
        const legacyLine = this._maxLineBytes === MAX_SESSION_LINE_BYTES &&
            initial.corruptLines.some(line => line.reason === 'line_too_large');
        if (!exceededFileBudget && !legacyLine) {
            return {...initial, usedRecoveryRead: false, incomplete: false};
        }

        // Preserve the original in place and make complete records available for export/dedup.
        // Recovery has its own hard ceiling so malformed files cannot force unlimited allocation.
        const recovered = await this._readJsonlFileBoundedInternal(path, {
            maxLineBytes: Math.max(this._maxLineBytes, MAX_SINGLE_JSONL_RECORD_BYTES * 2),
            maxTotalBytes: Math.max(maxTotalBytes, RECOVERY_BYTES),
            maxRetainedLines: Math.max(maxRetainedLines, RECOVERY_LINES),
        });
        const incomplete = recovered.truncatedFile || recovered.droppedLines ||
            recovered.corruptLines.some(line => line.reason === 'line_too_large');
        if (!exceededFileBudget && !incomplete && recovered.rawParsed.length === initial.rawParsed.length) {
            return {...initial, usedRecoveryRead: false, incomplete: false};
        }
        this._recoveryIncomplete ||= incomplete;
        return {...recovered, usedRecoveryRead: true, incomplete};
    }

    async _loadFromDiskInternal() {
        const metaExists = await this._io.exists(this.metaPath);
        const jsonlExists = await this._io.exists(this.jsonlPath);
        const archiveExists = await this._io.exists(this.archivePath);

        if (metaExists || jsonlExists || archiveExists) {
            if (metaExists) {
                try {
                    const metaRaw = await this._io.readText(this.metaPath);
                    if (metaRaw && metaRaw.trim()) {
                        const parsed = JSON.parse(metaRaw);
                        if (parsed && typeof parsed === 'object') {
                            this.meta = {...this.meta, ...parsed};
                        }
                    }
                } catch (err) {
                    // Metadata corrupt or truncated during crash: isolate warning and recover from JSONL!
                    console.warn(`[Quick Chat] Metadata recovery on session ${this.sessionId}: ${err.message}`);
                }
            }

            let hotMessages = [];
            let hotMaxRevision = 0;
            const allCorruptLines = [];

            let hotDiskBytes = 0;
            let hotUsedRecoveryRead = false;
            let hotHadDuplicates = false;
            if (jsonlExists) {
                const hotRead = await this._readRecoverableHistory(this.jsonlPath, this._maxHotFileBytes, this._maxRetainedLines);
                hotDiskBytes = hotRead.bytesRead || 0;
                hotUsedRecoveryRead = Boolean(hotRead.usedRecoveryRead);
                if (hotRead.corruptLines.length > 0) {
                    allCorruptLines.push(...hotRead.corruptLines.map(c => ({...c, source: 'messages.jsonl'})));
                    if (this._initialCorruptSnapshot === null) {
                        this._initialCorruptSnapshot = hotRead.linesRawSnapshot;
                    }
                }
                if (!hotRead.endsWithNewline) {
                    this._needsLeadingNewlineOnAppend = true;
                }
                const dedupHot = deduplicateMessagesPreservingOrder(hotRead.rawParsed, {
                    backend: this.meta.backend || '',
                    modelId: '',
                });
                hotHadDuplicates = dedupHot.messages.length < hotRead.rawParsed.length;
                hotMessages = dedupHot.messages;
                hotMaxRevision = dedupHot.maxRevision;
            }

            let archiveMessages = [];
            let archiveMaxRevision = 0;
            let legacyRewoundFromArchive = [];
            let archiveHadDuplicatesOrRewound = false;
            let archUsedRecoveryRead = false;

            if (archiveExists) {
                const archRead = await this._readRecoverableHistory(this.archivePath, this._maxArchiveFileBytes, this._maxArchiveMessages);
                this._archiveDiskBytes = archRead.bytesRead;
                this._archiveDiskNewline = archRead.endsWithNewline;
                archUsedRecoveryRead = Boolean(archRead.usedRecoveryRead);
                if (archRead.corruptLines.length > 0) {
                    allCorruptLines.push(...archRead.corruptLines.map(c => ({...c, source: 'archive.jsonl'})));
                }
                const activeRawArchive = [];
                for (const rawObj of archRead.rawParsed) {
                    if (isRewoundRecord(rawObj)) {
                        legacyRewoundFromArchive.push(rawObj);
                        archiveHadDuplicatesOrRewound = true;
                    } else {
                        activeRawArchive.push(rawObj);
                    }
                }
                const dedupArch = deduplicateMessagesPreservingOrder(activeRawArchive, {
                    backend: this.meta.backend || '',
                    modelId: '',
                });
                if (dedupArch.messages.length < activeRawArchive.length) {
                    archiveHadDuplicatesOrRewound = true;
                }
                archiveMessages = dedupArch.messages.map(m => ({
                    ...m,
                    archiveKind: 'compacted',
                }));
                archiveMaxRevision = dedupArch.maxRevision;
            }

            // Evaluate recovery necessity only AFTER deduplicating duplicates / rewound entries,
            // and never prematurely lock hot records based on speculative archive overhead.
            const dedupHotBytes = hotMessages.reduce((sum, record) => sum + jsonlRecordBytes(record), 0);
            const dedupArchBytes = archiveMessages.reduce((sum, record) => sum + jsonlRecordBytes(record), 0);
            const hasOversizedLine =
                hotMessages.some(record => jsonlRecordBytes(record) > this._maxLineBytes + 1) ||
                archiveMessages.some(record => jsonlRecordBytes(record) > this._maxLineBytes + 1);
            const hotStillOverBudget = hotUsedRecoveryRead &&
                (dedupHotBytes > this._maxHotFileBytes || hotMessages.length > this._maxRetainedLines);
            const archStillOverBudget = archUsedRecoveryRead &&
                (dedupArchBytes > this._maxArchiveFileBytes || archiveMessages.length > this._maxArchiveMessages);
            this._recoveryRequired = Boolean(
                this._recoveryIncomplete ||
                hasOversizedLine ||
                hotStillOverBudget ||
                archStillOverBudget
            );
            if (this._recoveryRequired && hotUsedRecoveryRead) {
                this.truncatedHotFileOnLoad = true;
            }

            // R8: Idempotent crash-window recovery (`archive append` + `hot replace`) or dedup cleanup!
            let needsCrashHealWrite = archiveHadDuplicatesOrRewound ||
                (hotUsedRecoveryRead && !this._recoveryRequired && hotHadDuplicates) ||
                (archUsedRecoveryRead && !this._recoveryRequired);
            if (archiveMessages.length > 0 && hotMessages.length > 0) {
                const archiveIdSet = new Set(archiveMessages.map(m => m.id));
                const archiveRevSet = new Set(
                    archiveMessages.map(m => Number(m.revision || 0)).filter(r => r > 0)
                );
                const hasOverlap = hotMessages.some(
                    m => archiveIdSet.has(m.id) || (m.revision > 0 && archiveRevSet.has(m.revision))
                );

                if (!this._recoveryRequired && hasOverlap) {
                    needsCrashHealWrite = true;
                    let archiveBoundary = hotMessages.findLastIndex(record =>
                        archiveIdSet.has(record.id) || (record.revision > 0 && archiveRevSet.has(record.revision))) + 1;
                    if (archiveBoundary === hotMessages.length) {
                        // At least the latest turn stays hot if the two files wholly overlap.
                        archiveBoundary -= groupMessagesIntoCompleteTurns(hotMessages).at(-1).length;
                    }
                    const hotCandidates = hotMessages.slice(archiveBoundary);
                    const archiveBeforeBoundary = hotMessages.slice(0, archiveBoundary);
                    const oldHotIds = new Set(hotMessages.map(record => record.id));
                    const oldHotRevisions = new Set(hotMessages.map(record => record.revision));
                    const priorArchive = deduplicateMessagesPreservingOrder([
                        ...archiveMessages.filter(record => !oldHotIds.has(record.id) && !oldHotRevisions.has(record.revision)),
                        ...archiveBeforeBoundary,
                    ], {backend: this.meta.backend || '', modelId: ''}).messages
                        .map(record => ({...record, archiveKind: 'compacted'}));
                    const plan = planCombinedTurnRetention(priorArchive, hotCandidates, {
                        maxHotMessages: this._maxHotMessages,
                        maxHotBytes: this._maxHotFileBytes,
                        maxArchiveMessages: this._maxArchiveMessages,
                        maxArchiveBytes: this._maxArchiveFileBytes,
                        maxRetainedLines: this._maxRetainedLines,
                        keepArchive: this._keepArchive,
                        maxLineBytes: this._maxLineBytes,
                    });
                    if (!plan.ok) {
                        this._recoveryRequired = true;
                        needsCrashHealWrite = false;
                    } else {
                        archiveMessages = plan.retainedArchive.map(record => ({...record, archiveKind: 'compacted'}));
                        hotMessages = plan.retainedHot;
                    }
                }
            }

            if (!this._recoveryRequired && needsCrashHealWrite) {
                const plan = planCombinedTurnRetention(archiveMessages, hotMessages, {
                    maxHotMessages: this._maxHotMessages,
                    maxHotBytes: this._maxHotFileBytes,
                    maxArchiveMessages: this._maxArchiveMessages,
                    maxArchiveBytes: this._maxArchiveFileBytes,
                    maxRetainedLines: this._maxRetainedLines,
                    keepArchive: this._keepArchive,
                    maxLineBytes: this._maxLineBytes,
                });
                if (!plan.ok) {
                    this._recoveryRequired = true;
                    needsCrashHealWrite = false;
                } else {
                    archiveMessages = plan.retainedArchive.map(record => ({...record, archiveKind: 'compacted'}));
                    hotMessages = plan.retainedHot;
                }
            }

            this._archiveIndex = archiveMessages.map((m, idx) => buildArchiveIndexDescriptor(m, idx)).filter(Boolean);
            this._archiveIndexVersion = ++nextSnapshotVersion;
            this.messages = hotMessages;
            if (!needsCrashHealWrite || this._recoveryRequired) this._hotBytes = Math.max(this._hotBytes, hotDiskBytes);
            this._revision = Math.max(
                Number(this.meta.committedRevision || 0),
                hotMaxRevision,
                archiveMaxRevision,
                this._archiveIndex.length + this._messages.length
            );
            this._durableRevision = this._revision;
            this.meta.committedRevision = this._revision;
            this.meta.archivedMessageCount = this._archiveIndex.length;

            if (allCorruptLines.length > 0) {
                this.corruptLineCount += allCorruptLines.length;
                const corruptSnap = allCorruptLines.map(cloneDeepJson);
                this._enqueueWrite('isolate_corrupt_lines', async () => {
                    await this._writeBoundedCorruptIsolation(corruptSnap, 'load');
                }, {isAuxWrite: true});
            }

            if (needsCrashHealWrite && !this._recoveryRequired) {
                const healArchiveSnap = archiveMessages.map(cloneDeepJson);
                const healHotSnap = this._messages.map(cloneDeepJson);
                const healRewoundSnap = legacyRewoundFromArchive.map(m => ({
                    ...cloneDeepJson(m),
                    archiveKind: 'rewound_branch',
                }));
                const healMetaSnap = this._snapshotMenuMeta();
                const hadCorrupt = this.corruptLineCount > 0;
                const origCorruptSnap = this._initialCorruptSnapshot;
                this._needsLeadingNewlineOnAppend = false;

                this._enqueueWrite('heal_archive_hot_crash_window', async () => {
                    if (hadCorrupt) {
                        await this._ensureBoundedCorruptBackup(origCorruptSnap);
                    }
                    if (healRewoundSnap.length > 0) {
                        await this._appendBoundedRewoundRecords(healRewoundSnap);
                    }
                    const cappedArch = serializeBoundedArchive(healArchiveSnap, this._maxArchiveMessages, this._maxArchiveFileBytes);
                    await this._replaceArchiveFile(cappedArch.body, cappedArch.usedBytes);
                    const hotBody = healHotSnap.map(m => JSON.stringify(m)).join('\n')
                        + (healHotSnap.length ? '\n' : '');
                    await this._replaceHotFile(hotBody);
                    await this._io.replaceFile(this.metaPath, JSON.stringify(healMetaSnap, null, 2));
                }, {revision: this._revision, isFullSnapshot: true});
            }

            this._syncOrPublishAfterDiskLoad();
            return;
        }

        // Migrate legacy `<sessionId>.qc.json` safely if present
        if (await this._io.exists(this.legacyPath)) {
            const raw = await this._io.readText(this.legacyPath);
            if (raw && raw.trim()) {
                let parsed = null;
                try {
                    parsed = JSON.parse(raw);
                } catch (err) {
                    this.corruptLineCount++;
                    console.warn(`[Quick Chat] Legacy session JSON corrupt (${this.sessionId}), keeping original file untouched: ${err.message}`);
                    return;
                }
                if (parsed && typeof parsed === 'object') {
                    const {messages, maxRevision} = deduplicateMessagesPreservingOrder(
                        Array.isArray(parsed.messages) ? parsed.messages : [],
                        {backend: parsed.backend || ''}
                    );
                    const hotSplit = boundedTurnSuffix(messages, this._maxHotMessages, this._maxHotFileBytes,
                        jsonlRecordBytes, true, this._maxRetainedLines).start;
                    const evictedWithKind = messages.slice(0, hotSplit).map(m => ({
                        ...m,
                        archiveKind: 'compacted',
                        archivedAt: new Date().toISOString(),
                    }));
                    const archive = serializeBoundedArchive(evictedWithKind, this._maxArchiveMessages, this._maxArchiveFileBytes);
                    this._recoveryRequired = (hotSplit > 0 && !this._keepArchive) ||
                        archive.records.length < evictedWithKind.length ||
                        messages.some(record => jsonlRecordBytes(record) + ARCHIVE_LINE_OVERHEAD > this._maxLineBytes + 1);
                    this._archiveIndex = this._recoveryRequired ? []
                        : archive.records.map((record, index) => buildArchiveIndexDescriptor(record, index));
                    this._archiveIndexVersion = ++nextSnapshotVersion;
                    this.messages = this._recoveryRequired ? messages : messages.slice(hotSplit);
                    this._revision = Math.max(maxRevision, messages.length);
                    this.meta = {
                        ...this.meta,
                        schemaVersion: 2,
                        backend: parsed.backend || '',
                        modelSignature: parsed.modelSignature || '',
                        contextSignature: parsed.contextSignature || '',
                        remoteSessionId: parsed.remoteSessionId || '',
                        remoteSyncedRevision: 0,
                        committedRevision: this._revision,
                        archivedMessageCount: this._archiveIndex.length,
                        updatedAt: parsed.updatedAt || Date.now(),
                    };
                    this._publishToCoordinator({forceOverwrite: true});
                    if (this._recoveryRequired) return;
                    const snapshotMessages = this.messages.slice();
                    const snapshotMeta = this._snapshotMenuMeta();
                    this._enqueueWrite('migrate_legacy_json', async () => {
                        if (archive.records.length) await this._replaceArchiveFile(archive.body, archive.usedBytes);
                        const body = snapshotMessages.map(m => JSON.stringify(m)).join('\n') + (snapshotMessages.length ? '\n' : '');
                        await this._replaceHotFile(body);
                        await this._io.replaceFile(this.metaPath, JSON.stringify(snapshotMeta, null, 2));
                        await this._io.unlink?.(this.legacyPath);
                    }, {revision: this._revision, isFullSnapshot: true});
                }
            }
            return;
        }

        this._syncOrPublishAfterDiskLoad();
    }

    _syncOrPublishAfterDiskLoad() {
        const coord = sharedSessionCoordinatorState.get(this._coordKey);
        const hasPendingOrFailed = Boolean(
            sharedSessionWriteChains.has(this._coordKey) ||
            (coord?.failedWritesMap?.size > 0) ||
            coord?.lastWriteError
        );
        if (coord && (coord.revision > this._revision ||
            (hasPendingOrFailed && (coord.failedWritesVersion || 0) > this._failedWritesVersion))) {
            this._syncFromCoordinator();
        } else {
            this._publishToCoordinator({forceOverwrite: true});
        }
    }

    _reconcileRuntimeContext(currentBackend, currentConfig) {
        // Never pass a legacy Pi session ID to ZCode or Codex
        if (isLegacyPiSessionMeta(this.meta)) {
            this.meta.remoteSessionId = '';
            this.meta.remoteSyncedRevision = 0;
        }

        if (!currentBackend || currentBackend === 'unconfigured') {
            return;
        }

        const nextSig = this._computeSignature(currentBackend, currentConfig);
        const prevSig = this.meta.contextSignature || this.meta.modelSignature || '';

        // R3: Invalidate remoteSessionId if backend/model/endpoint/workspace/mode changed,
        // if local conversation advanced past remoteSyncedRevision, if remoteSyncedRevision was never
        // confirmed (<= 0 while _revision > 0), or if there are unsaved disk write errors!
        const hasUnsyncedTurns = Boolean(
            this.meta.remoteSessionId &&
            (
                (this._revision > 0 && Number(this.meta.remoteSyncedRevision || 0) !== this._revision) ||
                this.hasUnsavedChanges
            )
        );
        const backendChanged = Boolean(this.meta.backend && this.meta.backend !== currentBackend);
        const signatureChanged = Boolean(prevSig && nextSig && prevSig !== nextSig);

        if (backendChanged || signatureChanged || hasUnsyncedTurns) {
            this.meta.remoteSessionId = '';
            this.meta.remoteSyncedRevision = 0;
        }

        this.meta.backend = currentBackend;
        this.meta.contextSignature = nextSig;
        this.meta.modelSignature = nextSig;
    }

    get remoteSessionId() {
        this._syncFromCoordinator();
        return this.meta.remoteSessionId || '';
    }

    /**
     * R3: Verifies whether `remoteSessionId` is safe to pass to `--resume` / `codex exec resume`
     * for a new turn. If any prior local turn was not confirmed by the backend (`remoteSyncedRevision !== _revision`)
     * or disk writes failed, invalidates `remoteSessionId` so the adapter falls back to local context.
     */
    resolveRemoteSessionForTurn(backend, config = {}) {
        this._syncFromCoordinator();
        this._reconcileRuntimeContext(backend, config);
        if (!this.meta.remoteSessionId) {
            return '';
        }
        return this.meta.remoteSessionId;
    }

    clearRemoteSessionId(reason = '') {
        if (this._released) {
            return Promise.reject(new Error('会话存储实例已释放'));
        }
        this._syncFromCoordinator();
        if (!this.meta.remoteSessionId && !this.meta.remoteSyncedRevision) {
            return Promise.resolve({ok: true});
        }
        this.meta.remoteSessionId = '';
        this.meta.remoteSyncedRevision = 0;
        this.meta.updatedAt = Date.now();
        if (reason) {
            this.meta.lastRemoteResetReason = String(reason).slice(0, 240);
        }
        this._publishToCoordinator();
        const metaSnapshot = this._snapshotMenuMeta({committedRevision: this._revision});
        return this._enqueueWrite('clear_remote_session', async () => {
            await this._io.replaceFile(this.metaPath, JSON.stringify(metaSnapshot, null, 2));
        }, {revision: this._revision, isMetaOnly: true});
    }

    setRemoteSessionId(remoteId, backend, config, {markSynced = true} = {}) {
        if (this._released) {
            return Promise.reject(new Error('会话存储实例已释放'));
        }
        this._syncFromCoordinator();
        const clean = String(remoteId || '').trim();
        const sig = this._computeSignature(backend, config);
        const targetSyncedRev = !clean
            ? 0
            : (markSynced ? this._revision : Number(this.meta.remoteSyncedRevision || 0));
        if (
            this.meta.remoteSessionId === clean &&
            this.meta.backend === backend &&
            this.meta.contextSignature === sig &&
            this.meta.remoteSyncedRevision === targetSyncedRev
        ) {
            return Promise.resolve({ok: true});
        }
        this.meta.remoteSessionId = clean;
        this.meta.backend = backend || this.meta.backend;
        this.meta.contextSignature = sig;
        this.meta.modelSignature = sig;
        this.meta.remoteSyncedRevision = targetSyncedRev;
        this.meta.updatedAt = Date.now();
        this._publishToCoordinator();

        const metaSnapshot = this._snapshotMenuMeta({committedRevision: this._revision});
        return this._enqueueWrite('set_remote_session', async () => {
            await this._io.replaceFile(this.metaPath, JSON.stringify(metaSnapshot, null, 2));
        }, {revision: this._revision, isMetaOnly: true});
    }

    /**
     * R3: Advances `remoteSyncedRevision` ONLY after a backend turn has completed cleanly
     * and both user + assistant messages for that turn have been appended.
     */
    confirmRemoteTurnSynced(remoteId = '', backend = '', config = {}) {
        this._syncFromCoordinator();
        if (this.hasUnsavedChanges) {
            return this.clearRemoteSessionId('write_error_unsynced');
        }
        const clean = String(remoteId || this.meta.remoteSessionId || '').trim();
        if (!clean) {
            return Promise.resolve({ok: false});
        }
        return this.setRemoteSessionId(clean, backend || this.meta.backend, config, {markSynced: true});
    }

    async _appendBoundedRewoundRecords(rewoundRecords = []) {
        if (!Array.isArray(rewoundRecords) || rewoundRecords.length === 0) return;
        let existing = [];
        try {
            if (await this._io.exists(this.rewoundPath)) {
                const readRes = await this._readJsonlFileBoundedInternal(this.rewoundPath, {
                    maxLineBytes: this._maxLineBytes,
                    maxTotalBytes: this._maxRewoundFileBytes,
                    maxRetainedLines: this._maxRewoundMessages,
                });
                existing = readRes.rawParsed;
            }
        } catch (_) {}

        const combined = [...existing, ...rewoundRecords].map(m => ({
            ...m,
            archiveKind: 'rewound_branch',
        }));
        const capped = capJsonlRecordsToBudget(combined, {
            maxMessages: this._maxRewoundMessages,
            maxBytes: this._maxRewoundFileBytes,
        });
        await this._io.replaceFile(this.rewoundPath, capped.body);
    }

    async _savePendingArchiveRecords(records, options) {
        const disk = sharedSessionCoordinatorState.get(this._coordKey).archiveDisk;
        const hasEarlierFailures = disk.pending.size > 0;
        for (const record of records) disk.pending.set(record.id, record);
        if (!disk.pending.size) return;
        await this._appendOrRewriteBoundedArchiveRecords([...disk.pending.values()], {
            ...options,
            forceRewrite: options.forceRewrite || hasEarlierFailures,
        });
        disk.pending.clear();
    }

    async _appendOrRewriteBoundedArchiveRecords(evictedRecords, {forceRewrite, archiveCount}) {
        const disk = sharedSessionCoordinatorState.get(this._coordKey).archiveDisk;
        const fileExists = await this._io.exists(this.archivePath);
        const statBytes = this._io.statBytes ?? this._io.sizeBytes;
        const diskBytes = fileExists
            ? (disk.bytes ?? (typeof statBytes === 'function' ? await statBytes.call(this._io, this.archivePath) : undefined))
            : 0;
        const lineBytes = evictedRecords.reduce((sum, record) => sum + jsonlRecordBytes(record), 0);
        if (!forceRewrite && archiveCount <= this._maxArchiveMessages && Number.isFinite(diskBytes) &&
            disk.newline !== false && diskBytes + lineBytes <= this._maxArchiveFileBytes) {
            // An append rejection may leave complete lines on disk; the retry always deduplicates.
            disk.bytes = undefined;
            await this._io.appendLine(this.archivePath, evictedRecords.map(m => JSON.stringify(m)).join('\n') + '\n');
            disk.bytes = diskBytes + lineBytes;
            disk.newline = true;
            return;
        }

        let existing = [];
        if (fileExists) {
            const read = await this._readJsonlFileBoundedInternal(this.archivePath, {
                maxLineBytes: this._maxLineBytes,
                maxTotalBytes: this._maxArchiveFileBytes,
                maxRetainedLines: this._maxArchiveMessages,
            });
            if (read.truncatedFile) throw new Error('归档超出读取上限，请先导出恢复历史');
            existing = read.rawParsed.filter(m => !isRewoundRecord(m));
        }
        const {messages} = deduplicateMessagesPreservingOrder([...existing, ...evictedRecords], {
            backend: this.meta.backend || '',
            modelId: '',
        });
        const archive = serializeBoundedArchive(messages, this._maxArchiveMessages, this._maxArchiveFileBytes);
        await this._replaceArchiveFile(archive.body, archive.usedBytes);
    }

    async _replaceHotFile(body) {
        if (UTF8_ENCODER.encode(body).byteLength > this._maxHotFileBytes) {
            throw new Error('会话历史超出写入上限，原始历史已保留');
        }
        await this._io.replaceFile(this.jsonlPath, body);
    }

    async _replaceArchiveFile(body, bytes) {
        const disk = sharedSessionCoordinatorState.get(this._coordKey)?.archiveDisk;
        if (disk) disk.bytes = undefined;
        await this._io.replaceFile(this.archivePath, body);
        if (disk) Object.assign(disk, {bytes, newline: true});
    }

    /**
     * Appends a message using strictly immutable snapshots captured at call time.
     * Even if message #201 triggers whole-turn compaction while #202 and #203 are appended
     * immediately afterwards, #201's compaction writes ONLY its frozen `<=201` snapshot,
     * and #202/#203 append ONLY their own lines — zero duplicates, zero dropped records!
     */
    appendMessage(message, backend = '', config = {}) {
        if (this._released) {
            return Promise.reject(new Error('会话存储实例已释放'));
        }
        this._syncFromCoordinator();
        const rev = this._revision + 1;
        if (this._recoveryRequired) return this._rejectRecoveryWrite('append_message');
        let lastUserId = '';
        for (let i = this.messages.length - 1; i >= 0; i--) {
            if (this.messages[i]?.role === 'user' && this.messages[i]?.id) {
                lastUserId = this.messages[i].id;
                break;
            }
        }
        if (!lastUserId) {
            for (let i = this._archiveIndex.length - 1; i >= 0; i--) {
                if (this._archiveIndex[i]?.role === 'user' && this._archiveIndex[i]?.id) {
                    lastUserId = this._archiveIndex[i].id;
                    break;
                }
            }
        }

        const effectiveModelId = String(
            message?.modelId ||
            (backend === 'openai' ? (config?.openaiModel || config?.model || '') : (config?.model || ''))
        ).trim();
        const effectiveEndpoint = String(
            message?.endpoint ||
            (backend === 'openai' ? (config?.openaiBaseUrl || '') : '')
        ).trim();

        const record = freezeStoredRecord(normalizeStoredMessage(
            {...message, revision: rev},
            {
                fallbackIndex: this._archiveIndex.length + this.messages.length,
                nextRevision: rev,
                defaultBackend: backend || this.meta.backend || '',
                defaultModelId: effectiveModelId,
                defaultEndpoint: effectiveEndpoint,
                previousUserMessageId: lastUserId,
                maxRecordBytes: Math.min(MAX_SINGLE_JSONL_RECORD_BYTES, this._maxLineBytes),
            }
        ));
        const recordLineSnapshot = JSON.stringify(record);
        const lineBytes = UTF8_ENCODER.encode(recordLineSnapshot).byteLength + 1;
        if (lineBytes > this._maxHotFileBytes ||
            lineBytes > this._maxLineBytes + 1 ||
            (this._keepArchive && lineBytes > this._maxArchiveFileBytes)) {
            return this._rejectPolicyWrite('单条消息超过会话文件上限');
        }
        recordLineBytes.set(record, lineBytes);

        // Preserve pre-mutation hot/meta state in case combined turn retention rejects this append.
        const prevHotMessages = this._messages.slice();
        const prevHotBytes = this._hotBytes;
        const prevMessagesVersion = this._messagesVersion;
        const prevRevision = this._revision;
        const prevNeedsNewline = this._needsLeadingNewlineOnAppend;
        const prevMeta = {...this.meta};

        this._revision = rev;

        // Deduplicate/replace in memory if caller re-persisted an existing message ID
        const existingIdx = this.messages.findIndex(m => m.id === record.id);
        let replacedInPlace = false;
        if (existingIdx >= 0) {
            this._hotBytes -= jsonlRecordBytes(this.messages[existingIdx]);
            this.messages[existingIdx] = record;
            replacedInPlace = true;
        } else {
            this.messages.push(record);
        }
        this._hotBytes += lineBytes;
        if (!replacedInPlace && this._needsLeadingNewlineOnAppend) this._hotBytes++;
        this._messagesVersion = ++nextSnapshotVersion;

        const sig = this._computeSignature(backend || this.meta.backend, config);
        if (backend && backend !== 'unconfigured') {
            this.meta.backend = backend;
            this.meta.contextSignature = sig;
            this.meta.modelSignature = sig;
        }
        // R3: Do NOT advance `this.meta.remoteSyncedRevision` on local append!
        // `remoteSyncedRevision` is only advanced when the backend protocol confirms turn completion.
        this.meta.committedRevision = rev;
        this.meta.updatedAt = record.ts;

        // Capture immutable snapshots synchronously BEFORE yielding to async queue!
        let compactionResult = {compacted: false, retained: null, evicted: []};
        let evictedForArchive = [];
        let forceArchiveRewrite = false;
        let fullSnapshotForInPlaceUpdate = null;

        const overBytes = this._hotBytes > this._maxHotFileBytes;
        if (this.messages.length > this._maxHotMessages || overBytes) {
            const plan = planCombinedTurnRetention(this._archiveIndex, this.messages, {
                maxHotMessages: this._maxHotMessages,
                maxHotBytes: this._maxHotFileBytes,
                maxArchiveMessages: this._maxArchiveMessages,
                maxArchiveBytes: this._maxArchiveFileBytes,
                maxRetainedLines: this._maxRetainedLines,
                keepArchive: this._keepArchive,
                maxLineBytes: this._maxLineBytes,
            });
            if (!plan.ok) {
                this._messages = prevHotMessages;
                this._hotBytes = prevHotBytes;
                this._messagesVersion = prevMessagesVersion;
                this._revision = prevRevision;
                this._needsLeadingNewlineOnAppend = prevNeedsNewline;
                this.meta = prevMeta;
                return this._rejectPolicyWrite(plan.error || '当前对话回合超出存储保留上限，请新建会话后继续');
            }
            if (plan.compacted) {
                const retained = plan.retainedHot;
                const evicted = plan.evictedToArchive;
                compactionResult = {compacted: true, retained, evicted};
                this.messages = retained;

                if (this._keepArchive) {
                    const archivedAt = new Date().toISOString();
                    evictedForArchive = evicted.map(item =>
                        freezeStoredRecord({...item, archiveKind: 'compacted', archivedAt}));
                    const evictedById = new Map();
                    const oldIds = new Set(this._archiveIndex.map(entry => entry.id));
                    for (const item of evictedForArchive) {
                        if (oldIds.has(item.id)) forceArchiveRewrite = true;
                        if (jsonlRecordBytes(item) > this._maxLineBytes + 1) {
                            this._messages = prevHotMessages;
                            this._hotBytes = prevHotBytes;
                            this._messagesVersion = prevMessagesVersion;
                            this._revision = prevRevision;
                            this._needsLeadingNewlineOnAppend = prevNeedsNewline;
                            this.meta = prevMeta;
                            return this._rejectPolicyWrite('归档消息超出单行字节上限，请新建会话后继续');
                        }
                        evictedById.set(item.id, item);
                    }
                    const nextArchiveIndex = [];
                    const seenArchiveIds = new Set();
                    for (const entry of plan.retainedArchive) {
                        if (!entry?.id || seenArchiveIds.has(entry.id)) continue;
                        seenArchiveIds.add(entry.id);
                        const archivedItem = evictedById.get(entry.id);
                        if (archivedItem) {
                            nextArchiveIndex.push(buildArchiveIndexDescriptor(archivedItem, nextArchiveIndex.length));
                        } else if (entry?.lineBytes) {
                            nextArchiveIndex.push({...entry, archiveIndex: nextArchiveIndex.length});
                        }
                    }
                    if (plan.retainedArchive.length < this._archiveIndex.length + evictedForArchive.length) {
                        forceArchiveRewrite = true;
                    }
                    this._archiveIndex = nextArchiveIndex;
                    this._archiveIndexVersion = ++nextSnapshotVersion;
                }
            }
        }
        if (!compactionResult.compacted && (replacedInPlace || overBytes)) {
            fullSnapshotForInPlaceUpdate = this.messages.slice();
            this._hotBytes = fullSnapshotForInPlaceUpdate.reduce((sum, entry) => sum + jsonlRecordBytes(entry), 0);
        }

        this.meta.archivedMessageCount = this._archiveIndex.length;
        const metaSnapshot = this._snapshotMenuMeta();
        const hadPriorCorruptLines = this.corruptLineCount > 0;
        const corruptOriginalSnapshot = this._initialCorruptSnapshot;
        const prependLeadingNewline = this._needsLeadingNewlineOnAppend;
        if (prependLeadingNewline) {
            this._needsLeadingNewlineOnAppend = false;
        }
        const isFullSnapshotWrite = Boolean(compactionResult.compacted || fullSnapshotForInPlaceUpdate);
        if (isFullSnapshotWrite) {
            this._needsLeadingNewlineOnAppend = false;
        }
        const hotSnapshotForRetry = this.messages.slice();

        this._publishToCoordinator();

        const archiveCount = this._archiveIndex.length;
        let archiveAttempted = false;
        let archiveWritten = false;
        let jsonlWritten = false;
        let hotAppendAttempted = false;

        return this._enqueueWrite('append_message', async () => {
            if (isFullSnapshotWrite) {
                // Never overwrite the sole copy if corrupt lines were seen earlier without backing up first!
                if (hadPriorCorruptLines) {
                    await this._ensureBoundedCorruptBackup(corruptOriginalSnapshot);
                }
                if (!archiveWritten && this._keepArchive) {
                    const forceRewrite = forceArchiveRewrite || archiveAttempted;
                    archiveAttempted = true;
                    await this._savePendingArchiveRecords(evictedForArchive, {forceRewrite, archiveCount});
                    archiveWritten = true;
                }
                if (!jsonlWritten) {
                    const targetList = compactionResult.compacted
                        ? compactionResult.retained
                        : fullSnapshotForInPlaceUpdate;
                    const jsonlBody = targetList.map(m => JSON.stringify(m)).join('\n') + (targetList.length ? '\n' : '');
                    // Commit order: archive FIRST, messages.jsonl SECOND, meta.json LAST!
                    await this._replaceHotFile(jsonlBody);
                    jsonlWritten = true;
                }
            } else if (!jsonlWritten) {
                if (!hotAppendAttempted) {
                    hotAppendAttempted = true;
                    // If power loss left a truncated tail line without `\n`, start on a clean newline first.
                    const lineToWrite = prependLeadingNewline ? `\n${recordLineSnapshot}` : recordLineSnapshot;
                    await this._io.appendLine(this.jsonlPath, lineToWrite);
                } else {
                    // Retrying after a rejected append treats disk state as unknown and replaces atomically.
                    const retryHotBody = hotSnapshotForRetry.map(m => JSON.stringify(m)).join('\n') +
                        (hotSnapshotForRetry.length ? '\n' : '');
                    await this._replaceHotFile(retryHotBody);
                }
                jsonlWritten = true;
            }
            await this._io.replaceFile(this.metaPath, JSON.stringify(metaSnapshot, null, 2));
        }, {
            revision: rev,
            messageId: record.id,
            isFullSnapshot: isFullSnapshotWrite,
        });
    }

    /**
     * Rewinds session history cleanly to the point right BEFORE `targetMessageId`'s user turn
     * (used by in-place Regenerate `↻` and Edit Question `✎`).
     *
     * Architectural Invariant (Stage F3, R3 & R8):
     * 1. Because external CLI `resume` (`--resume` / `codex exec resume`) cannot roll back remote session turns,
     *    rewinding history ALWAYS invalidates `remoteSessionId` (`remoteSessionReset: true`) so the next turn
     *    starts a fresh CLI session and reconstructs exact local context via `buildCrossBackendPromptWithContext`.
     * 2. Transactional durability (R3): captures pre-rewind snapshot; if the disk write fails after retries,
     *    rolls back in-memory `messages`, `archiveIndex`, `meta`, and `_revision` so memory, disk, and UI never diverge!
     * 3. Branch separation (R8): rewound/replaced messages are written to `rewound.jsonl` (`archiveKind: 'rewound_branch'`),
     *    NEVER mixed into `archive.jsonl` (`compacted`), and NEVER re-injected into model context or default exports!
     */
    rewindFromUserMessage(targetMessageId, {archiveRemoved = true} = {}) {
        if (this._released) {
            return {
                ok: false,
                error: '会话存储实例已释放',
                removedMessages: [],
                targetUserMessage: null,
                remoteSessionReset: false,
                writePromise: Promise.resolve({ok: false, error: new Error('会话存储实例已释放')}),
            };
        }
        this._syncFromCoordinator();
        if (this._recoveryRequired) return {ok: false, error: '旧版会话历史超出上限，请先导出恢复历史'};
        if (sharedSessionCoordinatorState.get(this._coordKey)?.archiveDisk.pending.size) {
            return {ok: false, error: '归档有未保存的记录，请先重试保存历史'};
        }
        const cleanId = String(targetMessageId || '').trim();
        if (!cleanId) {
            return {
                ok: false,
                error: '缺少需要回退的消息标识',
                removedMessages: [],
                targetUserMessage: null,
                remoteSessionReset: false,
                writePromise: Promise.resolve({ok: false, error: new Error('缺少需要回退的消息标识')}),
            };
        }

        let splitIdx = this.messages.findIndex(m => m && m.id === cleanId);
        let splitInArchiveIdx = -1;

        if (splitIdx >= 0 && this.messages[splitIdx]?.role !== 'user') {
            const targetMsg = this.messages[splitIdx];
            const replyTo = String(targetMsg?.replyTo || '').trim();
            if (replyTo) {
                const replyUserIdx = this.messages.findIndex(m => m && m.id === replyTo && m.role === 'user');
                if (replyUserIdx >= 0) {
                    splitIdx = replyUserIdx;
                } else {
                    const archReplyIdx = this._archiveIndex.findIndex(a => a && a.id === replyTo && a.role === 'user');
                    if (archReplyIdx >= 0) {
                        splitInArchiveIdx = archReplyIdx;
                        splitIdx = -1;
                    }
                }
            }
            if (splitIdx >= 0 && this.messages[splitIdx]?.role !== 'user') {
                for (let i = splitIdx - 1; i >= 0; i--) {
                    if (this.messages[i]?.role === 'user') {
                        splitIdx = i;
                        break;
                    }
                }
            }
        }

        if (splitIdx < 0 && splitInArchiveIdx < 0) {
            let archIdx = this._archiveIndex.findIndex(a => a && a.id === cleanId);
            if (archIdx >= 0 && this._archiveIndex[archIdx]?.role !== 'user') {
                const replyTo = String(this._archiveIndex[archIdx]?.replyTo || '').trim();
                if (replyTo) {
                    const replyArchIdx = this._archiveIndex.findIndex(a => a && a.id === replyTo && a.role === 'user');
                    if (replyArchIdx >= 0) archIdx = replyArchIdx;
                }
                if (this._archiveIndex[archIdx]?.role !== 'user') {
                    for (let i = archIdx - 1; i >= 0; i--) {
                        if (this._archiveIndex[i]?.role === 'user') {
                            archIdx = i;
                            break;
                        }
                    }
                }
            }
            if (archIdx >= 0 && this._archiveIndex[archIdx]?.role === 'user') {
                splitInArchiveIdx = archIdx;
            }
        }

        if (
            (splitIdx < 0 || this.messages[splitIdx]?.role !== 'user') &&
            (splitInArchiveIdx < 0 || this._archiveIndex[splitInArchiveIdx]?.role !== 'user')
        ) {
            return {
                ok: false,
                error: '未在当前会话中找到对应的提问记录',
                removedMessages: [],
                targetUserMessage: null,
                remoteSessionReset: false,
                writePromise: Promise.resolve({ok: false, error: new Error('未在当前会话中找到对应的提问记录')}),
            };
        }

        // Capture full pre-rewind state for transactional rollback if disk commit fails
        const prevMessagesSnapshot = this.messages.map(cloneDeepJson);
        const prevArchiveIndexSnapshot = this._archiveIndex.map(cloneDeepJson);
        const prevMetaSnapshot = cloneDeepJson(this.meta);
        const prevRevision = this._revision;
        const prevNeedsNewline = this._needsLeadingNewlineOnAppend;

        let targetUserMessage = null;
        let removedMessages = [];
        let retainedSnapshot = [];
        let retainedArchiveIndexSnapshot = this._archiveIndex.map(cloneDeepJson);
        let removedArchiveDescriptors = [];

        if (splitInArchiveIdx >= 0) {
            const archTargetDesc = this._archiveIndex[splitInArchiveIdx];
            targetUserMessage = {
                id: archTargetDesc.id,
                revision: archTargetDesc.revision,
                role: 'user',
                content: archTargetDesc.previewText || '',
                createdAt: archTargetDesc.createdAt || '',
                ts: archTargetDesc.ts || 0,
                backend: archTargetDesc.backend || '',
                modelId: archTargetDesc.modelId || '',
            };
            removedArchiveDescriptors = this._archiveIndex.slice(splitInArchiveIdx).map(cloneDeepJson);
            retainedArchiveIndexSnapshot = this._archiveIndex.slice(0, splitInArchiveIdx).map(cloneDeepJson);
            removedMessages = [
                ...removedArchiveDescriptors.map(d => ({
                    id: d.id,
                    revision: d.revision,
                    role: d.role,
                    content: d.previewText || '',
                    createdAt: d.createdAt || '',
                    ts: d.ts || 0,
                })),
                ...this.messages.map(cloneDeepJson),
            ];
            retainedSnapshot = [];
            this._archiveIndex = retainedArchiveIndexSnapshot.map(cloneDeepJson);
            this._archiveIndexVersion = ++nextSnapshotVersion;
            this.messages = [];
        } else {
            targetUserMessage = cloneDeepJson(this.messages[splitIdx]);
            removedMessages = this.messages.slice(splitIdx).map(cloneDeepJson);
            retainedSnapshot = this.messages.slice(0, splitIdx).map(cloneDeepJson);
        }

        // Preflight retained hot snapshot before mutating state or disk.
        const preflightHotBody = retainedSnapshot.map(m => JSON.stringify(m)).join('\n')
            + (retainedSnapshot.length ? '\n' : '');
        if (UTF8_ENCODER.encode(preflightHotBody).byteLength > this._maxHotFileBytes ||
            retainedSnapshot.some(m => jsonlRecordBytes(m) > this._maxLineBytes + 1)) {
            return {
                ok: false,
                error: '回退后的热历史超出文件上限，请先导出恢复历史',
                removedMessages: [],
                targetUserMessage: null,
                remoteSessionReset: false,
                writePromise: Promise.resolve({ok: false, error: new Error('回退后的热历史超出文件上限，请先导出恢复历史')}),
            };
        }

        if (splitInArchiveIdx >= 0) {
            this._archiveIndex = retainedArchiveIndexSnapshot.map(cloneDeepJson);
            this._archiveIndexVersion = ++nextSnapshotVersion;
            this.messages = [];
        } else {
            this.messages = retainedSnapshot.map(cloneDeepJson);
        }

        const hadRemoteSession = Boolean(this.meta.remoteSessionId);
        const rev = ++this._revision;
        const rewoundAtIso = new Date().toISOString();
        this.meta.remoteSessionId = '';
        this.meta.remoteSyncedRevision = 0;
        this.meta.lastRemoteResetReason = 'history_rewound';
        this.meta.committedRevision = rev;
        this.meta.archivedMessageCount = this._archiveIndex.length;
        this.meta.rewoundBranchCount = Number(this.meta.rewoundBranchCount || 0) + removedMessages.length;
        this.meta.updatedAt = Date.now();
        this._needsLeadingNewlineOnAppend = false;

        this._publishToCoordinator({replacesHistory: true});

        const metaSnapshot = this._snapshotMenuMeta();
        const hadPriorCorruptLines = this.corruptLineCount > 0;
        const corruptOriginalSnapshot = this._initialCorruptSnapshot;
        let rewoundWritten = false;
        let archiveTruncatedWritten = splitInArchiveIdx < 0;
        let jsonlWritten = false;
        const rollbackDisk = {
            archiveModified: false,
            archiveExisted: false,
            prevArchiveRaw: '',
            hotModified: false,
            hotExisted: false,
            prevHotRaw: '',
            diskSnapshotsCaptured: false,
        };

        const rewindBackup = {
            prevMessagesSnapshot: prevMessagesSnapshot.map(cloneDeepJson),
            prevArchiveIndexSnapshot: prevArchiveIndexSnapshot.map(cloneDeepJson),
            removedMessages: removedMessages.map(cloneDeepJson),
            targetUserMessage: cloneDeepJson(targetUserMessage),
            splitInArchiveIdx,
            rewindRevision: rev,
            createdAtMs: Date.now(),
        };
        this._lastRewindBackup = rewindBackup;

        const writePromise = this._enqueueWrite('rewind_from_user_turn', async () => {
            // Preflight all target files and capture originals BEFORE modifying rewound/archive/hot.
            let fullRemovedFromArchive = [];
            let retainedArchiveRecords = [];
            let cappedArch = null;
            if (!rollbackDisk.diskSnapshotsCaptured) {
                rollbackDisk.hotExisted = await this._io.exists(this.jsonlPath);
                if (rollbackDisk.hotExisted) {
                    rollbackDisk.prevHotRaw = String((await this._io.readText(this.jsonlPath)) ?? '');
                }
                rollbackDisk.archiveExisted = await this._io.exists(this.archivePath);
                if (rollbackDisk.archiveExisted) {
                    rollbackDisk.prevArchiveRaw = String((await this._io.readText(this.archivePath)) ?? '');
                }
                rollbackDisk.diskSnapshotsCaptured = true;
            }
            if (!archiveTruncatedWritten && splitInArchiveIdx >= 0 && rollbackDisk.archiveExisted) {
                const archRead = await this._readJsonlFileBoundedInternal(this.archivePath, {
                    maxLineBytes: this._maxLineBytes,
                    maxTotalBytes: this._maxArchiveFileBytes,
                    maxRetainedLines: this._maxArchiveMessages,
                });
                if (archRead.truncatedFile) throw new Error('归档超出读取上限，请先导出恢复历史');
                const dedupArch = deduplicateMessagesPreservingOrder(
                    archRead.rawParsed.filter(m => !isRewoundRecord(m)),
                    {backend: metaSnapshot.backend || '', modelId: ''}
                );
                const exactCut = dedupArch.messages.findIndex(m => m.id === targetUserMessage.id);
                const cutAt = exactCut >= 0 ? exactCut : Math.min(splitInArchiveIdx, dedupArch.messages.length);
                retainedArchiveRecords = dedupArch.messages.slice(0, cutAt).map(m => ({
                    ...m,
                    archiveKind: 'compacted',
                }));
                fullRemovedFromArchive = dedupArch.messages.slice(cutAt);
                rewindBackup.removedArchiveRecords = fullRemovedFromArchive.map(cloneDeepJson);
                cappedArch = serializeBoundedArchive(retainedArchiveRecords, this._maxArchiveMessages, this._maxArchiveFileBytes);
            }

            if (hadPriorCorruptLines) {
                await this._ensureBoundedCorruptBackup(corruptOriginalSnapshot);
            }

            if (!rewoundWritten && archiveRemoved && this._keepArchive) {
                const rawBranchToRewind = splitInArchiveIdx >= 0
                    ? [...fullRemovedFromArchive, ...prevMessagesSnapshot]
                    : removedMessages;
                if (rawBranchToRewind.length > 0) {
                    const taggedRewound = rawBranchToRewind.map(m => ({
                        ...cloneDeepJson(m),
                        archiveKind: 'rewound_branch',
                        rewoundAt: rewoundAtIso,
                        rewindFromMessageId: targetUserMessage.id,
                        rewindRevision: rev,
                    }));
                    await this._appendBoundedRewoundRecords(taggedRewound);
                }
                rewoundWritten = true;
            }

            if (!archiveTruncatedWritten && splitInArchiveIdx >= 0 && cappedArch) {
                await this._replaceArchiveFile(cappedArch.body, cappedArch.usedBytes);
                rollbackDisk.archiveModified = true;
                archiveTruncatedWritten = true;
            }

            if (!jsonlWritten) {
                await this._replaceHotFile(preflightHotBody);
                rollbackDisk.hotModified = true;
                jsonlWritten = true;
            }
            await this._io.replaceFile(this.metaPath, JSON.stringify(metaSnapshot, null, 2));
        }, {
            revision: rev,
            isFullSnapshot: true,
            dontRecordFailedWriteOnRollback: true,
            onRollback: () => {
                if (this._lastRewindBackup === rewindBackup) {
                    this._lastRewindBackup = null;
                }
                this.messages = prevMessagesSnapshot.map(cloneDeepJson);
                this._archiveIndex = prevArchiveIndexSnapshot.map(cloneDeepJson);
                this._archiveIndexVersion = ++nextSnapshotVersion;
                this.meta = cloneDeepJson(prevMetaSnapshot);
                this._revision = prevRevision;
                this._needsLeadingNewlineOnAppend = prevNeedsNewline;
                this._publishToCoordinator({forceOverwrite: true, replacesHistory: true});
            },
            onRollbackAsync: async () => {
                if (rollbackDisk.archiveModified) {
                    if (rollbackDisk.archiveExisted) {
                        await this._replaceArchiveFile(rollbackDisk.prevArchiveRaw,
                            UTF8_ENCODER.encode(rollbackDisk.prevArchiveRaw).byteLength);
                    } else {
                        await this._io.unlink?.(this.archivePath);
                    }
                }
                if (rollbackDisk.hotModified) {
                    if (rollbackDisk.hotExisted) {
                        await this._io.replaceFile(this.jsonlPath, rollbackDisk.prevHotRaw);
                    } else {
                        await this._io.unlink?.(this.jsonlPath);
                    }
                }
            },
        });

        return {
            ok: true,
            targetUserMessage,
            removedMessages,
            retainedCount: this._archiveIndex.length + this.messages.length,
            remoteSessionReset: hadRemoteSession,
            canUndo: true,
            writePromise,
        };
    }

    get canUndoLastRewind() {
        return Boolean(
            this._lastRewindBackup &&
            Array.isArray(this._lastRewindBackup.prevMessagesSnapshot) &&
            this._lastRewindBackup.prevMessagesSnapshot.length > 0
        );
    }

    /**
     * Restores the conversation branch discarded by the most recent `rewindFromUserMessage` (R11.3).
     * Never auto-reruns side-effecting operations; simply restores the logical history snapshot to disk & memory.
     */
    undoLastRewind() {
        if (this._released) {
            return {
                ok: false,
                error: '会话存储实例已释放',
                restoredCount: 0,
                writePromise: Promise.resolve({ok: false, error: new Error('会话存储实例已释放')}),
            };
        }
        this._syncFromCoordinator();
        if (this._recoveryRequired) return {ok: false, error: '旧版会话历史超出上限，请先导出恢复历史'};
        if (sharedSessionCoordinatorState.get(this._coordKey)?.archiveDisk.pending.size) {
            return {ok: false, error: '归档有未保存的记录，请先重试保存历史'};
        }
        const backup = this._lastRewindBackup;
        if (!backup || !Array.isArray(backup.prevMessagesSnapshot)) {
            return {
                ok: false,
                error: '暂无可撤销的历史回退记录',
                restoredCount: 0,
                writePromise: Promise.resolve({ok: false, error: new Error('暂无可撤销的历史回退记录')}),
            };
        }

        const prevMessagesOnUndoFail = this.messages.map(cloneDeepJson);
        const prevArchiveIndexOnUndoFail = this._archiveIndex.map(cloneDeepJson);
        const prevMetaOnUndoFail = cloneDeepJson(this.meta);
        const prevRevOnUndoFail = this._revision;

        const restoredMessages = backup.prevMessagesSnapshot.map(cloneDeepJson);
        const restoredArchiveIndex = backup.prevArchiveIndexSnapshot.map(cloneDeepJson);
        const restoredCount = backup.removedMessages?.length || 0;
        const preflightHotBody = restoredMessages.map(m => JSON.stringify(m)).join('\n')
            + (restoredMessages.length ? '\n' : '');
        if (UTF8_ENCODER.encode(preflightHotBody).byteLength > this._maxHotFileBytes ||
            restoredMessages.some(m => jsonlRecordBytes(m) > this._maxLineBytes + 1)) {
            return {
                ok: false,
                error: '恢复后的热历史超出文件上限，无法撤销回退',
                restoredCount: 0,
                writePromise: Promise.resolve({ok: false, error: new Error('恢复后的热历史超出文件上限，无法撤销回退')}),
            };
        }

        this.messages = restoredMessages.map(cloneDeepJson);
        this._archiveIndex = restoredArchiveIndex.map(cloneDeepJson);
        this._archiveIndexVersion = ++nextSnapshotVersion;
        const rev = ++this._revision;
        this.meta.remoteSessionId = '';
        this.meta.remoteSyncedRevision = 0;
        this.meta.lastRemoteResetReason = 'undo_rewind';
        this.meta.committedRevision = rev;
        this.meta.archivedMessageCount = this._archiveIndex.length;
        this.meta.updatedAt = Date.now();
        this._lastRewindBackup = null;
        this._needsLeadingNewlineOnAppend = false;

        this._publishToCoordinator({forceOverwrite: true, replacesHistory: true});
        const metaSnapshot = this._snapshotMenuMeta();
        const rollbackDisk = {
            archiveModified: false,
            archiveExisted: false,
            prevArchiveRaw: '',
            hotModified: false,
            hotExisted: false,
            prevHotRaw: '',
            diskSnapshotsCaptured: false,
        };
        let archiveRestored = false;
        let hotRestored = false;

        const writePromise = this._enqueueWrite('undo_last_rewind', async () => {
            if (!rollbackDisk.diskSnapshotsCaptured) {
                rollbackDisk.hotExisted = await this._io.exists(this.jsonlPath);
                if (rollbackDisk.hotExisted) {
                    rollbackDisk.prevHotRaw = String((await this._io.readText(this.jsonlPath)) ?? '');
                }
                rollbackDisk.archiveExisted = await this._io.exists(this.archivePath);
                if (rollbackDisk.archiveExisted) {
                    rollbackDisk.prevArchiveRaw = String((await this._io.readText(this.archivePath)) ?? '');
                }
                rollbackDisk.diskSnapshotsCaptured = true;
            }
            const needsArchiveRestore = Array.isArray(backup.removedArchiveRecords) &&
                backup.removedArchiveRecords.length > 0 && this._keepArchive;
            let cappedArch = null;
            if (!archiveRestored && needsArchiveRestore) {
                let retainedArch = [];
                if (rollbackDisk.archiveExisted) {
                    const archRead = await this._readJsonlFileBoundedInternal(this.archivePath, {
                        maxLineBytes: this._maxLineBytes,
                        maxTotalBytes: this._maxArchiveFileBytes,
                        maxRetainedLines: this._maxArchiveMessages,
                    });
                    if (archRead.truncatedFile) throw new Error('归档超出读取上限，请先导出恢复历史');
                    retainedArch = archRead.rawParsed.filter(m => !isRewoundRecord(m));
                }
                const restoredArch = deduplicateMessagesPreservingOrder(
                    [
                        ...retainedArch,
                        ...backup.removedArchiveRecords.map(m => ({
                            ...cloneDeepJson(m),
                            archiveKind: 'compacted',
                        })),
                    ],
                    {backend: metaSnapshot.backend || '', modelId: ''}
                ).messages.map(m => ({...m, archiveKind: 'compacted'}));
                cappedArch = serializeBoundedArchive(restoredArch, this._maxArchiveMessages, this._maxArchiveFileBytes);
                if (cappedArch.records.length < restoredArch.length ||
                    restoredArch.some(m => jsonlRecordBytes(m) > this._maxLineBytes + 1)) {
                    throw new Error('恢复后的归档超出文件上限，无法撤销回退');
                }
            }
            if (!archiveRestored && needsArchiveRestore && cappedArch) {
                await this._replaceArchiveFile(cappedArch.body, cappedArch.usedBytes);
                rollbackDisk.archiveModified = true;
                archiveRestored = true;
            }
            if (!hotRestored) {
                await this._replaceHotFile(preflightHotBody);
                rollbackDisk.hotModified = true;
                hotRestored = true;
            }
            await this._io.replaceFile(this.metaPath, JSON.stringify(metaSnapshot, null, 2));
        }, {
            revision: rev,
            isFullSnapshot: true,
            dontRecordFailedWriteOnRollback: true,
            onRollback: () => {
                this._lastRewindBackup = backup;
                this.messages = prevMessagesOnUndoFail;
                this._archiveIndex = prevArchiveIndexOnUndoFail;
                this._archiveIndexVersion = ++nextSnapshotVersion;
                this.meta = prevMetaOnUndoFail;
                this._revision = prevRevOnUndoFail;
                this._publishToCoordinator({forceOverwrite: true, replacesHistory: true});
            },
            onRollbackAsync: async () => {
                if (rollbackDisk.archiveModified) {
                    if (rollbackDisk.archiveExisted) {
                        await this._replaceArchiveFile(rollbackDisk.prevArchiveRaw,
                            UTF8_ENCODER.encode(rollbackDisk.prevArchiveRaw).byteLength);
                    } else {
                        await this._io.unlink?.(this.archivePath);
                    }
                }
                if (rollbackDisk.hotModified) {
                    if (rollbackDisk.hotExisted) {
                        await this._io.replaceFile(this.jsonlPath, rollbackDisk.prevHotRaw);
                    } else {
                        await this._io.unlink?.(this.jsonlPath);
                    }
                }
            },
        });

        return {
            ok: true,
            restoredCount,
            messages: this.messages.map(cloneDeepJson),
            writePromise,
        };
    }

    async _readArchivePageSnapshot(includeRewound) {
        const records = [];
        if (await this._io.exists(this.archivePath)) {
            const {rawParsed} = await this._readRecoverableHistory(this.archivePath, this._maxArchiveFileBytes, this._maxArchiveMessages);
            for (const rec of rawParsed) {
                if (includeRewound || !isRewoundRecord(rec)) records.push(rec);
            }
        }
        if (includeRewound && (await this._io.exists(this.rewoundPath))) {
            try {
                const {rawParsed: rewoundParsed} = await this._readJsonlFileBoundedInternal(this.rewoundPath, {
                    maxLineBytes: this._maxLineBytes,
                    maxTotalBytes: this._maxRewoundFileBytes,
                    maxRetainedLines: this._maxRewoundMessages,
                });
                for (const rec of rewoundParsed) records.push(rec);
            } catch (_) {}
        }
        if (!records.length) return [];
        return deduplicateMessagesPreservingOrder(records, {
            backend: this.meta.backend || '',
            modelId: '',
        }).messages;
    }

    /**
     * Loads a paginated slice of older compacted messages from `archive.jsonl` (Stage R8).
     * Excludes rewound/replaced branches by default (`includeRewound = false`) and deduplicates
     * against hot `this.messages` so archived messages are never duplicated or mixed with rewound history.
     */
    async loadArchivedHistoryPage({
        beforeRevision = 0,
        beforeMessageId = '',
        beforeArchiveOffset = null,
        beforeIndex = null,
        limit = 30,
        includeRewound = false,
    } = {}) {
        let chain;
        while ((chain = sharedSessionWriteChains.get(this._coordKey))) {
            try { await chain; } catch (_) {}
        }
        this._syncFromCoordinator();

        const key = Boolean(includeRewound);
        const snapshots = this._archivePageSnapshots;
        const startArchVer = this._archiveIndexVersion;
        let snapshot = snapshots.get(key);
        if (!snapshot) {
            snapshot = {read: this._readArchivePageSnapshot(key)};
            if (!this._released) snapshots.set(key, snapshot);
        }
        let archive;
        try {
            archive = await snapshot.read;
        } catch (error) {
            if (snapshots.get(key) === snapshot) snapshots.delete(key);
            throw error;
        }

        const hot = this.messages;
        if (
            !this._released &&
            (snapshots !== this._archivePageSnapshots ||
             startArchVer !== this._archiveIndexVersion ||
             sharedSessionWriteChains.has(this._coordKey))
        ) {
            if (snapshots.get(key) === snapshot) snapshots.delete(key);
            return this.loadArchivedHistoryPage({
                beforeRevision, beforeMessageId, beforeArchiveOffset, beforeIndex, limit, includeRewound,
            });
        }
        if (snapshot.messagesVersion !== this._messagesVersion) {
            const hotIds = new Set(hot.map(m => m.id));
            const hotRevisions = new Set(hot.map(m => Number(m.revision || 0)));
            snapshot.active = archive.filter(
                m => !hotIds.has(m.id) && !(m.revision > 0 && hotRevisions.has(m.revision))
            );
            snapshot.messagesVersion = this._messagesVersion;
        }
        const activeArchived = snapshot.active;

        const effectiveOffset = Number.isInteger(beforeArchiveOffset) && beforeArchiveOffset >= 0
            ? beforeArchiveOffset
            : (Number.isInteger(beforeIndex) && beforeIndex >= 0 ? beforeIndex : null);

        let endIdx = activeArchived.length;
        // Retention can shift offsets while the panel is open. The first
        // already displayed ID is a stronger boundary when it is archived.
        const anchor = beforeMessageId ? activeArchived.findIndex(m => m.id === beforeMessageId) : -1;
        if (anchor >= 0) {
            endIdx = anchor;
        } else if (effectiveOffset !== null) {
            endIdx = Math.min(activeArchived.length, effectiveOffset);
        } else if (Number(beforeRevision) > 0) {
            const cutoffRev = Number(beforeRevision);
            const firstAtOrAfter = activeArchived.findIndex(m => Number(m.revision || 0) >= cutoffRev);
            if (firstAtOrAfter >= 0) {
                endIdx = firstAtOrAfter;
            }
        }

        const pageSize = Math.max(1, Number(limit) || 30);
        const startIdx = Math.max(0, endIdx - pageSize);
        const pageMessages = activeArchived.slice(startIdx, endIdx).map(cloneDeepJson);

        return {
            messages: pageMessages,
            hasMoreOlder: startIdx > 0,
            remainingOlderCount: startIdx,
            olderRemainingCount: startIdx,
            pageStartIndex: startIdx,
            pageEndIndex: endIdx,
            nextBeforeArchiveOffset: startIdx,
            nextBeforeRevision: pageMessages[0]?.revision || 0,
            totalArchivedCount: activeArchived.length,
        };
    }

    /**
     * Loads the complete logical conversation (`archive.jsonl` + `messages.jsonl`) deduplicated
     * by `id`/`revision` in chronological order (Stage R8).
     * By default (`includeRewound = false`), rewound/edited history branches are strictly excluded.
     */
    async loadFullLogicalHistory({includeRewound = false} = {}) {
        const coord = this._getOrCreateCoordinator();
        const unpin = pinCoordinatorOp(coord);
        try {
            let chain;
            while ((chain = sharedSessionWriteChains.get(this._coordKey))) {
                try { await chain; } catch (_) {}
            }
            this._syncFromCoordinator();

            let archiveMessages = [];
            let legacyRewoundInArchive = [];
            if (await this._io.exists(this.archivePath)) {
                const archRead = await this._readRecoverableHistory(this.archivePath, this._maxArchiveFileBytes, this._maxArchiveMessages);
                const activeRaw = [];
                for (const item of archRead.rawParsed) {
                    if (isRewoundRecord(item)) {
                        legacyRewoundInArchive.push(item);
                    } else {
                        activeRaw.push(item);
                    }
                }
                const dedupArch = deduplicateMessagesPreservingOrder(activeRaw, {
                    backend: this.meta.backend || '',
                    modelId: '',
                });
                archiveMessages = dedupArch.messages;
            }

            if (this._recoveryIncomplete) {
                throw new Error('恢复历史超出安全读取上限，原始 JSONL 文件仍保留');
            }
            const mergedActive = deduplicateMessagesPreservingOrder(
                [...archiveMessages,
                    ...(sharedSessionCoordinatorState.get(this._coordKey)?.archiveDisk.pending.values() ?? []),
                    ...this.messages],
                {
                    backend: this.meta.backend || '',
                    modelId: '',
                }
            );

            let rewoundMessages = [];
            if (includeRewound) {
                let fromRewoundFile = [];
                if (await this._io.exists(this.rewoundPath)) {
                    const rwRead = await this._readJsonlFileBoundedInternal(this.rewoundPath, {
                        maxLineBytes: this._maxLineBytes,
                        maxTotalBytes: this._maxRewoundFileBytes,
                        maxRetainedLines: this._maxRewoundMessages,
                    });
                    fromRewoundFile = rwRead.rawParsed;
                }
                const dedupRewound = deduplicateMessagesPreservingOrder(
                    [...legacyRewoundInArchive, ...fromRewoundFile],
                    {backend: this.meta.backend || '', modelId: ''}
                );
                rewoundMessages = dedupRewound.messages.map(m => ({
                    ...m,
                    archiveKind: 'rewound_branch',
                }));
            }

            const hotIdSet = new Set(this.messages.map(m => m.id));
            const effectiveArchivedCount = mergedActive.messages.filter(m => !hotIdSet.has(m.id)).length;

            return {
                messages: mergedActive.messages,
                archivedCount: effectiveArchivedCount,
                hotCount: this.messages.length,
                rewoundMessages,
                rewoundBranches: rewoundMessages,
            };
        } finally {
            unpin(this._coordKey);
        }
    }

    /**
     * R3: Idempotently re-persists the full in-memory deduplicated message history and metadata
     * to recover from earlier failed incremental writes without losing or duplicating records.
     */
    retryFailedWrites() {
        if (this._released) {
            return Promise.reject(new Error('会话存储实例已释放'));
        }
        this._syncFromCoordinator();
        if (this._recoveryRequired) return this._rejectRecoveryWrite('retry_failed_writes');
        const {messages, maxRevision} = deduplicateMessagesPreservingOrder(this.messages, {
            backend: this.meta.backend || '',
            modelId: '',
        });
        this.messages = messages;
        this._revision = Math.max(this._revision, maxRevision, this._archiveIndex.length + messages.length);
        this.meta.committedRevision = this._revision;
        this.meta.archivedMessageCount = this._archiveIndex.length;
        this.meta.updatedAt = Date.now();
        this._needsLeadingNewlineOnAppend = false;

        this._publishToCoordinator();

        const snapshotMessages = this.messages.map(cloneDeepJson);
        const snapshotMeta = this._snapshotMenuMeta();
        const targetRev = this._revision;

        return this._enqueueWrite('retry_failed_writes', async () => {
            await this._savePendingArchiveRecords([], {forceRewrite: true, archiveCount: snapshotMeta.archivedMessageCount});
            const jsonlBody = snapshotMessages.map(m => JSON.stringify(m)).join('\n')
                + (snapshotMessages.length ? '\n' : '');
            await this._replaceHotFile(jsonlBody);
            await this._io.replaceFile(this.metaPath, JSON.stringify(snapshotMeta, null, 2));
        }, {
            revision: targetRev,
            isFullSnapshot: true,
        });
    }

    async repairRecoveredHistory() {
        if (this._released) {
            throw new Error('会话存储实例已释放');
        }
        this._syncFromCoordinator();
        if (this._recoveryIncomplete) {
            throw new Error('恢复历史超出安全读取上限，无法无损重打包，原始 JSONL 文件仍保留');
        }
        if (!this._recoveryRequired) {
            return {ok: true, repaired: false};
        }
        const logical = await this.loadFullLogicalHistory({includeRewound: false});
        const usable = logical.messages.filter(r => {
            const b = jsonlRecordBytes(r);
            return b <= this._maxLineBytes + 1 && b <= this._maxHotFileBytes;
        });
        const plan = planCombinedTurnRetention([], usable, {
            maxHotMessages: this._maxHotMessages,
            maxHotBytes: this._maxHotFileBytes,
            maxArchiveMessages: this._maxArchiveMessages,
            maxArchiveBytes: this._maxArchiveFileBytes,
            maxRetainedLines: this._maxRetainedLines,
            keepArchive: this._keepArchive,
            maxLineBytes: this._maxLineBytes,
        });
        if (!plan.ok) {
            throw new Error(plan.error || '当前回合超出文件容量上限，无法自动修复');
        }
        const repairedArch = plan.retainedArchive.map(m => freezeStoredRecord({
            ...m,
            archiveKind: 'compacted',
            archivedAt: m.archivedAt || new Date().toISOString(),
        }));
        const repairedHot = plan.retainedHot.map(freezeStoredRecord);
        const archBody = repairedArch.map(m => JSON.stringify(m)).join('\n') + (repairedArch.length ? '\n' : '');
        const hotBody = repairedHot.map(m => JSON.stringify(m)).join('\n') + (repairedHot.length ? '\n' : '');
        if (UTF8_ENCODER.encode(archBody).byteLength > this._maxArchiveFileBytes ||
            UTF8_ENCODER.encode(hotBody).byteLength > this._maxHotFileBytes) {
            throw new Error('修复后的历史仍超出文件上限');
        }
        const prevHotExists = await this._io.exists(this.jsonlPath);
        const prevArchExists = await this._io.exists(this.archivePath);
        const hotOrig = prevHotExists ? String((await this._io.readText(this.jsonlPath)) ?? '') : '';
        const archOrig = prevArchExists ? String((await this._io.readText(this.archivePath)) ?? '') : '';

        const rev = ++this._revision;
        this.messages = repairedHot;
        this._archiveIndex = repairedArch.map((m, idx) => buildArchiveIndexDescriptor(m, idx)).filter(Boolean);
        this._archiveIndexVersion = ++nextSnapshotVersion;
        this._recoveryRequired = false;
        this.truncatedHotFileOnLoad = false;
        this.meta.committedRevision = rev;
        this.meta.archivedMessageCount = this._archiveIndex.length;
        this.meta.updatedAt = Date.now();
        this._publishToCoordinator({forceOverwrite: true, replacesHistory: true});
        const metaSnap = this._snapshotMenuMeta();

        return this._enqueueWrite('repair_recovered_history', async () => {
            if (hotOrig) {
                await this._ensureBoundedCorruptBackup(hotOrig);
            }
            if (archOrig) {
                const encodedArch = UTF8_ENCODER.encode(archOrig);
                const boundedArch = encodedArch.byteLength > this._maxCorruptBackupBytes
                    ? new TextDecoder('utf-8', {fatal: false}).decode(encodedArch.subarray(0, this._maxCorruptBackupBytes))
                    : archOrig;
                await this._io.replaceFile(`${this.archivePath}.recovery-backup`, boundedArch);
            }
            if (this._keepArchive) {
                await this._replaceArchiveFile(archBody, UTF8_ENCODER.encode(archBody).byteLength);
            }
            await this._replaceHotFile(hotBody);
            await this._io.replaceFile(this.metaPath, JSON.stringify(metaSnap, null, 2));
        }, {revision: rev, isFullSnapshot: true});
    }

    async flush() {
        const coord = this._getOrCreateCoordinator();
        const unpin = pinCoordinatorOp(coord);
        try {
            let chain;
            while ((chain = sharedSessionWriteChains.get(this._coordKey))) {
                try {
                    await chain;
                } catch (_) {}
            }
            this._syncFromCoordinator();
            const isClean = this._failedWrites.size === 0 && !this.lastWriteError;
            return {
                ok: isClean,
                flushed: isClean,
                durableRevision: this._durableRevision,
                committedRevision: this._revision,
                pendingWriteCount: this._pendingWrites.size,
                failedRevisions: this.failedRevisions,
                failedWrites: this.failedWrites,
                hasUnsavedChanges: this.hasUnsavedChanges,
                error: this.lastWriteError ? this.lastWriteError.message : '',
            };
        } finally {
            unpin(this._coordKey);
        }
    }

    _rejectPolicyWrite(reason) {
        return Promise.resolve({
            ok: false,
            policyRejected: true,
            error: new Error(String(reason || '超出策略限制')),
            failedRevisions: this.failedRevisions,
        });
    }

    _rejectRecoveryWrite(_operation) {
        return this._rejectPolicyWrite('旧版会话历史超出文件上限。原始历史已保留，请先导出恢复历史或新建会话');
    }

    _enqueueWrite(operation, taskFn, {
        revision = 0,
        messageId = '',
        isFullSnapshot = false,
        isMetaOnly = false,
        isAuxWrite = false,
        dontRecordFailedWriteOnRollback = false,
        onRollback = null,
        onRollbackAsync = null,
    } = {}) {
        const writeId = ++this._nextWriteSeq;
        const effectiveRev = Number(revision || this._revision || 0);
        const writeKey = effectiveRev > 0 ? `rev:${effectiveRev}` : `op:${writeId}`;
        if (!isAuxWrite) {
            this._pendingWrites.set(writeId, {
                writeId,
                operation,
                revision: effectiveRev,
                messageId: String(messageId || ''),
            });
        }
        const coordForPin = this._getOrCreateCoordinator();
        const unpinWrite = pinCoordinatorOp(coordForPin);

        const prevChain = sharedSessionWriteChains.get(this._coordKey) || Promise.resolve();
        const nextChain = prevChain
            .catch(() => {})
            .then(async () => {
                let lastErr = null;
                const totalAttempts = this._maxWriteRetries + 1;
                for (let attempt = 1; attempt <= totalAttempts; attempt++) {
                    try {
                        await taskFn();
                        this._pendingWrites.delete(writeId);

                        const coord = this._getOrCreateCoordinator();
                        if (isFullSnapshot) {
                            // Full snapshot write durably commits all messages up to effectiveRev
                            for (const [k, item] of coord.failedWritesMap.entries()) {
                                if (!item.revision || item.revision <= effectiveRev) {
                                    coord.failedWritesMap.delete(k);
                                }
                            }
                            if (coord.failedWritesMap.size === 0) {
                                coord.lastWriteError = null;
                                coord.durableRevision = Math.max(Number(coord.durableRevision || 0), effectiveRev);
                            }
                        } else if (!isAuxWrite && !isMetaOnly) {
                            // R3: Incremental write success removes ONLY its own key, NEVER earlier unresolved failures!
                            coord.failedWritesMap.delete(writeKey);
                            if (coord.failedWritesMap.size === 0) {
                                coord.lastWriteError = null;
                                coord.durableRevision = Math.max(Number(coord.durableRevision || 0), effectiveRev);
                            }
                        } else if (!isAuxWrite && isMetaOnly && coord.failedWritesMap.size === 0) {
                            coord.lastWriteError = null;
                        }

                        if (!isAuxWrite) {
                            coord.failedWritesVersion = ++nextSnapshotVersion;
                            this._syncCoordinatorFailuresToSelf(coord);
                        }
                        return {
                            ok: true,
                            durableRevision: this._durableRevision,
                            hasUnsavedChanges: this.hasUnsavedChanges,
                        };
                    } catch (err) {
                        lastErr = err;
                        if (attempt < totalAttempts) {
                            await sleepMs(this._retryDelayMs * attempt);
                        }
                    }
                }

                this._pendingWrites.delete(writeId);
                if (typeof onRollbackAsync === 'function') {
                    try {
                        await onRollbackAsync();
                    } catch (_) {}
                }
                let rolledBack = false;
                if (typeof onRollback === 'function') {
                    try {
                        onRollback();
                        rolledBack = true;
                    } catch (_) {}
                }

                const errMsg = lastErr?.message || String(lastErr || '未知磁盘写入错误');
                const failEntry = {
                    key: writeKey,
                    operation,
                    revision: effectiveRev,
                    messageId: String(messageId || ''),
                    message: errMsg,
                    error: lastErr,
                    timestamp: Date.now(),
                };
                if (!dontRecordFailedWriteOnRollback || !rolledBack) {
                    const coord = this._getOrCreateCoordinator();
                    coord.failedWritesMap.set(failEntry.key, failEntry);
                    coord.lastWriteError = {
                        operation,
                        revision: effectiveRev,
                        messageId: String(messageId || ''),
                        message: errMsg,
                        timestamp: failEntry.timestamp,
                    };
                    coord.failedWritesVersion = ++nextSnapshotVersion;
                    this._syncCoordinatorFailuresToSelf(coord);
                }
                console.warn(`[Quick Chat] 会话保存失败 (${this.sessionId} / ${operation}): ${errMsg}`);
                try {
                    this._onSaveError?.({
                        sessionId: this.sessionId,
                        operation,
                        revision: effectiveRev,
                        messageId: String(messageId || ''),
                        message: `历史未保存：${errMsg}`,
                        error: lastErr,
                    });
                } catch (_) {}
                return {
                    ok: false,
                    error: lastErr,
                    rolledBack,
                    failedRevisions: this.failedRevisions,
                };
            });

        sharedSessionWriteChains.set(this._coordKey, nextChain);
        nextChain.finally(() => {
            if (sharedSessionWriteChains.get(this._coordKey) === nextChain) {
                sharedSessionWriteChains.delete(this._coordKey);
            }
            unpinWrite(this._coordKey);
        });
        return nextChain;
    }
}

/**
 * Builds a clean continuation prompt anchored to the tail of a partial/truncated assistant message (Stage F3).
 */
export function buildContinuationPrompt(partialAssistantText = '') {
    const clean = String(partialAssistantText || '').trim();
    if (!clean) {
        return '请继续完成上一条未完成的回答。';
    }
    const tailSnippet = clean.slice(-140).replace(/\s+/g, ' ');
    return `请紧接上一条未完成的回答末尾继续输出剩余内容（无需重复上文，上一条末尾为：「${tailSnippet}」）。`;
}

function extractReadableMessageBody(msg) {
    if (!msg) return '';
    if (typeof msg.displayText === 'string' && msg.displayText.trim()) {
        return msg.displayText.trim();
    }
    if (typeof msg.text === 'string') {
        return msg.text.trim();
    }
    if (typeof msg.content === 'string') {
        return msg.content.trim();
    }
    if (Array.isArray(msg.content)) {
        return msg.content
            .filter(p => p && p.type === 'text')
            .map(p => String(p.text || ''))
            .join('\n')
            .trim();
    }
    return '';
}

export function formatSessionByteSize(bytes = 0) {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

/**
 * Exports a session's conversation messages as clean Markdown or JSON (Stage F3, F4 & R8).
 * By default (`includeRewound = false`), exports ONLY the current active logical conversation
 * (`archive.jsonl` + `messages.jsonl`) and excludes rewound/edited history branches.
 */
export function exportSessionFormatted(messagesOrOptions = [], meta = {}, options = {}) {
    const isSingleObjectCall =
        messagesOrOptions &&
        typeof messagesOrOptions === 'object' &&
        !Array.isArray(messagesOrOptions);
    const messages = isSingleObjectCall ? (messagesOrOptions.messages || []) : messagesOrOptions;
    const effectiveMeta = isSingleObjectCall ? (messagesOrOptions.meta || {}) : (meta || {});
    const {
        sessionId = '',
        format = 'markdown',
        exportedAtIso = new Date().toISOString(),
        includeRewound = false,
        rewoundMessages = [],
        archivedCount = 0,
    } = isSingleObjectCall ? messagesOrOptions : (options || {});

    const validMsgs = (Array.isArray(messages) ? messages : [])
        .filter(m => m && (m.role === 'user' || m.role === 'assistant') && (!isRewoundRecord(m) || includeRewound));
    const validRewound = includeRewound
        ? (Array.isArray(rewoundMessages) ? rewoundMessages : [])
            .filter(m => m && (m.role === 'user' || m.role === 'assistant'))
        : [];
    const effectiveArchivedCount = Math.max(0, Number(archivedCount ?? effectiveMeta?.archivedMessageCount ?? 0));

    if (format === 'json') {
        return JSON.stringify({
            exportedAt: exportedAtIso,
            sessionId: String(sessionId || ''),
            backend: String(effectiveMeta?.backend || ''),
            exportScope: includeRewound ? 'full_with_rewound_branches' : 'active_logical_history_only',
            includesRewoundBranches: Boolean(includeRewound),
            archivedMessageCount: effectiveArchivedCount,
            messageCount: validMsgs.length,
            messages: validMsgs.map(m => ({
                id: m.id || '',
                revision: Number(m.revision || 0),
                role: m.role,
                text: extractReadableMessageBody(m),
                createdAt: m.createdAt || '',
                backend: m.backend || '',
                modelId: m.modelId || '',
                ...(m.selectedModelId ? {selectedModelId: m.selectedModelId} : {}),
                ...(m.reportedModelId ? {reportedModelId: m.reportedModelId} : {}),
                status: m.status || 'completed',
                ...(m.partial ? {partial: true} : {}),
                ...(m.finishReason ? {finishReason: m.finishReason} : {}),
            })),
            ...(includeRewound
                ? {
                    rewoundBranches: validRewound.map(m => ({
                        id: m.id || '',
                        revision: Number(m.revision || 0),
                        role: m.role,
                        text: extractReadableMessageBody(m),
                        createdAt: m.createdAt || '',
                        rewoundAt: m.rewoundAt || '',
                        rewindFromMessageId: m.rewindFromMessageId || '',
                    })),
                }
                : {}),
        }, null, 2);
    }

    const scopeDesc = includeRewound
        ? '包含当前逻辑会话及已撤销/替换的历史分支'
        : '当前逻辑会话完整有效历史（不含已撤销/编辑替换的旧分支）';
    const countDesc = effectiveArchivedCount > 0
        ? `${validMsgs.length}（含已归档 ${effectiveArchivedCount} 条）`
        : `${validMsgs.length}`;

    const lines = [
        '# Quick Chat（随问）对话导出',
        '',
        `- 会话 ID：\`${sessionId || 'current'}\``,
        `- 导出时间：${exportedAtIso}`,
        `- 导出范围：${scopeDesc}`,
        `- 消息数量：${countDesc}`,
        '',
        '---',
        '',
    ];

    for (const m of validMsgs) {
        const speaker = m.role === 'user'
            ? '🙋 我'
            : `✦ ${m.modelId || m.backend || '助手'}`;
        const timeTag = m.createdAt ? ` (${m.createdAt})` : '';
        const statusTag = m.partial
            ? ' [未完成/已截断]'
            : (m.finishReason === 'length' ? ' [达到长度上限]' : '');
        lines.push(`### ${speaker}${timeTag}${statusTag}`);
        lines.push('');
        lines.push(extractReadableMessageBody(m) || '（无正文）');
        lines.push('');
    }

    if (includeRewound && validRewound.length > 0) {
        lines.push('---');
        lines.push('');
        lines.push('## 附：已撤销/替换的历史分支（不参与当前对话上下文）');
        lines.push('');
        for (const m of validRewound) {
            const speaker = m.role === 'user'
                ? '🙋 我 [已撤销分支]'
                : `✦ ${m.modelId || m.backend || '助手'} [已撤销分支]`;
            const timeTag = m.createdAt ? ` (${m.createdAt})` : '';
            lines.push(`### ${speaker}${timeTag}`);
            lines.push('');
            lines.push(extractReadableMessageBody(m) || '（无正文）');
            lines.push('');
        }
    }
    return lines.join('\n');
}

/**
 * Lists valid stored session directories under `sessionsRootDir` sorted newest-first (Stage F4 & R8).
 * Computes both active logical message count (`hot + archived`) and total disk byte usage (`totalBytes`, `formattedSize`).
 */
function formatSessionPreview(text) {
    const clean = text.replace(/\s+/g, ' ').trim();
    return clean.length > 28 ? `${clean.slice(0, 28)}…` : clean;
}

export async function inspectSessionsWithIo(sessionsRootDir, io, {
    metadataOnly = false, recentOnly = false, entries: knownEntries = null, canContinue = () => true,
} = {}) {
    if (!sessionsRootDir || !io || typeof io.listDir !== 'function') return [];
    let entries = [];
    try {
        entries = knownEntries ?? await io.listDir(sessionsRootDir);
    } catch (_) {
        return [];
    }

    const sessions = [];
    for (const entry of entries) {
        if (!canContinue()) return [];
        const name = typeof entry === 'string' ? entry : String(entry?.name || '');
        const isDir = typeof entry === 'object' ? Boolean(entry?.isDir) : true;
        const isSymlink = typeof entry === 'object' ? Boolean(entry?.isSymlink) : false;
        if (!name || !isDir || isSymlink) continue;

        let paths = null;
        try {
            paths = resolveSafeSessionPaths(sessionsRootDir, name);
        } catch (_) {
            continue;
        }

        let updatedAt = 0;
        let backend = '';
        let hotMessageCount = 0;
        let archivedMessageCount = 0;
        let previewTitle = '';
        let totalBytes = 0;
        let metaBytes = 0;
        let useMetadataSnapshot = false;

        try {
            if (recentOnly || await io.exists(paths.metaPath)) {
                const metaRaw = String((await io.readText(paths.metaPath, MAX_SESSION_META_BYTES)) || '');
                metaBytes = UTF8_ENCODER.encode(metaRaw).byteLength;
                totalBytes += metaBytes;
                const metaObj = JSON.parse(metaRaw);
                if (metaObj && typeof metaObj === 'object') {
                    updatedAt = Number(metaObj.updatedAt || 0);
                    backend = String(metaObj.backend || '');
                    archivedMessageCount = Math.max(0, Number(metaObj.archivedMessageCount || 0));
                    const preview = metaObj.preview ?? metaObj.previewTitle;
                    const validCount = value => Number.isSafeInteger(value) && value >= 0;
                    if (metadataOnly && Number.isFinite(updatedAt) && updatedAt > 0 &&
                        validCount(metaObj.hotMessageCount) && validCount(metaObj.archivedMessageCount) &&
                        typeof preview === 'string') {
                        hotMessageCount = metaObj.hotMessageCount;
                        previewTitle = preview;
                        useMetadataSnapshot = true;
                    }
                }
            }
        } catch (_) {}

        if (recentOnly && !useMetadataSnapshot) continue;
        if (useMetadataSnapshot && !recentOnly) {
            const statBytes = io.statBytes ?? io.sizeBytes;
            let jsonlFileBytes = 0;
            let archiveFileBytes = 0;
            if (typeof statBytes === 'function') {
                const filePaths = [
                    paths.jsonlPath, paths.archivePath, paths.rewoundPath,
                    paths.corruptPath, `${paths.jsonlPath}.corrupt-backup`,
                ];
                const sizes = await Promise.allSettled(
                    filePaths.map(async p => statBytes.call(io, p))
                );
                jsonlFileBytes = sizes[0]?.status === 'fulfilled' && Number.isFinite(sizes[0].value) ? sizes[0].value : 0;
                archiveFileBytes = sizes[1]?.status === 'fulfilled' && Number.isFinite(sizes[1].value) ? sizes[1].value : 0;
                for (const size of sizes) {
                    if (size.status === 'fulfilled' && Number.isFinite(size.value) && size.value > 0) {
                        totalBytes += size.value;
                    }
                }
            }
            if ((hotMessageCount === 0 && jsonlFileBytes > 0) || (archivedMessageCount === 0 && archiveFileBytes > 0)) {
                useMetadataSnapshot = false;
                totalBytes = metaBytes; // discard statBytes before full scan
            }
        }
        if (!useMetadataSnapshot) {
            try {
                if (await io.exists(paths.archivePath)) {
                    const archRaw = String((await io.readText(paths.archivePath, MAX_SESSION_ARCHIVE_FILE_BYTES)) || '');
                    totalBytes += UTF8_ENCODER.encode(archRaw).byteLength;
                    const archLines = archRaw.split(/\r?\n/).filter(l => l.trim().length > 0);
                    let activeArchCount = 0;
                    for (const line of archLines) {
                        try {
                            const obj = JSON.parse(line);
                            if (obj && !isRewoundRecord(obj)) {
                                activeArchCount++;
                                if (!previewTitle && obj.role === 'user') {
                                    previewTitle = formatSessionPreview(extractReadableMessageBody(obj));
                                }
                            }
                        } catch (_) {}
                    }
                    archivedMessageCount = Math.max(archivedMessageCount, activeArchCount);
                }
            } catch (_) {}

            try {
                if (await io.exists(paths.jsonlPath)) {
                    const hotRaw = String((await io.readText(paths.jsonlPath, MAX_SESSION_HOT_FILE_BYTES)) || '');
                    totalBytes += UTF8_ENCODER.encode(hotRaw).byteLength;
                    const rawLines = hotRaw
                        .split(/\r?\n/)
                        .filter(l => l.trim().length > 0);
                    hotMessageCount = rawLines.length;
                    for (const line of rawLines) {
                        if (previewTitle) break;
                        try {
                            const obj = JSON.parse(line);
                            if (obj?.role === 'user') {
                                previewTitle = formatSessionPreview(extractReadableMessageBody(obj));
                                if (previewTitle) break;
                            }
                        } catch (_) {}
                    }
                    if (!updatedAt && typeof io.statMtimeMs === 'function') {
                        updatedAt = await io.statMtimeMs(paths.jsonlPath);
                    }
                }
            } catch (_) {}

            for (const auxPath of [paths.rewoundPath, paths.corruptPath, `${paths.jsonlPath}.corrupt-backup`]) {
                try {
                    if (auxPath && (await io.exists(auxPath))) {
                        const auxRaw = String((await io.readText(auxPath, MAX_SESSION_REWOUND_FILE_BYTES)) || '');
                        totalBytes += UTF8_ENCODER.encode(auxRaw).byteLength;
                    }
                } catch (_) {}
            }
        }

        const messageCount = hotMessageCount + archivedMessageCount;
        if (messageCount > 0 || updatedAt > 0) {
            sessions.push({
                sessionId: paths.sessionId,
                updatedAt: updatedAt || 0,
                backend,
                hotMessageCount,
                archivedMessageCount,
                messageCount,
                totalBytes,
                formattedSize: formatSessionByteSize(totalBytes),
                preview: previewTitle || paths.sessionId.slice(0, 8),
                previewTitle: previewTitle || paths.sessionId.slice(0, 8),
            });
        }
    }

    sessions.sort((a, b) => (b.updatedAt - a.updatedAt) || b.sessionId.localeCompare(a.sessionId));
    return sessions;
}

/**
 * Resolves the single best previous session to restore (`恢复上一个会话`, Stage F4).
 * Supports both options object `(sessions, {currentSessionId, preferredPreviousId})`
 * and positional arguments `(sessions, currentSessionId, preferredPreviousId)`.
 */
export function resolvePreviousSessionId(sessions = [], optionsOrCurrentId = {}, maybePreferredId = '') {
    const list = Array.isArray(sessions) ? sessions : [];
    const currentSessionId = typeof optionsOrCurrentId === 'string'
        ? optionsOrCurrentId
        : String(optionsOrCurrentId?.currentSessionId || '');
    const preferredPreviousId = typeof optionsOrCurrentId === 'string'
        ? String(maybePreferredId || '')
        : String(optionsOrCurrentId?.preferredPreviousId || '');

    const cleanPreferred = String(preferredPreviousId || '').trim();
    if (cleanPreferred && cleanPreferred !== currentSessionId) {
        const hit = list.find(s => s.sessionId === cleanPreferred && s.messageCount > 0);
        if (hit) return hit.sessionId;
    }
    const latestOther = list.find(s => s.sessionId !== currentSessionId && s.messageCount > 0);
    return latestOther ? latestOther.sessionId : '';
}

/**
 * Plans bounded retention cleanup for old sessions WITHOUT deleting anything automatically!
 * Actual deletion requires explicit user confirmation after displaying size & retention policy (Stage F4 & R8).
 */
export function planSessionRetentionCleanup(sessions = [], {
    currentSessionId = '',
    previousSessionId = '',
    maxCount = undefined,
    maxSessions = undefined,
    maxAgeDays = 30,
    nowMs = Date.now(),
} = {}) {
    const effectiveMax = maxCount ?? maxSessions ?? 20;
    const safeMaxCount = Math.max(2, Number(effectiveMax) || 20);
    const safeMaxAgeDays = Math.max(1, Number(maxAgeDays) || 30);
    const cutoffMs = nowMs - safeMaxAgeDays * 24 * 60 * 60 * 1000;
    const protectedSet = new Set([currentSessionId, previousSessionId].filter(Boolean));

    const sorted = [...(Array.isArray(sessions) ? sessions : [])]
        .sort((a, b) => (b.updatedAt - a.updatedAt) || b.sessionId.localeCompare(a.sessionId));

    const keep = [];
    const candidatesToDelete = [];
    const unprotected = [];

    for (const s of sorted) {
        if (!s?.sessionId) continue;
        if (protectedSet.has(s.sessionId)) {
            keep.push(s);
        } else {
            unprotected.push(s);
        }
    }

    const remainingSlots = Math.max(0, safeMaxCount - keep.length);
    let unprotectedKept = 0;

    for (const s of unprotected) {
        const expiredByAge = s.updatedAt > 0 && s.updatedAt < cutoffMs;
        const expiredByCount = unprotectedKept >= remainingSlots;
        if (expiredByAge || expiredByCount) {
            const bytes = Math.max(0, Number(s.totalBytes || 0));
            candidatesToDelete.push({
                ...s,
                totalBytes: bytes,
                formattedSize: s.formattedSize || formatSessionByteSize(bytes),
                reason: expiredByAge ? `超过 ${safeMaxAgeDays} 天` : `超出保留上限 ${safeMaxCount} 个`,
            });
        } else {
            keep.push(s);
            unprotectedKept++;
        }
    }

    keep.sort((a, b) => (b.updatedAt - a.updatedAt) || b.sessionId.localeCompare(a.sessionId));

    const candidateTotalBytes = candidatesToDelete.reduce((sum, item) => sum + Math.max(0, Number(item.totalBytes || 0)), 0);
    const totalStoredBytes = sorted.reduce((sum, item) => sum + Math.max(0, Number(item?.totalBytes || 0)), 0);
    const candidateSizeSummary = formatSessionByteSize(candidateTotalBytes);
    const totalStoredSizeSummary = formatSessionByteSize(totalStoredBytes);

    return {
        keep,
        candidatesToDelete,
        candidateTotalBytes,
        candidateSizeSummary,
        totalStoredBytes,
        totalStoredSizeSummary,
        requiresExplicitUserConsent: true,
        policySummary: `最多保留最近 ${safeMaxCount} 个会话、${safeMaxAgeDays} 天内记录（待清理 ${candidatesToDelete.length} 个，共 ${candidateSizeSummary}）`,
    };
}

/**
 * Notification lookup: query only the target directory, never read conversation text.
 */
export async function storedSessionExistsWithIo(root, id, io) {
    const paths = resolveSafeSessionPaths(root, id);
    if (paths.sessionId !== id || deletingSessions.has(paths.rootDir + '::' + id)) return false;
    return await io.pathType(paths.rootDir) === 'directory' && await io.pathType(paths.dir) === 'directory' &&
        !deletingSessions.has(paths.rootDir + '::' + id);
}

// Never unlink individual records. Quarantine by a local rename, then move the
// complete directory to desktop Trash. A rejected Trash operation is reversible.
export async function deleteSessionDirectoryWithIo(sessionsRootDir, sessionId, io, {
    protectedIds = [], canDelete = () => true,
} = {}) {
    let paths;
    try {
        paths = resolveSafeSessionPaths(sessionsRootDir, sessionId);
        if (paths.sessionId !== sessionId) throw new Error('会话 ID 不匹配');
    } catch (err) {
        return {ok: false, error: err.message};
    }
    const key = paths.rootDir + '::' + sessionId;
    const skip = error => ({ok: false, skipped: true, sessionId, error});
    const blocked = () => protectedIds.includes(sessionId) || !canDelete(sessionId) || sessionHolders.has(key);
    if (deletingSessions.has(key) || blocked()) return skip('会话正在使用或已受保护');
    deletingSessions.add(key);
    let staged = '';
    try {
        const pending = sharedSessionWriteChains.get(key);
        if (pending) await pending;
        const coord = sharedSessionCoordinatorState.get(key);
        if (blocked() || coord?.activeOps || coord?.failedWritesMap?.size || coord?.lastWriteError ||
            coord?.archiveDisk?.pending?.size) return skip('会话正在使用或尚未保存');
        const rootType = await io.pathType(paths.rootDir);
        if (rootType === 'missing') return {ok: true, absent: true, sessionId};
        if (rootType !== 'directory') throw new Error('会话根目录无效');
        // A sibling legacy file cannot be included in the same atomic move.
        if (await io.pathType(paths.legacyPath) !== 'missing') throw new Error('存在旧版会话文件，请先备份迁移');
        const known = new Set(['messages.jsonl', 'messages.jsonl.corrupt-backup', 'meta.json',
            'archive.jsonl', 'rewound.jsonl', 'corrupt.jsonl']);
        const inspect = async dir => {
            const type = await io.pathType(dir);
            if (type === 'missing') return false;
            if (type !== 'directory') throw new Error('会话目录无效');
            for (const entry of await io.listDir(dir, {strict: true})) {
                if (!known.has(entry.name) || !entry.isRegular || entry.isSymlink) {
                    throw new Error('包含未知文件、链接或子目录，未清理');
                }
            }
            return true;
        };
        if (!await inspect(paths.dir)) return {ok: true, absent: true, sessionId};
        if (blocked()) return skip('会话已受保护');
        const dest = paths.rootDir + '/.qc-trash-' + sessionId + '-' + io.newId();
        await io.moveDirectory(paths.dir, dest);
        staged = dest;
        if (!await inspect(staged)) throw new Error('隔离目录不可用');
        if (blocked()) throw new Error('会话已受保护');
        await io.trashDirectory(staged);
        staged = '';
        sharedSessionCoordinatorState.delete(key);
        return {ok: true, sessionId};
    } catch (err) {
        if (staged) {
            try {
                await io.moveDirectory(staged, paths.dir);
            } catch (rollbackError) {
                return {ok: false, sessionId, recoveryPath: staged,
                    error: '回滚失败，完整记录保留在 ' + staged + '：' + rollbackError.message};
            }
        }
        return {ok: false, sessionId, error: '未清理会话：' + (err?.message || err)};
    } finally {
        deletingSessions.delete(key);
    }
}

export async function importLegacyPiSessionWithIo({
    sourceFilePath,
    targetSessionId,
    sessionsRootDir,
    io,
    maxHotMessages = DEFAULT_HOT_MESSAGE_LIMIT,
} = {}) {
    if (!sourceFilePath || !(await io.exists(sourceFilePath))) {
        return {ok: false, sessionId: '', importedCount: 0, error: '指定的旧会话文件不存在'};
    }
    let raw = '';
    try {
        raw = await io.readText(sourceFilePath);
    } catch (err) {
        return {ok: false, sessionId: '', importedCount: 0, error: `读取旧会话失败：${err.message}`};
    }
    const parsed = parseLegacyPiSessionContent(raw);
    if (!parsed.ok) {
        return {ok: false, sessionId: '', importedCount: 0, error: parsed.error};
    }

    const engine = new SessionStoreEngine(targetSessionId, {
        sessionsRootDir,
        io,
        maxHotMessages,
    });
    try {
        engine.meta.importedFromLegacyPi = true;
        for (const msg of parsed.messages) {
            engine.appendMessage(msg, '', {});
        }
        await engine.flush();
        if (engine.lastWriteError) {
            return {ok: false, sessionId: '', importedCount: 0, error: `保存导入历史失败：${engine.lastWriteError.message}`};
        }
        return {
            ok: true,
            sessionId: engine.sessionId,
            importedCount: engine.totalLogicalMessageCount,
            error: '',
        };
    } finally {
        engine.release();
    }
}
