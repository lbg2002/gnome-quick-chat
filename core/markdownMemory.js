import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {getDataDir, readFileBytesBoundedAsync} from './paths.js';
import {isMemoryFollowup} from './memoryPolicy.js';

const INDEX = 'MEMORY.md';
const MAX_NOTE_BYTES = 8192;
const SEARCH_CONCURRENCY = 6;
const MAX_CACHED_NOTES = 128;
const NOTE_METADATA = [
    'standard::type', 'standard::size', 'id::file',
    'time::modified', 'time::modified-usec', 'time::modified-nsec',
    'time::changed', 'time::changed-usec', 'time::changed-nsec',
];
const NOTE_METADATA_QUERY = NOTE_METADATA.join(',');
const MAX_CHANGES = 6;
const MAX_JOURNAL_BYTES = 160 * 1024;
const TOPIC = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.md$/;
const SCOPES = ['computer', 'project'];
const encoder = new TextEncoder();
let queue = Promise.resolve();

export function getMemoryDirectory() {
    return GLib.build_filenamev([getDataDir(), 'memory']);
}

function checksum(text) {
    return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, text, -1);
}

function serial(operation) {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
}

function parse(text) {
    const raw = text.trim().replace(/^\x60{3}(?:json)?\s*\n([\s\S]*?)\n\x60{3}$/, '$1');
    if (raw.length > 65536) throw new Error('记忆响应过长');
    const result = JSON.parse(raw);
    if (!Array.isArray(result)) throw new Error('记忆响应须为数组');
    return result;
}

function topicLinks(markdown) {
    return new Set([...(markdown || '').matchAll(/\]\(([a-zA-Z0-9_-]+\.md)\)/g)]
        .map(match => match[1]).filter(name => name !== INDEX && TOPIC.test(name)));
}

const segmenter = typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh', {granularity: 'word'})
    : null;
const searchStopWords = new Set(['继续', '上次', '那个', '这个', '一下', '最近', '帮我', '记住', '忘记', '以后',
    '请问', 'the', 'and', 'that', 'this', 'with', 'please', 'test', 'md', 'memory']);

function normalize(text) {
    return String(text ?? '').normalize('NFKC').toLowerCase();
}

function* searchTokens(text) {
    const normalized = normalize(text);
    for (const [, han, label] of normalized.matchAll(/(\p{Script=Han}{2})[ \t]*([a-z])(?![a-z0-9])/gu)) {
        yield han + ' ' + label;
    }
    for (const [word] of normalized.matchAll(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])(?:[_.-]?(?:(?!\p{Script=Han})[\p{L}\p{N}]))*/gu)) {
        const tokens = new Set([word]);
        if (/^\p{Script=Han}/u.test(word)) {
            const chars = [...word];
            for (let i = 1; i < chars.length; i++) tokens.add(chars[i - 1] + chars[i]);
            if (segmenter) {
                for (const {segment} of segmenter.segment(word)) tokens.add(segment);
            }
        } else {
            for (const part of word.split(/[_.-]/)) tokens.add(part);
        }
        for (const token of tokens) {
            if (token.length >= 2 && !searchStopWords.has(token)) yield token;
        }
    }
}

function termFrequencies(text) {
    const frequencies = new Map();
    let length = 0;
    for (const term of searchTokens(text)) {
        frequencies.set(term, (frequencies.get(term) || 0) + 1);
        length++;
    }
    return {frequencies, length};
}

function identifierTerms(text) {
    return new Set(String(text ?? '').normalize('NFKC')
        .match(/\b(?:[A-Z]{3,}|[a-zA-Z0-9]+(?:[_.-][a-zA-Z0-9]+)+|[a-zA-Z]+\d+[a-zA-Z0-9]*)\b/g)
        ?.map(normalize) || []);
}

