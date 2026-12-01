// DeepSeek Harness (dsh) official headless JSONL adapter.
// The SDK profile supplies native callbacks on supported releases.
import Gio from 'gi://Gio';
import {BaseBackendAdapter} from './baseAdapter.js';
import {
    buildDshArgs,
    normalizeEffectiveAgentMode,
    preparePromptWithinBudget,
} from '../protocol.js';
import GLib from 'gi://GLib';
import {getPrivateRuntimeDir, isDshWriteWorkspace, removeFileQuietly, writePrivateFileAsync} from '../core/paths.js';
import {loadLocalBackendCatalogAsync, readDshWebProfilePatchAsync} from '../core/backendDetect.js';
import {
    buildDshProfileOverlay,
    cleanDshModelId,
    extractDshPiAiProviders,
    normalizeDshProviderId,
} from '../core/dshModelCatalog.js';
import {DshSdkTurn} from '../runtime/dshSdk.js';
import {validateCliPromptLength} from '../runtime/cliProcessRunner.js';
import {spawnManagedCliTurn, terminateTurnProcess} from '../runtime/processManager.js';

export class DshAdapter extends BaseBackendAdapter {
    constructor({turns, store, getSessionContextConfig, emitEvent} = {}) {
        super('dsh', {emitEvent, removeTempFile: removeFileQuietly});
        this._turns = turns;
        this._store = store;
        this._getSessionContextConfig = getSessionContextConfig || (() => ({}));
    }

    async getModels({forceRefresh = false, cancellable = null} = {}) {
        const catalog = await loadLocalBackendCatalogAsync('dsh', {
            dshPath: this._runtime?.executable || this._config?.dshPath || '',
            forceRefresh, cancellable,
        });
        return {
            backend: 'dsh',
            catalog,
            models: catalog.providers.flatMap(p => p.models),
        };
    }

