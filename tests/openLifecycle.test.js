import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

function methods(path, names, env = {}) {
    const source = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
    const body = names.map(name => {
        const start = source.indexOf('    ' + name + '(');
        assert.ok(start >= 0, name);
        return source.slice(start, source.indexOf('\n    }', start) + 6);
    });
    return Function('console', ...Object.keys(env), 'return ({' + body.join(',') + '})')(
        {debug() {}, warn() {}}, ...Object.values(env));
}

function fixture() {
    const pending = new Map();
    const calls = [];
    let next = 0;
    const menu = {isOpen: false,
        open() { this.isOpen = true; obj._onHostMenuOpenStateChanged(true, 1); },
        close() { this.isOpen = false; obj._onHostMenuOpenStateChanged(false, 1); }};
    const obj = methods('extension.js', ['_onHostMenuOpenStateChanged', '_toggleQuickChatPanel',
        '_showChat', '_hideChatWork', '_isChatVisible', '_queueChatOpen'],
    {global: {stage: {get_key_focus: () => null}}});
    Object.assign(obj, {
        _getSettingString: () => '',
        _enabled: true, _lifecycleGeneration: 1, _tab: 'ai',
        _dateIntegration: {menu, setChatVisible() {}},
        _isSessionUnlockedAndAlive: () => true, _updateAiTabBadge() {},
        _panel: {closeSlashMenu() {}, wrapper: {visible: true}, selectTab() {}, syncThemeStyle() {},
            entry: {mapped: true, grab_key_focus: () => calls.push('focus')},
            flushPendingBackgroundWork: () => calls.push('flush')},
        _ensureClient: () => calls.push('connect'),
        _scheduleTimeout(ms, fn) { pending.set(++next, fn); return next; },
        _clearTimer(id) { pending.delete(id); },
    });
    return {obj, calls, drain() {
        for (const [id, fn] of pending) { pending.delete(id); fn(); }
    }};
}

test('shortcut and menu signal share a single open', () => {
    const {obj, calls, drain} = fixture();
    obj._toggleQuickChatPanel();
    assert.deepEqual(calls, []);
    drain();
    assert.deepEqual(calls, ['flush', 'focus', 'connect']);
});
test('rapid close cancels every pending open', () => {
    const {obj, calls, drain} = fixture();
    for (let i = 0; i < 200; i++) obj._toggleQuickChatPanel();
    drain();
    assert.deepEqual(calls, []);
});
test('do not steal focus from picker or unmapped entry', () => {
    for (const picker of [true, false]) {
        const {obj, calls, drain} = fixture();
        obj._toggleQuickChatPanel();
        obj._modelPicker = {isOpen: picker};
        obj._panel.entry.mapped = picker;
        drain();
        assert.deepEqual(calls, ['flush', 'connect']);
    }
});
test('lock or replacement before dispatch prevents stale work', () => {
    for (const lock of [true, false]) {
        const {obj, calls, drain} = fixture();
        obj._toggleQuickChatPanel();
        if (lock) obj._isSessionUnlockedAndAlive = () => false;
        else obj._panel = {};
        drain();
        assert.deepEqual(calls, []);
    }
});
test('allocation feedback stops and resumes after quiet period', () => {
    let now = 0, idle, writes = 0;
    const obj = methods('ui/chatPanel.js', ['_syncScrollChildWidth'],
        {GLib: {get_monotonic_time: () => now}});
    Object.assign(obj, {_pendingWidthUpdates: new Map(), _widthBursts: new Map(),
        last: 0, _scheduleIdle(fn) { idle = fn; return 1; }});
    function resize(width) {
        obj._syncScrollChildWidth({get_allocation_box: () => ({x1: 0, x2: width})},
            {set_width() { writes++; }}, 'last');
        idle?.();
        idle = null;
    }
    for (let i = 0; i < 100; i++) { now += 16000; resize(500 + i % 2 * 20); }
    assert.equal(writes, 6);
    now += 300000;
    resize(580);
    assert.equal(writes, 7);
});