function parseNote(markdown) {
    const sections = [{headings: [], blocks: []}];
    const headings = [];
    const body = [];
    let section = sections[0];
    let fence = null;
    for (const line of markdown.split('\n')) {
        if (fence) {
            fence.lines.push(line);
            const closing = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
            if (closing?.[0] === fence.marker[0] && closing.length >= fence.marker.length) {
                fence.closed = true;
                fence = null;
            }
            body.push(line);
            continue;
        }
        const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (opening && (opening[1][0] === '~' || !opening[2].includes('`'))) {
            fence = {lines: [line], marker: opening[1], closed: false};
            section.blocks.push(fence);
            body.push(line);
            continue;
        }
        const heading = /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line);
        if (heading) {
            while (headings.at(-1)?.level >= heading[1].length) headings.pop();
            headings.push({level: heading[1].length, line});
            section = {headings: headings.map(item => item.line), blocks: []};
            sections.push(section);
        } else {
            section.blocks.push({lines: [line]});
            body.push(line);
        }
    }
    return {
        sections,
        identifiers: identifierTerms(markdown),
        headings: termFrequencies(sections.slice(1).map(item => item.headings.at(-1)).join('\n')),
        body: termFrequencies(body.join('\n')),
    };
}

function queryTerms(query) {
    return [...new Set(searchTokens(query))].slice(0, 24);
}

function matchCount(text, terms) {
    const {frequencies} = termFrequencies(text);
    return terms.filter(term => frequencies.has(term)).length;
}

function byteLength(text) {
    return encoder.encode(text).length;
}

function clip(text, budget) {
    const bytes = encoder.encode(text);
    if (bytes.length <= budget) return text;
    if (budget < 3) return '';
    let end = budget - 3;
    while ((bytes[end] & 0xc0) === 0x80) end--;
    return new TextDecoder().decode(bytes.subarray(0, end)) + '…';
}

function clipAroundMatch(text, budget, terms) {
    if (byteLength(text) <= budget) return text;
    const normalized = normalize(text);
    const offsets = terms.map(term => normalized.indexOf(term)).filter(offset => offset >= 0);
    const first = Math.min(...offsets);
    if (!Number.isFinite(first) || budget < 8) return clip(text, budget);

    const bullet = /^\s*(?:[-*+]|\d+[.)])[ \t]+/.exec(text)?.[0] || '';
    // Search offsets belong to the normalized string. Locate the same offset
    // in the original before choosing a window, including NFKC expansions.
    let low = 0, high = text.length;
    while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (normalize(text.slice(0, mid)).length < first) low = mid + 1;
        else high = mid;
    }
    if (byteLength(text.slice(0, low)) < budget / 2) return clip(text, budget);
    const prefix = byteLength(bullet) < budget / 4 ? bullet + '…' : '…';
    const before = encoder.encode(text.slice(0, low));
    let start = Math.max(0, before.length - Math.floor(budget / 4));
    while ((before[start] & 0xc0) === 0x80) start++;
    const tail = new TextDecoder().decode(encoder.encode(text).subarray(start));
    return prefix + clip(tail, budget - byteLength(prefix));
}

