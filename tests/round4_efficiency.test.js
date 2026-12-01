import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {registerGiMocks} from './helpers/giMockLoader.js';
import {
    formatToolApprovalInspectorDetails,
    partitionToolDotsForLayout,
} from '../core/renderScheduler.js';
import {DshSdkTurn} from '../runtime/dshSdk.js';
import {ExpiringResourceCache} from '../core/modelCatalogCache.js';
import {TurnController} from '../core/turnController.js';
import {prepareZCodeConfigOverrideAsync} from '../runtime/cliProcessRunner.js';

registerGiMocks();
const {DshAdapter} = await import('../backends/dshAdapter.js');
const {OpenAIAdapter} = await import('../backends/openaiAdapter.js');
const {ChatPanelView} = await import('../ui/chatPanel.js');
const {TracePanelController} = await import('../ui/tracePanel.js');

test('collapsed dots keep required approvals and select the newest active dots within budget', () => {
    const tools = ['done', 'pending_approval', 'running', 'error', 'sending_approval',
        'running', 'error', 'done'].map((status, id) => ({id, status}));
    const options = {maxVisible: 6, selectedNodeId: 0};
    assert.deepEqual(partitionToolDotsForLayout(tools, options).visibleNodes.map(n => n.id),
        [0, 1, 4, 5, 6]);
    assert.equal(partitionToolDotsForLayout(tools, {...options, expanded: true}).visibleNodes, tools);
    const required = tools.map((node, id) => id > 0 && id < 6 ? {...node, status: 'pending_approval'} : node);
    assert.deepEqual(partitionToolDotsForLayout(required, options).visibleNodes.map(n => n.id),
        [0, 1, 2, 3, 4, 5]);
    assert.equal(partitionToolDotsForLayout(tools.slice(0, 5), {
        maxVisible: 4, selectedNodeId: 0,
    }).visibleNodes.length, 4);
});

for (const field of ['Text', 'Thinking']) {
    test(`${field} streams count UTF-8 bytes across segments, replacements, and truncation`, () => {
        const kind = field.toLowerCase();
        const controller = new TurnController(() => {}, {[`maxTurn${field}Bytes`]: 1024});
        const turn = controller.beginTurn();
        const append = (value, id) => controller[`append${field}`](turn, value, id);
        const replace = (value, id) => controller[`replace${field}`](turn, value, id);
        const check = expected => {
            assert.equal(turn[kind], expected);
            assert.equal(turn[`${kind}BytesUsed`], Buffer.byteLength(expected));
            assert.deepEqual([...turn[`${kind}SegmentBytes`]],
                [...turn[`${kind}Segments`]].map(([id, value]) => [id, Buffer.byteLength(value)]));
        };
        replace('', 'first');
        append('漢😀', 'second');
        append('\uD83D', 'first');
        check('\uD83D\n\n漢😀');
        append('\uDE00', 'first');
        check('😀\n\n漢😀');
        replace('', 'second');
        check('😀');
        append('界'.repeat(340), 'first');
        check('😀' + '界'.repeat(340));
        assert.equal(turn[`${kind}BytesUsed`], 1024);
        assert.equal(turn[`${kind}BudgetTruncated`], false);
        append('😀', 'second');
        const suffix = `\n\n… [${field === 'Text' ? '输出' : '思考过程'}已达单轮内存上限，已截断]`;
        const characters = Math.floor((1024 - Buffer.byteLength(suffix) - 4) / 3);
        check('😀' + '界'.repeat(characters) + suffix);
        assert.equal(turn[`${kind}BudgetTruncated`], true);
        assert.deepEqual([...turn[`${kind}SegmentBytes`].keys()], ['__primary__']);
        append('ignored', 'first');
        check('😀' + '界'.repeat(characters) + suffix);
        replace('新', '');
        check('新');
        assert.equal(turn[`${kind}BudgetTruncated`], false);

        // Named segment recovery after truncation
        append('a'.repeat(1100), 'named');
        assert.equal(turn[`${kind}BudgetTruncated`], true);
        replace('短快照', 'named');
        check('短快照');
        assert.equal(turn[`${kind}BudgetTruncated`], false);
    });
}

