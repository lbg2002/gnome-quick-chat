import test from 'node:test';
import assert from 'node:assert/strict';
import {OpenAISseParser, utf8ByteLength} from '../runtime/sseParser.js';
import {releaseCardRuntimeReferences} from '../core/renderScheduler.js';
import {SessionStoreEngine} from '../core/sessionEngine.js';
import {BaseBackendAdapter} from '../backends/baseAdapter.js';
import {registerGiMocks} from './helpers/giMockLoader.js';

registerGiMocks();
const {BackendClient} = await import('../backendClient.js');
const {ChatPanelView} = await import('../ui/chatPanel.js');
const {ZCodeAdapter} = await import('../backends/zcodeAdapter.js');
const {CodexAdapter} = await import('../backends/codexAdapter.js');
const {DshAdapter} = await import('../backends/dshAdapter.js');

test('UTF-8 length matches both encoders for ASCII, CJK, emoji and malformed UTF-16', () => {
    for (const input of ['', 'plain text', '随问', '😀', '\ud800', '\udc00', '\udc00\ud800',
        'a\ud800😀字\udc00', '\x7f\x80\u07ff\u0800', '\udbff\udfff']) {
        assert.equal(utf8ByteLength(input), Buffer.byteLength(input));
        assert.equal(utf8ByteLength(input), new TextEncoder().encode(input).byteLength);
    }
});

test('a large fragmented SSE line is scanned once and never encoded while parsing', () => {
    const content = '汉😀'.repeat(45000);
    const prefix = 'data: ' + JSON.stringify({choices: [{delta: {content}}]});
    const parser = new OpenAISseParser();
    const encode = TextEncoder.prototype.encode;
    const charCodeAt = String.prototype.charCodeAt;
    let scannedCodeUnits = 0;
    String.prototype.charCodeAt = function (index) {
        scannedCodeUnits++;
        return charCodeAt.call(this, index);
    };
    TextEncoder.prototype.encode = () => assert.fail('parser encoded text to count bytes');
    try {
        for (let i = 0; i < prefix.length; i += 29) {
            assert.deepEqual(parser.pushText(prefix.slice(i, i + 29)), []);
        }
        assert.ok(scannedCodeUnits <= prefix.length * 2);
        const [delta] = parser.pushText('\n\n');
        assert.equal(delta.textDelta, content);
    } finally {
        TextEncoder.prototype.encode = encode;
        String.prototype.charCodeAt = charCodeAt;
    }
});

test('line caps are independent of read size and preserve DONE, CRLF and byte accounting', () => {
    const limits = {maxEventBytes: 10, maxNonSseBytes: 16};
    const stream = ': first\r\n: second\r\ndata: [DONE]\r\n\r\n: ignored';
    const whole = new OpenAISseParser({limits});
    const expected = whole.pushText(stream);
    assert.deepEqual(expected.map(record => record.type), ['done']);
    for (let split = 1; split < stream.length; split++) {
        const parser = new OpenAISseParser({limits});
        assert.deepEqual([...parser.pushText(stream.slice(0, split)), ...parser.pushText(stream.slice(split))], expected);
        assert.equal(parser.finish().completedCleanly, true);
        assert.deepEqual(parser.pushText('x'.repeat(17)), []);
    }

    const unfinished = new OpenAISseParser({limits});
    assert.deepEqual(unfinished.pushText(':'.padEnd(12, 'x') + '\ud83d'), []);
    assert.deepEqual(unfinished.pushText('\ude00'), []);
    assert.match(unfinished.pushText('!')[0].error, /响应流单段体积超过安全上限/);
    assert.equal(unfinished._lineBuffer.length, 0);

    assert.deepEqual(new OpenAISseParser({limits}).pushText(':'.padEnd(16, 'x') + '\n'), []);
    assert.match(new OpenAISseParser({limits}).pushText(':'.padEnd(17, 'x') + '\n')[0].error,
        /响应流单段体积超过安全上限/);
    assert.deepEqual(new OpenAISseParser({limits}).pushText('data: 汉汉汉\n'), []);
    assert.match(new OpenAISseParser({limits}).pushText('data: 汉汉汉a\n')[0].error, /单条 SSE 事件超过大小上限/);
    assert.deepEqual(new OpenAISseParser({limits}).pushText('汉'.repeat(5) + '\n'), []);
    assert.match(new OpenAISseParser({limits}).pushText('汉'.repeat(5) + 'a\n')[0].error, /非流式响应超过大小上限/);
});

