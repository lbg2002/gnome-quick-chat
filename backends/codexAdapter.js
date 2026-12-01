// Codex CLI Backend Adapter (Stage E).
// Supports per-turn `codex exec --json` execution with stdin prompt streaming and
// native CLI read-only / full sandbox modes. Does NOT claim interactive tool approval.

import Gio from 'gi://Gio';
import {BaseBackendAdapter} from './baseAdapter.js';
import {
    buildCodexArgs,
    normalizeEffectiveAgentMode,
    preparePromptWithinBudget,
} from '../protocol.js';
import {loadLocalBackendCatalogAsync} from '../core/backendDetect.js';
import {removeFileQuietly} from '../core/paths.js';
import {validateCliPromptLength} from '../runtime/cliProcessRunner.js';
import {
    spawnManagedCliTurn,
    terminateTurnProcess,
} from '../runtime/processManager.js';

export class CodexAdapter extends BaseBackendAdapter {
    constructor({
        turns,
        store,
        getSessionContextConfig,
        emitEvent,
    } = {}) {
        super('codex', {emitEvent, removeTempFile: removeFileQuietly});
        this._turns = turns;
        this._store = store;
        this._getSessionContextConfig = getSessionContextConfig || (() => ({}));
    }

    async getModels({forceRefresh = false} = {}) {
        const cat = await loadLocalBackendCatalogAsync('codex', {
            forceRefresh: Boolean(forceRefresh),
        });
        return {
            backend: 'codex',
            catalog: cat,
            models: [],
        };
    }

    async sendMessage({
        promptText,
        turnMeta = {},
        workspace = '',
        sessionId = '',
        specialDirs = {},
        timeouts = null,
        memoryContext = '',
        disableResume = false,
    }) {
        const budgetCheck = preparePromptWithinBudget(promptText, {allowTruncate: false});
        if (!budgetCheck.ok) {
            throw new Error(budgetCheck.warning || '当前提问超出单次输入上限');
        }

        const cancellable = new Gio.Cancellable();
        const turn = this._turns.beginTurn({
            replyMarker: turnMeta.replyMarker,
            allowedMemoryReferences: turnMeta.allowedMemoryReferences,
            turnId: turnMeta.turnId,
            messageId: turnMeta.messageId,
            replyTo: turnMeta.userMessageId || '',
            modelId: this._runtime?.resolvedModel || '',
            sessionId,
            clientGeneration: turnMeta.clientGeneration ?? 0,
            lifecycleGeneration: turnMeta.lifecycleGeneration ?? 0,
            backend: 'codex',
            promptText: budgetCheck.promptText,
            cancellable,
            deferTempCleanupUntilProcessExit: true,
        });

        const cliCaps = this._runtime?.cliCapabilities || null;
        const modeInfo = normalizeEffectiveAgentMode('codex', this._config?.mode || 'readonly', cliCaps);
        const effectiveMode = modeInfo.effectiveMode;

        const {remoteId, prompt: effectiveCliPrompt} = this.prepareCliContext(budgetCheck.promptText, {
            memoryContext, allowResume: !disableResume,
            workspace, specialDirs, mode: effectiveMode,
            assistantInstructions: this.composeAssistantInstructions(this._config, turnMeta),
        });

        const useCodexStdin = Boolean(cliCaps?.supportsStdinPrompt !== false);
        let rawArgv = [];

        try {
            validateCliPromptLength(effectiveCliPrompt, {viaArgv: !useCodexStdin});
            const spawnConfig = {
                ...this._config,
                mode: effectiveMode,
                executable: this._runtime.executable,
                cliCapabilities: cliCaps,
            };
            rawArgv = buildCodexArgs(spawnConfig, workspace, effectiveCliPrompt, remoteId, {
                cliCaps,
                stdinPrompt: useCodexStdin,
            });
        } catch (prepErr) {
            this._store?.clearRemoteSessionId('prep_failed');
            if (this._turns.isCurrent(turn)) {
                this._turns.finalizeTurn(turn, {
                    status: turn.aborted ? 'cancelled' : 'failed',
                    errorText: turn.aborted ? '' : prepErr.message,
                });
            }
            if (turn.aborted) {
                return {disposition: 'cancelled', turnId: turn.id};
            }
            throw prepErr;
        }

        this.persistUserTurnRecord(turnMeta, turn, budgetCheck.promptText);

        return spawnManagedCliTurn({
            backend: 'codex',
            runtime: this._runtime,
            config: this._config,
            workspace,
            sessionId,
            specialDirs,
            turns: this._turns,
            turn,
            store: this._store,
            getSessionContextConfig: this._getSessionContextConfig,
            isDisposedFn: () => this._disposed,
            rawArgv,
            stdinPromptText: useCodexStdin ? effectiveCliPrompt : '',
            keepStdinOpenForApproval: false,
            requireBridgeHandshake: false,
            remoteId,
            modeNotice: modeInfo.notice || '',
            effectiveMode,
            timeouts,
        });
    }

    async cancel(turnId = '') {
        return this.cancelActiveCliTurn(turnId, terminateTurnProcess);
    }
}
