import test from 'node:test';
import assert from 'node:assert/strict';
import {importLegacyPiSessionWithIo, SessionStoreEngine} from '../core/sessionEngine.js';
import {
    appendCardText,
    applyToolTraceEventToCard,
    getToolTraceIndex,
    partitionToolDotsForLayout,
    updateDisplayPreview,
} from '../core/renderScheduler.js';
import {registerGiMocks} from './helpers/giMockLoader.js';

registerGiMocks();
const {TracePanelController} = await import('../ui/tracePanel.js');
const {renderCardBodyIncremental} = await import('../ui/markdownRenderer.js');
const {attachTurnWatchdog} = await import('../runtime/processManager.js');
const {OpenAIAdapter} = await import('../backends/openaiAdapter.js');
const {TurnController} = await import('../core/turnController.js');
const GLib = globalThis.__qcMockGLib;
const St = globalThis.__qcMockSt;

function sessionFixture(id, options = {}) {
    const files = new Map();
    const writes = [];
    const io = {
        async exists(path) { return files.has(path); },
        async readText(path) { return files.get(path) ?? ''; },
        async replaceFile(path, body) {
            writes.push(['replace', path, body]);
            files.set(path, body);
        },
        async appendLine(path, line) {
            writes.push(['append', path, line]);
            files.set(path, (files.get(path) ?? '') + (line.endsWith('\n') ? line : line + '\n'));
        },
    };
    const open = () => new SessionStoreEngine(id, {sessionsRootDir: '/round7', io, ...options});
    return {files, writes, io, open};
}

test('multibyte sessions compact below count limits and restart at the retained whole-turn tail', async () => {
    const {files, writes, open} = sessionFixture('bytes', {maxHotBytes: 4096, maxArchiveBytes: 8192});
    const store = open();
    await store.load();
    // Each turn fits hot alone. A second turn forces a byte-only compaction.
    for (let turn = 0; turn < 12; turn++) {
        for (const [suffix, role] of [['q', 'user'], ['a', 'assistant']]) {
            assert.equal((await store.appendMessage({
                id: `${turn}${suffix}`, role, content: '中😀'.repeat(200),
            })).ok, true);
            assert.ok(Buffer.byteLength(files.get(store.jsonlPath)) <= 4096);
            assert.ok(Buffer.byteLength(files.get(store.archivePath) ?? '') <= 8192);
        }
    }
    const lastArchive = writes.findLastIndex(([, path]) => path === store.archivePath);
    assert.equal(writes[lastArchive][0], 'replace');
    assert.deepEqual(writes.slice(lastArchive, lastArchive + 3).map(([, path]) => path),
        [store.archivePath, store.jsonlPath, store.metaPath]);
    const archive = files.get(store.archivePath).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(archive.map(message => message.id), ['9q', '9a', '10q', '10a']);
    assert.equal(store.archiveIndex.length, archive.length);
    store.release();

    const reopened = open();
    await reopened.load();
    const {messages} = await reopened.loadFullLogicalHistory();
    assert.deepEqual(messages.map(message => message.id), ['9q', '9a', '10q', '10a', '11q', '11a']);
    reopened.release();
});

test('restart repairs a byte compaction interrupted between archive and hot writes', async () => {
    const options = {maxHotBytes: 4096, maxArchiveBytes: 8192, maxWriteRetries: 0};
    const {files, io, open} = sessionFixture('crashed', options);
    const store = open();
    await store.load();
    for (const id of ['first', 'second']) {
        assert.equal((await store.appendMessage({id, role: 'user', content: '中'.repeat(850)})).ok, true);
    }
    const replaceFile = io.replaceFile;
    io.replaceFile = async (path, body) => {
        if (path === store.jsonlPath) throw new Error('crash before the hot snapshot is replaced');
        return replaceFile(path, body);
    };
    assert.equal((await store.appendMessage({id: 'uncommitted', role: 'user', content: '中'.repeat(850)})).ok, false);
    store.release();

    // A different coordinator key simulates starting a fresh process from these files.
    const restart = sessionFixture('crash_restart', options);
    const reopened = restart.open();
    for (const field of ['archivePath', 'jsonlPath', 'metaPath']) {
        restart.files.set(reopened[field], files.get(store[field]));
    }
    await reopened.load();
    assert.equal((await reopened.flush()).ok, true);
    assert.deepEqual((await reopened.loadFullLogicalHistory()).messages.map(record => record.id), ['first', 'second']);
    assert.ok(Buffer.byteLength(restart.files.get(reopened.jsonlPath)) <= 4096);
    reopened.release();
    const again = restart.open();
    await again.load();
    assert.deepEqual((await again.loadFullLogicalHistory()).messages.map(record => record.id), ['first', 'second']);
    again.release();
});