test('scoped cache invalidation preserves unrelated in-flight catalog loads', async () => {
    const cache = new ExpiringResourceCache();
    const dshDeferred = Promise.withResolvers();
    const dshLoad = cache.getOrLoadAsync('dsh::default', () => dshDeferred.promise);
    cache.invalidatePrefix('zcode::');
    dshDeferred.resolve({ok: true});
    await dshLoad;
    assert.deepEqual(cache.peek('dsh::default').value, {ok: true});
});

test('OpenAI updateApiKey prevents joining prior key fetch and same-config forceRefresh forwards to live discovery', async () => {
    const adapter = new OpenAIAdapter();
    adapter._httpSession = {};
    adapter._runtime = {baseUrl: 'https://api.example.com/v1', apiKey: 'key-a'};
    const fetches = [];
    adapter._fetchModels = descriptor => {
        const deferred = Promise.withResolvers();
        fetches.push({...deferred, descriptor});
        return deferred.promise;
    };

    const reqA = adapter.getModels();
    adapter.updateApiKey('key-b');
    const reqB = adapter.getModels();
    assert.equal(fetches.length, 2);
    assert.equal(fetches[0].descriptor.cancellable.is_cancelled(), true);
    fetches[0].resolve({stale: true, models: []});
    fetches[1].resolve({models: ['model-from-b']});
    assert.deepEqual(await reqA, {stale: true, models: []});
    assert.deepEqual(await reqB, {models: ['model-from-b']});

    // Same-config forceRefresh forwards fresh catalog to waiting caller
    const slowReq = adapter.getModels();
    const forcedReq = adapter.getModels({forceRefresh: true});
    assert.equal(fetches.length, 4);
    assert.equal(fetches[2].descriptor.cancellable.is_cancelled(), true);
    fetches[2].resolve({stale: true, models: []});
    fetches[3].resolve({models: ['refreshed-model']});
    assert.deepEqual(await slowReq, {models: ['refreshed-model']});
    assert.deepEqual(await forcedReq, {models: ['refreshed-model']});
});

test('DSH SDK marks duplicate post-write replies as alreadyDelivered instead of generic failure', async () => {
    const sdk = new DshSdkTurn({
        sessionId: 's', workspace: '/tmp', provider: 'codex', model: 'm',
        prompt: 'p', permissions: {sandbox: 'read-only', approvalPolicy: 'ask', approvalRequests: true},
    });
    const gate = Promise.withResolvers();
    sdk.start(async () => gate.promise);
    gate.resolve();
    sdk.read({jsonrpc: '2.0', id: 'qc-init', result: {serverInfo: {name: 'deepseek-harness-sdk-runtime'}}});
    sdk.read({jsonrpc: '2.0', id: 'qc-prompt', result: {messageId: 'm1'}});
    sdk.read({jsonrpc: '2.0', method: 'session.event', params: {sessionId: 's', event: {type: 'tool/call', data: {name: 'bash', callId: 'c1', arguments: '{"command":"ls"}'}}}});
    sdk.read({jsonrpc: '2.0', method: 'session.event', params: {sessionId: 's', event: {type: 'approval/asked', data: {id: 'a1', callId: 'c1'}}}});
    const req = sdk.read({jsonrpc: '2.0', id: 1, method: 'approval/request', params: {sessionId: 's', toolName: 'bash', callId: 'c1'}});
    const writeGate = Promise.withResolvers();
    sdk.send = () => writeGate.promise;
    const first = sdk.respond({requestId: req.requestId, decision: 'allow'});
    const second = await sdk.respond({requestId: req.requestId, decision: 'allow'});
    assert.equal(second.sent, false);
    assert.equal(second.alreadyDelivered, true);
    assert.equal(second.rejected, 'already_sent_awaiting_backend');
    writeGate.resolve();
    assert.equal((await first).sent, true);
});

