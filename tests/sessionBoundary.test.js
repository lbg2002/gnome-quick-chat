import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {HistoryWindowController} from '../core/renderScheduler.js';
import {SessionStoreEngine, storedSessionExistsWithIo, resolvePreviousSessionId,
    planSessionRetentionCleanup} from '../core/sessionEngine.js';
import {detailedMessages} from '../protocol.js';
import {registerGiMocks} from './helpers/giMockLoader.js';

registerGiMocks();
const {BackendClient} = await import('../backendClient.js');
const {listStoredSessionsAsync, executeApprovedSessionCleanupAsync} = await import('../core/sessionStore.js');
const noop = () => {};
function productionClass(file, name, bindings) {
    const src = readFileSync(new URL('../' + file, import.meta.url), 'utf8')
        .replace(/^import [\s\S]*? from ['"][^'"]+['"];$/gm, '')
        .replace(/^export \{[^}]+\};$/gm, '')
        .replace(/^export (?:default )?(?=class |function )/gm, '');
    return new Function(...Object.keys(bindings), src + '\nreturn ' + name)(...Object.values(bindings));
}

function setup(bindings = {}) {
    const Shell = productionClass('extension.js', 'QuickChat', {
        Extension: class {}, detailedMessages, Main: {sessionMode: {}},
        resolvePreviousSessionId, planSessionRetentionCleanup, ...bindings,
    });
    const View = productionClass('ui/chatPanel.js', 'ChatPanelView', {DEFAULT_HISTORY_PAGE_SIZE: 20});
    const ext = new Shell();
    const client = new BackendClient(noop, noop);
    const statuses = [];
    const controller = {client, currentSessionId: 'origin', clientGeneration: 5, ready: true, stopClient: noop};
    const historyWindow = new HistoryWindowController({pageSize: 20});
    const panel = Object.assign(Object.create(View.prototype), {
        historyWindow, messagesBox: {}, _historyMountGen: 1, _scheduleTimeout: () => 0,
        setStatusIndicator: (...args) => statuses.push(args), syncHistoryWindowButtons: noop,
        updateJumpBottomVisibility: noop, _mountHistoryMessageCard: msg => ({id: msg.id}),
        _onLoadOlderArchivePage: size => ext._loadOlderArchivePage(size),
    });
    Object.assign(ext, {_panel: panel, _chatController: controller, _enabled: true,
        _lifecycleGeneration: 7, _getSettingString: key => key === 'session-id' ? controller.currentSessionId : '',
        _scheduleTimeout: noop, _getSettingInt: () => 2,
    });
    client._sessionId = controller.currentSessionId;
    return {ext, client, controller, panel, statuses, historyWindow};
}
const records = (start, end) => Array.from({length: end - start + 1}, (_, i) =>
    ({id: 'msg' + (start + i), role: 'user', revision: start + i, content: 'Question ' + (start + i)}));
const jsonl = items => items.map(m => JSON.stringify(m)).join('\n') + '\n';

test('A1: real panel → extension → BackendClient → engine: 45 records, failure, retry, no repeats', async () => {
    const {client, historyWindow, panel, statuses} = setup();
    let fail = true;
    const store = client._store = new SessionStoreEngine('origin', {sessionsRootDir: '/test-a1', io: {
        exists: async file => file.endsWith('archive.jsonl'),
        async readText() {
            if (fail) throw new Error('disk offline');
            return jsonl(records(1, 45));
        },
    }});
    historyWindow.reset([], {externalArchivedCount: 45});
    await panel.prependOlderHistoryBatch();
    assert.match(statuses.at(-1)[1], /重试/);
    assert.equal(historyWindow.externalArchivedCount, 45);
    fail = false;
    for (const remaining of [25, 5, 0]) {
        await panel.prependOlderHistoryBatch();
        assert.equal(historyWindow.nextBeforeArchiveOffset, remaining);
        assert.equal(historyWindow.externalArchivedCount, remaining);
        assert.deepEqual(historyWindow.allMessages.map(m => m.id), records(remaining + 1, 45).map(m => m.id));
    }
    assert.equal(historyWindow.hasOlder, false);
    const legacy = await client.request('get_archive_page', {beforeIndex: 5, limit: 20});
    assert.equal(legacy.messages.length, 5);
    const shifted = await client.request('get_archive_page', {beforeArchiveOffset: 25, beforeMessageId: 'msg19'});
    assert.equal(shifted.messages.at(-1).id, 'msg18');
    store.release();
});

