import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {ChatController} from '../core/chatController.js';
import {parseMarkdownBlocks, StreamingMarkdownParser} from '../core/markdownStreamParser.js';
import {matchSlashCommands, parseQuickPromptsConfig, DEFAULT_QUICK_PROMPTS} from '../core/quickActions.js';
import {planSessionRetentionCleanup, resolvePreviousSessionId} from '../core/sessionEngine.js';
import {formatDisplayBufferWithCap, HistoryWindowController, UI_BUFFER_CAPS, updateDisplayPreview} from '../core/renderScheduler.js';

const source = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const noop = () => {};
const tick = () => new Promise(resolve => setImmediate(resolve));

// Execute the production classes with only native imports substituted.
function loadClass(file, name, native) {
    const code = source(file)
        .replace(/^import [\s\S]*? from ['"][^'"]+['"];$/gm, '')
        .replace(/^export \{[^}]+\};$/gm, '')
        .replace(/^export (?:default )?(?=class |function )/gm, '');
    return new Function(...Object.keys(native), code + '\nreturn ' + name)(...Object.values(native));
}

function clock() {
    const tasks = new Map();
    let next = 0;
    const GLib = {
        timeout_add(_priority, _ms, fn) {
            tasks.set(++next, fn);
            return next;
        },
        source_remove: id => tasks.delete(id),
        uuid_string_random: () => 'session-' + ++next,
    };
    return {
        GLib, tasks,
        run() {
            for (const [id, fn] of [...tasks]) {
                if (tasks.delete(id)) fn();
            }
        },
    };
}

function sessionFixture() {
    const time = clock();
    const Main = {sessionMode: {isLocked: false, isGreeter: false}};
    const Extension = loadClass('extension.js', 'QuickChat', {
        Extension: class {}, Main, GLib: time.GLib,
    });
    const ext = new Extension();
    let sessionId = 'initial';
    const changed = new Map();
    const render = [];
    const started = [];
    const closed = [];
    let delayStartup = null;
    const controller = new ChatController({
        loadRuntimeEnvironment: async () => ({
            sessionId, config: {mode: 'readonly'}, workspace: '', sessionsDir: '',
        }),
        createClient: () => ({
            async startAsync(_config, _workspace, _dir, id) {
                this.id = id;
                started.push(id);
                await delayStartup;
            },
            startNewSession(id, commitSelection) {
                commitSelection();
                this.id = id;
                return true;
            },
            request(command) {
                return ({get_messages: {messages: []}, get_state: {backend: 'codex'}, flush_session: {ok: true}})[command];
            },
            close() {
                if (!this.closed) closed.push(this.id);
                this.closed = true;
            },
        }),
        onStateChanged: ({sessionId: id}) => render.push(id),
        scheduleDelay(ms, fn) {
            const id = time.GLib.timeout_add(0, ms, fn);
            return () => time.GLib.source_remove(id);
        },
    });
    Object.assign(ext, {
        _enabled: true,
        _lifecycleGeneration: 42,
        _timers: new Set(),
        _settings: {
            settings_schema: {has_key: key => key === 'session-id'},
            get_string: () => sessionId,
            set_string: (_, id) => { sessionId = id; return true; },
            connect: (key, callback) => { changed.set(key, callback); return key; },
            disconnect: key => changed.delete(key),
        },
        _observedSessionId: sessionId,
        _chatController: controller,
        _rememberPreviousNonEmptySessionId: noop,
        _onClientStateReady: () => render.push(controller.currentSessionId),
        _resetTransientComposerState: noop,
        _refreshAttachmentBarUi: noop,
        _cancelEditQuestion: noop,
        _panel: {
            chatBox: {}, setStatusIndicator: noop, toggleSessionMenu: noop,
            toggleFileAttachBar: noop, closeSlashMenu: noop, setRouteSuggestion: noop,
            renderAttachments: noop, setBusyVisual: noop, updateAiTabBadge: noop,
            flushPendingBackgroundWork: noop, dispose: noop,
        },
    });
    ext._connectSettingsSignals();
    return {
        ext, time, Main, controller, render, started, closed,
        get sessionId() { return sessionId; },
        delayStartup: promise => { delayStartup = promise; },
        notify: () => changed.get('changed::session-id')(),
    };
}

test('New sessions reuse the ready client and ignore repeated clicks', async () => {
    const f = sessionFixture();
    await f.ext._ensureClient();
    const client = f.controller.client;
    const generation = f.controller.clientGeneration;
    for (let i = 0; i < 100; i++) {
        await Promise.all([f.ext._newSession(), f.ext._newSession()]);
        f.notify();
        assert.equal(f.controller.client, client);
        assert.equal(f.controller.clientGeneration, generation);
        assert.equal(f.controller.currentSessionId, f.sessionId);
        assert.equal(f.render.length, i + 2);
        assert.equal(f.render.at(-1), f.sessionId);
        assert.equal(f.time.tasks.size, 0);
    }
    assert.deepEqual(f.started, ['initial']);
    assert.deepEqual(f.closed, []);
    f.ext.disable();
});

test('Pending backend settings still reconnect on new session', async () => {
    const f = sessionFixture();
    await f.ext._ensureClient();
    for (let i = 1; i <= 100; i++) {
        f.controller.scheduleConfigReconnect();
        await Promise.all([f.ext._newSession(), f.ext._newSession()]);
        f.notify(); // Deliver changed::session-id after the mutation lock was released.
        assert.equal(f.time.tasks.size, 1);
        f.time.run();
        await tick();
        f.notify();
        assert.equal(f.time.tasks.size, 0);
        assert.equal(f.started.length, i + 1);
        assert.equal(f.render.at(-1), f.sessionId);
        assert.equal(f.render.length, i + 1);
        assert.equal(f.ext._sessionSwitchInFlight, false);
    }
    assert.equal(f.closed.length, 100);
    f.ext.disable();
    assert.equal(f.closed.length, 101);
    assert.equal(f.time.tasks.size, 0);
});

test('external session changes still reconnect, while lock, logout and relogin reject stale startup', async () => {
    const f = sessionFixture();
    await f.ext._ensureClient();
    f.ext._settings.set_string('session-id', 'external');
    f.notify();
    f.time.run();
    await tick();
    assert.deepEqual(f.render, ['initial', 'external']);

    f.controller.scheduleConfigReconnect();
    await f.ext._newSession();
    f.Main.sessionMode.isLocked = true;
    f.ext._onSessionModeUpdated(42);
    f.time.run();
    assert.equal(f.ext._sessionSwitchInFlight, false);
    assert.equal(f.controller.client, null);
    assert.equal(f.render.length, 2);

    f.Main.sessionMode.isLocked = false;
    f.ext._onSessionModeUpdated(42);
    let resolve;
    f.delayStartup(new Promise(done => { resolve = done; }));
    const pending = f.ext._ensureClient();
    await tick();
    assert.equal(f.started.length, 3);
    f.Main.sessionMode.isGreeter = true;
    f.ext._onSessionModeUpdated(42);
    f.ext.disable();
    resolve();
    await pending;
    assert.equal(f.render.length, 2);
    assert.equal(f.time.tasks.size, 0);
    const next = sessionFixture();
    next.ext._onSessionModeUpdated(42);
    await next.ext._ensureClient();
    await next.ext._newSession();
    next.time.run();
    await tick();
    assert.equal(next.render.length, 2);
    next.ext.disable();
});

