import test from 'node:test';
import assert from 'node:assert/strict';
import {hasExplicitMemoryCommand, isMemoryFollowup, shouldCurateMemory} from '../core/memoryPolicy.js';
import {registerGiMocks} from './helpers/giMockLoader.js';

registerGiMocks();
const {BackendClient} = await import('../backendClient.js');

const address = 'memory://project/workflow.md';

test('local memory policy admits durable signals and skips ordinary conversation', () => {
    for (const userText of ['你好', '谢谢', '好的', '明白了', 'ok', 'got it', '1+1=?',
        'What is the capital of France?', '今天过得怎么样？']) {
        assert.equal(shouldCurateMemory({userText}), false, userText);
    }
    for (const userText of ['下次记得用中文', 'Forget the old rule', 'from now on answer briefly',
        '别再用 A', '以后不要用 A', '我一般用 A', '下次别选 A', '记下来', 'prefer A over B',
        'switch default to B', '不对，应该是 B', '编译流程改为两步', 'Set up the workflow', 'Check /opt/app/data', 'Inspect app.toml']) {
        assert.equal(shouldCurateMemory({userText}), true, userText);
    }
    for (const signal of [
        {observedToolActivity: true},
        {toolEvidence: [{outcome: 'failed'}]},
        {toolEvidenceIncomplete: true},
        {allowlistedMemoryReferences: [address]},
        {taskProgress: {blocked: ['write']}},
    ]) assert.equal(shouldCurateMemory({userText: 'ok', ...signal}), true);
    assert.equal(shouldCurateMemory({userText: '谢谢', previousReferences: [address]}), false);
    assert.equal(shouldCurateMemory({userText: 'instead, the other one', previousReferences: [address]}), true);
    assert.equal(isMemoryFollowup('继续'), true);
});

