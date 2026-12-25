import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Pango from 'gi://Pango';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {getBackendCapabilities} from '../protocol.js';
import {
    DEFAULT_QUICK_PROMPTS,
    applyQuickActionToDraft,
    matchSlashCommands,
    parseQuickPromptsConfig,
} from '../core/quickActions.js';
import {
    DEFAULT_HISTORY_PAGE_SIZE,
    DEFAULT_INITIAL_HISTORY_COUNT,
    DEFAULT_MAX_MOUNTED_ACTORS,
    HistoryWindowController,
    formatMemoryReceipt,
} from '../core/renderScheduler.js';
import {H, V, createStButton, createWrapLabel} from './tracePanel.js';

export {DEFAULT_QUICK_PROMPTS};

export function usesLightTheme(interfaceSettings) {
    try {
        const scheme = interfaceSettings?.get_string('color-scheme') || '';
        const gtkTheme = (interfaceSettings?.get_string('gtk-theme') || '').toLowerCase();
        return scheme === 'prefer-light' || (scheme === 'default' && gtkTheme.includes('light'));
    } catch (_) {
        return false;
    }
}

// ClutterText filters input-method events in its default key handler.
export function connectEntryShortcuts(text, handler) {
    let composing = false;
    text.connect('event', (_, event) => {
        if (event.type() === Clutter.EventType.IM_PREEDIT) composing = Boolean(event.get_im_text());
        return Clutter.EVENT_PROPAGATE;
    });
    text.connect('key-focus-out', () => { composing = false; });
    text.connect('key-press-event', (_, event) => composing ? Clutter.EVENT_PROPAGATE : handler(event));
}

/**
 * Encapsulates Quick Chat's GNOME Shell St widget hierarchy, tab switching, status header,
 * lightweight session recovery menu, context attachment chips, `/` slash command bar,
 * windowed `HistoryWindowController` DOM recycling, and single-idle scroll coalescing (Stages E & F).
 */
export class ChatPanelView {
    constructor({
        cardFactory,
        modelPicker,
        getSettingString,
        getSettingInt,
        isAnimEnabled,
        isChatVisible,
        getEffectiveBackend,
        getEffectiveMode,
        getLiveCard,
        isBusy,
        scheduleTimeout,
        scheduleIdle,
        clearTimer,
        easeActor,
        onSelectTab,
        onReconnectNow,
        onOpenPreferences,
        onClipboardAsk,
        onAttachFileButton,
        onAttachPathSubmit,
        onRemoveAttachment,
        onToggleAttachmentPreview,
        onToggleAttachmentFileMode,
        onNewSession,
        onRefreshSessionMenuState,
        onRestorePreviousSession,
        onExportSession,
        onDeleteCurrentSession,
        onApproveRetentionCleanup,
        onCancelEditQuestion,
        onApplyRouteSuggestion,
        onDismissRouteSuggestion,
        onSend,
        onAbort,
        onEntryKeyPress,
        onEntryTextChanged,
        onDismissMigrationNotice,
        onLoadOlderArchivePage = null,
        onCopyDiagnosticsReport = null,
        onRetrySaveSession = null,
        onUndoLastRewind = null,
        onSwitchToAgentBackendForPath = null,
    }) {
        this._cardFactory = cardFactory;
        this._modelPicker = modelPicker;
        this._getSettingString = getSettingString;
        this._getSettingInt = getSettingInt;
        this._isAnimEnabled = isAnimEnabled;
        this._isChatVisible = isChatVisible;
        this._getEffectiveBackend = getEffectiveBackend;
        this._getEffectiveMode = getEffectiveMode;
        this._getLiveCard = getLiveCard;
        this._isBusy = isBusy;
        this._scheduleTimeout = scheduleTimeout;
        this._scheduleIdle = scheduleIdle;
        this._clearTimer = clearTimer;
        this._prependScrollTimerId = 0;
        this._historyMountGen = 0;
        this._easeActor = easeActor;

        this._onSelectTab = onSelectTab;
        this._onReconnectNow = onReconnectNow;
        this._onOpenPreferences = onOpenPreferences;
        this._onClipboardAsk = onClipboardAsk;
        this._onAttachFileButton = onAttachFileButton;
        this._onAttachPathSubmit = onAttachPathSubmit;
        this._onRemoveAttachment = onRemoveAttachment;
        this._onToggleAttachmentPreview = onToggleAttachmentPreview;
        this._onToggleAttachmentFileMode = onToggleAttachmentFileMode;
        this._onNewSession = onNewSession;
        this._onRefreshSessionMenuState = onRefreshSessionMenuState;
        this._onRestorePreviousSession = onRestorePreviousSession;
        this._onExportSession = onExportSession;
        this._onDeleteCurrentSession = onDeleteCurrentSession;
        this._onApproveRetentionCleanup = onApproveRetentionCleanup;
        this._onCancelEditQuestion = onCancelEditQuestion;
        this._onApplyRouteSuggestion = onApplyRouteSuggestion;
        this._onDismissRouteSuggestion = onDismissRouteSuggestion;
        this._onSend = onSend;
        this._onAbort = onAbort;
        this._onEntryKeyPress = onEntryKeyPress;
        this._onEntryTextChanged = onEntryTextChanged;
        this._onDismissMigrationNotice = onDismissMigrationNotice;
        this._onLoadOlderArchivePage = onLoadOlderArchivePage;
        this._onCopyDiagnosticsReport = onCopyDiagnosticsReport;
        this._onRetrySaveSession = onRetrySaveSession;
        this._onUndoLastRewind = onUndoLastRewind;
        this._onSwitchToAgentBackendForPath = onSwitchToAgentBackendForPath;
        this._archivePageLoading = false;

        this.historyWindow = new HistoryWindowController({
            initialPageSize: DEFAULT_INITIAL_HISTORY_COUNT,
            pageSize: DEFAULT_HISTORY_PAGE_SIZE,
            maxMountedActors: DEFAULT_MAX_MOUNTED_ACTORS,
        });

        this.wrapper = null;
        this.chatBox = null;
        this.entry = null;
        this._scrollStack = null;
        this.scroll = null;
        this.messagesBox = null;
        this._aiTab = null;
        this._aiBadge = null;
        this._reconnectButton = null;
        this._status = null;
        this._statusDot = null;
        this._statusBtn = null;
        this._modelSelection = null;
        this._sendButton = null;
        this._stopButton = null;
        this._newButton = null;
        this._sessionMenuBtn = null;
        this._sessionMenuBox = null;
        this._sessionDeleteConfirming = false;
        this._jumpBottomBtn = null;
        this._loadMoreBtn = null;
        this._loadNewerBtn = null;
        this._empty = null;

        this._editBanner = null;
        this._editBannerLabel = null;
        this._routeBanner = null;
        this._routeBannerLabel = null;
        this._currentRouteSuggestion = null;
        this._fileAttachBar = null;
        this._filePathEntry = null;
        this._attachmentBar = null;
        this._slashMenuBox = null;
        this._slashMatches = [];
        this._slashItemButtons = [];
        this._slashSelectedIndex = 0;
        this._cachedQuickPromptsRaw = null;
        this._cachedQuickPrompts = [];
        this._suppressEntryChange = false;

        this._vadjValueSig = 0;
        this._vadjUpperSig = 0;
        this._scrollAllocSig = 0;
        this._lastMessagesWidth = 0;
        this._pendingWidthUpdates = new Map();
        this._widthBursts = new Map();
        this._approvalScroll = null;
        this._approvalAllocSig = 0;
        this._lastApprovalWidth = 0;
        this._entryTextChangedSig = 0;
        this._scrollIdleId = 0;
        this._scrollPendingAnimate = false;
        this._programmaticScroll = false;
        this.userScrolledUp = false;
        this.lastStatusState = '';
        this.lastStatusText = '';
        this.lastAiBadgeState = '';
        this.hasPendingBackgroundRender = false;
        this._pendingFullRerender = false;
        this._resumeScrollBottom = false;
        this.hasUnreadBackgroundReply = false;
    }

    get mountedCards() {
        return this.historyWindow?.mountedCards || [];
    }

    get isSessionMenuOpen() {
        return Boolean(this._sessionMenuBox?.visible);
    }

    get isFileAttachBarOpen() {
        return Boolean(this._fileAttachBar?.visible);
    }

    get isSlashMenuOpen() {
        return Boolean(this._slashMenuBox?.visible && this._slashMatches.length > 0);
    }