test('oversized JSONL remains intact and complete across load, paging, export and a rejected rewrite', async () => {
    const {files, open} = sessionFixture('legacy', {maxHotBytes: 4096, maxArchiveBytes: 4096, maxWriteRetries: 0});
    const store = open();
    const row = revision => JSON.stringify({
        id: 'm' + revision, revision, role: 'user', content: '旧'.repeat(950),
    }) + '\n';
    const archive = [1, 2, 3].map(row).join('');
    const hot = [4, 5, 6].map(row).join('');
    files.set(store.archivePath, archive);
    files.set(store.jsonlPath, hot);
    await store.load();
    const history = await store.loadFullLogicalHistory();
    assert.deepEqual(history.messages.map(message => message.revision), [1, 2, 3, 4, 5, 6]);
    assert.equal((await store.loadArchivedHistoryPage()).messages.length, 3);
    assert.equal(store.rewindFromUserMessage('m3').ok, false);
    assert.equal((await store.appendMessage({id: 'new', role: 'user', content: 'test'})).ok, false);
    assert.equal(files.get(store.archivePath), archive);
    assert.equal(files.get(store.jsonlPath), hot);
    store.release();
});

test('records from the previous production writer remain exportable past the default line cap', async () => {
    const {files, open} = sessionFixture('legacy_line');
    const store = open();
    const original = '中'.repeat(200_000);
    files.set(store.jsonlPath, JSON.stringify({id: 'legacy-line', role: 'user', content: original}) + '\n');
    await store.load();
    assert.equal((await store.loadFullLogicalHistory()).messages[0].content, original);
    assert.equal(store.rewindFromUserMessage('legacy-line').ok, false);
    assert.match(files.get(store.jsonlPath), /^\{"id":"legacy-line"/);
    store.release();
});

test('immutable records are shared across holders and a released clean snapshot is evicted after its write drains', async () => {
    const {io, open} = sessionFixture('holders');
    const first = open();
    const second = open();
    await first.load();
    await second.load();
    const append = io.appendLine;
    let unblock;
    const gate = new Promise(resolve => { unblock = resolve; });
    io.appendLine = async (...args) => {
        await gate;
        return append(...args);
    };
    const write = first.appendMessage({id: 'first', role: 'user', content: [{type: 'text', text: 'immutable'}]});
    const original = first.messages[0];
    assert.strictEqual(second.messages[0], original);
    assert.ok(Object.isFrozen(original.content[0]));
    first.release();
    second.release();
    unblock();
    assert.equal((await write).ok, true);
    const reopened = open();
    await reopened.load();
    assert.notStrictEqual(reopened.messages[0], original);
    assert.equal(reopened.messages[0].content[0].text, 'immutable');
    reopened.release();
});

test('a rejected archive append is deduplicated on retry and its eviction batch survives release', async () => {
    const {io, files, open} = sessionFixture('retry', {maxHotBytes: 4096, maxWriteRetries: 0});
    const store = open();
    await store.load();
    await store.appendMessage({id: 'old', role: 'user', content: '中'.repeat(900)});
    const append = io.appendLine;
    io.appendLine = async (path, row) => {
        await append(path, row);
        if (path === store.archivePath) throw new Error('archive append failed after writing complete lines');
    };
    assert.equal((await store.appendMessage({id: 'new', role: 'user', content: '中'.repeat(900)})).ok, false);
    store.release();
    const reopened = open();
    await reopened.load();
    assert.equal(reopened.hasUnsavedChanges, true);
    assert.deepEqual((await reopened.loadFullLogicalHistory()).messages.map(m => m.id), ['old', 'new']);
    io.appendLine = append;
    assert.equal((await reopened.retryFailedWrites()).ok, true);
    assert.deepEqual(files.get(reopened.archivePath).trim().split('\n').map(line => JSON.parse(line).id), ['old']);
    assert.equal(reopened.hasUnsavedChanges, false);
    reopened.release();
});

test('tool lookups stay actor-free until render, dots stay folded, and ACK matches the pending request', t => {
    const tracePanel = new TracePanelController({});
    const BaseButton = St.Button;
    let allocated = 0;
    t.after(() => { St.Button = BaseButton; });
    St.Button = class extends BaseButton {
        constructor(props) { super(props); allocated++; }
        connect() {}
        add_style_class_name() {}
        remove_style_class_name() {}
    };
    const card = {role: 'assistant', toolNodes: [], dirtyToolNodeIds: new Set(), dirty: {}};
    const dispatch = event => applyToolTraceEventToCard(card, event, {
        findOrCreateNode: (target, info) => tracePanel.findOrCreateToolNode(target, info),
    });
    for (let i = 0; i < 1000; i++) dispatch({type: 'tool_execution_start', toolCallId: `tool-${i}`});
    const q = dispatch({type: 'permission_request', requestId: 'question',
        toolName: 'AskUserQuestion', isQuestion: true}).node;
    assert.strictEqual(dispatch({type: 'tool_execution_start', requestId: 'question',
        toolCallId: 'question-tool', toolName: 'AskUserQuestion'}).node, q);
    card.selectedNodeId = null;
    const orphan = dispatch({type: 'tool_execution_end', requestId: 'question', toolCallId: 'unrelated'}).node;
    assert.notStrictEqual(orphan, q);
    assert.equal(getToolTraceIndex(card).byRequestId.get('question'), q);
    assert.equal(tracePanel.hasPendingApprovalNodes(card), true);
    assert.equal(allocated, 0);

    // Substitute only the surrounding header fixture. Dot mounting is production code.
    tracePanel.ensureCardTraceHeader = target => {
        target.traceBox ??= new St.BoxLayout();
        target.toolDotsBox ??= new St.BoxLayout();
    };
    tracePanel.updateCardActivity(card);
    assert.equal(allocated, 9);
    assert.equal(card.toolDotsBox.children.length, 9);
    assert.ok(q.dotBtn);
    dispatch({type: 'permission_resolved', requestId: 'question', toolCallId: 'unrelated', decision: 'allow'});
    assert.equal(tracePanel.hasPendingApprovalNodes(card), true);
    dispatch({type: 'permission_resolved', requestId: 'question', toolCallId: 'question-tool', decision: 'modify'});
    assert.equal(tracePanel.hasPendingApprovalNodes(card), false);
    assert.equal(q.approvalPhase, 'resolved');
    tracePanel.updateCardActivity(card);
    assert.equal(card.toolDotsBox.children.length, 9);
});

test('UTF-8 boundary survives mixed-width appends, split surrogates, expansion and replacement', () => {
    const state = {};
    const samples = ['ab\ud83d', 'ab😀', 'ab😀中', 'ab😀中'.padEnd(2000, 'a'),
        'ab😀中'.padEnd(2000, 'a') + '界'.repeat(1000), 'é\ud800x中'];
    for (const value of samples) {
        const result = updateDisplayPreview(state, value, 8);
        assert.equal(result.fullByteLength, Buffer.byteLength(value));
        let exact = '';
        for (const point of value) {
            if (Buffer.byteLength(exact + point) > 8) break;
            exact += point;
        }
        assert.equal(result.sourcePreview, exact);
        assert.equal(updateDisplayPreview(state, value, 8, true).sourcePreview, value);
    }
});

test('saturated Markdown reuses the same parser result and updates the size notice', () => {
    const card = {role: 'assistant', bodyBox: new St.BoxLayout(), text: '中'.repeat(35_000)};
    const render = isFinal => renderCardBodyIncremental(card, {markdownEnabled: true, isFinal});
    render(false);
    const first = card.renderState.parsedPreview;
    const firstNotice = card.renderState.noticeLabel.text;
    const parser = card.renderState.streamParser;
    const update = parser.update.bind(parser);
    let calls = 0;
    parser.update = (...args) => { calls++; return update(...args); };
    appendCardText(card, '🦊'.repeat(1000));
    render(false);
    assert.equal(calls, 0);
    assert.strictEqual(card.renderState.parsedPreview, first);
    assert.notEqual(card.renderState.noticeLabel.text, firstNotice);
    render(true);
    assert.equal(calls, 1);
});

function mockClock(t) {
    let now = 0;
    let nextId = 1;
    const timers = new Map();
    const operations = [];
    const replace = properties => {
        for (const [key, fn] of Object.entries(properties)) {
            const previous = GLib[key];
            GLib[key] = fn;
            t.after(() => { GLib[key] = previous; });
        }
    };
    const addTimer = (delay, callback) => {
        const id = nextId++;
        operations.push(['add', id, delay]);
        timers.set(id, {due: now + delay, callback});
        return id;
    };
    replace({
        get_monotonic_time: () => now * 1000,
        timeout_add: (_priority, ms, callback) => addTimer(ms, callback),
        timeout_add_seconds: (_priority, sec, callback) => addTimer(sec * 1000, callback),
        source_remove: id => { operations.push(['remove', id]); return timers.delete(id); },
    });
    return {
        operations, timers,
        advance(ms) {
            now += ms;
            for (const [id, timer] of [...timers]) {
                if (timer.due <= now && timers.delete(id)) timer.callback();
            }
        },
    };
}

test('watchdog advances deadlines without source churn and shortens phases without touching total timer', t => {
    const clock = mockClock(t);
    const turn = {};
    const turns = {isCurrent: () => true, finalizeTurn: () => {}};
    attachTurnWatchdog({turns, turn, getSessionContextConfig: () => ({}),
        initialTimeoutSec: 2, totalTurnTimeoutSec: 5});
    clock.advance(1500);
    for (let i = 0; i < 1000; i++) turn.resetWatchdog();
    assert.equal(clock.operations.length, 2);
    clock.advance(500);
    assert.equal(clock.operations.at(-1)[2], 1500);
    assert.equal(turn.timedOut, undefined);
    turn.setWatchdogPhase(1, 'tool timeout', 'tool_execution');
    assert.deepEqual([...clock.timers.values()].map(timer => timer.due), [5000, 3000]);
    clock.advance(1000);
    assert.equal(turn.timedOutPhase, 'tool_execution');
    assert.equal(clock.timers.size, 0);
});

test('pausing the phase for approval leaves the total deadline in force', t => {
    const clock = mockClock(t);
    const turn = {pendingApprovals: new Set()};
    const turns = {isCurrent: () => true, finalizeTurn: () => {}};
    attachTurnWatchdog({turns, turn, getSessionContextConfig: () => ({}),
        initialTimeoutSec: 1, totalTurnTimeoutSec: 3});
    turn.pendingApprovals.add('req');
    turn.pauseWatchdog();
    turn.resetWatchdog();
    assert.equal(turn.watchdogPhase, 'approval_wait');
    assert.equal(clock.timers.size, 1);
    clock.advance(3000);
    assert.equal(turn.timedOutPhase, 'total_turn');
    assert.equal(clock.timers.size, 0);
});

test('OpenAI keeps comment-only SSE from extending the idle deadline using a socket-free stream', async t => {
    const clock = mockClock(t);
    const {open} = sessionFixture('openai');
    const store = open();
    await store.load();
    t.after(() => store.release());
    const turns = new TurnController(() => {});
    const adapter = new OpenAIAdapter({turns, store, emitEvent() {}});
    const baseUrl = 'https://example.test/v1';
    adapter.initialize({baseUrl, chatUrl: baseUrl + '/chat/completions', modelId: 'mock', apiKey: 'test'}, {
        openaiBaseUrl: baseUrl, openaiModel: 'mock', openaiApiKey: 'test',
    });
    let read;
    const stream = {
        read_bytes_async(_size, _priority, _cancel, cb) { read = cb; },
        read_bytes_finish(bytes) { return new GLib.Bytes(Buffer.from(bytes)); },
        close_async() {},
    };
    adapter._httpSession.send_async = (msg, _priority, _cancel, callback) => {
        msg.get_status = () => 200;
        queueMicrotask(() => callback(adapter._httpSession, stream));
    };
    adapter._httpSession.send_finish = result => result;
    await adapter.sendMessage({text: 'test', timeouts: {
        connectTimeoutSec: 5, firstByteTimeoutSec: 2, streamIdleTimeoutSec: 1, totalTurnTimeoutSec: 10,
    }});
    const turn = turns.activeTurn;
    assert.equal(typeof read, 'function');
    read(stream, ': first payload\n\n');
    clock.advance(600);
    read(stream, 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
    clock.advance(400);
    assert.equal(turn.timedOut, false);
    read(stream, ': comment only\n\n');
    clock.advance(600);
    assert.equal(turn.timedOutPhase, 'stream_idle');
    assert.equal(clock.timers.size, 0);
    await store.flush();
});

test('hot append retry after write-then-error and partial-write-then-error replaces atomically within byte cap', async () => {
    for (const partialWrite of [false, true]) {
        const {files, io, open} = sessionFixture(`append_retry_${partialWrite}`, {
            maxHotBytes: 4096,
            maxWriteRetries: 1,
            retryDelayMs: 0,
        });
        const store = open();
        await store.load();
        const origAppend = io.appendLine;
        let attempts = 0;
        io.appendLine = async (file, line) => {
            attempts++;
            if (file === store.jsonlPath && attempts === 1) {
                if (partialWrite) {
                    files.set(file, (files.get(file) ?? '') + '{"id":"truncated');
                } else {
                    await origAppend(file, line);
                }
                throw new Error('simulated post-write close error');
            }
            return origAppend(file, line);
        };
        const res = await store.appendMessage({id: 'm-big', role: 'user', content: 'A'.repeat(2500)});
        assert.equal(res.ok, true);
        const body = files.get(store.jsonlPath);
        assert.ok(Buffer.byteLength(body) <= 4096);
        assert.equal(body.trim().split('\n').length, 1);
        assert.equal(JSON.parse(body.trim()).id, 'm-big');
        store.release();

        const reopened = open();
        await reopened.load();
        assert.deepEqual(reopened.messages.map(m => m.id), ['m-big']);
        reopened.release();
    }
});

test('combined archive+hot planner rejects oversized turn explicitly instead of dropping opening user prompt', async () => {
    const {files, open} = sessionFixture('combined_turn_cap', {
        maxHotBytes: 4096,
        maxArchiveBytes: 4096,
        maxWriteRetries: 0,
    });
    const store = open();
    await store.load();
    assert.equal((await store.appendMessage({id: 'u1', role: 'user', content: 'U'.repeat(2500)})).ok, true);
    assert.equal((await store.appendMessage({id: 'a1', role: 'assistant', content: 'A'.repeat(2500)})).ok, true);
    const rejected = await store.appendMessage({id: 'a2', role: 'assistant', content: 'B'.repeat(2500)});
    assert.equal(rejected.ok, false);
    assert.equal(rejected.policyRejected, true);
    assert.equal(store.hasUnsavedChanges, false);
    store.release();

    const reopened = open();
    await reopened.load();
    const logical = await reopened.loadFullLogicalHistory();
    assert.deepEqual(logical.messages.map(m => m.id), ['u1', 'a1']);
    assert.equal(JSON.parse(files.get(reopened.archivePath).trim()).id, 'u1');
    reopened.release();
});

test('coordinator-owned failedWrites survive incremental writes and release across two store handles', async () => {
    const {io, open} = sessionFixture('dual_handles', {maxWriteRetries: 0});
    const a = open();
    const b = open();
    await a.load();
    await b.load();
    const origAppend = io.appendLine;
    io.appendLine = async (file, line) => {
        if (line.includes('"id":"fail-a"')) throw new Error('disk failure on A');
        return origAppend(file, line);
    };
    const writeA = a.appendMessage({id: 'fail-a', role: 'user', content: 'A'});
    const writeB = b.appendMessage({id: 'ok-b', role: 'assistant', content: 'B'});
    assert.equal((await writeA).ok, false);
    assert.equal((await writeB).ok, true);
    assert.equal((await a.flush()).ok, false);
    assert.equal((await b.flush()).ok, false);
    assert.equal(b.hasUnsavedChanges, true);
    b.release();
    assert.equal(a.hasUnsavedChanges, true);
    io.appendLine = origAppend;
    assert.equal((await a.retryFailedWrites()).ok, true);
    assert.equal(a.hasUnsavedChanges, false);
    a.release();
});

test('updateTraceHint, collapsed dot cap, approval/execution separation, and legacy import release work end-to-end', async t => {
    const BaseButton = St.Button;
    t.after(() => { St.Button = BaseButton; });
    St.Button = class extends BaseButton {
        connect() {}
        add_style_class_name() {}
        remove_style_class_name() {}
    };
    const tracePanel = new TracePanelController({});
    const card = {
        role: 'assistant',
        toolNodes: [],
        dirtyToolNodeIds: new Set(),
        dirty: {},
        traceBox: new St.BoxLayout(),
        toolDotsBox: new St.BoxLayout(),
        foldedDotsBtn: new St.Button({label: ''}),
        traceHintLabel: new St.Label({text: ''}),
        drawerTitle: new St.Label({text: ''}),
        drawerSummary: new St.Label({text: ''}),
        drawerBody: new St.Label({text: ''}),
        drawerActions: new St.BoxLayout(),
        allowBtn: new St.Button({label: ''}),
        denyBtn: new St.Button({label: ''}),
        alwaysBtn: new St.Button({label: ''}),
        questionFormBox: new St.BoxLayout(),
        questionActions: new St.BoxLayout(),
        skipAnswerBtn: new St.Button({label: ''}),
    };
    tracePanel.ensureCardTraceHeader = () => {};
    tracePanel.ensureCardDetailDrawer = () => {};

    const dispatch = event => applyToolTraceEventToCard(card, event, {
        findOrCreateNode: (target, info) => tracePanel.findOrCreateToolNode(target, info),
    });

    dispatch({type: 'tool_execution_start', toolCallId: 'tc-run', toolName: 'Bash', summary: 'ls'});
    tracePanel.updateCardActivity(card);
    assert.match(card.traceHintLabel.text, /Bash/);

    card.hoveredNodeId = card.toolNodes[0].id;
    tracePanel.updateTraceHint(card);
    card.hoveredNodeId = null;
    card.selectedNodeId = null;
    tracePanel.updateTraceHint(card);
    assert.match(card.traceHintLabel.text, /正在执行 Bash/);

    dispatch({type: 'tool_execution_end', toolCallId: 'tc-run', toolName: 'Bash', isError: false});
    tracePanel.updateTraceHint(card);
    assert.match(card.traceHintLabel.text, /1 项工具/);

    // Mismatched requestId on tool_execution_end never mutates an unrelated pending node,
    // and expired approval cannot be revived by late permission_resolved.
    const pendingNode = dispatch({
        type: 'permission_request',
        requestId: 'req-exp',
        toolCallId: 'tc-exp',
        toolName: 'Bash',
    }).node;
    dispatch({
        type: 'tool_execution_end',
        requestId: 'req-other',
        toolCallId: 'tc-exp',
        isError: false,
    });
    assert.equal(pendingNode.status, 'pending_approval');

    pendingNode.approvalPhase = 'expired';
    setToolTraceStatusFallback(card, pendingNode);
    dispatch({
        type: 'permission_resolved',
        requestId: 'req-exp',
        toolCallId: 'tc-exp',
        decision: 'allow',
    });
    assert.equal(pendingNode.status, 'denied');
    assert.equal(pendingNode.approvalPhase, 'expired');

    // Collapsed dot budget stays bounded even with 12 simultaneous pending approvals.
    for (let i = 0; i < 12; i++) {
        dispatch({type: 'permission_request', requestId: `req-many-${i}`, toolCallId: `tc-many-${i}`, toolName: 'Bash'});
    }
    const folded = partitionToolDotsForLayout(card.toolNodes, {
        maxVisible: 10,
        selectedNodeId: card.selectedNodeId,
        trace: getToolTraceIndex(card),
    });
    assert.equal(folded.isFolded, true);
    assert.ok(folded.visibleNodes.length <= 10);
    tracePanel.updateCardActivity(card);
    assert.ok(card.mountedToolDots.size <= 10);
    assert.equal(card.foldedDotsBtn.visible, true);

    function setToolTraceStatusFallback(targetCard, node) {
        node.status = 'denied';
        node.approvalState = 'timed_out';
        getToolTraceIndex(targetCard);
    }
});

test('duplicate-heavy file heals without sticky lock, rewind/undo roll back archive on failure, and released handles reject ops', async t => {
    const {files, io, open} = sessionFixture('heal_and_rollback', {maxHotBytes: 4096, maxArchiveBytes: 4096, maxWriteRetries: 0});
    const dupStore = open();
    const dupLine = JSON.stringify({id: 'dup-1', revision: 1, role: 'user', content: '去重测试'.repeat(30)}) + '\n';
    files.set(dupStore.jsonlPath, dupLine.repeat(25));
    await dupStore.load();
    await dupStore.flush();
    assert.equal((await dupStore.appendMessage({id: 'after-dup', role: 'assistant', content: 'ok'})).ok, true);
    dupStore.release();
    await assert.rejects(() => dupStore.appendMessage({id: 'after-release', role: 'user', content: 'no'}));
    assert.equal(dupStore.rewindFromUserMessage('dup-1').ok, false);

    // Gated load + release pins coordinator until settled, and legacy import releases its handle cleanly.
    let unblockRead;
    const gate = new Promise(resolve => { unblockRead = resolve; });
    const origExists = io.exists;
    io.exists = async file => {
        if (file.endsWith('messages.jsonl')) await gate;
        return origExists(file);
    };
    const gated = open();
    const loadPromise = gated.load();
    gated.release();
    unblockRead();
    await loadPromise;
    await assert.rejects(() => gated.load());
    io.exists = origExists;

    const legacySrc = '/round7/legacy-pi.jsonl';
    files.set(legacySrc, JSON.stringify({role: 'user', content: 'legacy hi'}) + '\n');
    const imported = await importLegacyPiSessionWithIo({
        sourceFilePath: legacySrc,
        targetSessionId: 'legacy_imported',
        sessionsRootDir: '/round7',
        io,
    });
    assert.equal(imported.ok, true);
    const reopenedImported = new SessionStoreEngine('legacy_imported', {sessionsRootDir: '/round7', io});
    await reopenedImported.load();
    assert.equal(reopenedImported.messages.length, 1);
    reopenedImported.release();

    // Archive rewind succeeds, then undo fails on hot replace after archive rewrite: archive rolls back too.
    const rw = new SessionStoreEngine('rw_atomic', {sessionsRootDir: '/round7', io, maxHotMessages: 4, maxWriteRetries: 0});
    await rw.load();
    for (let i = 1; i <= 4; i++) {
        await rw.appendMessage({id: `u${i}`, role: 'user', content: `Q${i}`});
        await rw.appendMessage({id: `a${i}`, role: 'assistant', content: `A${i}`});
    }
    const rewindRes = rw.rewindFromUserMessage('u2', {archiveRemoved: true});
    assert.equal(rewindRes.ok, true);
    assert.equal((await rewindRes.writePromise).ok, true);
    const postRewindArchive = files.get(rw.archivePath);
    const postRewindHot = files.get(rw.jsonlPath);

    const origReplace = io.replaceFile;
    io.replaceFile = async (file, body) => {
        if (file === rw.jsonlPath) throw new Error('inject hot failure on undo');
        return origReplace(file, body);
    };
    const undoRes = rw.undoLastRewind();
    assert.equal(undoRes.ok, true);
    assert.equal((await undoRes.writePromise).ok, false);
    assert.equal(files.get(rw.archivePath), postRewindArchive);
    assert.equal(files.get(rw.jsonlPath), postRewindHot);
    io.replaceFile = origReplace;
    rw.release();
    void t;
});

test('OpenAI usage-only and repeated finish_reason frames do not extend idle deadline', async t => {
    const clock = mockClock(t);
    const {open} = sessionFixture('openai_meta');
    const store = open();
    await store.load();
    t.after(() => store.release());
    const turns = new TurnController(() => {});
    const adapter = new OpenAIAdapter({turns, store, emitEvent() {}});
    const baseUrl = 'https://example.test/v1';
    adapter.initialize({baseUrl, chatUrl: baseUrl + '/chat/completions', modelId: 'mock', apiKey: 'test'}, {
        openaiBaseUrl: baseUrl, openaiModel: 'mock', openaiApiKey: 'test',
    });
    let read;
    const stream = {
        read_bytes_async(_size, _priority, _cancel, cb) { read = cb; },
        read_bytes_finish(bytes) { return new GLib.Bytes(Buffer.from(bytes)); },
        close_async() {},
    };
    adapter._httpSession.send_async = (msg, _priority, _cancel, callback) => {
        msg.get_status = () => 200;
        queueMicrotask(() => callback(adapter._httpSession, stream));
    };
    adapter._httpSession.send_finish = result => result;
    await adapter.sendMessage({text: 'test', timeouts: {
        connectTimeoutSec: 5, firstByteTimeoutSec: 2, streamIdleTimeoutSec: 1, totalTurnTimeoutSec: 10,
    }});
    const turn = turns.activeTurn;
    read(stream, 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    clock.advance(600);
    read(stream, 'data: {"usage":{"total_tokens":5}}\n\n');
    clock.advance(200);
    read(stream, 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
    clock.advance(500);
    // Repeated finish_reason + usage must NOT reset idle timer past original window indefinitely.
    read(stream, 'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":6}}\n\n');
    clock.advance(700);
    assert.equal(turn.timedOutPhase, 'stream_idle');
    await store.flush();
});