test('older catalog loads cannot republish over a newer forced load', async () => {
    const cache = new ExpiringResourceCache();
    const old = Promise.withResolvers();
    const pending = cache.getOrLoadAsync('catalog', () => old.promise);
    assert.equal(await cache.getOrLoadAsync('catalog', () => 'new', {forceRefresh: true}), 'new');
    old.resolve('old');
    assert.equal(await pending, 'old');
    assert.equal(cache.peek('catalog').value, 'new');
});

test('approval inspector displays the complete command while sending or awaiting approval', () => {
    const fullCommand = 'printf %s ' + '界😀'.repeat(8192);
    for (const status of ['pending_approval', 'sending_approval']) {
        const details = formatToolApprovalInspectorDetails({fullCommand, status});
        assert.equal(details.summaryText, fullCommand);
    }
    assert.notEqual(formatToolApprovalInspectorDetails({fullCommand, status: 'done'}).summaryText, fullCommand);
});

test('DSH deduplicates in-flight responses and uses per-request ACK timers', async () => {
    const timedOut = Promise.withResolvers();
    const turns = new TurnController(event => {
        if (event.type === 'permission_ack_timeout') timedOut.resolve(event);
    });
    const turn = turns.beginTurn({turnId: 'current'});
    const adapter = new DshAdapter({turns});
    turns.enterApproval(turn, 'request');
    const write = Promise.withResolvers();
    let responses = 0;
    turn.dshSdk = {respond: () => { responses++; return write.promise; }};
    const request = {requestId: 'request', turnId: turn.id, decision: 'allow', ackTimeoutMs: 25};
    assert.equal((await adapter.respondPermission({...request, turnId: 'stale'})).rejected, 'turn_id_mismatch');
    assert.equal((await adapter.respondPermission({...request, requestId: 'unknown'})).sent, false);
    assert.equal((await adapter.respondPermission({...request, alwaysAllow: true})).sent, false);
    const sent = adapter.respondPermission(request);
    const entry = turns.getApprovalEntry(turn, 'request');
    assert.equal(entry.state, 'sending_approval');
    assert.equal(adapter.respondPermission(request), sent);
    assert.equal((await adapter.respondPermission({...request, decision: 'deny'})).rejected, 'approval_already_in_flight');
    write.resolve({sent: true});
    assert.deepEqual(await sent, {sent: true, phase: 'awaiting_ack'});
    assert.equal(entry.state, 'awaiting_ack');
    assert.equal(adapter.respondPermission(request), sent);
    assert.equal(responses, 1);
    assert.equal((await timedOut.promise).reason, 'dsh_ack_timeout');
    assert.equal(entry.state, 'ack_timeout');
    assert.equal(entry.clearAckTimer, null);

    turns.enterApproval(turn, 'ack');
    await adapter.respondPermission({...request, requestId: 'ack'});
    const ack = turns.getApprovalEntry(turn, 'ack');
    assert.equal(typeof ack.clearAckTimer, 'function');
    turns.resolveApprovalFromBridge(turn, {requestId: 'ack', decision: 'allow'});
    await delay(40);
    assert.equal(ack.state, 'resolved');
    assert.equal(ack.clearAckTimer, null);
});

test('DSH restores failed writes and applies immediate question resolutions', async () => {
    const turns = new TurnController(() => {});
    const turn = turns.beginTurn();
    const adapter = new DshAdapter({turns});
    turns.enterApproval(turn, 'question', {isQuestion: true});
    const request = {turnId: turn.id, requestId: 'question', decision: 'modify'};
    turn.dshSdk = {respond: async () => ({sent: false})};
    assert.deepEqual(await adapter.respondPermission(request), {sent: false});
    const entry = turns.getApprovalEntry(turn, 'question');
    assert.equal(entry.state, 'pending_approval');
    assert.equal(entry.inFlightPromise, null);
    turn.dshSdk.respond = async () => ({
        sent: true, event: {requestId: 'question', decision: 'modify'},
    });
    turn.applyInteractionResolution = event => turns.resolveApprovalFromBridge(turn, event);
    assert.deepEqual(await adapter.respondPermission(request), {sent: true, phase: 'delivered'});
    assert.equal(entry.state, 'resolved');
    assert.equal(entry.clearAckTimer, null);
});