test('releasing a card clears actor and data refs, including a detached approval drawer', () => {
    const cardKeys = ('dotsFlow dotsRow thinkingDot toolDotsBox foldedDotsBtn traceHintLabel drawerTitle ' +
        'drawerCopyBtn drawerCloseBtn drawerSummary drawerExpandBtn questionFormBox renderedQuestionWidgets ' +
        'renderedQuestionNodeId drawerBody drawerActions allowBtn alwaysBtn denyBtn questionActions submitAnswerBtn ' +
        'skipAnswerBtn cancelQuestionBtn replyDetails detailDrawer traceBox bodyBox roleLabel copyBtn continueBtn ' +
        'renderState flushRender scheduleRender syncContinueVisibility').split(' ');
    const nodeKeys = ('dot dotBtn rawInput questionDrafts questionOptionButtons customAnswerEntry input ' +
        'earlyExecutionEnd').split(' ');
    const filled = keys => Object.fromEntries(keys.map(key => [key, {}]));
    const node = filled(nodeKeys);
    const card = filled(cardKeys);
    const cancelled = [];
    let drawerDestroys = 0;
    let cardDestroys = 0;
    Object.assign(card, {
        toolNodes: [node], dirtyToolNodeIds: new Set(['tool']), renderTimer: 1,
        copyBtn: {_copyResetTimer: 2}, drawerCopyBtn: {_copyResetTimer: 3},
        detailDrawer: {get_parent: () => ({}), destroy: () => drawerDestroys++},
        box: {destroy: () => cardDestroys++},
    });
    for (let i = 0; i < 2; i++) {
        releaseCardRuntimeReferences(card, {clearTimer: id => cancelled.push(id)});
    }
    assert.deepEqual(cancelled, [1, 2, 3]);
    assert.equal(drawerDestroys, 1);
    assert.equal(cardDestroys, 1);
    assert.deepEqual(card.toolNodes, []);
    assert.equal(card.dirtyToolNodeIds.size, 0);
    for (const key of cardKeys) assert.equal(card[key], null, key);
    for (const key of nodeKeys) assert.equal(node[key], null, key);
});