test('native panel destruction cancels a queued new session before touching stale actors', async () => {
    const f = sessionFixture();
    await f.ext._ensureClient();
    f.controller.scheduleConfigReconnect();
    await f.ext._newSession();
    assert.equal(f.time.tasks.size, 1);
    f.ext._onPanelDestroyed(42);
    f.time.run();
    await tick();
    assert.equal(await f.ext._ensureClient(), null);
    assert.equal(f.ext._sessionSwitchInFlight, false);
    assert.equal(f.controller.client, null);
    assert.equal(f.time.tasks.size, 0);
    assert.deepEqual(f.render, ['initial']);
    f.ext.disable();
});

function actorFixture({withDateMenu = false} = {}) {
    const time = clock();
    const chrome = new Set();
    const clipboard = [];
    const statusArea = new Map();
    let focus = null;
    const stage = {get_key_focus: () => focus, set_key_focus: actor => { focus = actor; }};
    class Actor {
        constructor(props = {}) {
            Object.assign(this, {visible: true, children: [], handlers: new Map()}, props);
            this.styleClasses = new Set((this.style_class || '').split(/\s+/).filter(Boolean));
        }
        connect(signal, handler) {
            const handlers = this.handlers.get(signal) ?? [];
            handlers.push(handler);
            this.handlers.set(signal, handlers);
            return handler;
        }
        disconnect(handler) {
            for (const [signal, handlers] of this.handlers) {
                this.handlers.set(signal, handlers.filter(item => item !== handler));
            }
        }
        emit(signal, ...args) {
            for (const handler of this.handlers.get(signal) ?? []) handler(this, ...args);
        }
        show() { this.visible = true; }
        hide() { this.visible = false; }
        get_parent() { return this.parent; }
        get_children() { return this.children; }
        insert_child_at_index(child, index) {
            assert.equal(child.parent, undefined);
            this.children.splice(index, 0, child);
            child.parent = this;
        }
        add_style_class_name(name) { this.styleClasses.add(name); }
        add_style_pseudo_class(name) { this.styleClasses.add(':' + name); }
        remove_style_class_name(name) { this.styleClasses.delete(name); }
        add_child(child) {
            assert.equal(child.parent, undefined);
            this.children.push(child);
            child.parent = this;
        }
        remove_child(child) {
            assert.equal(child.parent, this);
            this.children.splice(this.children.indexOf(child), 1);
            child.parent = undefined;
        }
        destroy_all_children() { for (const child of [...this.children]) child.destroy(); }
        contains(actor) { return this === actor || this.children.some(child => child.contains(actor)); }
        destroy() {
            this.parent?.remove_child(this);
            this.emit('destroy');
            for (const child of [...this.children]) child.destroy();
            this.handlers.clear();
        }
        set_size(width, height) { this.width = width; this.height = height; }
        set_width(width) { this.width = width; }
        set_height(height) { this.height = height; }
        set_position(x, y) { this.position = [x, y]; }
    }
    class BoxLayout extends Actor {}
    class Label extends Actor {
        clutter_text = {set_attributes() {}, set_markup(markup) { this.markup = markup; }};
        measurements = 0;
        get_preferred_height(width) {
            this.measurements++;
            return [16, Math.ceil(this.text.length * 12 / width) * 16];
        }
    }
    class Adjustment extends Actor {
        lower = 0;
        upper = 0;
        page_size = 0;
        _value = 0;
        get value() { return this._value; }
        set value(value) {
            this._value = value;
            this.emit('notify::value');
        }
    }
    class ScrollView extends Actor {
        vadjustment = new Adjustment();
        set_child(child) {
            assert.ok(child instanceof BoxLayout, 'St.ScrollView requires StScrollable');
            this.add_child(child);
        }
    }
    class Entry extends Actor {
        constructor(props) {
            super(props);
            this.clutter_text = new Actor();
            this.add_child(this.clutter_text);
        }
        grab_key_focus() { stage.set_key_focus(this.clutter_text); }
        get_text() { return this.text; }
        set_text(text) { this.text = text; }
    }
    class PanelButton extends Actor {
        menu = {box: new BoxLayout()};
        destroy() { this.menu.box.destroy(); super.destroy(); }
    }
    const nativeDate = new BoxLayout();
    const notifications = new Actor();
    const calendar = new Actor();
    nativeDate.add_child(notifications);
    nativeDate.add_child(calendar);
    const shellMenu = {box: new BoxLayout()};
    const popupContent = new Actor();
    shellMenu.box.add_child(popupContent);
    popupContent.add_child(nativeDate);
    const Main = {
        pushModal: () => assert.fail('unexpected modal grab'),
        popModal: () => assert.fail('unexpected modal release'),
        layoutManager: {
            primaryMonitor: {x: 0, y: 0, width: 1280, height: 720},
            addChrome(actor) {
                chrome.add(actor);
                actor.connect('destroy', () => chrome.delete(actor));
            },
        },
        sessionMode: {hasNotifications: true},
        panel: {
            get statusArea() {
                assert.ok(withDateMenu, 'standalone fallback must avoid DateMenu access');
                return {dateMenu: {menu: shellMenu, _messageList: notifications}};
            },
            addToStatusArea(name, button) {
                assert.ok(!statusArea.has(name));
                statusArea.set(name, button);
                button.connect('destroy', () => statusArea.delete(name));
            },
        },
    };
    const native = {
        Main, Clutter: {Orientation: {}, ActorAlign: {}, KEY_Escape: 1, BinLayout: class {}},
        Pango: {WrapMode: {}, EllipsizeMode: {}, AttrList: class { insert() {} }, attr_line_height_new: factor => factor},
        St: {
            BoxLayout, Label, ScrollView, Entry, Button: Actor, Widget: Actor, Icon: Actor, PolicyType: {},
            ClipboardType: {CLIPBOARD: 1},
            Clipboard: {get_default: () => ({set_text: (type, text) => clipboard.push({type, text})})},
        },
        GLib: time.GLib, global: {stage}, PanelMenu: {Button: PanelButton},
    };
    return {native, time, chrome, clipboard, statusArea, stage, shellMenu, popupContent, nativeDate, notifications, calendar, Actor};
}