export function excerptMemoryNote(markdown, query, parsed = null) {
    const limit = 1000;
    const {sections} = parsed || parseNote(markdown);
    const lastBlock = sections.at(-1).blocks.at(-1);
    if (byteLength(markdown) <= limit && (!lastBlock?.marker || lastBlock.closed)) return markdown;
    const terms = queryTerms(query);
    let best = null;
    for (const section of sections) {
        const headingScore = matchCount(section.headings.join('\n'), terms);
        const blockScores = section.blocks.map(block => matchCount(block.lines.join('\n'), terms));
        const score = 2 * headingScore + matchCount(section.blocks.flatMap(block => block.lines).join('\n'), terms);
        if (!best || score > best.score) best = {section, blockScores, score};
    }
    const {section, blockScores} = best;
    const headingText = section.headings.map(line => clip(line, 150)).join('\n');
    const blocks = section.blocks;
    // Keep the section start when its heading matches. Jump past a long
    // preamble only when it would crowd the matching block out of the excerpt.
    const hit = blockScores.reduce((best, score, i) => score > (blockScores[best] || 0) ? i : best, 0);
    const prefixLength = blocks.slice(0, hit).reduce((n, block) => n + byteLength(block.lines.join('\n')) + 1, 0);
    const start = blockScores[hit] && prefixLength > (limit - byteLength(headingText)) / 2 ? hit : 0;
    const result = headingText ? [headingText] : [];
    if (start) result.push('…');
    let remaining = limit - result.reduce((n, line) => n + byteLength(line) + 1, 0);
    for (const block of blocks.slice(start)) {
        if (remaining <= 0) break;
        const lines = block.lines;
        const text = lines.join('\n');
        if (!block.marker) {
            result.push(clipAroundMatch(text, remaining, terms));
            const length = byteLength(text);
            if (length >= remaining) break;
            remaining -= length + 1;
            continue;
        }
        const closing = block.closed ? lines.at(-1) : block.marker;
        const complete = block.closed ? text : text + '\n' + closing;
        const completeBytes = byteLength(complete);
        if (completeBytes <= remaining) {
            result.push(complete);
            remaining -= completeBytes + 1;
            continue;
        }
        const available = remaining - byteLength(lines[0]) - byteLength(closing) - 2;
        if (available < 1) {
            if (remaining >= 3) result.push('…');
        }
        else {
            const code = lines.slice(1, block.closed ? -1 : undefined);
            let focus = 0;
            let bestScore = 0;
            for (let i = 0; i < code.length; i++) {
                const score = matchCount(code[i], terms);
                if (score > bestScore) {
                    focus = i;
                    bestScore = score;
                }
            }
            const before = byteLength(code.slice(0, focus).join('\n'));
            const snippet = before > available / 2 ? '…\n' + code.slice(focus).join('\n') : code.join('\n');
            result.push([lines[0], clipAroundMatch(snippet + '\n…', available, terms), closing].join('\n'));
        }
        break;
    }
    return result.join('\n');
}

function bm25Field({frequencies, length}, term, averageLength = 0) {
    const tf = frequencies.get(term) || 0;
    const lengthFactor = averageLength ? Math.max(0.5, Math.min(2, length / averageLength)) : 1;
    return 2.2 * tf / (tf + 1.2 * (0.25 + 0.75 * lengthFactor));
}

function queryInfo(path, attributes) {
    const file = Gio.File.new_for_path(path);
    return new Promise((resolve, reject) => {
        file.query_info_async(attributes, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_DEFAULT, null, (_, result) => {
                try {
                    resolve(file.query_info_finish(result));
                } catch (error) {
                    if (error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_FOUND)) resolve(null);
                    else reject(error);
                }
            });
    });
}

function rejectSymlink(info, kind) {
    if (info?.get_file_type() === Gio.FileType.SYMBOLIC_LINK) {
        throw new Error(`记忆${kind}不能是符号链接`);
    }
}

async function checkDirectory(path, attributes = 'standard::type') {
    const info = await queryInfo(path, attributes);
    rejectSymlink(info, '目录');
    if (info && info.get_file_type() !== Gio.FileType.DIRECTORY) {
        throw new Error('无法读取记忆目录');
    }
    return info;
}

function metadataSignature(info) {
    return info?.has_attribute('id::file') && info.has_attribute('time::modified')
        ? JSON.stringify(NOTE_METADATA.map(attr => info.get_attribute_as_string(attr))) : null;
}

async function read(path, limit = MAX_NOTE_BYTES) {
    const result = await readFileBytesBoundedAsync(path, limit, null, {rejectSymlinks: true});
    if (result.bytes) return new TextDecoder('utf-8', {fatal: true}).decode(result.bytes);
    if (result.missing) return null;
    if (result.fileType === Gio.FileType.SYMBOLIC_LINK) throw new Error('记忆文件不能是符号链接');
    throw new Error(result.tooLarge ? '记忆文件超过大小上限' : result.error || '无法读取记忆文件');
}

