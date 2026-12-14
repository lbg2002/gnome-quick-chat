// Unified Backend Adapter Contract (Stage E).
// Shared across the backend adapters.
// Pure JS so adapter contract, capability guards, and mock adapters run directly in Node tests.

import {
    augmentPromptWithDesktopContext,
    buildCrossBackendPromptWithContext,
    getBackendCapabilities,
} from '../protocol.js';
import {resolveDesktopAssistantPrompt} from '../core/dshModelCatalog.js';

export class BaseBackendAdapter {
    constructor(backendId, {emitEvent = () => {}, removeTempFile = null} = {}) {
        this.backendId = String(backendId || 'unconfigured');
        this._emitEvent = emitEvent;
        this._removeTempFile = removeTempFile;
        this._runtime = null;
        this._config = null;
        this._disposed = false;
    }

    get isDisposed() {
        return this._disposed;
    }

    get runtime() {
        return this._runtime;
    }

    initialize(runtime, config = {}) {
        this._runtime = runtime;
        this._config = {...config};
        this._disposed = false;
        return this;
    }

    configure(partialConfig = {}) {
        this._config = {
            ...(this._config || {}),
            ...partialConfig,
        };
        return this._config;
    }

    getCapabilities() {
        if (this._runtime?.capabilities) {
            return this._runtime.capabilities;
        }
        const mode = this._runtime?.effectiveModeInfo?.effectiveMode || this._config?.mode || 'readonly';
        return getBackendCapabilities(this.backendId, mode, this._runtime?.cliCapabilities || null);
    }

    async getModels(_options = {}) {
        return {
            backend: this.backendId,
            catalog: {backendLabel: this.backendId, providers: []},
            models: [],
        };
    }

    setSessionStore(store) {
        this._store = store;
    }

    async ensureSessionLoaded(sessionStore, contextConfig = {}) {
        await sessionStore?.load(this.backendId, contextConfig);
    }

    async restoreSession(sessionStore, contextConfig = {}) {
        if (!sessionStore) {
            return {messages: [], remoteSessionId: ''};
        }
        await sessionStore.load(this.backendId, contextConfig);
        return {
            messages: [...sessionStore.messages],
            remoteSessionId: sessionStore.remoteSessionId || '',
        };
    }

    prepareCliContext(prompt, {workspace, specialDirs, mode, assistantInstructions, memoryContext = '', allowResume = true}) {
        const store = this._store;
        const context = this._getSessionContextConfig();
        // A native session ID is a cache tied to the local history revision.
        // The local store owns edits, branches and backend-independent replay.
        const remoteId = allowResume
            ? store?.resolveRemoteSessionForTurn?.(this.backendId, context) ?? store?.remoteSessionId ?? ''
            : '';
        const withMemory = memoryContext && new TextEncoder().encode(prompt + memoryContext).length <= 24 * 1024
            ? `${memoryContext}\n\n本轮请求\n${prompt}` : prompt;
        const desktopPrompt = augmentPromptWithDesktopContext(withMemory, specialDirs, {
            workspace, mode, assistantInstructions, isFirstTurn: !remoteId,
        });
        return {
            remoteId,
            prompt: remoteId ? desktopPrompt : buildCrossBackendPromptWithContext(store?.messages || [], desktopPrompt),
        };
    }

    persistUserTurnRecord(turnMeta, turn, promptText) {
        return this._store?.appendMessage({
            id: turnMeta.userMessageId,
            turnId: turn.id,
            role: 'user',
            content: promptText,
            ...(turnMeta.displayUserText ? {displayText: turnMeta.displayUserText} : {}),
            ...(turnMeta.userCreatedAt ? {createdAt: turnMeta.userCreatedAt} : {}),
            ...(turnMeta.userTs ? {ts: turnMeta.userTs} : {}),
        }, this.backendId, this._getSessionContextConfig());
    }

    recordDispatch(turnMeta, turn, persist) {
        // A local persistence failure must not unwind stream/process ownership
        // or make a dispatched action look safe to resend.
        turn.dispatched = true;
        const failed = () => {
            if (!turn.finalized) turn.error ||= '请求已发送，但本地记录未保存';
        };
        try {
            turnMeta.dispatched = true;
            const write = persist();
            write?.then?.(result => { if (result?.ok === false) failed(); }, failed);
        } catch (_) { failed(); }
    }

    rejectBeforeSend(turn, error) {
        if (turn.aborted || !this._turns.isCurrent(turn)) {
            return {disposition: 'cancelled', turnId: turn.id};
        }
        const detail = error?.message || String(error);
        this._turns.finalizeTurn(turn, {status: 'failed', errorText: detail, emitEvents: false});
        return {disposition: 'rejected_before_send', turnId: turn.id, error: detail};
    }

    cancelActiveCliTurn(turnId, onTerminateProcess) {
        const active = this._turns?.activeTurn;
        if (!active || active.finalized) return {aborted: false};
        if (turnId && active.id !== String(turnId)) return {aborted: false, stale: true};
        const context = this._getSessionContextConfig();
        this._turns.cancelActiveTurn({
            onPersistAssistant: message => this._store?.appendMessage(message, this.backendId, context),
            onTerminateProcess: proc => onTerminateProcess(active, proc),
            onCleanupTempFiles: files => files.forEach(this._removeTempFile),
        });
        this._store?.clearRemoteSessionId('turn_cancelled');
        return {aborted: true, turnId: active.id};
    }

    composeAssistantInstructions(config, turnMeta) {
        return [resolveDesktopAssistantPrompt(config?.assistantInstructions),
            turnMeta?.memoryInstructions].filter(Boolean).join('\n');
    }

    async sendMessage(_turnRequest) {
        throw new Error(`Adapter ${this.backendId} must implement sendMessage(turnRequest)`);
    }

    async cancel(_turnId) {
        return {aborted: false};
    }

    /**
     * Only adapters whose `getCapabilities().supportsApproval` is true implement interactive
     * tool permission responses (currently ZCode CLI with verified bridge).
     */
    async respondPermission(_request) {
        const caps = this.getCapabilities();
        if (!caps?.supportsApproval) {
            return {
                sent: false,
                rejected: 'capability_not_supported',
                reason: `${this.backendId} 后端不支持会话内交互式工具审批`,
            };
        }
        return {sent: false, rejected: 'not_implemented'};
    }

    dispose() {
        this._disposed = true;
    }
}