test('production settlements enqueue no curator work for trivial turns', async () => {
    const snapshot = {notes: new Map([[address, {}]])};
    const notes = new Map([[address, 'note text']]);
    let modelCalls = 0;
    let remoteClears = 0;
    const curatorPrompts = [];
    const client = new BackendClient(() => {}, () => {});
    let cacheCleared = false;
    const memory = {
        root: '/fixture',
        clearCache: () => { cacheCleared = true; },
        prepareSearch: async () => ({snapshot, notes}),
        refreshRecallOrSearch: async () => ({snapshot: {notes: snapshot.notes, indexes: {}}, notes}),
        edit: async () => [],
        excerpt: (_address, markdown) => markdown,
    };
    Object.assign(client, {
        _backend: 'openai', _runtime: {}, _memory: memory, _memoryUpdates: new Set(),
        _store: {clearRemoteSessionId(reason) {
            assert.equal(reason, 'shared_memory_context');
            remoteClears++;
        }},
        _adapter: {restoreSession: async () => {}, sendMessage: async () => ({disposition: 'accepted'}), dispose() {}},
        _askMemoryModel: async prompt => { modelCalls++; curatorPrompts.push(prompt); return '[]'; },
        _event: () => {},
    });
    async function settle(message, {extra, events = [], partial = false, attached = false, status = 'completed'} = {}) {
        await client.request('prompt', {message, turnId: 'test', ...(attached ? {displayUserText: message} : {})});
        const job = client._memoryTurn;
        for (const event of events) client._handleMemoryEvent({turnId: 'test', ...event});
        client._handleMemoryEvent({type: 'message_end', turnId: 'test', message: {
            content: [{type: 'text', text: 'answer'}], ...extra,
        }});
        client._handleMemoryEvent({type: 'agent_settled', status, turnId: 'test', partial});
        assert.equal(client._memoryTurn, null);
        assert.equal(job.toolCalls?.size ?? 0, 0);
        await new Promise(resolve => setImmediate(resolve));
        return job;
    }
    for (const text of ['你好', 'Thanks!', 'ok', '1+1=?']) {
        await settle(text);
        assert.equal(client._memoryUpdates.size, 0);
    }
    await settle('ok', {extra: {memoryReferences: ['memory://project/unlisted.md']}});
    await settle('记住使用中文', {partial: true});
    await settle('记住使用中文', {attached: true});
    assert.equal(modelCalls, 0);
    assert.equal(remoteClears, 7);

    for (const cue of ['remember the workflow', 'forget the old setup']) {
        const job = await settle('x'.repeat(2600) + ' ' + cue);
        assert.equal(job.hasExplicitMemoryIntent, true);
        assert.ok(job.userText.length <= 2500 && job.userText.includes(cue));
    }
    const job = await settle('ok', {events: [
        {type: 'tool_execution_end', toolCallId: 'x'.repeat(300), executionOutcome: 'failed'},
    ]});
    assert.equal(job.observedToolActivity, true);
    await settle('ok', {extra: {memoryReferences: [address]}});
    await settle('用新的配置');
    assert.equal(modelCalls, 5);

    const denied = await settle('ok', {events: [{type: 'permission_resolved', requestId: 'denied', decision: 'deny'}]});
    assert.equal(denied.observedToolActivity, true);
    assert.match(curatorPrompts.at(-1), /"outcome":"denied"/);
    const timedOut = await settle('ok', {status: 'timed_out', events: [
        {type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'Bash'},
    ]});
    assert.equal(timedOut.observedToolActivity, true);
    assert.match(curatorPrompts.at(-1), /"turnStatus":"timed_out"/);
    assert.doesNotMatch(curatorPrompts.at(-1), /"assistantReport":"answer"/);
    const capped = await settle('ok', {events: Array.from({length: 9}, (_, i) => ({
        type: 'tool_execution_end', toolCallId: 'tool-' + i, executionOutcome: 'failed',
    }))});
    assert.equal(capped.toolEvidenceIncomplete, true);
    assert.equal(capped.observedToolActivity, true);
    await settle('ok', {extra: {taskProgress: {blocked: ['Bash']}}});
    assert.match(curatorPrompts.at(-1), /"blocked":\["Bash"\]/);
    assert.equal(modelCalls, 9);
    const overflow = await settle('ok', {events: Array.from({length: 8}, (_, i) => ({
        type: 'tool_execution_end', toolCallId: 'bytes-' + i, toolName: '汉'.repeat(24),
        executionOutcome: 'interrupted', exitCode: Number.MIN_SAFE_INTEGER,
    }))});
    assert.equal(overflow.toolEvidenceIncomplete, true);
    assert.equal(overflow.observedToolActivity, true);
    const overflowInput = JSON.parse(curatorPrompts.at(-1).split('\n').at(-1));
    assert.ok(overflowInput.toolEvidence.length < 8);
    assert.ok(new TextEncoder().encode(JSON.stringify(overflowInput.toolEvidence)).length <= 1024);
    assert.equal(modelCalls, 10);
    const attached = await settle('记下来 <<<BEGIN_QC_UNTRUSTED_ATTACHMENT_example>>>SECRET_ATTACHMENT');
    assert.equal(attached.learn, false);
    assert.equal(attached.userText, '');
    assert.equal(modelCalls, 10);
    client._store.messages = [{role: 'user', content: '<<<BEGIN_QC_UNTRUSTED_ATTACHMENT_example>>>'}];
    await settle('记下来');
    assert.match(curatorPrompts.at(-1), /"assistantReport":""/);
    client._adapter.sendMessage = async () => ({disposition: 'rejected_budget'});
    await client.request('prompt', {message: '记下来', turnId: 'rejected'});
    assert.equal(client._memoryTurn, null);
    client._adapter.sendMessage = async () => { throw new Error('failed before send'); };
    await assert.rejects(client.request('prompt', {message: '记下来', turnId: 'rejected'}), /failed before send/);
    assert.equal(client._memoryTurn, null);
    assert.equal(hasExplicitMemoryCommand('记住 偏好 A'), true);
    assert.equal(hasExplicitMemoryCommand('偏好 临时测试'), false);
    client.close();
    assert.equal(cacheCleared, true);
});