function replace(path, text) {
    const file = Gio.File.new_for_path(path);
    return new Promise((resolve, reject) => {
        file.replace_contents_bytes_async(new GLib.Bytes(encoder.encode(text)), null, false,
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null, (_, result) => {
                try { file.replace_contents_finish(result); resolve(); }
                catch (error) { reject(error); }
            });
    });
}

function ensureDirectory(path) {
    if (GLib.file_test(path, GLib.FileTest.IS_SYMLINK)) throw new Error('记忆目录不能是符号链接');
    if (GLib.mkdir_with_parents(path, 0o700) !== 0) throw new Error('无法创建记忆目录');
}

export class MemoryEditError extends Error {}

export class MarkdownMemory {
    constructor(workspace, root = getMemoryDirectory()) {
        this.root = root;
        this.projectId = checksum(GLib.canonicalize_filename(workspace || '.', null));
        this.projects = GLib.build_filenamev([root, 'projects']);
        this.directories = {computer: root, project: GLib.build_filenamev([this.projects, this.projectId])};
        this._noteCache = new Map();
        this._cacheGeneration = 0;
        this.journal = GLib.build_filenamev([root, '.pending']);
    }

    path(scope, name, projectId = this.projectId) {
        if (!SCOPES.includes(scope) || !TOPIC.test(name) || !/^[a-f0-9]{64}$/.test(projectId)) {
            throw new Error('无效的记忆地址');
        }
        const directory = scope === 'computer' ? this.root : GLib.build_filenamev([this.projects, projectId]);
        for (const parent of scope === 'computer' ? [this.root] : [this.root, this.projects, directory]) {
            if (GLib.file_test(parent, GLib.FileTest.IS_SYMLINK)) throw new Error('记忆目录不能是符号链接');
        }
        return GLib.build_filenamev([directory, name]);
    }

    archiveJournal(kind) {
        const archive = GLib.build_filenamev([this.root, '.' + kind + '-' + GLib.uuid_string_random()]);
        Gio.File.new_for_path(this.journal).move(Gio.File.new_for_path(archive),
            Gio.FileCopyFlags.NOFOLLOW_SYMLINKS, null, null);
        return false;
    }