test('history mounts use one mapping and clear/dispose invalidate queued scroll callbacks', async () => {
    const msg = {role: 'assistant', text: 'raw', displayText: 'shown', id: 'message', ts: 42,
        thinking: 'thought', turnId: 'turn', replyTo: 'user', modelId: 'model', partial: true,
        memoryReferences: ['note'], taskChoices: ['choice'], taskProgress: {step: 1}};
    const mounts = [];
    const cancelled = [];
    const callbacks = [];
    const adjustment = {upper: 100, lower: 0, value: 10};
    const panel = Object.assign(Object.create(ChatPanelView.prototype), {
        _prependScrollTimerId: 0, _historyMountGen: 0,
        addMessage: (...args) => { mounts.push(args); return {}; },
        _scheduleTimeout: (ms, callback) => {
            assert.equal(ms, 20);
            return callbacks.push(callback);
        },
        _clearTimer: id => cancelled.push(id),
        _cardFactory: {destroyCardActor() {}},
        scroll: {vadjustment: adjustment},
        messagesBox: {destroy_all_children() {}, add_child() {}},
        historyWindow: {
            hasOlder: true, mountedCards: [], allMessages: [msg],
            reset: () => ({initialSlice: [msg]}), registerMountedInitialCards() {},
            planPrependOlderBatch: () => ({slice: [msg]}), commitPrependedBatch: () => [], clear() {},
        },
        setMemoryReceipt() {}, syncApprovalScrollVisibility() {}, hideChatWork() {},
        syncHistoryWindowButtons() {}, updateJumpBottomVisibility() {},
        scrollBottom() {}, cancelPendingWidthUpdates() {},
    });
    panel.renderInitialHistory([msg]);
    await panel.prependOlderHistoryBatch();
    assert.equal(panel._prependScrollTimerId, 1);
    panel.clearMessages({buildEmpty: false});
    adjustment.upper = 200;
    callbacks[0]();
    assert.equal(adjustment.value, 10);

    panel.restoreLatestHistoryWindow();
    panel._getLiveCard = () => ({messageId: 'live'});
    panel.restoreLatestHistoryWindow();
    await panel.prependOlderHistoryBatch();
    panel.dispose();
    callbacks[1]();
    assert.equal(adjustment.value, 10);
    assert.equal(panel._prependScrollTimerId, 0);
    assert.deepEqual(cancelled, [1, 2]);
    assert.equal(mounts.length, 5);
    for (const [role, text, options] of mounts) {
        assert.equal(role, msg.role);
        assert.equal(text, msg.displayText);
        assert.equal(options.rawPromptText, msg.text);
        assert.equal(options.messageId, msg.id);
        assert.equal(options.trackInHistoryWindow, false);
        assert.equal(options.partial, true);
        assert.deepEqual(options.memoryReferences, msg.memoryReferences);
    }
    const [initial, prepend, ...rest] = mounts.map(([, , {insertIndex, ...opts}]) => opts);
    assert.deepEqual(prepend, initial);
    for (const options of rest) assert.deepEqual(options, initial);
    assert.deepEqual(mounts.map(([, , options]) => options.insertIndex), [undefined, 0, undefined, undefined, 0]);
});

test('control requests skip history preparation and default history requests skip restore copies', async () => {
    const loads = [];
    const context = {resolvedModel: 'selected'};
    let contextCalls = 0;
    const store = {
        async load(...args) { loads.push(args); },
        async flush() { return {flushed: true}; },
        get messages() { assert.fail('history preparation touched the message list'); },
    };
    const client = Object.assign(Object.create(BackendClient.prototype), {
        _store: store, _approvedScopes: new Set(['scope']),
        _getSessionContextConfig() { contextCalls++; return context; },
    });
    client._adapter = {
        restoreSession: () => assert.fail('control request restored history'),
        ensureSessionLoaded: () => assert.fail('control request loaded history'),
        cancel: id => id, respondPermission: fields => fields, getModels: () => [],
    };
    assert.equal(await client.request('abort', {turnId: 'turn'}), 'turn');
    assert.deepEqual(await client.request('permission_response', {decision: 'deny'}), {decision: 'deny'});
    assert.deepEqual(await client.request('get_models'), []);
    assert.deepEqual(await client.request('revoke_scopes'), {revoked: true});
    assert.equal(client._approvedScopes.size, 0);
    assert.equal(contextCalls, 0);
    assert.deepEqual(loads, []);

    client._adapter = new BaseBackendAdapter('codex');
    await client.request('flush_session');
    client._adapter = new ZCodeAdapter();
    await client.request('flush_session');
    assert.deepEqual(loads, [['codex', context], []]);
    assert.equal(contextCalls, 1);

    let overrideCalls = 0;
    client._adapter.restoreSession = (receivedStore, receivedContext) => {
        assert.equal(receivedStore, store);
        assert.equal(receivedContext, context);
        overrideCalls++;
    };
    await client.request('flush_session');
    assert.equal(overrideCalls, 1);
});