    async sendMessage({promptText, turnMeta = {}, workspace = '', sessionId = '',
        specialDirs = {}, timeouts = null, memoryContext = '', disableResume = false}) {
        const budgetCheck = preparePromptWithinBudget(promptText, {allowTruncate: false});
        if (!budgetCheck.ok) throw new Error(budgetCheck.warning || '当前提问超过输入上限');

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
            backend: 'dsh',
            promptText: budgetCheck.promptText,
            cancellable: new Gio.Cancellable(),
            deferTempCleanupUntilProcessExit: true,
        });

        const sdk = this._runtime?.cliCapabilities?.dshSdk === true;
        const modeInfo = normalizeEffectiveAgentMode(
            'dsh', this._config?.mode || 'readonly', {dshSdk: sdk},
            {workspaceWrite: sdk && this._config?.mode === 'smart' && isDshWriteWorkspace(this._config.workspace, workspace)}
        );
        const {effectiveMode, native} = modeInfo;
        const {remoteId, prompt: cliPrompt} = this.prepareCliContext(budgetCheck.promptText, {
            memoryContext, allowResume: !disableResume,
            workspace, specialDirs, mode: effectiveMode,
        });

        let rawArgv;
        try {
            validateCliPromptLength(cliPrompt, {viaArgv: false});
            const persona = this.composeAssistantInstructions(this._config, turnMeta);
            const configuredModel = String(this._config?.model || '').trim();
            const configuredProvider = normalizeDshProviderId(this._config?.provider);
            const catalog = sdk && !configuredModel
                ? (await this.getModels({cancellable: turn.cancellable})).catalog : null;
            const provider = configuredProvider || catalog?.defaultProviderId || '';
            const model = configuredModel || (provider === catalog?.defaultProviderId
                ? catalog?.defaultModelId : catalog?.providers.find(item => item.id === provider)?.models[0]) || '';
            if (sdk && !model) throw new Error('请选择该 DSH Provider 可用的模型');

            // DSH Web providers are profile-scoped. Bridge only the
            // selected route for this turn, without altering ~/.dsh.
            let piAiPatch = '';
            if (model && provider && provider !== 'deepseek-official') {
                const webPatch = await readDshWebProfilePatchAsync(turn.cancellable);
                if (extractDshPiAiProviders(webPatch).some(p => p.id === provider)) {
                    piAiPatch = webPatch;
                }
            }
            const profileOverlay = buildDshProfileOverlay({
                provider: model ? (provider || 'deepseek-official') : '',
                model, persona, piAiPatch,
                mountCredentials: true,
                sdkPermissions: sdk ? native : null,
            });
            let overlayPath = '';
            if (profileOverlay) {
                overlayPath = GLib.build_filenamev([
                    getPrivateRuntimeDir(),
                    `dsh-overlay-${GLib.uuid_string_random()}.yml`,
                ]);
                await writePrivateFileAsync(overlayPath, new TextEncoder().encode(profileOverlay), turn.cancellable);
                turn.tempFiles.push(overlayPath);
            }
            if (!this._turns.isCurrent(turn)) {
                turn.tempFiles.splice(0).forEach(removeFileQuietly);
                return {disposition: 'cancelled', turnId: turn.id};
            }
            if (sdk) {
                turn.dshSdk = new DshSdkTurn({
                    sessionId: remoteId || GLib.uuid_string_random(), workspace,
                    resume: Boolean(remoteId),
                    provider: provider || 'deepseek-official',
                    model,
                    prompt: cliPrompt, permissions: native,
                });
                rawArgv = [this._runtime.executable, '--profile', 'sdk', '--patch', overlayPath];
            } else {
                rawArgv = buildDshArgs({
                    ...this._config,
                    executable: this._runtime.executable,
                    mode: effectiveMode,
                }, remoteId, {overlayPath});
            }
            if (model && cleanDshModelId(model)) {
                turn.selectedModelId = turn.modelId = model;
            }
        } catch (err) {
            turn.tempFiles.splice(0).forEach(removeFileQuietly);
            if (this._turns.isCurrent(turn)) {
                this._store?.clearRemoteSessionId('prep_failed');
                this._turns.finalizeTurn(turn, {
                    status: turn.aborted ? 'cancelled' : 'failed',
                    errorText: turn.aborted ? '' : err.message,
                });
            }
            if (turn.aborted) return {disposition: 'cancelled', turnId: turn.id};
            throw err;
        }

        this.persistUserTurnRecord(turnMeta, turn, budgetCheck.promptText);

        return spawnManagedCliTurn({
            backend: 'dsh',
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
            stdinPromptText: cliPrompt,
            conversationTransport: turn.dshSdk,
            turnExtraEnv: sdk ? {DSH_PERMISSION_MODE: native.sandbox} : {},
            keepStdinOpenForApproval: false,
            requireBridgeHandshake: false,
            remoteId,
            modeNotice: modeInfo.notice || '',
            effectiveMode,
            timeouts,
        });
    }

    respondPermission(request = {}) {
        const turn = this._turns.activeTurn;
        const cleanTurnId = String(request.turnId || '').trim();
        const cleanReqId = String(request.requestId || '').trim();
        if (!turn?.dshSdk || !this._turns.isCurrent(turn)) {
            return Promise.resolve({sent: false, rejected: 'no_active_turn_or_request_id'});
        }
        if (cleanTurnId !== turn.id) {
            return Promise.resolve({sent: false, rejected: 'turn_id_mismatch'});
        }
        const entry = this._turns.getApprovalEntry(turn, cleanReqId);
        if (!turn.pendingApprovals.has(cleanReqId) || !entry) {
            return Promise.resolve({sent: false, rejected: 'unknown_or_already_resolved_request'});
        }
        if (request.alwaysAllow) {
            return Promise.resolve({sent: false, rejected: 'session_rule_not_allowed'});
        }
        const {decision, ackTimeoutMs} = request;
        if (entry.state === 'sending_approval' || entry.state === 'awaiting_ack') {
            if (entry.requestedDecision === decision && entry.inFlightPromise) return entry.inFlightPromise;
            return Promise.resolve({sent: false, rejected: 'approval_already_in_flight'});
        }

        entry.state = 'sending_approval';
        entry.requestedDecision = decision;
        entry.inFlightPromise = Promise.resolve().then(async () => {
            let response;
            try {
                if (this._turns.isCurrent(turn) && entry.state === 'sending_approval') {
                    response = await turn.dshSdk.respond({...request, requestId: cleanReqId, turnId: cleanTurnId});
                }
            } finally {
                if (response?.alreadyDelivered) {
                    entry.state = 'ack_timeout';
                    entry.inFlightPromise = null;
                } else if (!response?.sent && entry.state === 'sending_approval') {
                    entry.state = 'pending_approval';
                    entry.inFlightPromise = null;
                }
            }
            if (!response?.sent) {
                if (response?.alreadyDelivered) {
                    return {
                        sent: false,
                        alreadyDelivered: true,
                        rejected: response.rejected || 'already_sent_awaiting_backend',
                    };
                }
                return {sent: false};
            }
            if (response.event) {
                if (this._turns.isCurrent(turn)) turn.applyInteractionResolution?.(response.event);
                return {sent: true, phase: 'delivered'};
            }

            const marked = this._turns.markApprovalWriteCompleted(turn, cleanReqId);
            if (!marked.ok || marked.alreadySettled) {
                return {sent: true, phase: 'delivered'};
            }
            const delay = Number.isFinite(ackTimeoutMs) && ackTimeoutMs > 0
                ? ackTimeoutMs : Number(this._config?.approvalAckTimeoutMs || 8000);
            let timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                timerId = 0;
                entry.clearAckTimer = null;
                if (entry.state === 'awaiting_ack') {
                    this._turns.markApprovalAckTimedOut(turn, cleanReqId, 'dsh_ack_timeout');
                }
                return GLib.SOURCE_REMOVE;
            });
            entry.clearAckTimer = () => {
                if (timerId) {
                    GLib.source_remove(timerId);
                    timerId = 0;
                }
            };
            return {sent: true, phase: 'awaiting_ack'};
        });
        return entry.inFlightPromise;
    }

    async cancel(turnId = '') {
        return this.cancelActiveCliTurn(turnId, terminateTurnProcess);
    }
}