    async _withWriterLock(operation) {
        const flock = GLib.find_program_in_path('flock');
        if (!flock) throw new MemoryEditError('无法锁定记忆目录：缺少 flock');
        // The helper holds a kernel lock until stdin closes, including when
        // the Shell exits abruptly. Lock the directory so no lockfile is left.
        const proc = Gio.Subprocess.new([flock, '--exclusive', '--timeout', '2', '--no-fork', '--',
            this.root, '/bin/sh', '-c', 'printf 1; exec /bin/cat >/dev/null'],
        Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        const input = proc.get_stdout_pipe();
        try {
            const ready = await new Promise((resolve, reject) => {
                input.read_bytes_async(1, GLib.PRIORITY_DEFAULT, null, (_, result) => {
                    try { resolve(input.read_bytes_finish(result).get_size() === 1); }
                    catch (error) { reject(error); }
                });
            });
            if (!ready) throw new MemoryEditError('记忆目录正在由另一进程更新，请重试');
            return await operation();
        } finally {
            try { proc.get_stdin_pipe().close(null); } catch (_) { proc.force_exit(); }
            await new Promise(resolve => proc.wait_async(null, (_, result) => {
                try { proc.wait_finish(result); } catch (_) {}
                resolve();
            }));
        }
    }

    recover() {
        return serial(() => this._recoverIfPending());
    }

    async _recoverIfPending() {
        await checkDirectory(this.root);
        if (!await queryInfo(this.journal, 'standard::type')) return;
        return this._withWriterLock(() => this._recover());
    }

    async _recover() {
        let entries;
        try {
            const pending = await read(this.journal, MAX_JOURNAL_BYTES);
            if (pending === null) return;
            const {projectId, edits} = JSON.parse(pending);
            if (typeof projectId !== 'string' || !/^[a-f0-9]{64}$/.test(projectId) ||
                !Array.isArray(edits) || !edits.length || edits.length > MAX_CHANGES ||
                edits.some(edit => !edit || !SCOPES.includes(edit.scope) ||
                    typeof edit.name !== 'string' || !TOPIC.test(edit.name) || edit.markdown === '' ||
                    [edit.before, edit.markdown].some(value => value !== null &&
                        (typeof value !== 'string' || value.includes('\0') || encoder.encode(value).length > MAX_NOTE_BYTES))) ||
                new Set(edits.map(({scope, name}) => scope + '/' + name)).size !== edits.length) {
                throw new Error('无效的记忆事务');
            }
            entries = edits.map(({scope, name, before, markdown}) => ({scope, name, before, markdown, projectId}));
        } catch (_) {
            return this.archiveJournal('invalid');
        }
        const pendingEdits = [];
        for (const {scope, name, before, markdown, projectId} of entries) {
            let path, current;
            try {
                path = this.path(scope, name, projectId);
                this._noteCache.delete(path);
                current = await read(path);
            } catch (_) {
                return this.archiveJournal('conflict');
            }
            if (current === markdown) continue;
            if (current !== before) return this.archiveJournal('conflict');
            pendingEdits.push({path, markdown});
        }
        for (const {path, markdown} of pendingEdits) {
            if (markdown === null) Gio.File.new_for_path(path).delete(null);
            else await replace(path, markdown);
        }
        Gio.File.new_for_path(this.journal).delete(null);
        return true;
    }

    // Publishing and removing .pending changes the root directory metadata.
    // An optimistic reader retries under the writer lock if a transaction
    // overlapped its read, including one that finished between journal probes.
    _readConsistently(operation) {
        return serial(async () => {
            const before = await checkDirectory(this.root, NOTE_METADATA_QUERY);
            const readLocked = () => this._withWriterLock(async () => {
                await this._recover();
                return operation();
            });
            if (before && await queryInfo(this.journal, 'standard::type')) return readLocked();
            let result, failure;
            try { result = await operation(); }
            catch (error) { failure = error; }
            const after = await checkDirectory(this.root, NOTE_METADATA_QUERY);
            if ((!before && !after) || (metadataSignature(before) !== null &&
                metadataSignature(before) === metadataSignature(after))) {
                if (failure) throw failure;
                return result;
            }
            if (!after) throw new MemoryEditError('读取期间记忆目录已变化，请重试');
            return readLocked();
        });
    }

    snapshot() {
        return this._readConsistently(() => this._readSnapshot());
    }

    async _readSnapshot() {
        const indexes = {};
        const notes = new Map();
        for (const scope of SCOPES) {
            const markdown = await read(this.path(scope, INDEX));
            indexes[scope] = markdown;
            for (const name of [...topicLinks(markdown)].slice(0, 48)) {
                notes.set(`memory://${scope}/${name}`, {scope, name});
            }
        }
        return {indexes, notes};
    }

    recall(snapshot, response) {
        return this._readConsistently(async () => {
            const current = await this._readSnapshot();
            return this._recall(current, parse(response).filter(address => snapshot.notes.has(address)));
        });
    }

    async _recall(snapshot, keys) {
        const result = new Map();
        for (const address of [...new Set(keys)].slice(0, 3)) {
            const note = snapshot.notes.get(address);
            if (!note) continue;
            const markdown = await read(this.path(note.scope, note.name));
            if (markdown !== null) result.set(address, markdown);
        }
        return result;
    }

    prepareSearch(query, opts) {
        return this._readConsistently(async () => {
            const snapshot = await this._readSnapshot();
            return {snapshot, notes: await this._search(snapshot, this._searchQuery(query, opts))};
        });
    }

    refreshRecallOrSearch(prevSnapshot, keys, query, opts) {
        return this._readConsistently(async () => {
            const snapshot = await this._readSnapshot();
            const sameIndex = SCOPES.every(scope => snapshot.indexes[scope] === prevSnapshot.indexes[scope]);
            const lookup = this._searchQuery(query, opts);
            const recalled = sameIndex && keys.length && lookup.isCurrent() ? await this._recall(snapshot, keys) : null;
            const notes = recalled?.size === keys.length ? recalled : await this._search(snapshot, lookup);
            return {snapshot, notes};
        });
    }

    excerpt(address, markdown, query) {
        const [, scope, name] = /^memory:\/\/(computer|project)\/(.+)$/.exec(address) || [];
        const entry = scope && this._noteCache.get(GLib.build_filenamev([this.directories[scope], name]));
        return excerptMemoryNote(markdown, query, entry?.markdown === markdown ? entry : null);
    }

    clearCache() {
        this._noteCache.clear();
        this._cacheGeneration++;
    }

    async _readSearchNote(path) {
        const generation = this._cacheGeneration;
        let info;
        try {
            info = await queryInfo(path, NOTE_METADATA_QUERY);
        } catch (error) {
            this._noteCache.delete(path);
            throw error;
        }
        const cached = this._noteCache.get(path);
        // Discard stale entries even if a replacement is missing or a symlink.
        this._noteCache.delete(path);
        rejectSymlink(info, '文件');
        if (!info) return null;
        if (info.get_file_type() !== Gio.FileType.REGULAR) throw new Error('无法读取记忆文件');
        if (info.get_size() > MAX_NOTE_BYTES) throw new Error('记忆文件超过大小上限');

        const metadata = metadataSignature(info);
        if (metadata !== null && cached?.metadata === metadata) {
            this._noteCache.set(path, cached);
            return cached;
        }
        const markdown = await read(path);
        const after = await queryInfo(path, NOTE_METADATA_QUERY);
        rejectSymlink(after, '文件');
        if (markdown === null || !after || after.get_file_type() !== Gio.FileType.REGULAR || after.get_size() > MAX_NOTE_BYTES ||
            (metadata !== null && metadataSignature(after) !== metadata)) {
            throw new Error('读取期间记忆文件已变化');
        }
        const entry = {metadata, markdown, ...parseNote(markdown)};
        if (metadata !== null && generation === this._cacheGeneration) {
            this._noteCache.set(path, entry);
            if (this._noteCache.size > MAX_CACHED_NOTES) {
                this._noteCache.delete(this._noteCache.keys().next().value);
            }
        }
        return entry;
    }

    _searchQuery(query, {previousReferences = [], isCurrent = () => true} = {}) {
        const terms = queryTerms(query);
        const prior = new Set(isMemoryFollowup(query) ? previousReferences : []);
        const targets = new Set(normalize(query).match(/[a-z0-9_:/-]+\.md\b/g) || []);
        const identifiers = identifierTerms(query);
        return {terms, prior, targets, identifiers, isCurrent};
    }

    search(snapshot, query, opts) {
        const lookup = this._searchQuery(query, opts);
        return this._readConsistently(async () => {
            if ((!lookup.terms.length && !lookup.prior.size && !lookup.targets.size) || !lookup.isCurrent()) return new Map();
            const current = await this._readSnapshot();
            const notes = new Map([...current.notes].filter(([address]) => snapshot.notes.has(address)));
            return this._search({...current, notes}, lookup);
        });
    }

    async _search(snapshot, {terms, prior, targets, identifiers, isCurrent}) {
        if ((!terms.length && !prior.size && !targets.size) || !isCurrent()) return new Map();
        const candidates = [];
        const indexLines = Object.fromEntries(SCOPES.map(scope =>
            [scope, (snapshot.indexes[scope] || '').split('\n')]));
        const notes = [...snapshot.notes].slice(0, 96);
        const errors = [];
        const directories = new Map();
        const checkScopeDirectories = async scope => {
            for (const path of scope === 'computer'
                ? [this.root] : [this.root, this.projects, this.directories.project]) {
                if (!directories.has(path)) directories.set(path, checkDirectory(path));
                await directories.get(path);
            }
        };
        let next = 0;
        const searchNotes = async () => {
            while (next < notes.length && isCurrent() && !errors.length) {
                const index = next++;
                const [address, {scope, name}] = notes[index];
                const subjectLines = (indexLines[scope] || []).filter(line => line.includes('](' + name + ')'))
                    .map(line => line.replace(/\[[^\]]*\]\(([a-zA-Z0-9_-]+\.md)\)/g,
                        (link, target) => target === name ? link : ''));
                const subject = termFrequencies([name, ...subjectLines].join(' '));
                const exact = targets.has(normalize(name)) || targets.has(normalize(address));
                const referenced = prior.has(address);
                try {
                    if (!SCOPES.includes(scope) || !TOPIC.test(name)) throw new Error('无效的记忆地址');
                    await checkScopeDirectories(scope);
                    const path = GLib.build_filenamev([this.directories[scope], name]);
                    const entry = await this._readSearchNote(path);
                    if (entry) candidates.push({index, address, scope, subject, exact, referenced, ...entry});
                } catch (error) {
                    if (referenced || exact || terms.some(term => subject.frequencies.has(term))) errors.push({index, error});
                }
            }
        };
        await Promise.all(Array.from({length: Math.min(SEARCH_CONCURRENCY, notes.length)}, searchNotes));
        if (!isCurrent()) return new Map();
        if (errors.length) throw errors.sort((a, b) => a.index - b.index)[0].error;

        const count = candidates.length;
        const averageBody = candidates.reduce((sum, note) => sum + note.body.length, 0) / (count || 1);
        const stats = terms.map(term => {
            const df = candidates.filter(({subject, headings, body}) =>
                subject.frequencies.has(term) || headings.frequencies.has(term) || body.frequencies.has(term)).length;
            return {term, idf: Math.log(1 + (count - df + 0.5) / (df + 0.5)), df};
        });
        const matches = [];
        for (const note of candidates) {
            let lexical = 0;
            let hits = 0;
            let strongHit = false;
            for (const {term, idf, df} of stats) {
                const subject = bm25Field(note.subject, term);
                const heading = bm25Field(note.headings, term);
                const body = bm25Field(note.body, term, averageBody);
                if (!subject && !heading && !body) continue;
                hits++;
                lexical += idf * (2.5 * subject + 1.5 * heading + body);
                const rare = df <= Math.max(1, count / 2);
                if (subject || heading || (rare && (identifiers.has(term) || note.identifiers.has(term) ||
                    (terms.length > 1 && (/^\p{Script=Han}/u.test(term) || term.length >= 4))))) strongHit = true;
            }
            if (!note.referenced && !note.exact && !strongHit && hits < 2) continue;
            const score = lexical * (note.scope === 'project' ? 1.1 : 1);
            matches.push({...note, score});
        }
        matches.sort((a, b) => Number(b.referenced) - Number(a.referenced) ||
            Number(b.exact) - Number(a.exact) || b.score - a.score || a.index - b.index);
        return new Map(matches.slice(0, 3).map(({address, markdown}) => [address, markdown]));
    }