test('prompt preparation keeps the selected runtime context for non-ZCode adapters', async () => {
    for (const backend of ['codex', 'dsh', 'openai']) {
        const context = {resolvedModel: backend + '-model'};
        const store = {
            messages: [],
            load: async (...args) => assert.deepEqual(args, [backend, context]),
        };
        const adapter = new BaseBackendAdapter(backend);
        adapter.sendMessage = async ({promptText}) => ({disposition: 'handled', promptText});
        const client = Object.assign(Object.create(BackendClient.prototype), {
            _backend: backend, _adapter: adapter, _store: store,
            _getSessionContextConfig: () => context,
        });
        assert.deepEqual(await client.request('prompt', {message: 'question'}), {
            disposition: 'handled', promptText: 'question',
        });
    }
});

test('coordinator reuses unchanged snapshots and preserves branch sync after writer release', async () => {
    const files = new Map();
    const io = {
        exists: async file => files.has(file),
        readText: async file => files.get(file),
        appendLine: async (file, content) => files.set(file, (files.get(file) || '') + content.trimEnd() + '\n'),
        replaceFile: async (file, content) => files.set(file, content),
    };
    const makeStore = () => new SessionStoreEngine('round5', {sessionsRootDir: '/round5-tests', io});
    const writer = makeStore();
    const peer = makeStore();
    files.set(writer.archivePath, JSON.stringify({
        id: 'archived-user', role: 'user', content: 'archived history', revision: 1, archiveKind: 'compacted',
    }) + '\n');
    await writer.load();
    await peer.load();
    const append = async (id, role = 'user') => {
        assert.equal((await writer.appendMessage({id, role, content: id})).ok, true);
    };
    await append('u1');
    await append('a1', 'assistant');
    await append('u2');
    assert.deepEqual(peer.messages.map(m => m.id), ['u1', 'a1', 'u2']);

    const archive = writer._archiveIndex;
    assert.equal(archive.length, 1);
    archive.map = () => assert.fail('unchanged archive was cloned');
    const messages = writer.messages;
    messages.map = () => assert.fail('unchanged messages were cloned');
    await writer.setRemoteSessionId('remote', 'codex');
    await writer.confirmRemoteTurnSynced('remote', 'codex');
    delete messages.map;
    await append('a2', 'assistant');
    delete archive.map;

    const rewind = await writer.rewindFromUserMessage('u2');
    assert.equal(rewind.ok, true);
    assert.equal((await rewind.writePromise).ok, true);
    await append('u3');

    // Capture the published snapshot without exposing the coordinator through a production API.
    let snapshot;
    const mapSet = Map.prototype.set;
    Map.prototype.set = function (key, value) {
        if (key === writer._coordKey && value?.lastWriter === writer) snapshot = value;
        return mapSet.call(this, key, value);
    };
    let remoteWrite;
    try {
        remoteWrite = writer.setRemoteSessionId('remote-after-rewind', 'codex');
    } finally {
        Map.prototype.set = mapSet;
    }
    assert.equal(snapshot.lastWriter, writer);
    writer.release();
    assert.equal(snapshot.lastWriter, null);
    await remoteWrite;

    assert.deepEqual(peer.messages.map(m => m.id), ['u1', 'a1', 'u3']);
    const reopened = makeStore();
    await reopened.load();
    assert.deepEqual(reopened.messages.map(m => m.id), ['u1', 'a1', 'u3']);
});