test('100 capsule toggles preserve other focus, coalesce updates and release owned resources', async () => {
    const f = actorFixture();
    const Capsule = loadClass('ui/capsuleView.js', 'CapsuleView', f.native);
    const view = new Capsule({onSubmit: () => true});
    const other = new f.Actor();
    for (let i = 0; i < 100; i++) {
        view.toggle();
        assert.equal(f.chrome.size, 1);
        assert.equal(view.actor.reactive, false);
        assert.equal(f.stage.get_key_focus(), view.entry.clutter_text);
        view.entry.set_text('测试输入');
        view.entry.clutter_text.emit('activate');
        await tick();
        assert.equal(f.stage.get_key_focus(), null);
        view.trackTurn('current');
        view.recordEvent({type: 'message_update', turnId: 'stale', assistantMessageEvent: {type: 'text_delta', delta: 'ignore'}});
        assert.equal(f.time.tasks.size, 0);
        for (let j = 0; j < 20; j++) {
            view.recordEvent({type: 'message_update', turnId: 'current', assistantMessageEvent: {type: 'text_delta', delta: '字'.repeat(1000)}});
        }
        assert.equal(f.time.tasks.size, 1);
        f.time.run();
        assert.equal(view._responseLabel.text.length, 10000);
        assert.equal(view._answerViewport.height, 240);
        view.recordEvent({type: 'message_update', turnId: 'current', assistantMessageEvent: {type: 'text_delta', delta: '尾'}});
        f.stage.set_key_focus(other);
        view.toggle();
        assert.equal(f.stage.get_key_focus(), other);
        assert.equal(f.time.tasks.size, 0);
        view.reset();
        assert.equal(view.entry.get_text(), '');
        assert.equal(view._responseLabel.text, '');
        assert.equal(view._answerViewport.height, 44);
    }
    view.show();
    f.stage.set_key_focus(other);
    view.actor.destroy(); // Shell-side destruction can precede extension disable.
    assert.equal(view.actor, null);
    view.dispose();
    assert.equal(f.chrome.size, 0);
    assert.equal(f.time.tasks.size, 0);
    assert.equal(f.stage.get_key_focus(), other);
});

test('capsule applies light styling before build and updates an open actor', () => {
    const f = actorFixture();
    const Capsule = loadClass('ui/capsuleView.js', 'CapsuleView', f.native);
    const view = new Capsule();
    view.setLightTheme(true);
    view.show();
    assert.ok(view.actor.styleClasses.has('qc-light'));
    view.setLightTheme(false);
    assert.ok(!view.actor.styleClasses.has('qc-light'));
    view.setLightTheme(true);
    assert.ok(view.actor.styleClasses.has('qc-light'));
    view.dispose();
});

test('capsule copies the exact buffer and clears feedback on timeout, hide, and destruction', () => {
    const f = actorFixture();
    const Capsule = loadClass('ui/capsuleView.js', 'CapsuleView', f.native);
    const view = new Capsule();
    view.show();
    view.beginAnswer();
    const copy = view._copyButton;
    assert.equal(copy.visible, false);
    view.trackTurn('copy');
    const replace = text => {
        view.recordEvent({type: 'message_update', turnId: 'copy', assistantMessageEvent: {type: 'text_replace', text}});
        f.time.run();
    };
    replace('   ');
    assert.equal(copy.visible, false);
    replace(' 回答\n');
    assert.equal(copy.visible, true);
    copy.emit('clicked');
    copy.emit('clicked');
    assert.deepEqual(f.clipboard, [{type: 1, text: ' 回答\n'}, {type: 1, text: ' 回答\n'}]);
    assert.equal(copy.label, '✓ 已复制');
    assert.equal(f.time.tasks.size, 1);
    f.time.run();
    assert.equal(copy.label, '复制');
    assert.ok(!copy.styleClasses.has('qc-copied'));
    copy.emit('clicked');
    view.hide();
    assert.equal(f.time.tasks.size, 0);
    view.show();
    copy.emit('clicked');
    view.actor.destroy();
    assert.equal(f.time.tasks.size, 0);
    view.dispose();
});

test('capsule skips capped height measurements and pauses following while the user is above the bottom', () => {
    const f = actorFixture();
    const Capsule = loadClass('ui/capsuleView.js', 'CapsuleView', f.native);
    const view = new Capsule();
    view.show();
    view.beginAnswer();
    view.trackTurn('measure');
    const send = (type, payload) => {
        view.recordEvent({type: 'message_update', turnId: 'measure', assistantMessageEvent: {type, ...payload}});
        f.time.run();
    };
    send('text_delta', {delta: '字'.repeat(2000)});
    const label = view._responseLabel;
    const measurements = label.measurements;
    const adjustment = view._answerViewport.vadjustment;
    const allocate = upper => {
        adjustment.upper = upper;
        adjustment.page_size = view._answerViewport.height;
        adjustment.emit('changed');
    };
    // St dispatches a value notification before the range's changed signal.
    adjustment.upper = 400;
    adjustment.page_size = view._answerViewport.height;
    adjustment.value = 1;
    adjustment.emit('changed');
    assert.equal(adjustment.value, 160);
    adjustment.value = 60;
    send('text_delta', {delta: '续'.repeat(100)});
    allocate(500);
    assert.equal(adjustment.value, 60);
    assert.equal(label.measurements, measurements);
    adjustment.value = 260;
    send('text_delta', {delta: '续'});
    allocate(540);
    assert.equal(adjustment.value, 300);
    assert.equal(label.measurements, measurements);

    send('text_replace', {text: '短'});
    assert.equal(label.measurements, measurements + 1);
    assert.equal(view._answerViewport.height, 44);
    view.dispose();
    assert.equal([...adjustment.handlers.values()].flat().length, 0);
});

test('width idles coalesce allocation updates and cancel when the child is destroyed', () => {
    const f = actorFixture();
    const Panel = loadClass('ui/chatPanel.js', 'ChatPanelView', f.native);
    const panel = Object.create(Panel.prototype);
    Object.assign(panel, {
        _pendingWidthUpdates: new Map(), _lastMessagesWidth: 0,
        _scheduleIdle: callback => f.time.GLib.timeout_add(0, 0, callback),
        _clearTimer: f.time.GLib.source_remove,
    });
    const scroll = new f.Actor();
    const child = new f.Actor();
    let width = 400;
    scroll.get_allocation_box = () => ({x1: 0, x2: width});
    const sync = () => panel._syncScrollChildWidth(scroll, child, '_lastMessagesWidth');
    panel._watchWidthActors(scroll, child, '_lastMessagesWidth');
    sync();
    width = 420;
    sync();
    assert.equal(child.width, undefined);
    assert.equal(f.time.tasks.size, 1);
    f.time.run();
    assert.equal(child.width, 420);
    width = 480;
    sync();
    child.destroy();
    sync();
    assert.equal(f.time.tasks.size, 0);
    assert.equal(child.width, 420);
});

test('picker reset and container destruction cancel outstanding search work', () => {
    const f = actorFixture();
    const Picker = loadClass('ui/modelPicker.js', 'ModelPickerController', f.native);
    const picker = new Picker({});
    const container = new f.Actor();
    picker.attachActors(container, null);
    picker.query = 'old query';
    picker._searchDebounceId = f.time.GLib.timeout_add(0, 0, () => assert.fail('stale search'));
    picker.resetSessionState();
    assert.equal(picker.query, '');
    assert.equal(f.time.tasks.size, 0);
    picker._searchDebounceId = f.time.GLib.timeout_add(0, 0, () => assert.fail('stale search'));
    container.destroy();
    assert.equal(picker.container, null);
    assert.equal(f.time.tasks.size, 0);
});