    async validateIndex(scope, edits, snapshot) {
        const changes = new Map(edits.filter(edit => edit.scope === scope).map(edit => [edit.name, edit]));
        if (!changes.size) return;
        const currentIndex = await read(this.path(scope, INDEX));
        if (currentIndex !== snapshot.indexes[scope]) throw new MemoryEditError('记忆索引已被编辑，请读取最新索引后重试');
        const indexEdit = changes.get(INDEX);
        const links = topicLinks(indexEdit ? indexEdit.markdown : currentIndex);
        if (links.size > 48) throw new MemoryEditError('记忆索引最多链接 48 篇主题，请合并旧主题');
        for (const [name, edit] of changes) {
            if (name === INDEX) continue;
            if (edit.markdown === null && links.has(name)) {
                throw new MemoryEditError('删除主题时，请同时从 MEMORY.md 移除链接：' + name);
            }
            if (edit.markdown !== null && !links.has(name)) {
                throw new MemoryEditError('请在 MEMORY.md 添加主题的相对链接：' + name);
            }
        }
        if (indexEdit) {
            for (const name of links) {
                const target = changes.get(name);
                if ((target ? target.markdown : await read(this.path(scope, name))) === null) {
                    throw new MemoryEditError('MEMORY.md 的主题链接没有对应文件：' + name);
                }
            }
        }
    }