for (const [Adapter, backend] of [[ZCodeAdapter, 'zcode'], [CodexAdapter, 'codex'], [DshAdapter, 'dsh']]) {
    test(backend + ' CLI persists records and cancels only the requested active turn', async () => {
        const context = {model: 'model'};
        const stored = [];
        const active = {id: 'turn'};
        const turns = {
            activeTurn: active,
            cancelActiveTurn({onPersistAssistant, onTerminateProcess, onCleanupTempFiles}) {
                onPersistAssistant({role: 'assistant', status: 'partial'});
                onTerminateProcess(null);
                onCleanupTempFiles(['tmp-prompt', 'tmp-overlay']);
            },
        };
        const store = {
            appendMessage: (...args) => stored.push(args),
            clearRemoteSessionId: reason => stored.push(reason),
        };
        const adapter = new Adapter({turns, store, getSessionContextConfig: () => context});
        const removed = [];
        adapter._removeTempFile = file => removed.push(file);
        adapter.persistUserTurnRecord({
            userMessageId: 'user', displayUserText: 'display', userCreatedAt: 'time', userTs: 123,
        }, active, 'prompt');
        assert.equal(adapter.composeAssistantInstructions({assistantInstructions: 'desktop'}, {
            memoryInstructions: 'memory',
        }), 'desktop\nmemory');
        assert.deepEqual(await adapter.cancel('stale'), {aborted: false, stale: true});
        assert.equal(stored.length, 1);
        assert.deepEqual(await adapter.cancel('turn'), {aborted: true, turnId: 'turn'});
        assert.equal(active.terminationInitiated, true);
        assert.deepEqual(removed, ['tmp-prompt', 'tmp-overlay']);
        assert.deepEqual(stored, [
            [{id: 'user', turnId: 'turn', role: 'user', content: 'prompt', displayText: 'display',
                createdAt: 'time', ts: 123}, backend, context],
            [{role: 'assistant', status: 'partial'}, backend, context],
            'turn_cancelled',
        ]);
        active.finalized = true;
        assert.deepEqual(await adapter.cancel(), {aborted: false});
    });
}

test('abort during pending ensureSessionLoaded cancels prompt before sendMessage', async () => {
    const events = [];
    const client = new BackendClient(ev => events.push(ev), () => {});
    const loadDeferred = Promise.withResolvers();
    let sends = 0;
    client._backend = 'codex';
    client._runtime = {backend: 'codex'};
    client._sessionId = 'sess_abort_load';
    client._store = {
        load: () => loadDeferred.promise,
        messages: [],
    };
    client._adapter = Object.assign(new BaseBackendAdapter('codex'), {
        async ensureSessionLoaded(store) {
            await store.load();
        },
        async sendMessage() {
            sends++;
            return {disposition: 'streaming'};
        },
        async cancel() {
            return {aborted: false};
        },
    });

    const promptPromise = client.request('prompt', {turnId: 't_wait', message: 'hello'});
    const abortRes = await client.request('abort', {turnId: 't_wait'});
    assert.equal(abortRes.aborted, true);
    loadDeferred.resolve();
    const promptRes = await promptPromise;
    assert.deepEqual(promptRes, {disposition: 'cancelled', turnId: 't_wait'});
    assert.equal(sends, 0);
    assert.equal(events.some(e => e.type === 'agent_settled' && e.status === 'cancelled' && e.turnId === 't_wait'), true);
});

test('released writer failure stays visible to peer and newly loaded stores', async () => {
    const files = new Map();
    let failWrites = false;
    const io = {
        exists: async p => files.has(p),
        readText: async p => files.get(p) ?? '',
        appendLine: async (p, line) => {
            if (failWrites) throw new Error('disk full');
            files.set(p, (files.get(p) ?? '') + line);
        },
        replaceFile: async (p, body) => {
            if (failWrites) throw new Error('disk full');
            files.set(p, body);
        },
    };
    const makeStore = () => new SessionStoreEngine('sess_fail_sync_' + Math.random().toString(36).slice(2, 0), {
        sessionsRootDir: '/mem-fail-sync',
        io,
        maxWriteRetries: 0,
        retryDelayMs: 0,
    });
    const makeSameStore = () => new SessionStoreEngine('sess_fail_sync', {
        sessionsRootDir: '/mem-fail-sync',
        io,
        maxWriteRetries: 0,
        retryDelayMs: 0,
    });

    const storeA = makeSameStore();
    const storeB = makeSameStore();
    await storeA.load();
    await storeB.load();

    failWrites = true;
    const appendPromise = storeA.appendMessage({id: 'u_unsaved', role: 'user', content: 'unsaved'}, 'openai');
    storeA.release();
    await appendPromise;

    assert.deepEqual(storeA.failedRevisions, [1]);
    assert.equal(storeB.hasUnsavedChanges, true);
    assert.deepEqual(storeB.failedRevisions, [1]);
    const flushB = await storeB.flush();
    assert.equal(flushB.ok, false);
    assert.equal(flushB.durableRevision, 0);

    // A third store loading after queue drain must still observe the unsaved failure & message
    const storeC = makeSameStore();
    await storeC.load();
    assert.equal(storeC.hasUnsavedChanges, true);
    assert.deepEqual(storeC.failedRevisions, [1]);
    assert.deepEqual(storeC.messages.map(m => m.id), ['u_unsaved']);
});