test('Markdown rejects overlapping markup and preserves full code when the card preview is capped', () => {
    const f = actorFixture();
    const render = loadClass('ui/markdownRenderer.js', 'renderCardBodyIncremental', {
        ...f.native, parseMarkdownBlocks, StreamingMarkdownParser,
        formatDisplayBufferWithCap, UI_BUFFER_CAPS, updateDisplayPreview,
    });
    const card = {bodyBox: new f.native.St.BoxLayout(), role: 'assistant', text: '[**a](https://example.com) b**'};
    const callbacks = [];
    const renderCard = () => render(card, {
        markdownEnabled: true,
        onCreateCodeCopyButton: copy => {
            callbacks.push(copy);
            return new f.Actor();
        },
    });
    renderCard();
    assert.equal(card.renderState.tailEntry.textLabel.text, card.text);
    assert.equal(card.renderState.tailEntry.textLabel.clutter_text.markup, undefined);

    card.text = '```js\nconst n = 1;\n```\n';
    renderCard();
    const frozen = card.renderState.tailEntry.actor;
    card.text += 'tail';
    renderCard();
    assert.equal(card.renderState.frozenEntries[0].actor, frozen);
    assert.equal(callbacks[0](), 'const n = 1;');

    const fullCode = 'x'.repeat(UI_BUFFER_CAPS.maxCardStreamingBytes + 500);
    card.text = '```text\n' + fullCode + '\n```\nDone';
    renderCard();
    assert.equal(callbacks.at(-1)(), fullCode);
    card.uiBodyExpanded = true;
    renderCard();
    assert.equal(card.renderState.frozenEntries[0].textLabel.text, fullCode);
    assert.equal(callbacks.at(-1)(), fullCode);
});

test('standalone panel mount and rollback preserve native notification and calendar parents', () => {
    const f = actorFixture();
    const Integration = loadClass('ui/dateMenuIntegration.js', 'DateMenuIntegration', f.native);
    for (let i = 0; i < 2; i++) {
        const integration = new Integration();
        const wrapper = new f.Actor();
        assert.equal(integration.mount(wrapper), true);
        assert.equal(wrapper.get_parent(), integration.menu.box);
        integration.unmount(wrapper);
        assert.equal(wrapper.get_parent(), undefined);
        assert.equal(f.statusArea.size, 0);
        assert.deepEqual(f.nativeDate.children, [f.notifications, f.calendar]);
    }
    f.native.Main.panel.addToStatusArea = () => { throw new Error('mount rejected'); };
    const integration = new Integration();
    const wrapper = new f.Actor();
    assert.equal(integration.mount(wrapper), false);
    assert.equal(wrapper.get_parent(), undefined);
    assert.equal(f.notifications.get_parent(), f.nativeDate);
    assert.equal(f.calendar.get_parent(), f.nativeDate);
});

test('embedded DateMenu toggles the original left column and restores it on destruction', () => {
    const f = actorFixture({withDateMenu: true});
    const Integration = loadClass('ui/dateMenuIntegration.js', 'DateMenuIntegration', f.native);
    const integration = new Integration();
    const wrapper = new f.Actor();
    const tabs = new f.Actor();
    wrapper.add_child(tabs);
    assert.equal(integration.mount(wrapper, tabs), true);
    assert.equal(integration.mountMode, 'datemenu');
    assert.equal(f.shellMenu.box.children[0], tabs);
    assert.equal(f.statusArea.size, 0);
    const slot = wrapper.get_parent();
    assert.equal(slot, f.notifications.get_parent());
    assert.equal(integration.setDimensions(460, 380), true);
    for (let i = 0; i < 30; i++) {
        integration.setChatVisible(true);
        assert.equal(wrapper.visible, true);
        assert.equal(f.notifications.visible, false);
        assert.deepEqual(f.nativeDate.children, [slot, f.calendar]);
        assert.deepEqual([slot.width, slot.height], [460, 380]);
        assert.equal(f.calendar.visible, true);
        integration.setChatVisible(false);
        assert.equal(f.notifications.visible, true);
        assert.equal(wrapper.visible, false);
        assert.deepEqual([slot.width, slot.height], [460, 380]);
    }
    integration.setDimensions(600, 500);
    assert.deepEqual([slot.width, slot.height], [600, 500]);
    f.native.Main.sessionMode.isLocked = true;
    integration.setChatVisible(true);
    assert.equal(wrapper.visible, false);
    assert.equal(tabs.visible, false);
    assert.equal(f.notifications.visible, true);
    f.native.Main.sessionMode.isLocked = false;
    integration.setChatVisible(true);
    tabs.destroy(); // Shell can destroy the separate tabs before the chat wrapper.
    wrapper.destroy();
    assert.equal(f.notifications.visible, true);
    assert.deepEqual(f.nativeDate.children, [f.notifications, f.calendar]);
    assert.deepEqual(f.shellMenu.box.children, [f.popupContent]);
    assert.equal(integration.mountMode, 'unmounted');
});

test('model picker has no stale DateMenu layout dependency', () => {
    assert.doesNotMatch(source('extension.js'), /nudgeLayout/);
    assert.doesNotMatch(source('ui/modelPicker.js'), /onNudgeLayout/);
});