test('A1: same client changes session during archive read; discard the old page', async () => {
    const {client, controller, historyWindow, panel} = setup();
    historyWindow.reset([], {externalArchivedCount: 1});
    const gate = Promise.withResolvers();
    client._store = {loadArchivedHistoryPage: () => gate.promise};
    const pending = panel.prependOlderHistoryBatch();
    controller.currentSessionId = 'other';
    gate.resolve({messages: records(1, 1), nextBeforeArchiveOffset: 0});
    await pending;
    assert.deepEqual(historyWindow.allMessages, []);
});

test('A2: export from A during a fast switch to B uses A history, file name and title; no overwrite', async () => {
    const prior = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = mkdtempSync(path.join(os.tmpdir(), 'qc-arch-export-'));
    try {
        const {client} = setup();
        const gate = Promise.withResolvers();
        const started = Promise.withResolvers();
        client._store = {meta: {backend: 'original'}, loadFullLogicalHistory() {
            started.resolve();
            return gate.promise;
        }};
        client._adapter = {setSessionStore: noop};
        client._createSessionStore = id => ({sessionId: id, meta: {backend: 'replacement'}});
        const first = client.request('export_session');
        const second = client.request('export_session');
        await started.promise;
        assert.ok(client.startNewSession('replacement', noop));
        gate.resolve({messages: records(1, 2), archivedCount: 2});
        const [one, two] = await Promise.all([first, second]);
        assert.notEqual(one.filePath, two.filePath);
        for (const result of [one, two]) {
            assert.match(path.basename(result.filePath), /-origin-/);
            const file = readFileSync(result.filePath, 'utf8');
            assert.match(file, /origin/);
            assert.match(file, /Question 2/);
            assert.doesNotMatch(file, /replacement/);
        }
    } finally {
        if (prior === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prior;
    }
});

test('A2: switching sessions blocks clipboard and status writes; last explicit copy wins', async () => {
    const clipboard = [];
    const {ext, client, controller, statuses} = setup({
        St: {ClipboardType: {}, Clipboard: {get_default: () => ({set_text: (_, text) => clipboard.push(text)})}},
    });
    const gates = [];
    client.request = () => {
        const gate = Promise.withResolvers();
        gates.push(gate);
        return gate.promise;
    };
    const copy = () => ext._exportCurrentSession({copyOnly: true});
    const pending = copy();
    controller.currentSessionId = 'other';
    gates[0].resolve({sessionId: 'origin', content: 'wrong'});
    await pending;
    assert.equal(statuses.length, 0);
    const older = copy();
    const newest = copy();
    gates[2].resolve({sessionId: 'other', content: 'new'});
    gates[1].resolve({sessionId: 'other', content: 'old'});
    await Promise.all([older, newest]);
    assert.deepEqual(clipboard, ['new']);
});

test('A4: old delete / undo completion cannot clear the next lifecycle owner or set its status', async () => {
    for (const name of ['_undoLastRewind', '_deleteCurrentSession']) {
        const gate = Promise.withResolvers();
        const {ext, client, statuses} = setup({deleteStoredSessionAsync: () => gate.promise});
        client.request = () => gate.promise;
        const pending = ext[name]();
        assert.ok(ext._sessionMutationLock);
        ext._lifecycleGeneration++;
        ext._sessionMutationLock = false;
        const owner = ext._beginSessionMutation();
        gate.reject(new Error('delayed failure'));
        await pending;
        assert.equal(owner.current(), true);
        assert.equal(statuses.length, 0);
        owner.finish();
        assert.equal(ext._sessionMutationLock, false);
    }
});

test('A3: approved cleanup reports successful, skipped and failed separately, not a green success', async () => {
    const ids = ['good', 'gone', 'blocked', 'broken'];
    const sessions = ids.map(sessionId => ({sessionId, messageCount: 1, updatedAt: 1}));
    const io = {
        pathType: async p => p.endsWith('.qc.json') || p.endsWith('/gone') ? 'missing' : 'directory',
        listDir: async () => [{name: 'meta.json', isRegular: true}],
        moveDirectory: async src => { if (src.endsWith('broken')) throw new Error('EACCES'); },
        trashDirectory: async dir => assert.match(dir, /good/),
        newId: () => 'uuid',
    };
    const run = (batch, options) => executeApprovedSessionCleanupAsync(batch, {
        ...options, sessionsRootDir: '/cleanup', io,
    });
    const summary = await run(ids, {protectedIds: ['blocked']});
    assert.equal(summary.deletedCount, 1);
    assert.equal(summary.skippedCount, 2);
    assert.match(summary.errors[0], /EACCES/);
    const {ext, statuses} = setup({
        listStoredSessionsAsync: async () => sessions, executeApprovedSessionCleanupAsync: run,
        resolvePreviousSessionId: () => 'blocked',
    });
    await ext._approveRetentionCleanup(ids);
    assert.equal(statuses.at(-1)[0], 'error');
    assert.match(statuses.at(-1)[1], /回收站 1，跳过 2，失败 1/);
});

test('B1: 100 sessions, notification target consults only root and target type, no list or body read', async () => {
    const root = '/notifications';
    const dirs = new Set([root, ...Array.from({length: 100}, (_, i) => root + '/sid-' + i)]);
    const stats = [];
    let opened = '';
    const io = {pathType: async p => {
        stats.push(p);
        return dirs.has(p) ? 'directory' : 'missing';
    }};
    const {ext} = setup({
        storedSessionExistsAsync: id => storedSessionExistsWithIo(root, id, io),
        resolveNotificationClickTarget: (target, {existingSessionIds}) => existingSessionIds.includes(target.sessionId)
            ? {action: 'switch_session_and_focus', sessionId: target.sessionId} : {action: 'ignore'},
    });
    ext._restoreSessionById = id => { opened = id; };
    ext._panel.scrollBottom = noop;
    ext._showChat = noop;
    for (const id of ['sid-10', 'gone', '../removed']) {
        opened = '';
        await ext._handleNotificationClicked({sessionId: id});
        assert.equal(opened, id === 'sid-10' ? id : '');
    }
    assert.deepEqual(stats, [root, root + '/sid-10', root, root + '/gone']);
});

test('B4: 20/200 sessions, ≤8 metadata reads for first paint, repair legacy previews only in full pass', async () => {
    for (const count of [20, 200]) {
        const entries = Array.from({length: count}, (_, i) =>
            ({name: 'sid-' + i, isDir: true, modified: i + 1}));
        const reads = [];
        let stats = 0;
        let listings = 0;
        const io = {
            pathType: async () => 'directory',
            exists: async p => p.endsWith('/meta.json') || p.endsWith('/messages.jsonl'),
            listDir: async () => { listings++; return entries; },
            statBytes: async () => { stats++; return 0; },
            async readText(file) {
                reads.push(file);
                const n = Number(/sid-(\d+)/.exec(file)[1]);
                if (file.endsWith('messages.jsonl')) return jsonl(records(1, 1));
                if (n === count - 2) return '{invalid';
                return JSON.stringify({updatedAt: n + 1, preview: 'title ' + n,
                    hotMessageCount: 1, archivedMessageCount: 0});
            },
        };
        for (const warm of [false, true]) {
            stats = listings = reads.length = 0;
            let painted = false;
            const result = await listStoredSessionsAsync({
                sessionsRootDir: '/recent-' + count, io, metadataOnly: true,
                recentIds: warm ? entries.slice(-8).map(e => e.name) : [],
                onRecent: recent => {
                    assert.equal(recent[0].sessionId, 'sid-' + (count - 1));
                    assert.equal(recent.length, 7);
                    assert.equal(reads.length, 8);
                    assert.ok(reads.every(file => file.endsWith('meta.json')));
                    assert.equal(listings, warm ? 0 : 1);
                    assert.equal(stats, 0);
                    painted = true;
                },
            });
            assert.ok(painted);
            assert.equal(result.length, count);
            assert.equal(result.find(item => item.sessionId === 'sid-' + (count - 2)).preview, 'Question 1');
        }
    }
});