test('rewind write rollback lowers revision yet propagates to peer store', async () => {
    const files = new Map();
    let failReplace = false;
    const io = {
        exists: async p => files.has(p),
        readText: async p => files.get(p) ?? '',
        appendLine: async (p, line) => files.set(p, (files.get(p) ?? '') + line),
        replaceFile: async (p, body) => {
            if (failReplace) throw new Error('replace denied');
            files.set(p, body);
        },
    };
    const makeStore = () => new SessionStoreEngine('sess_rewind_rollback', {
        sessionsRootDir: '/mem-rewind-rollback',
        io,
        maxWriteRetries: 0,
        retryDelayMs: 0,
    });

    const storeA = makeStore();
    const storeB = makeStore();
    await storeA.load();
    await storeB.load();

    await storeA.appendMessage({id: 'u1', role: 'user', content: 'one'}, 'openai');
    await storeA.appendMessage({id: 'u2', role: 'user', content: 'two'}, 'openai');

    failReplace = true;
    const rew = await storeA.rewindFromUserMessage('u2');
    assert.equal(rew.ok, true);
    // Peer reads while rewind is pending (truncated in memory to ['u1'])
    assert.deepEqual(storeB.messages.map(m => m.id), ['u1']);

    const writeOutcome = await rew.writePromise;
    assert.equal(writeOutcome.ok, false);
    assert.equal(writeOutcome.rolledBack, true);
    assert.deepEqual(storeA.messages.map(m => m.id), ['u1', 'u2']);
    // Peer must also roll back to ['u1', 'u2'] even though revision dropped back to prevRevision!
    assert.deepEqual(storeB.messages.map(m => m.id), ['u1', 'u2']);
});

test('truncateMessagesFromId cancels prepend scroll timer, bumps generation, and syncs approvalScroll visibility', () => {
    const panel = Object.create(ChatPanelView.prototype);
    let clearedTimer = 0;
    let syncedApproval = 0;
    let builtEmpty = 0;
    const removedCard = {id: 'c2', box: {destroy() {}}, released: false};
    panel._clearTimer = id => { clearedTimer = id; };
    panel._prependScrollTimerId = 42;
    panel._historyMountGen = 5;
    panel._cardFactory = {destroyCardActor: card => releaseCardRuntimeReferences(card)};
    panel.syncApprovalScrollVisibility = () => { syncedApproval++; };
    panel.syncHistoryWindowButtons = () => {};
    panel.buildEmptyState = () => { builtEmpty++; };
    panel.historyWindow = {
        allMessages: [],
        externalArchivedCount: 0,
        truncateFromMessageId: () => ({removedCards: [removedCard], truncated: true, needsRemountWindow: false}),
    };

    const ok = panel.truncateMessagesFromId('c2');
    assert.equal(ok, true);
    assert.equal(clearedTimer, 42);
    assert.equal(panel._prependScrollTimerId, 0);
    assert.equal(panel._historyMountGen, 6);
    assert.equal(syncedApproval, 1);
    assert.equal(builtEmpty, 1);
    assert.equal(removedCard.released, true);
});