test('OpenAI shares a matching in-flight request and isolates cancellation of one caller', async () => {
    const adapter = new OpenAIAdapter();
    adapter._httpSession = {};
    const pending = [];
    adapter._fetchModels = descriptor => {
        const deferred = Promise.withResolvers();
        pending.push({...deferred, descriptor});
        return deferred.promise;
    };
    const cancellable = new globalThis.__qcMockGio.Cancellable();
    const first = adapter.getModels({cancellable});
    const second = adapter.getModels();
    assert.equal(pending.length, 1);
    const cancelled = assert.rejects(first, /cancelled/);
    cancellable.cancel();
    await cancelled;
    assert.equal(pending[0].descriptor.cancellable.is_cancelled(), false);
    pending[0].resolve({models: ['shared']});
    assert.deepEqual(await second, {models: ['shared']});

    const a = adapter.getModels({maxBytes: 2048});
    const b = adapter.getModels({maxBytes: 4096});
    const c = adapter.getModels({maxBytes: 4096, forceRefresh: true});
    assert.equal(pending.length, 4);
    assert.equal(pending[1].descriptor.cancellable.is_cancelled(), true);
    assert.equal(pending[2].descriptor.cancellable.is_cancelled(), true);
    for (const request of pending.slice(1)) request.resolve({});
    await Promise.all([a, b, c]);
});

test('approval scroll shows only for a visible drawer and synchronizes width on reveal', () => {
    const drawer = {visible: false, get_parent: () => slot};
    const slot = {get_children: () => [drawer]};
    const panel = Object.create(ChatPanelView.prototype);
    panel._approvalScroll = {visible: false};
    panel.approvalSlot = slot;
    let widths = 0;
    panel._syncApprovalWidth = () => { widths++; };
    const trace = new TracePanelController({onApprovalSlotChanged: () => panel.syncApprovalScrollVisibility()});
    const card = {detailDrawer: drawer, traceBox: {}};
    trace._setDrawerVisible(card, true);
    trace._setDrawerVisible(card, true);
    assert.equal(panel._approvalScroll.visible, true);
    assert.equal(widths, 1);
    trace._setDrawerVisible(card, false);
    assert.equal(panel._approvalScroll.visible, false);
    assert.equal(widths, 1);
});

test('ZCode async prep forwards the turn cancellable and stops after a cancelled existence check', async () => {
    const cancellable = new globalThis.__qcMockGio.Cancellable();
    const io = {
        homeDir: '/mock',
        fileExistsAsync: async (_path, received) => {
            assert.equal(received, cancellable);
            cancellable.cancel();
            return true;
        },
        readJsonAsync: () => assert.fail('cancelled preparation continued to read'),
    };
    await assert.rejects(prepareZCodeConfigOverrideAsync({}, io, cancellable), /已取消/);
});

