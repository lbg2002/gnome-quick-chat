import test from 'node:test';
import assert from 'node:assert/strict';
import {registerGiMocks} from './helpers/giMockLoader.js';
import {evaluateSubprocessOutcome} from '../runtime/cliProcessRunner.js';
import {TurnController} from '../core/turnController.js';

registerGiMocks();
const {default: QuickChat} = await import('../extension.js');
const {OpenAIAdapter} = await import('../backends/openaiAdapter.js');

test('completion requires both a known zero exit and fully drained output', () => {
    const complete = {sawDoneMarker: true, exitCode: 0};
    assert.equal(evaluateSubprocessOutcome(complete).status, 'completed');
    for (const override of [{exitCode: null}, {exitCode: undefined}, {incompleteOutput: true},
        {exitCode: '0'}, {sawDoneMarker: false}]) {
        const result = evaluateSubprocessOutcome({...complete, ...override});
        assert.equal(result.status, 'interrupted');
        assert.equal(result.interrupted, true);
    }
});

test('endpoint switch in model discovery discards the obsolete draft request and key', async () => {
    const events = [];
    const turns = new TurnController(event => events.push(event));
    const store = {messages: [], appendMessage(msg) { this.messages.push(msg); }};
    const baseUrl = 'https://example.test/v1';
    const adapter = new OpenAIAdapter({turns, store}).initialize(
        {baseUrl, apiKey: 'mock-only', modelId: 'mock'}, {openaiBaseUrl: baseUrl, openaiModel: 'mock'});
    let posts = 0;
    adapter._httpSession.send_async = () => { posts++; };
    const send = adapter.sendMessage({text: 'test'});
    adapter.updateEndpoint({baseUrl: 'https://example.invalid/v1'});
    assert.equal((await send).disposition, 'rejected_before_send');
    assert.equal(adapter.runtime.apiKey, '');
    assert.equal(posts, 0);
    assert.equal(turns.activeTurn, null);
    assert.deepEqual(store.messages, []);
    assert.deepEqual(events, []);
    adapter.dispose();
});

test('synchronous HTTP setup refusal never persists a pending question', async () => {
    const turns = new TurnController(() => {});
    const store = {messages: [], appendMessage(msg) { this.messages.push(msg); }};
    const baseUrl = 'https://example.test/v1';
    const adapter = new OpenAIAdapter({turns, store}).initialize(
        {baseUrl, modelId: 'mock'}, {openaiBaseUrl: baseUrl, openaiModel: 'mock'});
    adapter._httpSession.send_async = () => { throw new Error('mock refusal'); };
    const result = await adapter.sendMessage({text: 'test'});
    assert.equal(result.disposition, 'rejected_before_send');
    assert.match(result.error, /mock refusal/);
    assert.deepEqual(store.messages, []);
    assert.equal(turns.activeTurn, null);
    adapter.dispose();
});

test('optimistic UI rolls back unsent cards, drafts and attachments, never reoffers interrupted work', async () => {
    for (const outcome of ['throw', 'cancelled', 'rejected_budget', 'rejected_before_send', 'interrupted']) {
        const ext = Object.create(QuickChat.prototype);
        const cards = [], history = [];
        let draft = 'draft', count = 1;
        Object.assign(ext, {
            _lifecycleGeneration: 1, _isSessionUnlockedAndAlive: () => true,
            _setBusy: busy => { ext._chatController.busy = busy; },
            _syncDiagnosticsSnapshot() {}, _refreshAttachmentBarUi() {},
            _recordPromptHistory: text => history.push(text),
            _attachments: {
                get count() { return count; },
                clear() { count = 0; },
                restoreFromSnapshot(snapshot) { count = snapshot.length; },
            },
            _chatController: {
                clientGeneration: 1, currentSessionId: 'session', ready: true, busy: false,
                client: {async request() {
                    if (outcome === 'throw') throw new Error('local error');
                    return {disposition: outcome};
                }},
            },
            _panel: {
                entry: {get_text: () => draft},
                setEntryTextProgrammatically(text) { draft = text; },
                addMessage(_role, _text, info) { cards.push(info.messageId); },
                truncateMessagesFromId(id) { cards.splice(cards.indexOf(id)); },
                closeSlashMenu() {}, setRouteSuggestion() {}, setStatusIndicator() {},
            },
        });
        await ext._executePromptTurn({promptText: 'test', clearAttachments: true,
            attachmentSnapshot: ['file'], restoreDraftOnEarlyError: draft, recordHistoryText: draft});
        const dispatched = outcome === 'interrupted';
        assert.equal(cards.length, dispatched ? 1 : 0);
        assert.equal(draft, dispatched ? '' : 'draft');
        assert.equal(count, dispatched ? 0 : 1);
        assert.equal(history.length, dispatched ? 1 : 0);
        assert.equal(ext._chatController.busy, false);
    }
});