    build() {
        this._lastMessagesWidth = this._lastApprovalWidth = 0;
        this.wrapper = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-wrapper',
            x_expand: true,
            y_expand: true,
        });
        this.wrapper.connect('destroy', () => {
            this._cancelHistoryFrame();
            this._cancelPrependScrollTimer();
            this.cancelPendingWidthUpdates();
            this._slashItemButtons = [];
            this._lastMessagesWidth = this._lastApprovalWidth = null;
        });

        this._buildTopTabs();
        this.chatBox = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-chat',
            x_expand: true,
            y_expand: true,
        });
        this.wrapper.add_child(this.chatBox);
        this._buildChatArea();
        return this.wrapper;
    }

    _createIconButton(iconName, callback, styleClass = 'qc-icon-button', tooltip = '', iconStyleClass = 'qc-symbolic-icon') {
        const icon = new St.Icon({
            icon_name: iconName,
            style_class: iconStyleClass,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const btn = new St.Button({
            style_class: styleClass,
            can_focus: true,
            reactive: true,
            track_hover: true,
            accessible_name: tooltip,
            child: icon,
        });
        btn.connect('clicked', callback);
        return btn;
    }

    _buildTopTabs() {
        const tabs = new St.BoxLayout({
            orientation: H,
            style_class: 'qc-tabs',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const tabGroup = new St.BoxLayout({orientation: H, style_class: 'qc-tab-group'});
        this.tabs = tabs;
        this._tabGroup = tabGroup;

        this._aiTab = new St.Button({
            style_class: 'qc-tab-button',
            can_focus: true,
            reactive: true,
            track_hover: true,
            accessible_name: '聚焦随问输入框',
        });
        const aiContent = new St.BoxLayout({
            orientation: H,
            style_class: 'qc-tab-content',
            y_align: Clutter.ActorAlign.CENTER,
        });
        aiContent.add_child(new St.Label({text: '随问', y_align: Clutter.ActorAlign.CENTER}));
        this._aiBadge = new St.Label({
            text: '●',
            style_class: 'qc-ai-tab-dot',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        aiContent.add_child(this._aiBadge);
        this._aiTab.set_child(aiContent);
        this._aiTab.connect('clicked', () => this._onSelectTab('ai'));
        tabGroup.add_child(this._aiTab);

        tabs.add_child(tabGroup);

        this._reconnectButton = this._createIconButton(
            'view-refresh-symbolic',
            () => this._onReconnectNow(),
            'qc-icon-button',
            '重新连接智能后端'
        );
        this._reconnectButton.visible = false;
        tabs.add_child(this._reconnectButton);

        const settingsBtn = this._createIconButton(
            'emblem-system-symbolic',
            () => this._onOpenPreferences(),
            'qc-icon-button',
            '随问设置'
        );
        tabs.add_child(settingsBtn);

        this.wrapper.add_child(tabs);
    }

    addNotificationsTab() {
        this._notificationsTab = createStButton('通知', () => this._onSelectTab('notifications'),
            'qc-tab-button', '显示 GNOME 通知列表');
        this._tabGroup.insert_child_at_index(this._notificationsTab, 0);
    }

    selectTab(tab) {
        this._notificationsTab?.set_checked(tab === 'notifications');
        this._aiTab?.set_checked(tab === 'ai');
    }

    _createWrappingButton(label, callback, styleClass = 'button qc-button', tooltip = '', {
        xAlign = Clutter.ActorAlign.START,
    } = {}) {
        const lbl = createWrapLabel(label, '');
        lbl.x_align = xAlign;
        lbl.y_align = Clutter.ActorAlign.CENTER;
        const btn = new St.Button({
            style_class: styleClass,
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            accessible_name: tooltip || label,
            child: lbl,
        });
        btn.connect('clicked', callback);
        return btn;
    }

    _buildChatArea() {
        const header = new St.BoxLayout({
            orientation: H,
            style_class: 'qc-header',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const statusBtn = new St.Button({
            style_class: 'qc-status-btn',
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            accessible_name: '点击快速切换模型与后端',
        });
        this._statusBtn = statusBtn;
        const statusBox = new St.BoxLayout({
            orientation: H,
            style_class: 'qc-status-box',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._statusDot = new St.Widget({
            style_class: 'qc-status-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const statusDot = this._statusDot;
        statusDot.connect('notify::mapped', () => this.syncStatusPulse());
        statusDot.connect('destroy', () => {
            if (this._statusDot === statusDot) this._statusDot = null;
        });
        statusBox.add_child(statusDot);
        this._status = createWrapLabel('未连接', 'qc-status');
        this._status.x_expand = true;
        this._status.x_align = Clutter.ActorAlign.FILL;
        this._status.clutter_text.line_wrap = false;
        this._status.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._status.y_align = Clutter.ActorAlign.CENTER;
        const statusLines = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-status-lines',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._modelSelection = new St.Label({
            text: '正在检测模型…',
            style_class: 'qc-header-model',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._modelSelection.clutter_text.line_wrap = false;
        this._modelSelection.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        statusLines.add_child(this._modelSelection);
        statusLines.add_child(this._status);
        statusBox.add_child(statusLines);

        const chevron = new St.Icon({
            icon_name: 'pan-down-symbolic',
            style_class: 'qc-symbolic-icon-sm qc-status-chevron',
            y_align: Clutter.ActorAlign.CENTER,
        });
        statusBox.add_child(chevron);
        statusBtn.set_child(statusBox);
        statusBtn.connect('clicked', () => {
            if (this.isSessionMenuOpen) this.toggleSessionMenu(false);
            this._modelPicker.toggle();
        });
        header.add_child(statusBtn);

        const headerActions = new St.BoxLayout({
            orientation: H,
            style_class: 'qc-header-actions',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._newButton = this._createIconButton(
            'list-add-symbolic', () => this._onNewSession(), 'qc-tool-icon-btn', '开启新对话'
        );
        headerActions.add_child(this._newButton);
        this._sessionName = new St.Label({
            style_class: 'qc-mini-label', y_align: Clutter.ActorAlign.CENTER,
        });
        this._sessionName.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const sessionLabel = new St.BoxLayout({orientation: H, style_class: 'qc-new-btn-content'});
        sessionLabel.add_child(this._sessionName);
        sessionLabel.add_child(new St.Icon({
            icon_name: 'view-more-symbolic', style_class: 'qc-symbolic-icon-sm',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._sessionMenuBtn = new St.Button({
            style_class: 'qc-button-subtle', child: sessionLabel,
            reactive: true, can_focus: true, track_hover: true,
        });
        this._sessionMenuBtn.connect('clicked', () => this.toggleSessionMenu());
        this._syncSessionName();
        headerActions.add_child(this._sessionMenuBtn);
        header.add_child(headerActions);

        this.chatBox.add_child(header);

        const pickerBox = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-model-picker',
            x_expand: true,
            y_expand: true,
            visible: false,
        });
        this.chatBox.add_child(pickerBox);
        this._modelPicker.attachActors(pickerBox, chevron, {
            onToggle: open => this._onModelPickerToggled(open),
            onSearchCreated: entry => this._bindPickerSearch(entry),
        });

        this._buildSessionMenu();

        const scrollStack = new St.Widget({
            style_class: 'qc-scroll-stack',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });
        this._scrollStack = scrollStack;

        this.scroll = new St.ScrollView({
            style_class: 'qc-scroll',
            x_expand: true,
            y_expand: true,
            overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        this.messagesBox = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-messages',
            x_expand: true,
        });
        this.scroll.set_child(this.messagesBox);
        this._watchWidthActors(this.scroll, this.messagesBox, '_lastMessagesWidth');
        this._scrollAllocSig = this.scroll.connect('notify::allocation', () => this._syncMessagesWidth());
        scrollStack.add_child(this.scroll);

        this._jumpBottomBtn = new St.Button({
            style_class: 'qc-jump-bottom',
            can_focus: true,
            reactive: true,
            track_hover: true,
            accessible_name: '回到底部',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            visible: false,
            child: new St.Icon({
                icon_name: 'go-down-symbolic',
                style_class: 'qc-jump-icon',
            }),
        });
        this._jumpBottomBtn.connect('clicked', () => {
            this.userScrolledUp = false;
            if (this.historyWindow?.hasNewer) {
                this.restoreLatestHistoryWindow();
                return;
            }
            this.updateJumpBottomVisibility();
            this.scrollBottom(true, true);
        });
        scrollStack.add_child(this._jumpBottomBtn);
        this.chatBox.add_child(scrollStack);

        const vadj = this._scrollAdjustment = this.scroll.vadjustment;
        if (vadj) {
            this._vadjValueSig = vadj.connect('notify::value', () => this._onScrollChanged());
            this._vadjUpperSig = vadj.connect('notify::upper', () => {
                // Newly materialized history above the viewport isn't a user scroll.
                if ((this._historyFrame || this._scrollIdleId) && !this.userScrolledUp && !this._prependScrollTimerId) return;
                this._onScrollChanged();
            });
        }

        this.buildEmptyState();
        this._buildContextAndSlashBars();

        this._memoryReceipts = new Map();
        this._memoryReceipt = createWrapLabel('', 'qc-inline-banner');
        this._memoryReceipt.hide();
        this.chatBox.add_child(this._memoryReceipt);
        this.approvalSlot = new St.BoxLayout({orientation: V, x_expand: true});
        const approvalScroll = new St.ScrollView({
            style_class: 'qc-approval-scroll',
            visible: false,
            x_expand: true,
            overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        this._approvalScroll = approvalScroll;
        approvalScroll.set_child(this.approvalSlot);
        this._watchWidthActors(approvalScroll, this.approvalSlot, '_lastApprovalWidth');
        this._approvalAllocSig = approvalScroll.connect('notify::allocation', () => this._syncApprovalWidth());
        this.chatBox.add_child(approvalScroll);
        const inputRow = new St.BoxLayout({
            orientation: H,
            style_class: 'qc-input-row',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.entry = new St.Entry({
            hint_text: '输入问题 · Enter 发送 · / 快捷操作',
            can_focus: true,
            x_expand: true,
            style_class: 'qc-entry',
            track_hover: true,
        });
        this.entry.clutter_text.connect('activate', () => {
            if (this.isSlashMenuOpen) {
                this.acceptSlashSelection();
                return;
            }
            this._onSend();
        });
        connectEntryShortcuts(this.entry.clutter_text, event => this._onEntryKeyPress(event));
        this._entryTextChangedSig = this.entry.clutter_text.connect('text-changed', () => {
            if (this._suppressEntryChange) return;
            const current = this.entry?.get_text() || '';
            this.refreshSlashMenuForText(current);
            this._onEntryTextChanged?.(current);
        });
        inputRow.add_child(this.entry);

        this._sendButton = createStButton('发送', () => this._onSend(), 'qc-send-btn', '发送问题');
        this._stopButton = createStButton('停止', () => this._onAbort(), 'qc-stop-btn', '停止生成');
        this._stopButton.hide();
        inputRow.add_child(this._sendButton);
        inputRow.add_child(this._stopButton);
        this.chatBox.add_child(inputRow);
    }

    setMemoryReceipt(event = null) {
        if (!this._memoryReceipt) return;
        if (!event) {
            this._memoryReceipts.clear();
        } else {
            const key = event.memoryTurnId || '';
            this._memoryReceipts.delete(key);
            this._memoryReceipts.set(key, formatMemoryReceipt(event));
            if (this._memoryReceipts.size > 3) this._memoryReceipts.delete(this._memoryReceipts.keys().next().value);
        }
        this._memoryReceipt.text = [...this._memoryReceipts.values()].join('\n');
        this._memoryReceipt.visible = this._memoryReceipts.size > 0;
    }

    _buildContextAndSlashBars() {
        // 1. Historical question edit banner (Stage F3)
        this._editBanner = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-inline-banner',
            x_expand: true,
            visible: false,
        });
        this._editBannerLabel = createWrapLabel(
            '✎ 正在编辑历史问题（发送后将从该位置重新生成）',
            'qc-mini-label'
        );
        this._editBanner.add_child(this._editBannerLabel);
        const editActions = new St.BoxLayout({
            orientation: H,
            style_class: 'qc-banner-actions',
            x_align: Clutter.ActorAlign.END,
        });
        editActions.add_child(createStButton(
            '取消',
            () => this._onCancelEditQuestion?.(),
            'qc-copy-btn',
            '取消编辑历史问题'
        ));
        this._editBanner.add_child(editActions);
        this.chatBox.add_child(this._editBanner);

        // 2. Optional local smart model routing suggestion banner (Stage F6)
        this._routeBanner = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-inline-banner',
            x_expand: true,
            visible: false,
        });
        this._routeBannerLabel = createWrapLabel('', 'qc-mini-label');
        this._routeBanner.add_child(this._routeBannerLabel);
        const routeActions = new St.BoxLayout({
            orientation: H,
            style_class: 'qc-banner-actions',
            x_align: Clutter.ActorAlign.END,
        });
        routeActions.add_child(createStButton(
            '采用',
            () => {
                if (this._currentRouteSuggestion) {
                    this._onApplyRouteSuggestion?.(this._currentRouteSuggestion);
                }
            },
            'qc-copy-btn',
            '采用本地推荐的后端与模型'
        ));
        routeActions.add_child(createStButton(
            '忽略',
            () => {
                if (this._currentRouteSuggestion) {
                    this._onDismissRouteSuggestion?.(this._currentRouteSuggestion);
                }
            },
            'qc-copy-btn',
            '忽略本次推荐'
        ));
        this._routeBanner.add_child(routeActions);
        this.chatBox.add_child(this._routeBanner);

        // 3. Inline file path attachment bar (Stage F2)
        this._fileAttachBar = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-inline-banner',
            x_expand: true,
            visible: false,
        });
        this._filePathEntry = new St.Entry({
            hint_text: '输入或粘贴本地文件路径（如 ~/notes.md）…',
            can_focus: true,
            track_hover: true,
            x_expand: true,
            style_class: 'qc-picker-search',
        });
        this._filePathEntry.clutter_text.connect('activate', () => {
            const p = this._filePathEntry.get_text().trim();
            if (p) this._onAttachPathSubmit?.(p, {preferPathOnly: false});
        });
        connectEntryShortcuts(this._filePathEntry.clutter_text, event =>
            event.get_key_symbol() === Clutter.KEY_Escape
                ? this._onEntryKeyPress(event)
                : Clutter.EVENT_PROPAGATE
        );
        this._fileAttachBar.add_child(this._filePathEntry);
        const fileAttachActions = new St.BoxLayout({
            orientation: H,
            style_class: 'qc-banner-actions',
            x_align: Clutter.ActorAlign.END,
        });
        fileAttachActions.add_child(createStButton(
            '引正文',
            () => {
                const p = this._filePathEntry?.get_text().trim() || '';
                if (p) this._onAttachPathSubmit?.(p, {preferPathOnly: false});
            },
            'qc-copy-btn',
            '读取 UTF-8 文本文件正文作为引用（≤128 KB）'
        ));
        fileAttachActions.add_child(createStButton(
            '仅路径',
            () => {
                const p = this._filePathEntry?.get_text().trim() || '';
                if (p) this._onAttachPathSubmit?.(p, {preferPathOnly: true});
            },
            'qc-copy-btn',
            '仅附带文件路径标识，不上传文件内容'
        ));
        fileAttachActions.add_child(createStButton(
            '✕',
            () => this.toggleFileAttachBar(false),
            'qc-copy-btn',
            '关闭文件附加栏'
        ));
        this._fileAttachBar.add_child(fileAttachActions);
        this.chatBox.add_child(this._fileAttachBar);

        // 4. Context attachments list & outbound scope notice (Stage F2)
        this._attachmentBar = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-attachment-bar',
            x_expand: true,
            visible: false,
        });
        this.chatBox.add_child(this._attachmentBar);

        // 5. Compact `/` slash command completion bar (Stage F1)
        this._slashMenuBox = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-slash-menu',
            x_expand: true,
            visible: false,
        });
        this._slashMenuBox.connect('destroy', () => {
            this._slashItemButtons = [];
            this._slashMatches = [];
            this._slashMenuBox = null;
        });
        this.chatBox.add_child(this._slashMenuBox);
    }

    setEntryTextProgrammatically(text, {focus = false, cursorAtEnd = true} = {}) {
        if (!this.entry) return;
        this._suppressEntryChange = true;
        this.entry.set_text(String(text ?? ''));
        this._suppressEntryChange = false;
        this.closeSlashMenu();
        if (focus) {
            this.entry.grab_key_focus();
        }
        if (cursorAtEnd) {
            this.entry.clutter_text.set_cursor_position(-1);
        }
        this._onEntryTextChanged?.(this.entry.get_text());
    }

    /**
     * Fills `entry` with a quick prompt or `/` command WITHOUT auto-sending (Stage F1 invariant).
     */
    applyQuickPromptItem(item) {
        if (!this.entry || !item) return;
        const applied = applyQuickActionToDraft(item, this.entry.get_text());
        this.setEntryTextProgrammatically(applied.text, {focus: true, cursorAtEnd: true});
    }

    refreshSlashMenuForText(rawText, {forceOpen = false} = {}) {
        if (!this._slashMenuBox) return;
        if (!forceOpen && !String(rawText || '').trimStart().startsWith('/')) {
            if (this.isSlashMenuOpen) this.closeSlashMenu();
            return;
        }
        const configured = this._getSettingString('quick-prompts-json', '');
        if (configured !== this._cachedQuickPromptsRaw) {
            this._cachedQuickPrompts = parseQuickPromptsConfig(configured);
            this._cachedQuickPromptsRaw = configured;
        }
        const matched = matchSlashCommands(rawText, this._cachedQuickPrompts, {forceOpen});
        if (!matched.active || matched.matches.length === 0) {
            this.closeSlashMenu();
            return;
        }
        this._slashMatches = matched.matches;
        if (this._slashSelectedIndex >= this._slashMatches.length) {
            this._slashSelectedIndex = 0;
        }
        this._renderSlashMenuItems();
    }

    _renderSlashMenuItems() {
        if (!this._slashMenuBox) return;
        this._slashItemButtons = [];
        this._slashMenuBox.destroy_all_children();
        if (!this._slashMatches.length) {
            this._slashMenuBox.visible = false;
            return;
        }

        const hint = createWrapLabel(
            '快捷命令（↑↓ 选择，Tab / Enter 仅填入输入框，Esc 关闭）',
            'qc-mini-label'
        );
        this._slashMenuBox.add_child(hint);

        this._slashMatches.forEach((cmd, idx) => {
            const cls = idx === this._slashSelectedIndex
                ? 'qc-slash-item qc-slash-item-active'
                : 'qc-slash-item';
            const btn = this._createWrappingButton(
                `${cmd.label} — ${cmd.description}`,
                () => {
                    this._slashSelectedIndex = idx;
                    this.acceptSlashSelection();
                },
                cls,
                cmd.label
            );
            const index = this._slashItemButtons.length;
            this._slashItemButtons.push(btn);
            btn.connect('destroy', () => {
                if (this._slashItemButtons[index] === btn) this._slashItemButtons[index] = null;
            });
            this._slashMenuBox.add_child(btn);
        });
        this._slashMenuBox.visible = true;
    }

    moveSlashSelection(delta) {
        if (!this.isSlashMenuOpen) return false;
        const len = this._slashMatches.length;
        const oldIndex = this._slashSelectedIndex;
        const nextIndex = ((oldIndex + delta) % len + len) % len;
        if (nextIndex !== oldIndex) {
            this._slashItemButtons[oldIndex]?.remove_style_class_name('qc-slash-item-active');
            this._slashItemButtons[nextIndex]?.add_style_class_name('qc-slash-item-active');
            this._slashSelectedIndex = nextIndex;
        }
        return true;
    }

    acceptSlashSelection() {
        if (!this.isSlashMenuOpen) return false;
        const chosen = this._slashMatches[this._slashSelectedIndex] || this._slashMatches[0];
        this.closeSlashMenu();
        if (chosen) {
            this.applyQuickPromptItem(chosen);
            return true;
        }
        return false;
    }

    closeSlashMenu() {
        this._slashMatches = [];
        this._slashItemButtons = [];
        this._slashSelectedIndex = 0;
        if (this._slashMenuBox) {
            this._slashMenuBox.visible = false;
            this._slashMenuBox.destroy_all_children();
        }
    }

    toggleFileAttachBar(forceState = null) {
        if (!this._fileAttachBar) return;
        const next = forceState !== null ? Boolean(forceState) : !this._fileAttachBar.visible;
        this._fileAttachBar.visible = next;
        if (next) {
            this._filePathEntry?.set_text('');
            this._filePathEntry?.grab_key_focus();
        } else {
            this.entry?.grab_key_focus();
        }
    }

    setEditQuestionBanner(active, previewQuestion = '', {
        discardedCount = 0,
        hasPreservedAttachments = false,
        hadSideEffectTools = false,
    } = {}) {
        if (!this._editBanner || !this._editBannerLabel) return;
        if (!active) {
            this._editBanner.visible = false;
            return;
        }
        const shortQ = String(previewQuestion || '').replace(/\s+/g, ' ').trim().slice(0, 22);
        const attachNote = hasPreservedAttachments ? ' · 已保留原附件' : '';
        const discardNote = discardedCount > 0
            ? ` · 发送后将舍弃后续 ${discardedCount} 条消息（可在会话菜单 ↶ 撤销回退）`
            : '（发送后从此处重新生成）';
        const sideEffectNote = hadSideEffectTools ? ' · ⚠️ 原回答曾执行写入/高风险工具，请留意不会自动回滚外部文件' : '';
        this._editBannerLabel.text = shortQ
            ? `✎ 编辑历史问题「${shortQ}${previewQuestion.length > 22 ? '…' : ''}」${attachNote}${discardNote}${sideEffectNote}`
            : `✎ 正在编辑历史问题${attachNote}${discardNote}${sideEffectNote}`;
        this._editBanner.visible = true;
    }

    setRouteSuggestion(suggestion = null) {
        this._currentRouteSuggestion = suggestion;
        if (!this._routeBanner || !this._routeBannerLabel) return;
        if (!suggestion) {
            this._routeBanner.visible = false;
            return;
        }
        this._routeBannerLabel.text = `💡 ${suggestion.reasonLabel}（推荐：${suggestion.summaryLabel}）`;
        this._routeBanner.visible = true;
    }

    renderAttachments(items = [], scopeNotice = '', {pureApiActionDesc = null} = {}) {
        if (!this._attachmentBar) return;
        this._attachmentBar.destroy_all_children();

        if (!Array.isArray(items) || items.length === 0) {
            this._attachmentBar.visible = false;
            if (this.entry) {
                this.entry.hint_text = '输入问题 · Enter 发送 · / 快捷操作';
            }
            return;
        }

        for (const item of items) {
            const itemBox = new St.BoxLayout({
                orientation: V,
                style_class: 'qc-attachment-row',
                x_expand: true,
            });
            const titleLabel = createWrapLabel(
                `📎 ${item.sourceLabel} · ${item.title} (${item.sizeLabel})`,
                'qc-attachment-title'
            );
            itemBox.add_child(titleLabel);

            const itemActions = new St.BoxLayout({
                orientation: H,
                style_class: 'qc-banner-actions',
                x_align: Clutter.ActorAlign.END,
            });

            if (item.canToggleContent) {
                const modeLabel = item.kind === 'file_content' ? '改为仅路径' : '附带正文';
                itemActions.add_child(createStButton(
                    modeLabel,
                    () => this._onToggleAttachmentFileMode?.(item.id),
                    'qc-copy-btn',
                    '切换发送文件正文或仅发送路径'
                ));
            }

            itemActions.add_child(createStButton(
                item.previewExpanded ? '收起' : '预览',
                () => this._onToggleAttachmentPreview?.(item.id),
                'qc-copy-btn',
                '预览将随本次提问发送的引用内容'
            ));

            itemActions.add_child(createStButton(
                '✕',
                () => this._onRemoveAttachment?.(item.id),
                'qc-copy-btn',
                '移除此附件引用'
            ));
            itemBox.add_child(itemActions);

            if (item.previewExpanded) {
                itemBox.add_child(createWrapLabel(item.previewText || '', 'qc-attachment-preview'));
            }
            this._attachmentBar.add_child(itemBox);
        }

        if (pureApiActionDesc?.hasPathWarning) {
            const actionBox = new St.BoxLayout({
                orientation: V,
                style_class: 'qc-attachment-row',
                x_expand: true,
            });
            actionBox.add_child(createWrapLabel(pureApiActionDesc.warningText, 'qc-scope-notice'));
            const warnActions = new St.BoxLayout({
                orientation: H,
                style_class: 'qc-banner-actions',
                x_align: Clutter.ActorAlign.END,
            });
            for (const act of pureApiActionDesc.actions || []) {
                if (act.action === 'upgrade_to_content' && act.itemIds?.length) {
                    warnActions.add_child(createStButton(
                        act.label,
                        () => {
                            for (const id of act.itemIds) {
                                this._onToggleAttachmentFileMode?.(id);
                            }
                        },
                        'qc-copy-btn',
                        act.description
                    ));
                } else if (act.action === 'switch_to_agent_backend') {
                    warnActions.add_child(createStButton(
                        act.label,
                        () => this._onSwitchToAgentBackendForPath?.(),
                        'qc-copy-btn',
                        act.description
                    ));
                }
            }
            actionBox.add_child(warnActions);
            this._attachmentBar.add_child(actionBox);
        }

        if (scopeNotice) {
            this._attachmentBar.add_child(createWrapLabel(scopeNotice, 'qc-scope-notice'));
        }
        this._attachmentBar.visible = true;
        if (this.entry) {
            this.entry.hint_text = `已附带 ${items.length} 个引用 · Enter 发送`;
        }
    }

    _buildSessionMenu() {
        this._sessionMenuBox = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-session-menu',
            x_expand: true,
            visible: false,
        });
        // Attachments remain available even while the metadata scan is pending.
        this._sessionMenuScroll = new St.ScrollView({
            x_expand: true, y_expand: true, visible: false, overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        const menuContent = new St.BoxLayout({orientation: V, x_expand: true});
        const attachments = new St.BoxLayout({orientation: H, style_class: 'qc-session-actions'});
        for (const [icon, label, action] of [
            ['mail-attachment-symbolic', '引用文件', () => this._onAttachFileButton?.()],
            ['edit-paste-symbolic', '引用剪贴板', () => this._onClipboardAsk(false)],
        ]) {
            const content = new St.BoxLayout({orientation: H, style_class: 'qc-new-btn-content'});
            content.add_child(new St.Icon({icon_name: icon, style_class: 'qc-symbolic-icon-sm'}));
            content.add_child(new St.Label({text: label}));
            const button = new St.Button({child: content, style_class: 'qc-copy-btn',
                accessible_name: label, reactive: true, can_focus: true, track_hover: true});
            button.connect('clicked', () => {
                this.toggleSessionMenu(false);
                action();
            });
            attachments.add_child(button);
        }
        menuContent.add_child(attachments);
        menuContent.add_child(this._sessionMenuBox);
        this._sessionMenuScroll.set_child(menuContent);
        this.chatBox.add_child(this._sessionMenuScroll);
    }

    _syncSessionName() {
        if (!this._sessionName || !this._sessionMenuBtn) return;
        const id = this._getSettingString?.('session-id', '')?.slice(0, 8);
        const title = id ? '会话 ' + id : '新会话';
        if (this._sessionName.text === title) return;
        this._sessionName.text = title;
        this._sessionMenuBtn.accessible_name = this._sessionName.text + '，附件、恢复、导出与清理';
    }

    toggleSessionMenu(forceState = null) {
        if (!this._sessionMenuBox) return;
        const next = forceState !== null ? Boolean(forceState) : !this._sessionMenuBox.visible;
        this._sessionDeleteConfirming = false;
        if (this._sessionMenuScroll) this._sessionMenuScroll.visible = next;
        if (next) {
            if (this._modelPicker?.isOpen) {
                this._modelPicker.toggle(false);
            }
            if (this._scrollStack) this._scrollStack.visible = false;
            this._sessionMenuBox.visible = true;
            this._onRefreshSessionMenuState?.();
        } else {
            if (this._scrollStack) this._scrollStack.visible = !this._modelPicker?.isOpen;
            this._sessionMenuBox.visible = false;
            this._sessionMenuBox.destroy_all_children();
        }
    }

    /**
     * Renders the compact session recovery & diagnostics bar (Stage F4 & R11.2/R11.3):
     * Current Session Info / New / Restore Previous / Export / Copy Diagnostics / Retry Save / Undo Rewind / Delete.
     */
    renderSessionMenuState({
        currentSessionId = '',
        messageCount = 0,
        archivedCount = 0,
        previousSessionId = '',
        previousPreview = '',
        recentSessions = [],
        cleanupPlan = null,
        saveWarning = '',
        canUndoLastRewind = false,
    } = {}) {
        if (!this._sessionMenuBox || !this._sessionMenuBox.visible) return;
        this._sessionMenuBox.destroy_all_children();

        const shortCur = String(currentSessionId || '').slice(0, 8) || '未分配';
        const saveTag = saveWarning ? ` · ⚠️ ${saveWarning}` : ' · 已本地保存';
        const archiveTag = archivedCount > 0 ? `，含 ${archivedCount} 条已归档` : '';
        this._sessionMenuBox.add_child(createWrapLabel(
            `当前会话：${shortCur}（${messageCount} 条消息${archiveTag}${saveTag}）`,
            'qc-mini-label'
        ));

        const actionsCol = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-session-actions-col',
            x_expand: true,
        });

        const primaryRow = new St.BoxLayout({
            orientation: H,
            style_class: 'qc-session-actions',
            y_align: Clutter.ActorAlign.CENTER,
        });

        primaryRow.add_child(createStButton(
            '＋ 新建',
            () => {
                this.toggleSessionMenu(false);
                this._onNewSession?.();
            },
            'qc-copy-btn',
            '新建空白会话'
        ));

        const prevBtn = createStButton(
            previousSessionId
                ? `↺ 恢复上一会话${previousPreview ? ` (${previousPreview.slice(0, 6)})` : ''}`
                : '↺ 暂无上一会话',
            () => {
                if (!previousSessionId) return;
                this.toggleSessionMenu(false);
                this._onRestorePreviousSession?.(previousSessionId);
            },
            'qc-copy-btn',
            previousPreview ? `恢复最近一个非空会话：${previousPreview}` : '恢复最近一个非空会话'
        );
        prevBtn.reactive = Boolean(previousSessionId && !this._isBusy?.());
        primaryRow.add_child(prevBtn);

        actionsCol.add_child(primaryRow);
        const exportRow = new St.BoxLayout({orientation: H, style_class: 'qc-session-actions'});
        const exportBtn = createStButton(
            '⇩ 导出对话',
            () => {
                this.toggleSessionMenu(false);
                this._onExportSession?.();
            },
            'qc-copy-btn',
            '导出当前对话为 Markdown 文件'
        );
        exportBtn.reactive = messageCount > 0;
        exportRow.add_child(exportBtn);
        const copyBtn = createStButton('复制 Markdown', () => {
            this.toggleSessionMenu(false);
            this._onExportSession?.({copyOnly: true});
        }, 'qc-copy-btn', '将当前对话复制到剪贴板，不写入文件');
        copyBtn.reactive = messageCount > 0;
        exportRow.add_child(copyBtn);
        actionsCol.add_child(exportRow);

        const secondaryRow = new St.BoxLayout({
            orientation: H,
            style_class: 'qc-session-actions',
            y_align: Clutter.ActorAlign.CENTER,
        });

        if (canUndoLastRewind) {
            const undoBtn = createStButton(
                '↶ 撤销回退',
                () => {
                    this.toggleSessionMenu(false);
                    this._onUndoLastRewind?.();
                },
                'qc-copy-btn',
                '恢复上一次编辑或重试时舍弃的后续对话记录'
            );
            undoBtn.reactive = !this._isBusy?.();
            secondaryRow.add_child(undoBtn);
        }

        if (saveWarning) {
            secondaryRow.add_child(createStButton(
                '↻ 重试保存',
                () => {
                    this.toggleSessionMenu(false);
                    this._onRetrySaveSession?.();
                },
                'qc-copy-btn',
                '重试将未落盘的会话消息写入本地磁盘'
            ));
        }

        secondaryRow.add_child(createStButton(
            '📋 复制诊断',
            () => {
                this.toggleSessionMenu(false);
                this._onCopyDiagnosticsReport?.();
            },
            'qc-copy-btn',
            '复制不含密钥与对话正文的脱敏运行时诊断摘要'
        ));

        if (!this._sessionDeleteConfirming) {
            const delBtn = createStButton(
                '🗑 删除',
                () => {
                    this._sessionDeleteConfirming = true;
                    this.renderSessionMenuState({
                        currentSessionId,
                        messageCount,
                        archivedCount,
                        previousSessionId,
                        previousPreview,
                        recentSessions,
                        cleanupPlan,
                        saveWarning,
                        canUndoLastRewind,
                    });
                },
                'qc-copy-btn',
                '删除当前会话本地历史文件'
            );
            delBtn.reactive = !this._isBusy?.();
            secondaryRow.add_child(delBtn);
        }
        actionsCol.add_child(secondaryRow);

        if (this._sessionDeleteConfirming) {
            const confirmRow = new St.BoxLayout({
                orientation: H,
                style_class: 'qc-session-actions',
                y_align: Clutter.ActorAlign.CENTER,
            });
            confirmRow.add_child(createStButton(
                '确认删除当前会话？',
                () => {
                    this._sessionDeleteConfirming = false;
                    this.toggleSessionMenu(false);
                    this._onDeleteCurrentSession?.();
                },
                'qc-copy-btn qc-danger-btn',
                '将当前会话移至系统回收站'
            ));
            confirmRow.add_child(createStButton(
                '取消',
                () => {
                    this._sessionDeleteConfirming = false;
                    this.renderSessionMenuState({
                        currentSessionId,
                        messageCount,
                        archivedCount,
                        previousSessionId,
                        previousPreview,
                        recentSessions,
                        cleanupPlan,
                        saveWarning,
                        canUndoLastRewind,
                    });
                },
                'qc-copy-btn',
                '取消删除'
            ));
            actionsCol.add_child(confirmRow);
        }

        this._sessionMenuBox.add_child(actionsCol);
        if (recentSessions.length) {
            const recent = new St.BoxLayout({
                orientation: V, x_expand: true, style_class: 'qc-recent-sessions',
            });
            recent.add_child(createWrapLabel('最近会话', 'qc-mini-label'));
            const busy = Boolean(this._isBusy?.());
            const today = new Date().toDateString();
            const twoDigits = value => String(value).padStart(2, '0');
            for (const session of recentSessions.slice(0, 5)) {
                const preview = String(session.preview || '').replace(/\s+/g, ' ').trim() || '会话';
                const date = new Date(session.updatedAt);
                let metadata = `${session.messageCount} 条`;
                if (session.updatedAt > 0 && Number.isFinite(date.getTime())) {
                    const timestamp = date.toDateString() === today
                        ? `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`
                        : `${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
                    metadata += ` · ${timestamp}`;
                }
                const row = new St.BoxLayout({orientation: H, x_expand: true});
                const title = new St.Label({
                    text: preview, x_expand: true, x_align: Clutter.ActorAlign.FILL,
                    clip_to_allocation: true, style_class: 'qc-recent-session-title',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                title.clutter_text.single_line_mode = true;
                title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                row.add_child(title);
                row.add_child(new St.Label({
                    text: metadata, style_class: 'qc-recent-session-meta',
                    x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.CENTER,
                }));
                const button = new St.Button({
                    child: row, x_expand: true, style_class: 'qc-recent-session-btn',
                    reactive: !busy, can_focus: !busy, track_hover: true,
                    accessible_name: `${preview}，${metadata}`,
                });
                if (busy) button.add_style_pseudo_class('insensitive');
                button.connect('clicked', () => {
                    if (this._isBusy?.()) return;
                    this.toggleSessionMenu(false);
                    this._onRestorePreviousSession?.(session.sessionId);
                });
                recent.add_child(button);
            }
            this._sessionMenuBox.add_child(recent);
        }


        const expiredCount = cleanupPlan?.candidatesToDelete?.length || 0;
        if (expiredCount > 0) {
            const cleanupCol = new St.BoxLayout({
                orientation: V,
                style_class: 'qc-session-actions-col',
                x_expand: true,
            });
            const sizeSummary = cleanupPlan?.candidateSizeSummary || '0 B';
            cleanupCol.add_child(createWrapLabel(
                `发现 ${expiredCount} 个超出保留策略（${cleanupPlan.policySummary}，共约 ${sizeSummary}）的旧会话`,
                'qc-mini-label'
            ));
            const cleanupActions = new St.BoxLayout({
                orientation: H,
                style_class: 'qc-banner-actions',
                x_align: Clutter.ActorAlign.END,
            });
            cleanupActions.add_child(createStButton(
                `同意清理 (${expiredCount} / ${sizeSummary})`,
                () => {
                    const ids = cleanupPlan.candidatesToDelete.map(c => c.sessionId);
                    this.toggleSessionMenu(false);
                    this._onApproveRetentionCleanup?.(ids);
                },
                'qc-copy-btn qc-danger-btn',
                '将超出保留范围的旧会话移至系统回收站'
            ));
            cleanupCol.add_child(cleanupActions);
            this._sessionMenuBox.add_child(cleanupCol);
        }
    }

    buildEmptyState() {
        if (!this.messagesBox) return;
        if (this._empty) {
            try { this._empty.destroy(); } catch (_) {}
        }
        const card = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-empty-card',
            x_expand: true,
        });
        const effBackend = this._getEffectiveBackend();
        const caps = getBackendCapabilities(effBackend);
        const mode = this._getEffectiveMode?.() || this._getSettingString('agent-mode', 'readonly');
        const modeIdx = mode === 'full' ? 2 : mode === 'readonly' ? 1 : 0;
        const modeDesc = effBackend === 'unconfigured'
            ? '未检测到可用后端：请安装 ZCode / Codex CLI，或在右上角 ⚙ 设置中配置 OpenAI 兼容 API。'
            : `当前模式：${caps.modeLabels[modeIdx] || caps.modeLabels[1]}`;

        card.add_child(createWrapLabel('有什么想问的？', 'qc-empty-title'));
        card.add_child(createWrapLabel(modeDesc, 'qc-empty-subtitle'));

        const migrationNotice = this._getSettingString('migration-notice', '').trim();
        if (migrationNotice) {
            card.add_child(createWrapLabel(`ℹ️ ${migrationNotice}`, 'qc-empty-subtitle'));
        }

        const chips = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-chips-box',
            x_expand: true,
        });
        if (effBackend === 'unconfigured') {
            const setupChip = this._createWrappingButton('⚙ 打开随问设置配置后端…', () => {
                this._onDismissMigrationNotice?.();
                this._onOpenPreferences?.();
            }, 'qc-chip', '打开设置配置后端');
            chips.add_child(setupChip);
        }

        const quickPrompts = parseQuickPromptsConfig(this._getSettingString('quick-prompts-json', ''));
        for (const item of quickPrompts) {
            const chip = this._createWrappingButton(item.label, () => {
                // Stage F1 hard rule: quick actions fill input draft ONLY and NEVER auto-send!
                this.applyQuickPromptItem(item);
            }, 'qc-chip', item.label);
            chips.add_child(chip);
        }
        card.add_child(chips);
        this._empty = card;
        this.messagesBox.add_child(this._empty);
    }

    syncThemeStyle(interfaceSettings) {
        if (!this.wrapper) return;
        const isLight = usesLightTheme(interfaceSettings);
        for (const actor of [this.wrapper, this.tabs]) {
            if (isLight) actor?.add_style_class_name('qc-light');
            else actor?.remove_style_class_name('qc-light');
        }
    }

    _watchWidthActors(scroll, child, key) {
        const invalidate = () => {
            const pending = this._pendingWidthUpdates.get(key);
            if (pending) this._clearTimer(pending.id);
            this._pendingWidthUpdates.delete(key);
            this[key] = null;
        };
        scroll.connect('destroy', invalidate);
        child.connect('destroy', invalidate);
    }

    cancelPendingWidthUpdates() {
        for (const {id} of this._pendingWidthUpdates.values()) this._clearTimer(id);
        this._pendingWidthUpdates.clear();
        this._widthBursts.clear();
    }

    _syncScrollChildWidth(scrollActor, childActor, lastWidthKey) {
        if (!scrollActor || !childActor || this[lastWidthKey] === null) return;
        let width;
        try {
            const box = scrollActor.get_allocation_box();
            width = Math.floor(box.x2 - box.x1);
        } catch (_) {
            return;
        }

        const pending = this._pendingWidthUpdates.get(lastWidthKey);
        if (pending) {
            pending.width = width;
            return;
        }
        if (width <= 100 || Math.abs(width - this[lastWidthKey]) <= 1) return;

        const update = {width, id: 0};
        update.id = this._scheduleIdle(() => {
            if (this._pendingWidthUpdates.get(lastWidthKey) !== update) return;
            this._pendingWidthUpdates.delete(lastWidthKey);
            const w = update.width;
            if (w > 100 && Math.abs(w - this[lastWidthKey]) > 1) {
                // A natural width change can trigger another allocation. Stop
                // feeding a continuous resize burst until allocations settle.
                const now = GLib.get_monotonic_time();
                let burst = this._widthBursts.get(lastWidthKey);
                if (!burst || now - burst.last > 250000) {
                    burst = {last: now, count: 0};
                    this._widthBursts.set(lastWidthKey, burst);
                }
                burst.last = now;
                if (++burst.count > 6) {
                    if (burst.count === 7)
                        console.warn('[quick-chat] paused repeated width updates');
                    return;
                }
                this[lastWidthKey] = w;
                childActor.set_width(w);
            }
        });
        if (update.id) this._pendingWidthUpdates.set(lastWidthKey, update);
    }

    _syncMessagesWidth() {
        this._syncScrollChildWidth(this.scroll, this.messagesBox, '_lastMessagesWidth');
    }

    syncApprovalScrollVisibility() {
        if (!this._approvalScroll || !this.approvalSlot) return;
        const visible = this.approvalSlot.get_children().some(child => child.visible);
        if (this._approvalScroll.visible === visible) return;
        this._approvalScroll.visible = visible;
        if (visible) this._syncApprovalWidth();
    }

    _syncApprovalWidth() {
        if (!this._approvalScroll?.visible) return;
        this._syncScrollChildWidth(this._approvalScroll, this.approvalSlot, '_lastApprovalWidth');
    }

    applyDimensions({shared = false, width = this._getSettingInt('panel-width', 460),
        height = this._getSettingInt('panel-height', 380)} = {}) {
        if (!this.wrapper || !this.chatBox || !this.scroll) return;
        this.wrapper.set_width(shared ? -1 : width);
        this.chatBox.set_width(shared ? -1 : Math.max(300, width - 16));
        this.scroll.set_height(shared ? -1 : height);
        this._sessionMenuScroll?.set_height(shared ? -1 : height);
        const initialInnerWidth = Math.max(240, width - 24);
        if (this._lastMessagesWidth === 0 && this.messagesBox) {
            this.messagesBox.set_width(initialInnerWidth);
        }
        if (this._lastApprovalWidth === 0 && this.approvalSlot) {
            this.approvalSlot.set_width(initialInnerWidth);
        }
    }

    updateAiTabBadge({isAiTabOpenAndVisible = false} = {}) {
        if (!this._aiBadge) return;
        let nextState = 'hidden';
        if (!isAiTabOpenAndVisible) {
            const live = this._getLiveCard?.();
            const hasPendingApproval = Boolean(
                live?.toolNodes?.some(n => n.status === 'pending_approval')
            );
            if (hasPendingApproval) nextState = 'pending';
            else if (this._isBusy?.()) nextState = 'busy';
            else if (this.hasUnreadBackgroundReply) nextState = 'unread';
        }

        if (this.lastAiBadgeState === nextState) return;
        this.lastAiBadgeState = nextState;
        if (this._aiTab) {
            const status = {pending: '等待审批', busy: '正在生成', unread: '有未读回答'}[nextState];
            this._aiTab.accessible_name = status ? `随问，${status}` : '聚焦随问输入框';
        }

        for (const cls of ['qc-ai-dot-busy', 'qc-ai-dot-pending', 'qc-ai-dot-unread']) {
            this._aiBadge.remove_style_class_name(cls);
        }
        if (nextState === 'pending') {
            this._aiBadge.text = '待审批';
            this._aiBadge.add_style_class_name('qc-ai-dot-pending');
            this._aiBadge.visible = true;
        } else if (nextState === 'busy') {
            this._aiBadge.text = '○';
            this._aiBadge.add_style_class_name('qc-ai-dot-busy');
            this._aiBadge.visible = true;
        } else if (nextState === 'unread') {
            this._aiBadge.text = '●';
            this._aiBadge.add_style_class_name('qc-ai-dot-unread');
            this._aiBadge.visible = true;
        } else {
            this._aiBadge.visible = false;
        }
    }

    setBusyVisual(busy) {
        this._syncSessionName();
        if (!busy && this._loadMoreBtn) this.syncHistoryWindowButtons();
        if (this._sendButton) this._sendButton.visible = !busy;
        if (this._stopButton) this._stopButton.visible = busy;
        if (this._newButton) this._newButton.reactive = !busy;
        if (this._sessionMenuBtn) this._sessionMenuBtn.reactive = !busy;
        if (busy && this.isSessionMenuOpen) {
            this.toggleSessionMenu(false);
        }
    }

    _syncStatusAccessibleName() {
        if (!this._statusBtn) return;
        const model = this._modelSelection?.text || '';
        const status = this._status?.text || '';
        this._statusBtn.accessible_name = model
            ? `点击快速切换模型与后端：${model}${status ? `（${status}）` : ''}`
            : '点击快速切换模型与后端';
    }

    setModelSelection(label) {
        if (this._modelSelection) this._modelSelection.text = label;
        this._syncStatusAccessibleName();
    }

    setStatusIndicator(state, text) {
        if (!this._status || !this._statusDot) return;
        const nextText = String(text ?? '');
        if (this.lastStatusText !== nextText) {
            this.lastStatusText = nextText;
            this._status.text = nextText;
            this._syncStatusAccessibleName();
        }
        if (this.lastStatusState === state) return;
        this.lastStatusState = state;

        this._statusDot.remove_style_class_name('qc-dot-ready');
        this._statusDot.remove_style_class_name('qc-dot-busy');
        this._statusDot.remove_style_class_name('qc-dot-error');

        if (state === 'ready') {
            this._statusDot.add_style_class_name('qc-dot-ready');
            if (this._reconnectButton) this._reconnectButton.visible = false;
        } else if (state === 'busy') {
            this._statusDot.add_style_class_name('qc-dot-busy');
            if (this._reconnectButton) this._reconnectButton.visible = false;
        } else if (state === 'error') {
            this._statusDot.add_style_class_name('qc-dot-error');
            if (this._reconnectButton) this._reconnectButton.visible = true;
        } else {
            if (this._reconnectButton) this._reconnectButton.visible = true;
        }
        this.syncStatusPulse();
    }

    syncStatusPulse({visible = this._isChatVisible()} = {}) {
        const dot = this._statusDot;
        if (!dot) return;
        try {
            if (!visible || dot.mapped === false || !this._isChatVisible() || this.lastStatusState !== 'busy' || !this._isAnimEnabled()) {
                dot.remove_all_transitions();
                dot.opacity = 255;
            } else if (!dot.get_transition('opacity')) {
                this._easeActor(dot, {
                    opacity: 90,
                    duration: 680,
                    mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                    repeatCount: -1,
                    autoReverse: true,
                });
                // Shell can resolve ease instantly when animations are inhibited.
                if (!dot.get_transition('opacity')) dot.opacity = 255;
            }
        } catch (_) {}
    }

    hideChatWork() {
        this.cancelPendingWidthUpdates();
        this._cancelHistoryFrame();
        this._cancelPrependScrollTimer();
        this.syncStatusPulse({visible: false});
        if (this._scrollIdleId) {
            this._clearTimer(this._scrollIdleId);
            this._resumeScrollBottom = true;
        }
        this._scrollIdleId = 0;
        this._scrollPendingAnimate = false;
        if (this._programmaticScroll) {
            this._scrollAnimation = null;
            try { this.scroll?.vadjustment?.remove_transition?.('value'); } catch (_) {}
            this._programmaticScroll = false;
            this._resumeScrollBottom = true;
        }
        for (const card of this.mountedCards) {
            if (!card.renderTimer) continue;
            this._clearTimer(card.renderTimer);
            card.renderTimer = 0;
            this.hasPendingBackgroundRender = true;
        }
    }

    markPendingFullRerender() {
        this._pendingFullRerender = true;
    }

    flushPendingBackgroundWork({isAiTabOpenAndVisible = true} = {}) {
        const visible = isAiTabOpenAndVisible && this._isChatVisible();
        this.updateAiTabBadge({isAiTabOpenAndVisible: visible});
        if (!visible) return;
        this.hasUnreadBackgroundReply = false;
        const full = this._pendingFullRerender;
        if (!full && !this.hasPendingBackgroundRender && !this._resumeScrollBottom) return;
        this._pendingFullRerender = false;
        this.hasPendingBackgroundRender = false;
        this._resumeScrollBottom = false;
        if (full) this.rerenderAllMessages();
        else {
            for (const card of this.mountedCards) {
                if (card.historyBodyPending) continue;
                if (card.dirty?.text || card.dirty?.thinking || card.dirty?.tools || card.dirty?.toolsUrgent) {
                    card.flushRender?.(false);
                }
            }
            this._drainHistoryBodies();
        }
        this.scrollBottom(false);
    }

    _onScrollChanged() {
        if (this._programmaticScroll) return;
        const adj = this.scroll?.vadjustment;
        if (!adj) return;
        const maxVal = Math.max(adj.lower, adj.upper - adj.page_size);
        const dist = maxVal - adj.value;
        if (dist > 75) this.userScrolledUp = true;
        else if (dist <= 20) this.userScrolledUp = false;
        this.updateJumpBottomVisibility();
    }

    _bindPickerSearch(entry) {
        this._pickerSearch = entry;
        entry.connect('destroy', () => {
            if (this._pickerSearch === entry) this._pickerSearch = null;
        });
        connectEntryShortcuts(entry.clutter_text, event => {
            const key = event.get_key_symbol();
            const ctrlK = key === Clutter.KEY_k && (event.get_state() & Clutter.ModifierType.CONTROL_MASK);
            if (key !== Clutter.KEY_Escape && !ctrlK) return Clutter.EVENT_PROPAGATE;
            this._modelPicker.toggle(false);
            this.entry?.grab_key_focus();
            return Clutter.EVENT_STOP;
        });
    }

    _onModelPickerToggled(open) {
        if (open) this._pickerSearch?.grab_key_focus();
        if (this._scrollStack) {
            this._scrollStack.visible = !open && !this.isSessionMenuOpen;
        }
        this.updateJumpBottomVisibility();
    }

    updateJumpBottomVisibility() {
        if (!this._jumpBottomBtn) return;
        const canShowInScroll = Boolean(
            (!this._scrollStack || this._scrollStack.visible) &&
            !this._modelPicker?.isOpen &&
            this.mountedCards.length > 0
        );
        const shouldShow = canShowInScroll && (this.userScrolledUp || Boolean(this.historyWindow?.hasNewer));
        if (shouldShow && !this._jumpBottomBtn.visible) {
            this._jumpBottomBtn.opacity = 0;
            this._jumpBottomBtn.translation_y = 6;
            this._jumpBottomBtn.visible = true;
            this._easeActor(this._jumpBottomBtn, {
                opacity: 255,
                translation_y: 0,
                duration: 150,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else if (!shouldShow && this._jumpBottomBtn.visible) {
            this._jumpBottomBtn.visible = false;
        }
    }

    scrollBottom(force = false, animate = force) {
        if (force) this.userScrolledUp = false;
        if (!this._isChatVisible()) return;
        if (force) this.updateJumpBottomVisibility();
        if (this.userScrolledUp && !force) return;
        if (animate) this._scrollPendingAnimate = true;
        if (this._scrollIdleId) return;

        this._scrollIdleId = this._scheduleIdle(() => {
            this._scrollIdleId = 0;
            const shouldAnimate = Boolean(this._scrollPendingAnimate && this._isAnimEnabled());
            this._scrollPendingAnimate = false;
            if (!this._isChatVisible()) return;
            const adj = this.scroll?.vadjustment;
            if (!adj) return;
            const target = Math.max(adj.lower, adj.upper - adj.page_size);
            if (Math.abs(adj.value - target) < 1) return;
            this._programmaticScroll = true;
            if (shouldAnimate && adj.ease) {
                const animation = {};
                this._scrollAnimation = animation;
                const finish = () => {
                    if (this._scrollAnimation !== animation) return;
                    this._scrollAnimation = null;
                    this._programmaticScroll = false;
                };
                try {
                    const p = adj.ease(target, {
                        duration: 130,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        onStopped: finish,
                        onComplete: finish,
                    });
                    p?.catch?.(finish);
                } catch (_) {
                    adj.value = target;
                    finish();
                }
            } else {
                adj.value = target;
                this._programmaticScroll = false;
            }
        });
    }

    addMessage(role, text, options = {}) {
        const {
            animate = true,
            insertIndex = -1,
            scrollOnAdd = true,
            trackInHistoryWindow = true,
            rawPromptText = '',
        } = options;
        this._empty?.hide();

        const card = this._cardFactory.createCard(role, text, options);

        if (insertIndex >= 0) {
            this.messagesBox.insert_child_at_index(card.box, insertIndex);
        } else if (this._loadNewerBtn && this._loadNewerBtn.get_parent() === this.messagesBox) {
            const idx = Math.max(0, this.messagesBox.get_n_children() - 1);
            this.messagesBox.insert_child_at_index(card.box, idx);
        } else {
            this.messagesBox.add_child(card.box);
        }

        if (trackInHistoryWindow && this.historyWindow) {
            const storedRecord = {
                id: card.messageId,
                turnId: card.turnId,
                replyTo: card.replyTo,
                role,
                text: rawPromptText || card.text,
                ...(rawPromptText && rawPromptText !== card.text ? {displayText: card.text} : {}),
                thinking: card.thinking,
                createdAt: card.createdAt,
                ts: card.effectiveTs,
                backend: card.backend,
                modelId: card.modelId,
                selectedModelId: card.selectedModelId,
                reportedModelId: card.reportedModelId,
                memoryReferences: card.memoryReferences,
                memoryReason: card.memoryReason,
                taskChoices: card.taskChoices,
                taskProgress: card.taskProgress,
                status: card.status || 'completed',
                ...(card.partial ? {partial: true} : {}),
                ...(card.finishReason ? {finishReason: card.finishReason} : {}),
            };
            const {evictedTopCards} = this.historyWindow.appendRuntimeCard(storedRecord, card, {
                allowRecycleTop: !this.userScrolledUp,
                protectedCard: this._getLiveCard?.(),
            });
            for (const oldTop of evictedTopCards) {
                this._cardFactory.destroyCardActor(oldTop);
            }
            if (evictedTopCards.length > 0) {
                this.syncHistoryWindowButtons();
            }
        }

        if (animate && this._isAnimEnabled() && this._isChatVisible()) {
            card.box.opacity = 0;
            card.box.translation_y = 9;
            this._easeActor(card.box, {
                opacity: 255,
                translation_y: 0,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }

        if (scrollOnAdd) {
            this.scrollBottom(role === 'user', role === 'user');
        }
        return card;
    }

    /**
     * Truncates mounted cards and `HistoryWindowController` in place for Regenerate (`keepUserCard: true`)
     * or Edit Question (`keepUserCard: false`), never appending duplicate user cards!
     */
    truncateMessagesFromId(startMessageId, {keepStartMessage = false} = {}) {
        if (!this.historyWindow) return false;
        this._cancelPrependScrollTimer();
        const {removedCards, truncated, needsRemountWindow} = this.historyWindow.truncateFromMessageId(
            startMessageId,
            {keepStartMessage}
        );
        if (!truncated) return false;
        for (const c of removedCards) {
            this._cardFactory.destroyCardActor(c);
        }
        this.syncApprovalScrollVisibility();
        if (needsRemountWindow) {
            this.restoreLatestHistoryWindow();
        } else {
            this.syncHistoryWindowButtons();
            if (this.historyWindow.allMessages.length === 0 && !this.historyWindow.externalArchivedCount) {
                this.buildEmptyState();
            }
        }
        return true;
    }

    _mountHistoryMessageCard(msg, {insertIndex = undefined} = {}) {
        return this.addMessage(msg.role, msg.displayText || msg.text, {
            rawPromptText: msg.text,
            deferHistoryBody: true,
            animate: false,
            thinking: msg.thinking || '',
            insertIndex,
            scrollOnAdd: false,
            trackInHistoryWindow: false,
            messageId: msg.id || '',
            turnId: msg.turnId || '',
            replyTo: msg.replyTo || '',
            createdAt: msg.createdAt || '',
            ts: msg.ts || 0,
            modelId: msg.modelId || '',
            selectedModelId: msg.selectedModelId || '',
            reportedModelId: msg.reportedModelId || '',
            memoryReferences: msg.memoryReferences,
            memoryReason: msg.memoryReason,
            taskChoices: msg.taskChoices,
            taskProgress: msg.taskProgress,
            backend: msg.backend || '',
            status: msg.status || 'completed',
            partial: Boolean(msg.partial),
            finishReason: msg.finishReason || '',
            errorMessage: msg.errorMessage || '',
        });
    }

    _cancelPrependScrollTimer() {
        this._historyMountGen++;
        if (this._prependScrollTimerId) {
            this._clearTimer(this._prependScrollTimerId);
            this._prependScrollTimerId = 0;
        }
    }

    renderInitialHistory(allDetailed, onUserPromptSeen, {externalArchivedCount = 0} = {}) {
        if (!this.messagesBox || !this.historyWindow) return;
        this.clearMessages({buildEmpty: false});
        const normalized = Array.isArray(allDetailed) ? allDetailed : [];
        for (const msg of normalized) {
            if (msg.role === 'user' && msg.text) {
                onUserPromptSeen?.(msg.text);
            }
        }
        const {initialSlice} = this.historyWindow.reset(normalized, {externalArchivedCount});
        if (!initialSlice.length) {
            this.buildEmptyState();
            this.syncHistoryWindowButtons();
            return;
        }

        const mounted = initialSlice.map(msg => this._mountHistoryMessageCard(msg));
        this.historyWindow.registerMountedInitialCards(mounted);
        this._drainHistoryBodies();
        this.syncHistoryWindowButtons();
    }

    syncHistoryWindowButtons() {
        if (!this.messagesBox || !this.historyWindow) return;

        if (!this.historyWindow.hasOlder) {
            if (this._loadMoreBtn) {
                try { this._loadMoreBtn.destroy(); } catch (_) {}
                this._loadMoreBtn = null;
            }
        } else {
            const remaining = this.historyWindow.olderRemainingCount;
            const label = `↑ 加载更早的 ${Math.min(DEFAULT_HISTORY_PAGE_SIZE, remaining)} 条对话（剩余 ${remaining} 条）`;
            if (!this._loadMoreBtn) {
                this._loadMoreBtn = this._createWrappingButton(
                    label,
                    () => this.prependOlderHistoryBatch(),
                    'qc-load-more-btn',
                    '加载更早的历史对话',
                    {xAlign: Clutter.ActorAlign.CENTER}
                );
                this.messagesBox.insert_child_at_index(this._loadMoreBtn, 0);
            } else {
                if (this._loadMoreBtn.child) this._loadMoreBtn.child.text = label;
                this._loadMoreBtn.accessible_name = label;
            }
        }

        if (!this.historyWindow.hasNewer) {
            if (this._loadNewerBtn) {
                try { this._loadNewerBtn.destroy(); } catch (_) {}
                this._loadNewerBtn = null;
            }
        } else {
            const newerRemaining = this.historyWindow.newerRemainingCount;
            const newerLabel = `↓ 返回最新对话（已回收底部 ${newerRemaining} 条不可见消息以节省内存）`;
            if (!this._loadNewerBtn) {
                this._loadNewerBtn = this._createWrappingButton(
                    newerLabel,
                    () => this.restoreLatestHistoryWindow(),
                    'qc-load-more-btn',
                    '回到最新历史窗口',
                    {xAlign: Clutter.ActorAlign.CENTER}
                );
                this.messagesBox.add_child(this._loadNewerBtn);
            } else {
                if (this._loadNewerBtn.child) this._loadNewerBtn.child.text = newerLabel;
                this._loadNewerBtn.accessible_name = newerLabel;
                try {
                    this.messagesBox.set_child_above_sibling(this._loadNewerBtn, null);
                } catch (_) {}
            }
        }
    }

    async prependOlderHistoryBatch() {
        if (!this.historyWindow?.hasOlder || !this.messagesBox || this._archivePageLoading) return;

        this._cancelPrependScrollTimer();
        const mountGen = this._historyMountGen;

        if (
            this.historyWindow.windowStart === 0 &&
            this.historyWindow.externalArchivedCount > 0 &&
            typeof this._onLoadOlderArchivePage === 'function'
        ) {
            const request = this._archivePageLoading = {};
            try {
                const archivePage = await this._onLoadOlderArchivePage(DEFAULT_HISTORY_PAGE_SIZE);
                if (mountGen !== this._historyMountGen || !this.historyWindow || !this.messagesBox) return;
                if (archivePage && Array.isArray(archivePage.messages)) {
                    this.historyWindow.prependArchivedMessages(archivePage.messages, {
                        remainingOlderCount: archivePage.remainingOlderCount ?? archivePage.olderRemainingCount ?? null,
                        nextBeforeArchiveOffset: archivePage.nextBeforeArchiveOffset ?? null,
                    });
                }
            } catch (_) {
                if (mountGen === this._historyMountGen) this.setStatusIndicator('error', '归档读取失败，请重试');
            } finally {
                if (this._archivePageLoading === request) this._archivePageLoading = false;
            }
        }

        if (mountGen !== this._historyMountGen) return;
        if (!this.historyWindow?.hasOlder || !this.messagesBox) {
            this.syncHistoryWindowButtons();
            return;
        }
        const adj = this.scroll?.vadjustment;
        const prevUpper = adj ? adj.upper : 0;
        const prevValue = adj ? adj.value : 0;
        const anchorBox = this.historyWindow.mountedCards[0]?.box || null;
        let anchorPrevY = 0;
        try {
            if (anchorBox) anchorPrevY = anchorBox.get_allocation_box().y1;
        } catch (_) {}

        const {slice, newWindowStart, evictBottomCount} = this.historyWindow.planPrependOlderBatch({
            protectedCard: this._getLiveCard?.(),
        });
        if (!slice.length) {
            this.syncHistoryWindowButtons();
            if (this._loadMoreBtn && this._getLiveCard?.() && this._isBusy?.()) {
                const label = '当前回答结束后可继续加载';
                if (this._loadMoreBtn.child) this._loadMoreBtn.child.text = label;
                this._loadMoreBtn.accessible_name = label;
            }
            return;
        }

        const baseInsertIdx = this._loadMoreBtn ? 1 : 0;
        const prependedCards = slice.map((msg, offset) => this._mountHistoryMessageCard(msg, {
            insertIndex: baseInsertIdx + offset,
        }));

        const evictedBottom = this.historyWindow.commitPrependedBatch(
            prependedCards,
            newWindowStart,
            evictBottomCount
        );
        for (const oldCard of evictedBottom) {
            this._cardFactory.destroyCardActor(oldCard);
        }
        this.syncHistoryWindowButtons();
        this.updateJumpBottomVisibility();

        let lastAdjustedValue = prevValue;
        const restoreAnchor = () => {
            if (mountGen !== this._historyMountGen) return;
            this._prependScrollTimerId = 0;
            if (!adj || !this.messagesBox || Math.abs(adj.value - lastAdjustedValue) > 1) return;
            let shiftPx = Math.max(0, adj.upper - prevUpper);
            try {
                if (anchorBox && anchorBox.get_parent() === this.messagesBox) {
                    const anchorNewY = anchorBox.get_allocation_box().y1;
                    if (anchorNewY >= anchorPrevY) {
                        shiftPx = anchorNewY - anchorPrevY;
                    }
                }
            } catch (_) {}
            this._programmaticScroll = true;
            adj.value = Math.max(adj.lower, prevValue + shiftPx);
            lastAdjustedValue = adj.value;
            this._programmaticScroll = false;
            if (this._historyFrame) this._prependScrollTimerId = this._scheduleTimeout(20, restoreAnchor);
        };
        this._prependScrollTimerId = this._scheduleTimeout(20, restoreAnchor);
        this._drainHistoryBodies();
    }

    restoreLatestHistoryWindow() {
        this._cancelHistoryFrame();
        this._cancelPrependScrollTimer();
        if (!this.messagesBox || !this.historyWindow) return;
        const all = [...this.historyWindow.allMessages];
        const prevArchivedCount = this.historyWindow.externalArchivedCount;
        const liveCard = this._getLiveCard?.() || null;
        const liveBox = liveCard?.box || null;

        if (liveBox && liveBox.get_parent() === this.messagesBox) {
            try { this.messagesBox.remove_child(liveBox); } catch (_) {}
        }

        for (const c of this.historyWindow.mountedCards) {
            if (c !== liveCard) {
                this._cardFactory.destroyCardActor(c);
            }
        }
        this.syncApprovalScrollVisibility();
        if (this._loadMoreBtn) {
            try { this._loadMoreBtn.destroy(); } catch (_) {}
            this._loadMoreBtn = null;
        }
        if (this._loadNewerBtn) {
            try { this._loadNewerBtn.destroy(); } catch (_) {}
            this._loadNewerBtn = null;
        }

        if (!liveCard) {
            const {initialSlice} = this.historyWindow.reset(all, {
                externalArchivedCount: prevArchivedCount,
                nextBeforeArchiveOffset: this.historyWindow.nextBeforeArchiveOffset,
            });
            const mounted = initialSlice.map(msg => this._mountHistoryMessageCard(msg));
            this.historyWindow.registerMountedInitialCards(mounted);
        } else {
            const liveMsgIdx = liveCard.messageId
                ? all.findIndex(m => m && m.id === liveCard.messageId)
                : -1;
            const beforeLive = liveMsgIdx >= 0 ? all.slice(0, liveMsgIdx) : all;
            const startIdx = Math.max(0, beforeLive.length - (DEFAULT_INITIAL_HISTORY_COUNT - 1));
            const mountedBefore = beforeLive.slice(startIdx).map(msg => this._mountHistoryMessageCard(msg));
            if (liveBox) this.messagesBox.add_child(liveBox);
            this.historyWindow.allMessages = all;
            this.historyWindow.windowStart = startIdx;
            this.historyWindow.windowEnd = all.length;
            this.historyWindow.registerMountedInitialCards([...mountedBefore, liveCard]);
        }

        this._drainHistoryBodies();
        this.syncHistoryWindowButtons();
        this.userScrolledUp = false;
        this.updateJumpBottomVisibility();
        this.scrollBottom(true, true);
    }

    clearMessages({buildEmpty = true} = {}) {
        this._cancelHistoryFrame();
        this._cancelPrependScrollTimer();
        this.setMemoryReceipt();
        for (const c of this.mountedCards) {
            this._cardFactory.destroyCardActor(c);
        }
        this.historyWindow?.clear();
        this._loadMoreBtn = null;
        this._loadNewerBtn = null;
        this._empty = null;
        this.messagesBox?.destroy_all_children();
        this.syncApprovalScrollVisibility();
        this.userScrolledUp = false;
        this.updateJumpBottomVisibility();
        if (buildEmpty) this.buildEmptyState();
    }

    _cancelHistoryFrame() {
        if (!this._historyFrame) return;
        this._clearTimer(this._historyFrame.id);
        this._historyFrame = null;
        this.hasPendingBackgroundRender = true;
    }

    _drainHistoryBodies() {
        if (this._historyFrame || this._releasedNonActorState) return;
        // Re-read the window on every slice: evicted cards are never retained
        // by a queued callback. Paint the newest visible conversation first.
        const pending = this.mountedCards.filter(card => card.historyBodyPending);
        if (!pending.length) return;
        if (!this._isChatVisible()) {
            this.hasPendingBackgroundRender = true;
            return;
        }
        const started = GLib.get_monotonic_time?.() ?? 0;
        for (let i = 0; i < 2 && pending.length; i++) {
            const card = pending.pop();
            card.historyBodyPending = false;
            card.flushRender?.(true);
            if ((GLib.get_monotonic_time?.() ?? 0) - started >= 4000) break;
        }
        if (!pending.length) return;
        const frame = this._historyFrame = {};
        frame.id = this._scheduleTimeout(16, () => {
            if (this._historyFrame !== frame) return;
            this._historyFrame = null;
            this._drainHistoryBodies();
            if (!this._prependScrollTimerId) this.scrollBottom(false);
        });
    }

    rerenderAllMessages() {
        this._cancelHistoryFrame();
        const live = this._getLiveCard?.();
        for (const card of this.mountedCards) {
            card.renderState = null;
            if (card === live || card.dirty?.toolsUrgent) card.flushRender?.(true);
            else card.historyBodyPending = true;
        }
        this._drainHistoryBodies();
    }

    releaseNonActorState({disposeCards = false} = {}) {
        if (this._releasedNonActorState) return;
        this._releasedNonActorState = true;
        this._cancelHistoryFrame();
        this._cancelPrependScrollTimer();
        this.cancelPendingWidthUpdates();
        if (this._scrollIdleId) this._clearTimer(this._scrollIdleId);
        this._scrollIdleId = 0;
        this._scrollAnimation = null;
        this._archivePageLoading = false;
        const adjustment = this._scrollAdjustment;
        for (const id of [this._vadjValueSig, this._vadjUpperSig]) {
            if (id) {
                try { adjustment?.disconnect(id); } catch (_) {}
            }
        }
        this._vadjValueSig = this._vadjUpperSig = 0;
        this._scrollAdjustment = null;

        for (const card of this.mountedCards) {
            if (disposeCards) this._cardFactory.destroyCardActor(card);
            else if (card.renderTimer) {
                this._clearTimer(card.renderTimer);
                card.renderTimer = 0;
            }
        }
        this.historyWindow?.clear();
        this.historyWindow = null;
    }

    dispose() {
        this.hideChatWork();
        if (this._entryTextChangedSig && this.entry?.clutter_text) {
            try { this.entry.clutter_text.disconnect(this._entryTextChangedSig); } catch (_) {}
            this._entryTextChangedSig = 0;
        }
        if (this._scrollAllocSig && this.scroll) {
            try { this.scroll.disconnect(this._scrollAllocSig); } catch (_) {}
            this._scrollAllocSig = 0;
        }
        if (this._approvalAllocSig && this._approvalScroll) {
            try { this._approvalScroll.disconnect(this._approvalAllocSig); } catch (_) {}
            this._approvalAllocSig = 0;
        }
        this.releaseNonActorState({disposeCards: true});

        for (const actor of [this._jumpBottomBtn, this.chatBox, this.wrapper]) {
            try { actor?.remove_all_transitions?.(); } catch (_) {}
        }

        this.wrapper = this.chatBox = this.entry = this._scrollStack = this.scroll = this.messagesBox = null;
        this._approvalScroll = null;
        this._aiTab = this._aiBadge = null;
        this._reconnectButton = this._status = this._statusDot = this._statusBtn = this._modelSelection = null;
        this._sendButton = this._stopButton = this._newButton = this._sessionMenuBtn = null;
        this._sessionName = this._sessionMenuScroll = this._pickerSearch = null;
        this._sessionMenuBox = this._editBanner = this._editBannerLabel = null;
        this._routeBanner = this._routeBannerLabel = this._currentRouteSuggestion = null;
        this._slashItemButtons = [];
        this._fileAttachBar = this._filePathEntry = this._attachmentBar = this._slashMenuBox = null;
        this._jumpBottomBtn = this._loadMoreBtn = this._loadNewerBtn = this._empty = null;
    }
}