test('custom question typing bypasses the full form sync and only mutates changed warnings', () => {
    const st = globalThis.__qcMockSt;
    const pango = globalThis.__qcMockGenericGi;
    const previous = {BoxLayout: st.BoxLayout, Label: st.Label, Entry: st.Entry};
    class Widget {
        constructor(props = {}) {
            Object.assign(this, props);
            this.clutter_text = {connect: (signal, fn) => { this[signal] = fn; }};
        }
        add_child() {}
        destroy_all_children() {}
        get_text() { return this.text; }
    }
    Object.assign(st, {BoxLayout: Widget, Label: Widget, Entry: Widget});
    pango.WrapMode = {WORD_CHAR: 0};
    pango.EllipsizeMode = {NONE: 0};
    try {
        const trace = new TracePanelController({});
        let warningWrites = 0;
        let warning = '';
        const body = {visible: false, get text() { return warning; }, set text(value) {
            warning = value;
            warningWrites++;
        }};
        const card = {questionFormBox: new Widget(), drawerBody: body};
        const node = {
            id: 'question', status: 'pending_approval', questions: [{question: 'Which?'}],
            deliveryError: 'Retry', validationHint: 'Enter a value',
        };
        trace._ensureQuestionFormRendered(card, node);
        assert.equal(warning, '⚠️ Retry\n💡 Enter a value');
        trace.syncQuestionFormState = () => assert.fail('typing refreshed the entire form');
        const entry = card.renderedQuestionWidgets[0].customEntry;
        entry.text = ' ';
        entry['text-changed']();
        assert.equal(node.validationHint, 'Enter a value');
        assert.equal(warningWrites, 1);
        entry.text = '回答';
        entry['text-changed']();
        assert.equal(node.questionDrafts['Which?'].customText, '回答');
        assert.equal(node.validationHint, '');
        assert.equal(warning, '⚠️ Retry');
        assert.equal(warningWrites, 2);
        entry['text-changed']();
        assert.equal(warningWrites, 2);
        node.deliveryError = '';
        entry['text-changed']();
        assert.equal(body.visible, false);
        assert.equal(warningWrites, 2);
    } finally {
        Object.assign(st, previous);
        delete pango.WrapMode;
        delete pango.EllipsizeMode;
    }
});

test('CLI stdout batch binds a repeated session once and resets its watchdog once', async () => {
    const {spawnManagedCliTurn} = await import('../runtime/processManager.js');
    const records = [
        {type: 'thread.started', thread_id: 'remote'},
        {type: 'thread.started', thread_id: 'remote'},
        {type: 'turn.started'},
        {type: 'item.updated', item: {id: 'response', type: 'agent_message', text: 'first'}},
        {type: 'item.completed', item: {id: 'response', type: 'agent_message', text: 'complete'}},
        {type: 'turn.completed'},
    ];
    const settled = Promise.withResolvers();
    const turns = new TurnController(event => {
        if (event.type === 'agent_settled') settled.resolve(event);
    });
    const turn = turns.beginTurn();
    let bindings = 0;
    let configs = 0;
    let resets = 0;
    const store = {
        remoteSessionId: '',
        setRemoteSessionId(id) { this.remoteSessionId = id; bindings++; },
        appendMessage() {},
        clearRemoteSessionId() {},
    };
    await spawnManagedCliTurn({
        backend: 'codex', turns, turn, store, workspace: '/tmp',
        getSessionContextConfig: () => { configs++; return {}; },
        rawArgv: ['/usr/bin/printf', '%s', records.map(record => JSON.stringify(record)).join('\n') + '\n'],
    });
    const reset = turn.resetWatchdog;
    turn.resetWatchdog = () => { resets++; reset(); };
    await settled.promise;
    assert.equal(turn.text, 'complete');
    assert.equal(bindings, 1);
    assert.equal(configs, 2, 'session binding and final persistence each use one context snapshot');
    assert.equal(resets, 1);
});

test('late DSH preparation failure cannot invalidate a replacement turn session', async () => {
    const turns = new TurnController(() => {});
    const clears = [];
    const store = {remoteSessionId: 'original', clearRemoteSessionId: reason => clears.push(reason)};
    const adapter = new DshAdapter({turns, store});
    adapter.initialize({cliCapabilities: {dshSdk: true}}, {});
    const discovery = Promise.withResolvers();
    adapter.getModels = () => discovery.promise;
    const sending = adapter.sendMessage({promptText: 'hello'});
    const original = turns.activeTurn;
    turns.cancelActiveTurn();
    const replacement = turns.beginTurn({turnId: 'replacement'});
    store.remoteSessionId = 'replacement-session';
    discovery.reject(new Error('cancelled during discovery'));
    assert.deepEqual(await sending, {disposition: 'cancelled', turnId: original.id});
    assert.equal(turns.activeTurn, replacement);
    assert.equal(store.remoteSessionId, 'replacement-session');
    assert.deepEqual(clears, []);
});
