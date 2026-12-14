import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

/** Bounded, non-modal chrome with ordinary focus inside the capsule. */
export class CapsuleView {
    constructor({onSubmit, onExpand, onAbort} = {}) {
        this._onSubmit = onSubmit;
        this._onExpand = onExpand;
        this._onAbort = onAbort;
        this._stopButton = null;
        this.actor = null;
        this.entry = null;
        this._responseLabel = null;
        this._responseScroll = null;
        this._answerViewport = null;
        this._answerMaxHeight = 260;
        this._lastMaxedTextLen = -1;
        this._answerAdjustment = null;
        this._adjustmentSignals = [];
        this._followAnswer = false;
        this._lastAnswerBottom = 0;
        this._scrollingAnswer = false;
        this._isLight = false;
        this._copyButton = null;
        this._copyFeedbackId = 0;
        this._status = null;
        this._clearAnswerText();
        this._flushId = 0;
        this._request = null;
        this._pending = false;
        this._disposed = false;
    }

    build() {
        if (this.actor || this._disposed) return;
        const root = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: this._isLight ? 'qc-capsule-root qc-light' : 'qc-capsule-root',
            width: 590, reactive: false, visible: false,
        });
        this.actor = root;
        root.connect('destroy', () => {
            this._cancelFlush();
            this._clearCopyFeedback(false);
            this._disconnectAnswerAdjustment();
            this._copyButton = this._stopButton = null;
            this._followAnswer = false;
            this.actor = this.entry = this._responseLabel = this._responseScroll = null;
            this._answerViewport = this._status = this._request = null;
            this._pending = false;
            this._clearAnswerText();
        });
        const head = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style_class: 'qc-capsule-pill',
            x_expand: true,
        });
        head.add_child(new St.Icon({
            icon_name: 'system-search-symbolic', style_class: 'qc-capsule-glyph',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const entry = new St.Entry({
            hint_text: '随问 · 输入问题，Enter 发送',
            style_class: 'qc-capsule-input',
            can_focus: true, x_expand: true,
        });
        entry.clutter_text.connect('activate', () => {
            if (this._pending || !this.visible) return;
            const text = entry.get_text().trim();
            if (!text) return;
            const request = this.beginAnswer();
            entry.set_text('');
            Promise.resolve().then(() => {
                if (this._request !== request || request.cancelled) return;
                return this._onSubmit?.(text);
            }).then(streaming => {
                if (!streaming && this._request === request) {
                    this.fail('请求已结束，请展开查看详情');
                }
            }, err => {
                if (this._request === request) this.fail(err?.message || String(err));
            });
        });
        entry.clutter_text.connect('key-press-event', (_text, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this.hide();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        head.add_child(entry);
        const expand = new St.Button({
            child: new St.Icon({icon_name: 'view-fullscreen-symbolic'}),
            style_class: 'qc-capsule-control',
            can_focus: true, reactive: true, track_hover: true,
            accessible_name: '打开完整随问面板',
        });
        expand.connect('clicked', () => { this.hide(); this._onExpand?.(); });
        head.add_child(expand);
        const close = new St.Button({
            child: new St.Icon({icon_name: 'window-close-symbolic'}),
            style_class: 'qc-capsule-control',
            can_focus: true, reactive: true, track_hover: true,
            accessible_name: '收起随问胶囊',
        });
        close.connect('clicked', () => this.hide());
        head.add_child(close);
        root.add_child(head);

        const response = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'qc-capsule-waterfall',
            visible: false, x_expand: true,
        });
        const status = new St.Label({
            text: '', style_class: 'qc-capsule-state',
            x_align: Clutter.ActorAlign.START, y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        const responseHeader = new St.BoxLayout({style_class: 'qc-capsule-response-header'});
        responseHeader.add_child(status);
        this._stopButton = new St.Button({
            child: new St.Icon({
                icon_name: 'media-playback-stop-symbolic', style_class: 'qc-symbolic-icon-sm',
            }),
            visible: this._pending, reactive: true, can_focus: true, track_hover: true,
            style_class: 'qc-capsule-control qc-capsule-stop-btn',
            accessible_name: '停止生成',
        });
        this._stopButton.connect('clicked', () => {
            const request = this._request;
            if (!this.visible || !request || request.abortRequested || !this._onAbort) return;
            request.abortRequested = true;
            this._stopButton.reactive = false;
            if (this._status) this._status.text = '正在停止…';
            if (!request.turnId) this.stopBeforeTurn();
            this._onAbort();
        });
        this._stopButton.connect('destroy', () => { this._stopButton = null; });
        responseHeader.add_child(this._stopButton);
        this._copyButton = new St.Button({
            label: '复制', visible: false, can_focus: true, reactive: true, track_hover: true,
            style_class: 'qc-capsule-control qc-capsule-copy',
            accessible_name: '复制回答',
        });
        this._copyButton.connect('clicked', () => this._copyAnswer());
        this._copyButton.connect('destroy', () => {
            this._clearCopyFeedback(false);
            this._copyButton = null;
        });
        responseHeader.add_child(this._copyButton);
        response.add_child(responseHeader);
        const scroll = new St.ScrollView({
            style_class: 'qc-capsule-answer-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true, x_expand: true, height: 44,
        });
        const answer = new St.Label({
            text: '', x_expand: true,
            style_class: 'qc-capsule-answer',
            x_align: Clutter.ActorAlign.FILL,
        });
        answer.clutter_text.line_wrap = true;
        answer.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        // St does not apply CSS line-height to Clutter.Text.
        const attributes = new Pango.AttrList();
        attributes.insert(Pango.attr_line_height_new(1.48));
        answer.clutter_text.set_attributes(attributes);
        // St.ScrollView requires StScrollable; the label belongs inside a box.
        const content = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL, x_expand: true,
        });
        content.add_child(answer);
        scroll.set_child(content);
        response.add_child(scroll);
        root.add_child(response);

        Main.layoutManager.addChrome(root, {
            affectsStruts: false,
            trackFullscreen: false,
        });
        this.entry = entry;
        this._responseLabel = answer;
        this._responseScroll = response;
        this._answerViewport = scroll;
        const adjustment = this._answerAdjustment = scroll.vadjustment;
        scroll.connect('destroy', () => {
            this._cancelFlush();
            this._disconnectAnswerAdjustment();
            this._answerViewport = null;
        });
        answer.connect('destroy', () => {
            this._cancelFlush();
            this._responseLabel = null;
        });
        if (adjustment) {
            this._lastAnswerBottom = this._answerBottom(adjustment);
            // The scroll range is only current after layout updates the adjustment.
            this._adjustmentSignals = [
                adjustment.connect('changed', () => {
                    this._lastAnswerBottom = this._answerBottom(adjustment);
                    this._scrollAnswerToBottom();
                }),
                adjustment.connect('notify::value', () => {
                    if (this._scrollingAnswer || (!this._request && !this._buffer)) return;
                    // St emits value notifications before the range's changed signal.
                    // Only a value change within the same range reflects scrolling.
                    const bottom = this._answerBottom(adjustment);
                    if (bottom === this._lastAnswerBottom) this._followAnswer = bottom - adjustment.value <= 1;
                }),
            ];
        }
        this._status = status;
    }

    _disconnectAnswerAdjustment() {
        for (const id of this._adjustmentSignals) this._answerAdjustment.disconnect(id);
        this._adjustmentSignals = [];
        this._answerAdjustment = null;
    }

    setLightTheme(isLight) {
        isLight = Boolean(isLight);
        if (isLight === this._isLight) return;
        this._isLight = isLight;
        this._lastMaxedTextLen = -1;
        if (this._isLight) this.actor?.add_style_class_name('qc-light');
        else this.actor?.remove_style_class_name('qc-light');
    }

    _clearCopyFeedback(resetButton = true) {
        if (!this._copyFeedbackId) return;
        GLib.source_remove(this._copyFeedbackId);
        this._copyFeedbackId = 0;
        if (resetButton) this._resetCopyButton();
    }

    _resetCopyButton() {
        if (!this._copyButton) return;
        this._copyButton.label = this._fullText === null ? '复制片段' : '复制';
        this._copyButton.accessible_name = this._fullText === null ? '仅复制预览片段' : '复制回答';
        this._copyButton.remove_style_class_name('qc-copied');
    }

    _copyAnswer() {
        const text = (this._fullText ?? this._buffer).toWellFormed().replace(/\0/g, '\uFFFD');
        if (!this._copyButton || !text?.trim()) return;
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
        this._clearCopyFeedback();
        this._copyButton.label = this._fullText === null ? '已复制片段' : '✓ 已复制';
        this._copyButton.add_style_class_name('qc-copied');
        this._copyFeedbackId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
            this._copyFeedbackId = 0;
            this._resetCopyButton();
            return GLib.SOURCE_REMOVE;
        });
    }

    _answerBottom(adjustment) {
        return Math.max(adjustment.lower, adjustment.upper - adjustment.page_size);
    }

    _scrollAnswerToBottom() {
        const adjustment = this._answerAdjustment;
        if (!adjustment || !this._followAnswer) return;
        const bottom = this._answerBottom(adjustment);
        if (adjustment.value === bottom) return;
        this._scrollingAnswer = true;
        try {
            adjustment.value = bottom;
        } finally {
            this._scrollingAnswer = false;
        }
    }

    get isPending() {
        return this._pending;
    }

    get visible() {
        return !this._disposed && Boolean(this.actor?.visible && (this.actor.mapped ?? true));
    }

    _clearOwnedFocus() {
        const focus = global.stage.get_key_focus();
        if (focus && this.actor?.contains(focus)) global.stage.set_key_focus(null);
    }

    show() {
        if (!this.actor) this.build();
        if (!this.actor) return;
        // Clamp to the active monitor; no full-stage reactive surfaces.
        const layout = Main.layoutManager;
        const index = global.display?.focus_window?.get_monitor?.();
        const monitor = layout.monitors?.[index] ?? layout.currentMonitor ?? layout.primaryMonitor;
        if (monitor) {
            const width = Math.max(1, Math.min(590, monitor.width - 48));
            this.actor.set_width(width);
            this._answerMaxHeight = Math.max(44, Math.min(260, Math.floor(monitor.height / 3)));
            this.actor.set_position(
                Math.round(monitor.x + (monitor.width - width) / 2),
                Math.round(monitor.y + Math.max(56, monitor.height * 0.10))
            );
        }
        this._lastMaxedTextLen = -1;
        this._flush();
        this.actor?.show();
        if (this.visible) this.entry?.grab_key_focus();
    }

    toggle() {
        if (this.visible) this.hide();
        else this.show();
    }

    hide() {
        if (!this.actor) return;
        this._clearOwnedFocus();
        this.actor.hide();
        this._cancelFlush();
        this._clearCopyFeedback();
    }

    beginAnswer() {
        this._clearOwnedFocus();
        this._cancelFlush();
        const request = this._request = {turnId: null};
        this._pending = true;
        if (this._stopButton) {
            this._stopButton.reactive = true;
            this._stopButton.show();
        }
        this._clearCopyFeedback();
        this._lastMaxedTextLen = -1;
        this._followAnswer = true;
        this._clearAnswerText();
        this._flush();
        if (this._status) this._status.text = '正在思考 · 实时回答';
        this._responseScroll?.show();
        return request;
    }

    stopBeforeTurn() {
        const request = this._request;
        if (!request || request.turnId) return;
        request.cancelled = true;
        if (this._status) this._status.text = '正在停止…';
    }

    trackTurn(turnId) {
        if (!this._request) return false;
        if (this._request.cancelled) {
            this.fail();
            return false;
        }
        this._request.turnId = turnId;
        return true;
    }

    _cancelFlush() {
        if (!this._flushId) return;
        GLib.source_remove(this._flushId);
        this._flushId = 0;
    }

    _finishAnswer({focusEntry = true} = {}) {
        const focus = global.stage.get_key_focus();
        const restoreFocus = focusEntry && this.visible && focus && focus === this._stopButton;
        this._request = null;
        this._pending = false;
        this._cancelFlush();
        this._stopButton?.hide();
        if (restoreFocus && this.visible) {
            const current = global.stage.get_key_focus();
            if (!current || current === global.stage || current === focus) this.entry?.grab_key_focus();
        }
    }

    reset() {
        this.hide();
        this._lastMaxedTextLen = -1;
        this._followAnswer = false;
        this._finishAnswer({focusEntry: false});
        this._clearAnswerText();
        this.entry?.set_text('');
        this._flush();
        if (this._status) this._status.text = '';
        this._responseScroll?.hide();
    }

    _flush() {
        if (!this._responseLabel || !this._answerViewport || this._disposed) return;
        const text = this._buffer.toWellFormed().replace(/\0/g, '\uFFFD');
        if (this._responseLabel.text !== text) this._responseLabel.text = text;
        if (this._copyButton) {
            this._copyButton.visible = Boolean(text.trim() || this._fullText?.length > text.length);
            if (this._fragmentOnly !== (this._fullText === null)) {
                this._fragmentOnly = this._fullText === null;
                this._clearCopyFeedback(false);
                this._resetCopyButton();
            }
        }
        if (text.length < this._lastMaxedTextLen) this._lastMaxedTextLen = -1;

        const viewport = this._answerViewport;
        if (this._lastMaxedTextLen < 0) {
            const width = Math.max(1, this.actor.width - 64);
            const [, naturalHeight] = this._responseLabel.get_preferred_height(width);
            const height = Math.min(this._answerMaxHeight, Math.max(44, Math.ceil(naturalHeight) + 12));
            if (viewport.height !== height) viewport.set_height(height);
            this._lastMaxedTextLen = height === this._answerMaxHeight ? text.length : -1;
        } else {
            this._lastMaxedTextLen = text.length;
        }
        this._scrollAnswerToBottom();
    }

    _scheduleFlush() {
        if (this._flushId || !this._responseLabel || !this._answerViewport || this._disposed || !this.visible) return;
        this._flushId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 90, () => {
            this._flushId = 0;
            this._flush();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearAnswerText() {
        this._buffer = '';
        this._fullText = '';
        this._incomplete = false;
        this._failed = false;
    }

    _updateAnswer(text, replace = false) {
        // Keep layout bounded. Retain one turn for copying, never an unbounded transcript.
        const prior = replace ? '' : this._fullText;
        this._fullText = prior !== null && prior.length + text.length <= 1024 * 1024
            ? prior + text : null;
        const next = replace ? text : this._buffer + text;
        this._buffer = next.slice(-10000).replace(/^[\uDC00-\uDFFF]/, '');
        // A sliding preview can reflow, but a capped viewport needn't be measured
        // on every token. Reconcile once at settlement, replacement or reopen.
        if (replace) this._lastMaxedTextLen = -1;
        this._scheduleFlush();
    }

    recordFinalText(event, text) {
        if (!this._pending || !event.turnId || event.turnId !== this._request?.turnId) return;
        const error = event.message?.errorMessage;
        this._failed = Boolean(error);
        this._incomplete = Boolean(event.partial || event.message?.partial ||
            (event.finishReason || event.message?.finishReason) === 'length');
        if (text) this._updateAnswer(text, true);
        else if (error && !this._buffer) this._updateAnswer(String(error).slice(0, 600), true);
    }

    recordEvent(event) {
        if (!this._pending || !event?.turnId || this._request?.turnId !== event.turnId) return;
        if (event.type === 'message_update') {
            const delta = event.assistantMessageEvent;
            if (delta?.type === 'text_delta' && delta.delta) this._updateAnswer(delta.delta);
            else if (delta?.type === 'text_replace' && typeof delta.text === 'string')
                this._updateAnswer(delta.text, true);
        }
        if (event.type === 'turn_settled' || event.type === 'agent_settled' ||
            (event.type === 'agent_end' && event.willRetry === undefined)) {
            const error = event.errorMessage || event.message?.errorMessage;
            const cancelled = event.status === 'cancelled' || event.aborted;
            const incomplete = event.partial || this._incomplete || event.finishReason === 'length';
            const failed = error || this._failed || (event.status && event.status !== 'completed');
            const status = cancelled ? '已停止'
                : failed ? (this._buffer ? '回答中断 · 内容不完整' : '请求失败')
                : incomplete ? '回答未完成 · 可展开查看'
                : this._buffer.length < (this._fullText?.length ?? Infinity)
                    ? '仅预览末尾 · 可展开查看' : '已完成 · Esc 收起';
            if (!this._buffer && error) this._updateAnswer(String(error).slice(0, 600), true);
            this._finishAnswer();
            this._lastMaxedTextLen = -1;
            if (this._status) this._status.text = status;
            if (this.visible) this._flush();
        }
    }

    fail(error) {
        const cancelled = this._request?.cancelled;
        const hadAnswer = this._pending && Boolean(this._buffer);
        if (!hadAnswer) {
            this._clearAnswerText();
            if (!cancelled) this._updateAnswer(String(error || '请求失败').slice(0, 600), true);
        }
        this._finishAnswer();
        this._lastMaxedTextLen = -1;
        this._flush();
        if (this._status) this._status.text = cancelled ? '已停止'
            : hadAnswer ? '回答中断 · 内容不完整' : '请求失败';
        this._responseScroll?.show();
    }

    dispose() {
        this._disposed = true;
        this.hide();
        this._onSubmit = this._onExpand = this._onAbort = null;
        // layoutManager drops chrome tracking when this actor is destroyed.
        this.actor?.destroy();
    }
}