    edit(snapshot, recalled, response, isCurrent) {
        return serial(async () => {
            if (!isCurrent()) return [];
            const changes = parse(response);
            if (!changes.length) {
                await this._recoverIfPending();
                return [];
            }
            ensureDirectory(this.root);
            return this._withWriterLock(() => this._editLocked(snapshot, recalled, changes, isCurrent));
        });
    }

    async _editLocked(snapshot, recalled, changes, isCurrent) {
        await this._recover();
        if (!isCurrent()) return [];
        if (changes.length > MAX_CHANGES) throw new Error('单次记忆修改过多');
        const edits = [];
        const seen = new Set();
        for (const {scope, name, markdown: requestedMarkdown} of changes) {
            const markdown = requestedMarkdown === '' ? '\n' : requestedMarkdown;
            const path = this.path(scope, name);
            const address = `memory://${scope}/${name}`;
            if (seen.has(path) || (markdown !== null &&
                (typeof markdown !== 'string' || markdown.includes('\0') || encoder.encode(markdown).length > MAX_NOTE_BYTES))) {
                throw new Error('无效的记忆修改');
            }
            seen.add(path);
            const before = name === INDEX ? snapshot.indexes[scope] : recalled.get(address) ?? null;
            if (await read(path) !== before) throw new Error('记忆已被编辑，请基于最新版本重试');
            if (before !== markdown) edits.push({scope, name, before, markdown});
        }
        if (!edits.length || !isCurrent()) return [];
        for (const scope of SCOPES) await this.validateIndex(scope, edits, snapshot);
        if (!isCurrent()) return [];
        if (edits.some(edit => edit.scope === 'project')) {
            ensureDirectory(this.projects);
            ensureDirectory(this.directories.project);
        }
        const journal = JSON.stringify({projectId: this.projectId, edits});
        if (encoder.encode(journal).length > MAX_JOURNAL_BYTES) throw new Error('记忆事务过长');
        await replace(this.journal, journal);
        if (await this._recover() !== true) {
            throw new MemoryEditError('记忆提交遇到冲突或损坏，待恢复内容已归档');
        }
        const committed = edits.map(({scope, name, markdown}) => ({
            address: `memory://${scope}/${name}`,
            kind: markdown === null ? 'deleted' : 'updated',
        }));
        const deleted = new Set(committed.filter(change => change.kind === 'deleted').map(change => change.address));
        for (const {scope, name, before, markdown} of edits) {
            if (name !== INDEX) continue;
            const remaining = topicLinks(markdown);
            for (const topic of topicLinks(before)) {
                const address = `memory://${scope}/${topic}`;
                if (!remaining.has(topic) && !deleted.has(address) &&
                    GLib.file_test(this.path(scope, topic), GLib.FileTest.EXISTS)) {
                    committed.push({address, kind: 'unindexed'});
                }
            }
        }
        return committed;
    }
}