test('experimental capsule defaults off and preferences bound titles and model names', () => {
    const schema = source('schemas/org.gnome.shell.extensions.quick-chat.gschema.xml');
    assert.match(schema, /key name="enable-experimental-capsule" type="b">\s*<default>false<\/default>/);
    assert.doesNotMatch(source('ui/capsuleView.js'), /\b(pushModal|popModal|grab_keyboard)\b|stage\.grab\(/);
    const prefs = source('prefs.js');
    for (const comboName of ['backendRow', 'providerComboRow', 'modelComboRow', 'effortRow', 'modeRow']) {
        assert.match(prefs, new RegExp(`compactNameCombo\\(${comboName}\\)`));
    }
    assert.match(source('ui/preferencesLayout.js'), /set_title_lines\(0\)/);
    assert.match(source('ui/preferencesLayout.js'), /set_subtitle_lines\(0\)/);
});

test('GNOME 50 UI polish keeps shared DateMenu sizing, focus feedback, and unwrapped labels', () => {
    const css = source('stylesheet.css');
    for (const selector of [
        '.qc-tab-button:focus',
        '.qc-entry:focus',
        '.qc-send-btn:focus',
        '.qc-picker-chip:focus',
        '.qc-picker-model-btn:focus',
        '.qc-button-subtle:focus',
        '.qc-seg-btn:focus',
        '.qc-tool-icon-btn:focus',
    ]) {
        assert.ok(css.includes(selector), `missing focus feedback rule for ${selector}`);
    }
    assert.match(css, /\.qc-in-date-menu \.qc-scroll-stack,\s*\.qc-in-date-menu \.qc-scroll\s*\{\s*min-height:\s*0;/);
    assert.match(css, /\.qc-picker-models\s*\{[\s\S]*?padding:\s*2px\s+12px\s+4px\s+0;/);
    assert.match(css, /\.qc-messages\s*\{[\s\S]*?padding:\s*4px\s+14px\s+10px\s+2px;/);

    const chatPanel = source('ui/chatPanel.js');
    assert.doesNotMatch(chatPanel, /set_width\(160\)/);
    assert.match(chatPanel, /applyDimensions\(\{shared = false, width = [^\n]+\n\s*height = [^\n]+\} = \{\}\)/);
    assert.match(chatPanel, /_createWrappingButton\(/);
    assert.match(chatPanel, /_onModelPickerToggled\(open\)/);
    assert.match(chatPanel, /this\.mountedCards\.length > 0/);
    assert.match(chatPanel, /_syncMessagesWidth\(/);
    assert.match(chatPanel, /this\.scroll\.disconnect\(this\._scrollAllocSig\)/);
    for (const iconName of ['mail-attachment-symbolic', 'edit-paste-symbolic', 'view-more-symbolic']) {
        assert.ok(chatPanel.includes(iconName), `missing symbolic icon ${iconName}`);
    }

    const messageCard = source('ui/messageCard.js');
    assert.match(messageCard, /clip_to_allocation:\s*true/);
    assert.match(messageCard, /name\.clutter_text\.ellipsize\s*=\s*Pango\.EllipsizeMode\.END/);

    const picker = source('ui/modelPicker.js');
    assert.match(picker, /qc-picker-scroll/);
    assert.match(picker, /qc-segmented-group/);
    assert.match(picker, /starred-symbolic/);
    assert.match(picker, /non-starred-symbolic/);
});

test('capsule Stop follows the active turn and Enter submits again after settling or failing', async () => {
    const f = actorFixture();
    const Capsule = loadClass('ui/capsuleView.js', 'CapsuleView', f.native);
    const sent = [];
    let aborts = 0;
    const view = new Capsule({
        onSubmit: text => { sent.push(text); return true; },
        onAbort: () => aborts++,
    });
    view.show();
    const stop = view._stopButton;
    const entry = view.entry;
    const submit = async text => {
        entry.set_text(text);
        entry.clutter_text.emit('activate');
        await tick();
        assert.equal(stop.visible, true);
    };
    assert.equal(stop.visible, false);
    await submit('first');
    view.trackTurn('first');
    stop.emit('clicked');
    stop.emit('clicked');
    assert.equal(aborts, 1);
    view.recordEvent({type: 'turn_settled', turnId: 'stale'});
    assert.equal(stop.visible, true);
    f.stage.set_key_focus(stop);
    view.recordEvent({type: 'turn_settled', turnId: 'first', status: 'cancelled'});
    assert.equal(stop.visible, false);
    assert.equal(f.stage.get_key_focus(), entry.clutter_text);

    await submit('follow-up');
    view.fail('failed');
    assert.equal(stop.visible, false);
    assert.equal(f.stage.get_key_focus(), null, 'Client window retains keyboard focus');
    await submit('after failure');
    view.trackTurn('third');
    view.recordEvent({type: 'agent_settled', turnId: 'third'});
    assert.equal(stop.visible, false);
    assert.deepEqual(sent, ['first', 'follow-up', 'after failure']);
    view.beginAnswer();
    view.stopBeforeTurn();
    assert.equal(view.trackTurn('cancelled-before-send'), false);
    assert.equal(stop.visible, false);
    assert.equal(view._status.text, '已停止');
    view.beginAnswer();
    view.reset();
    assert.equal(stop.visible, false);
    view.dispose();
    assert.equal(view._stopButton, null);
    assert.equal(view._onAbort, null);
});

function roundTwoPanelFixture() {
    const f = actorFixture();
    let parseCount = 0;
    const Panel = loadClass('ui/chatPanel.js', 'ChatPanelView', {
        ...f.native, matchSlashCommands, DEFAULT_QUICK_PROMPTS, HistoryWindowController,
        DEFAULT_INITIAL_HISTORY_COUNT: 30, DEFAULT_HISTORY_PAGE_SIZE: 30, DEFAULT_MAX_MOUNTED_ACTORS: 60,
        H: 0, V: 1,
        createWrapLabel: (text, style_class) => new f.native.St.Label({text, style_class}),
        createStButton(label, callback, style_class) {
            const button = new f.native.St.Button({label, style_class});
            button.connect('clicked', callback);
            return button;
        },
        parseQuickPromptsConfig(raw) {
            parseCount++;
            return parseQuickPromptsConfig(raw);
        },
    });
    return {...f, Panel, parseCount: () => parseCount};
}

test('ordinary typing skips slash work and slash navigation updates the same actors', () => {
    const f = roundTwoPanelFixture();
    let settingReads = 0;
    let raw = '[]';
    const panel = new f.Panel({getSettingString: () => { settingReads++; return raw; }});
    const menu = panel._slashMenuBox = new f.Actor({visible: false});
    const destroyChildren = menu.destroy_all_children.bind(menu);
    let destroys = 0;
    menu.destroy_all_children = () => { destroys++; destroyChildren(); };

    panel.refreshSlashMenuForText('hello');
    panel.refreshSlashMenuForText(' hello / world');
    assert.deepEqual([settingReads, f.parseCount(), destroys], [0, 0, 0]);
    panel.refreshSlashMenuForText(' /');
    panel.refreshSlashMenuForText('/');
    assert.equal(f.parseCount(), 1);
    raw = '[ ]';
    panel.refreshSlashMenuForText('/');
    assert.equal(f.parseCount(), 2);
    raw = '[{"label":"Test","prompt":"Test prompt","slash":"/roundtwo"}]';
    panel.refreshSlashMenuForText('/');
    assert.ok(panel._slashMatches.some(command => command.command === '/roundtwo'));
    raw = '';
    panel.refreshSlashMenuForText('/');
    assert.equal(f.parseCount(), 4);
    assert.ok(!panel._slashMatches.some(command => command.command === '/roundtwo'));

    const buttons = [...panel._slashItemButtons];
    const children = [...menu.children];
    assert.ok(buttons.length > 1);
    panel.moveSlashSelection(1);
    assert.deepEqual(menu.children, children);
    assert.equal(destroys, 5);
    assert.equal(buttons[0].styleClasses.has('qc-slash-item-active'), false);
    assert.equal(buttons[1].styleClasses.has('qc-slash-item-active'), true);
    panel.moveSlashSelection(-2);
    assert.equal(buttons.at(-1).styleClasses.has('qc-slash-item-active'), true);
    buttons.at(-1).destroy();
    assert.equal(panel._slashItemButtons.at(-1), null);
    assert.equal(panel.moveSlashSelection(1), true);
    panel.refreshSlashMenuForText('ordinary');
    panel.refreshSlashMenuForText('ordinary again');
    assert.equal(destroys, 6);
    assert.equal(settingReads, 5);
    assert.deepEqual(panel._slashItemButtons, []);
});

test('session refresh keeps previous recovery and recent rows route the selected session', async () => {
    const f = roundTwoPanelFixture();
    const restored = [];
    let busy = false;
    const panel = new f.Panel({
        isBusy: () => busy,
        onRestorePreviousSession: id => restored.push(id),
    });
    panel._sessionMenuBox = new f.Actor({visible: true});
    const recentRows = () => panel._sessionMenuBox.children
        .find(actor => actor.styleClasses.has('qc-recent-sessions')).children.slice(1);
    const sessions = ['current', 'empty', 'new', 'second', 'third', 'fourth', 'fifth', 'previous']
        .map((sessionId, index) => ({
            sessionId, preview: 'Preview\n' + sessionId, messageCount: sessionId === 'empty' ? 0 : 2,
            updatedAt: Date.now() - index * 60000,
        }));
    const Extension = loadClass('extension.js', 'QuickChat', {
        Extension: class {}, listStoredSessionsAsync: async () => sessions,
        planSessionRetentionCleanup, resolvePreviousSessionId,
    });
    const ext = new Extension();
    Object.assign(ext, {
        _panel: panel, _isSessionUnlockedAndAlive: () => true,
        _getSettingString: key => key === 'session-id' ? 'current' : 'previous',
        _getSettingInt: (_, fallback) => fallback,
    });
    await ext._refreshSessionMenuState();
    assert.equal(recentRows().length, 5);
    assert.deepEqual(recentRows().map(button => button.child.children[0].text),
        ['new', 'second', 'third', 'fourth', 'fifth'].map(id => 'Preview ' + id));
    assert.match(recentRows()[0].child.children[1].text, /^2 条 · \d\d[:\-]\d\d$/);
    const previous = panel._sessionMenuBox.children.flatMap(col => col.children)
        .flatMap(row => row.children).find(button => button.label?.startsWith('↺ 恢复上一会话'));
    assert.ok(previous);
    previous.emit('clicked');
    assert.deepEqual(restored, ['previous']);

    panel.toggleSessionMenu(true);
    busy = true;
    await ext._refreshSessionMenuState();
    assert.equal(recentRows()[1].reactive, false);
    recentRows()[1].emit('clicked');
    assert.equal(panel.isSessionMenuOpen, true);
    busy = false;
    await ext._refreshSessionMenuState();
    recentRows()[1].emit('clicked');
    assert.deepEqual(restored, ['previous', 'second']);
    assert.equal(panel.isSessionMenuOpen, false);
});

test('Ctrl+K toggles the picker and Escape follows the menu and editing priority', () => {
    const Clutter = {
        KEY_k: 1, KEY_Escape: 2, KEY_Tab: 3, KEY_ISO_Left_Tab: 4, EVENT_STOP: true, EVENT_PROPAGATE: false,
        ModifierType: {CONTROL_MASK: 1, SHIFT_MASK: 2, MOD1_MASK: 4},
    };
    const Extension = loadClass('extension.js', 'QuickChat', {Extension: class {}, Clutter});
    const ext = new Extension();
    const calls = [];
    ext._chatController = {busy: false};
    ext._editingTurnInfo = {};
    ext._cancelEditQuestion = () => { calls.push('edit'); ext._editingTurnInfo = null; };
    ext._abort = () => calls.push('abort');
    ext._modelPicker = {
        isOpen: false,
        toggle(state = !this.isOpen) { calls.push('picker'); this.isOpen = state; },
    };
    ext._panel = {
        isSlashMenuOpen: true, isSessionMenuOpen: true, isFileAttachBarOpen: true,
        closeSlashMenu() { calls.push('slash'); this.isSlashMenuOpen = false; },
        toggleSessionMenu(state) { calls.push('session'); this.isSessionMenuOpen = state; },
        toggleFileAttachBar(state) { calls.push('files'); this.isFileAttachBarOpen = state; },
    };
    const press = (key, state = 0) => ext._onEntryKeyPress({
        get_key_symbol: () => key, get_state: () => state,
    });
    assert.equal(press(Clutter.KEY_k, 1), Clutter.EVENT_STOP);
    assert.equal(ext._modelPicker.isOpen, true);
    assert.deepEqual(calls.splice(0), ['slash', 'session', 'picker']);
    assert.equal(press(Clutter.KEY_k, 1), Clutter.EVENT_STOP);
    assert.equal(ext._modelPicker.isOpen, false);
    assert.deepEqual(calls.splice(0), ['picker']);

    ext._modelPicker.isOpen = ext._panel.isSlashMenuOpen = ext._panel.isSessionMenuOpen = true;
    for (let i = 0; i < 5; i++) assert.equal(press(Clutter.KEY_Escape), Clutter.EVENT_STOP);
    assert.deepEqual(calls.splice(0), ['slash', 'picker', 'session', 'files', 'edit']);
    assert.equal(press(Clutter.KEY_Escape), Clutter.EVENT_PROPAGATE);
    assert.equal(press(Clutter.KEY_k, 5), Clutter.EVENT_PROPAGATE);
    ext._chatController.busy = true;
    ext._panel.isSlashMenuOpen = true;
    assert.equal(press(Clutter.KEY_k, 1), Clutter.EVENT_STOP);
    assert.equal(press(Clutter.KEY_Escape), Clutter.EVENT_STOP);
    assert.deepEqual(calls.splice(0), ['slash']);
    assert.equal(ext._panel.isSlashMenuOpen, false);
    assert.equal(press(Clutter.KEY_Escape), Clutter.EVENT_STOP);
    assert.deepEqual(calls.splice(0), ['abort']);
    ext._panel.isSlashMenuOpen = true;
    ext._panel.acceptSlashSelection = () => calls.push('accept');
    assert.equal(press(Clutter.KEY_ISO_Left_Tab, 2), Clutter.EVENT_PROPAGATE);
    assert.equal(press(Clutter.KEY_Tab, 2), Clutter.EVENT_PROPAGATE);
    assert.equal(press(Clutter.KEY_Tab), Clutter.EVENT_STOP);
    assert.deepEqual(calls.splice(0), ['accept']);
    ext._chatController.busy = false;
    ext._modelPicker = ext._panel = null;
    assert.equal(press(Clutter.KEY_k, 1), Clutter.EVENT_PROPAGATE);
    assert.equal(press(Clutter.KEY_Escape), Clutter.EVENT_PROPAGATE);
});


test('entry shortcuts leave IME preedit keys to ClutterText', () => {
    const f = actorFixture();
    const Clutter = {EventType: {IM_PREEDIT: 1}, EVENT_PROPAGATE: false};
    const connect = loadClass('ui/chatPanel.js', 'connectEntryShortcuts', {Clutter});
    const text = new f.Actor();
    let shortcuts = 0;
    connect(text, () => shortcuts++);
    const preedit = value => text.emit('event', {type: () => 1, get_im_text: () => value});
    preedit('随');
    text.emit('key-press-event', {});
    assert.equal(shortcuts, 0);
    preedit('');
    text.emit('key-press-event', {});
    assert.equal(shortcuts, 1);
    preedit('问');
    text.emit('key-focus-out');
    text.emit('key-press-event', {});
    assert.equal(shortcuts, 2);
});

test('streaming Markdown normalization and replacements match one-shot parsing', () => {
    const parser = new StreamingMarkdownParser({deferMarkupThresholdChars: 1024});
    for (const chunks of [
        ['**bold**\r', '\n', '', '\r', '\n```js\r', '\n', 'const x = "', '\ud83d', '\ude00', '";'],
        ['replacement\r', '\n```\r', 'x\r', '\n```', '\r', '\n'],
        ['*formatted*\r\n'.repeat(200), '', '```', '\n', '\ud83d', '\ude02'],
    ]) {
        let raw = '';
        for (const chunk of chunks) {
            raw += chunk;
            parser.update(raw);
            assert.deepEqual(parser.update(raw, {finalize: true}).blocks, parseMarkdownBlocks(raw));
        }
        assert.deepEqual(parser.update('').blocks, []);
    }
    parser.update('**old**');
    const replaced = parser.update('```text\r\nnew');
    assert.equal(replaced.replaced, true);
    assert.deepEqual(replaced.blocks, [{type: 'code', lang: 'text', code: 'new', closed: false}]);
});

test('busy pulse and deferred card work follow DateMenu visibility and animation settings', async () => {
    const f = roundTwoPanelFixture();
    let keyReads = 0;
    const Extension = loadClass('extension.js', 'QuickChat', {
        Extension: class {}, Main: f.native.Main, GLib: f.time.GLib,
        loadOpenAIApiKey: async () => { keyReads++; return 'test-key'; },
    });
    const ext = new Extension();
    const menu = {isOpen: true};
    const settingsSignals = new Map();
    const settings = {
        settings_schema: {has_key: key => ['render-markdown', 'enable-animations'].includes(key)},
        connect: (key, fn) => settingsSignals.set(key, fn),
        get_boolean: () => animations,
    };
    Object.assign(ext, {
        _enabled: true, _lifecycleGeneration: 1, _tab: 'ai', _timers: new Set(), _settings: settings,
        _dateIntegration: {menu, mountMode: 'datemenu', setChatVisible: noop},
        _chatController: {client: {backend: 'dsh'}, clientGeneration: 1},
        _ensureClient: noop,
    });
    let animations = true;
    let pulseStarts = 0;
    const renders = [];
    const scrollRequests = [];
    const panel = new f.Panel({
        isChatVisible: () => ext._isChatVisible(), isAnimEnabled: () => ext._animEnabled(),
        clearTimer: id => ext._clearTimer(id),
        easeActor(dot, params) {
            assert.equal(params.repeatCount, -1);
            assert.equal(params.duration, 680);
            assert.equal(params.autoReverse, true);
            dot.transition = params;
            dot.opacity = params.opacity;
            pulseStarts++;
        },
    });
    f.native.Clutter.AnimationMode = {EASE_IN_OUT_SINE: 'sine'};
    const dot = new f.Actor({opacity: 255});
    dot.get_transition = name => name === 'opacity' && dot.transition;
    dot.remove_all_transitions = () => { dot.transition = null; };
    const card = {
        dirty: {text: true},
        flushRender(force) {
            assert.equal(ext._isChatVisible(), true);
            renders.push(force);
            this.dirty.text = false;
        },
    };
    Object.assign(panel, {
        wrapper: new f.Actor(), _statusDot: dot, _status: new f.Actor(),
        historyWindow: {mountedCards: [card]}, selectTab: noop, toggleSessionMenu: noop,
        closeSlashMenu: noop, scrollBottom: (...args) => scrollRequests.push(args), syncThemeStyle: noop,
    });
    ext._panel = panel;
    ext._connectSettingsSignals();
    panel.setStatusIndicator('busy', 'Working');
    panel.syncStatusPulse();
    assert.equal(pulseStarts, 1);
    card.renderTimer = ext._scheduleTimeout(40, () => assert.fail('hidden render'));
    panel._scrollIdleId = ext._scheduleTimeout(40, () => assert.fail('hidden scroll'));
    ext._focusEntryTimer = ext._scheduleTimeout(40, () => assert.fail('hidden focus'));
    panel.hasUnreadBackgroundReply = true;

    ext._showNotifications();
    assert.equal(dot.transition, null);
    assert.equal(dot.opacity, 255);
    assert.equal(f.time.tasks.size, 0);
    panel.flushPendingBackgroundWork({isAiTabOpenAndVisible: false});
    assert.equal(panel.hasUnreadBackgroundReply, true);
    assert.equal(panel.hasPendingBackgroundRender, true);
    assert.equal(card.dirty.text, true);
    assert.deepEqual(renders, []);
    ext._showChat(false);
    assert.deepEqual(renders, [false]);
    assert.equal(panel.hasUnreadBackgroundReply, false);
    assert.equal(pulseStarts, 2);

    menu.isOpen = false;
    ext._onHostMenuOpenStateChanged(false, 1);
    assert.equal(dot.transition, null);
    settingsSignals.get('changed::render-markdown')();
    settingsSignals.get('changed::render-markdown')();
    assert.deepEqual(renders, [false]);
    menu.isOpen = true;
    ext._onHostMenuOpenStateChanged(true, 1);
    ext._showChat(false);
    assert.equal(keyReads, 0);
    assert.ok(ext._focusEntryTimer);
    assert.deepEqual(renders, [false, true]);
    assert.equal(pulseStarts, 3);
    animations = false;
    settingsSignals.get('changed::enable-animations')();
    assert.equal(dot.transition, null);
    assert.equal(dot.opacity, 255);
    assert.equal(pulseStarts, 3);
    assert.deepEqual(scrollRequests, [[false], [false]]);
    panel._scrollIdleId = ext._scheduleTimeout(40, () => assert.fail('hidden scroll'));
    menu.isOpen = false;
    ext._onHostMenuOpenStateChanged(false, 1);
    menu.isOpen = true;
    ext._onHostMenuOpenStateChanged(true, 1);
    assert.deepEqual(scrollRequests, [[false], [false], [false]], 'Reopen requeues cancelled scroll once');
    assert.deepEqual(renders, [false, true], 'Scroll restoration does not rerender clean cards');
    menu.isOpen = false;
    ext._onHostMenuOpenStateChanged(false, 1);
    assert.equal(f.time.tasks.size, 0);
    let newKey;
    ext._chatController.client = {backend: 'openai', openAIBaseUrl: '', updateApiKey: key => { newKey = key; }};
    menu.isOpen = true;
    ext._onHostMenuOpenStateChanged(true, 1);
    await tick();
    assert.equal(keyReads, 1);
    assert.equal(newKey, 'test-key');

    ext._showNotifications();
    menu.isOpen = false;
    ext._onHostMenuOpenStateChanged(false, 1);
    menu.isOpen = true;
    ext._onHostMenuOpenStateChanged(true, 1);
    await tick();
    assert.equal(keyReads, 2, 'OpenAI refreshes when DateMenu opens on Notifications');
    assert.equal(ext._focusEntryTimer, 0);

    animations = true;
    ext._showChat(false);
    dot.mapped = false;
    panel.syncStatusPulse();
    assert.equal(dot.transition, null);
    assert.equal(dot.opacity, 255);
    dot.mapped = true;
    panel.syncStatusPulse();
    assert.ok(dot.transition);

    Object.assign(ext, {_setBusy: noop, _cancelEditQuestion: noop});
    Object.assign(panel, {toggleFileAttachBar: noop, setRouteSuggestion: noop, renderAttachments: noop});
    ext._chatController.stopClient = noop;
    menu.close = () => { menu.isOpen = false; };
    f.native.Main.sessionMode.isLocked = true;
    ext._onSessionModeUpdated(1);
    assert.equal(dot.transition, null);
    assert.equal(dot.opacity, 255);
    f.native.Main.sessionMode.isLocked = false;
    ext._onSessionModeUpdated(1);
    assert.equal(ext._tab, 'notifications');
    assert.equal(dot.transition, null);
    panel.wrapper.show();
    menu.isOpen = true;
    ext._showChat(false);
    assert.ok(dot.transition);

    Object.assign(ext, {_unregisterGlobalKeybindings: noop, _settingSignals: []});
    Object.assign(ext._dateIntegration, {unmount: noop});
    ext._chatController.dispose = noop;
    panel._cardFactory = {destroyCardActor: noop};
    panel.historyWindow.clear = noop;
    ext.disable();
    assert.equal(dot.transition, null);
    assert.equal(dot.opacity, 255);
    assert.equal(panel._statusDot, null);
    assert.doesNotThrow(() => panel.setStatusIndicator('ready', 'Disposed'));
});

test('capsule copies the full turn, caps preview measurements, reconciles final content and reports interruption', () => {
    const f = actorFixture();
    const Capsule = loadClass('ui/capsuleView.js', 'CapsuleView', f.native);
    const view = new Capsule();
    view.show();
    view.beginAnswer();
    view.trackTurn('long');
    const send = delta => {
        view.recordEvent({type: 'message_update', turnId: 'long',
            assistantMessageEvent: {type: 'text_delta', delta}});
        f.time.run();
    };
    const prefix = '开头😀' + '字'.repeat(12000);
    send(prefix);
    const measured = view._responseLabel.measurements;
    for (let i = 0; i < 40; i++) send('续');
    assert.equal(view._responseLabel.measurements, measured);
    assert.equal(view._responseLabel.text.length, 10000);
    view._copyButton.emit('clicked');
    assert.equal(f.clipboard.at(-1).text, prefix + '续'.repeat(40));
    view.recordFinalText({turnId: 'long'}, prefix + '终稿');
    view.recordFinalText({turnId: 'old'}, '不应出现');
    view.recordEvent({type: 'turn_settled', turnId: 'long', status: 'completed'});
    assert.match(view._status.text, /预览/);
    view._copyButton.emit('clicked');
    assert.equal(f.clipboard.at(-1).text, prefix + '终稿');
    view.beginAnswer();
    view.trackTurn('long');
    send('生成了一半');
    view.recordEvent({type: 'turn_settled', turnId: 'long', errorMessage: '断连'});
    assert.match(view._status.text, /中断/);
    assert.equal(view._responseLabel.text, '生成了一半');
    view.beginAnswer();
    view.trackTurn('long');
    send('a'.repeat(1024 * 1024 + 1));
    assert.equal(view._copyButton.label, '复制片段');
    view.recordEvent({type: 'turn_settled', turnId: 'long', status: 'completed', finishReason: 'length'});
    assert.match(view._status.text, /未完成/);
    view.reset();
    assert.equal(view._fullText, '');
    view.dispose();
});

test('focus-monitor capsule and DateMenu use separate work areas without overwriting preferred dimensions', () => {
    const f = actorFixture({withDateMenu: true});
    const layout = f.native.Main.layoutManager;
    const side = {x: 1280, y: 0, width: 540, height: 900};
    layout.monitors = [layout.primaryMonitor, side];
    f.native.global.display = {focus_window: {get_monitor: () => 1}};
    const Capsule = loadClass('ui/capsuleView.js', 'CapsuleView', f.native);
    const view = new Capsule();
    view.show();
    assert.equal(view.actor.width, 492);
    assert.deepEqual(view.actor.position, [1304, 90]);
    view.dispose();
    const Integration = loadClass('ui/dateMenuIntegration.js', 'DateMenuIntegration', f.native);
    const integration = new Integration();
    const wrapper = new f.Actor(), tabs = new f.Actor();
    wrapper.add_child(tabs);
    integration.mount(wrapper, tabs);
    layout.getWorkAreaForMonitor = () => ({width: 880, height: 540});
    f.calendar.width = 360;
    assert.deepEqual(integration.fitDimensions(680, 640), {width: 456, height: 412});
    layout.getWorkAreaForMonitor = () => ({width: 1920, height: 1080});
    assert.deepEqual(integration.fitDimensions(680, 640), {width: 680, height: 640});
    wrapper.destroy();
});

test('AI badge states differ without color and announce pending approvals independently', () => {
    const f = roundTwoPanelFixture();
    let busy = true;
    const live = {toolNodes: []};
    const panel = new f.Panel({isBusy: () => busy, getLiveCard: () => live});
    panel._aiBadge = new f.Actor();
    panel._aiTab = new f.Actor();
    panel.updateAiTabBadge();
    assert.equal(panel._aiBadge.text, '○');
    assert.match(panel._aiTab.accessible_name, /生成/);
    live.toolNodes.push({status: 'pending_approval'});
    panel.updateAiTabBadge();
    assert.equal(panel._aiBadge.text, '待审批');
    assert.match(panel._aiTab.accessible_name, /审批/);
    busy = false;
    live.toolNodes = [];
    panel.hasUnreadBackgroundReply = true;
    panel.updateAiTabBadge();
    assert.equal(panel._aiBadge.text, '●');
    assert.match(panel._aiTab.accessible_name, /未读/);
});

test('model search focuses on open, ignores IME Escape, then returns focus to composer', () => {
    const f = roundTwoPanelFixture();
    const panel = new f.Panel({modelPicker: {toggle: () => panel._onModelPickerToggled(false)}});
    const search = new f.native.St.Entry();
    panel.entry = new f.native.St.Entry();
    f.native.Clutter.EventType = {IM_PREEDIT: 1};
    panel._bindPickerSearch(search);
    panel._onModelPickerToggled(true);
    const text = search.clutter_text;
    assert.equal(f.stage.get_key_focus(), text);
    const escape = () => text.emit('key-press-event', {get_key_symbol: () => f.native.Clutter.KEY_Escape});
    text.emit('event', {type: () => 1, get_im_text: () => '随'});
    escape();
    assert.equal(f.stage.get_key_focus(), text);
    text.emit('event', {type: () => 1, get_im_text: () => ''});
    escape();
    assert.equal(f.stage.get_key_focus(), panel.entry.clutter_text);
});

test('session menu preserves attachment entry points without waiting for the history scan', () => {
    const f = roundTwoPanelFixture();
    const actions = [];
    const panel = new f.Panel({
        onRefreshSessionMenuState: () => actions.push('refresh'),
        onAttachFileButton: () => actions.push('file'),
        onClipboardAsk: show => actions.push(['paste', show]),
    });
    panel.chatBox = new f.Actor();
    panel._scrollStack = new f.Actor();
    panel._buildSessionMenu();
    for (const label of ['引用文件', '引用剪贴板']) {
        panel.toggleSessionMenu(true);
        assert.equal(panel._scrollStack.visible, false);
        assert.equal(panel._sessionMenuScroll.visible, true);
        const row = panel._sessionMenuScroll.children[0].children[0];
        row.children.find(button => button.accessible_name === label).emit('clicked');
        assert.equal(panel._sessionMenuScroll.visible, false);
        assert.equal(panel._scrollStack.visible, true);
    }
    assert.deepEqual(actions, ['refresh', 'file', 'refresh', ['paste', false]]);
});
