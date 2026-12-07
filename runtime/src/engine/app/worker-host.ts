import { randomUUID } from 'node:crypto';
import { checkJsonLimits, checkWireJson, isSnapshotDataError, sanitizeDiagnosticText, SnapshotDataError, type AppID, type AppLaunchConfig, type CancellationSignal, type DesktopID, type Issue, type JsonObject, type PreviewResult } from '@aotui/core';
import type { ExecutionFact, InstanceInteraction, InvocationContext, ExecutionResolver, SnapshotHold } from '@aotui/core/host';
import { startExecutionBackend, type ExecutionConnection, type TransportEvent } from '../../transport/execution-transport.js';
import { executionStartupError } from '../../transport/initialization-error.js';
import { localCommandBackend } from '../../transport/local-command-backend.js';
import { nodeWorkerBackend } from '../../transport/node-worker-transport.js';
import { SemanticSnapshotReceiver } from '../../transport/snapshot/receiver.js';
import { captureExecutionIssue, captureExecutionUpdate, EXECUTION_MESSAGE_LIMITS, readExecutionReply, WORKER_MESSAGE_LIMITS } from '../../transport/worker-message-capture.js';
import { WORKER_DEFAULTS, type WorkerConfig } from '../../spi/config/index.js';
import type { UpdateSignal } from '../../spi/core/signals.js';
import type { AppCleanup, CloseFailure, CloseHandle, CloseReport, UnresolvedInvocation } from '../../spi/runtime/close.interface.js';
import type { AppExecutionBackend, AppExecutionCleanup, AppExecutionRequest, ExecutionReply } from '../../spi/runtime/execution-backend.js';
import { createCloseHandle, snapshotClose } from '../core/close-handle.js';
import type { WorkerCapacity } from './worker-capacity.js';

interface AppWorkerHostConfig {
    readonly appId: AppID;
    readonly desktopId: DesktopID;
    readonly instanceId: string;
    readonly installationId: string;
    readonly name: string;
    readonly appModulePath?: string;
    readonly command?: readonly string[];
    readonly backend?: AppExecutionBackend;
    readonly config?: AppLaunchConfig;
    readonly toolsEnabled?: boolean;
    readonly workerCapacity?: WorkerCapacity;
    readonly runtimeConfig?: { readonly worker: WorkerConfig };
    readonly emitUpdate?: (signal: UpdateSignal) => void;
    readonly onRelease?: () => Issue | undefined;
}

type Hosted = ReturnType<SemanticSnapshotReceiver['interaction']>;
type Sample = Readonly<{ status: 'sampled'; hold: SnapshotHold; execution: ExecutionResolver }>;
type ControlResult = { ok: true; sample?: Sample } | { ok: false; issue: Issue; error?: Error };
const maxOutstandingObserves = 4;
const maxStartupEvents = 16;
const maxCloseFailures = 16;
type ControlKind = 'initialize' | 'open' | 'observe' | 'stop' | 'close';
type PendingControl = {
    readonly kind: ControlKind;
    readonly observeSignal: CancellationSignal | undefined;
    readonly knownSourceEpoch?: number;
    readonly resolve: (result: ControlResult) => void;
    timer?: ReturnType<typeof setTimeout>;
    detach?: () => void;
    abandoned?: true;
    timedOut?: true;
};
type Business = Readonly<{
    id: string; turnId: string; invocationId: string; resolve: (fact: ExecutionFact) => void;
}>;
const unavailable = Object.freeze({ code: 'APP_STOPPED', message: 'The App execution is unavailable.' });
const abandonedObservation = Object.freeze({ code: 'TURN_NOT_ACTIVE', message: 'Use the current adopted Desktop turn.' });
const protocolInvalid = Object.freeze({ code: 'APP_PROTOCOL_INVALID', message: 'The App reply does not match its request.' });
const unknown = Object.freeze({ code: 'RESULT_UNKNOWN', message: 'The execution ended without a confirmed business result.' });
const sameIssue = (left: Issue, right: Issue) => left.code === right.code && left.message === right.message && left.path === right.path;

function failure(error: unknown, fallback: Issue): Issue {
    try {
        if (error !== null && typeof error === 'object') {
            const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
            const message = Object.getOwnPropertyDescriptor(error, 'message')?.value;
            const path = Object.getOwnPropertyDescriptor(error, 'path')?.value;
            return { code: typeof code === 'string' && code.length > 0 && code.length <= 128 ? sanitizeDiagnosticText(code) : fallback.code,
                message: typeof message === 'string' ? sanitizeDiagnosticText(message, 4096) : fallback.message,
                ...(typeof path === 'string' && path.length <= 2048 ? { path: sanitizeDiagnosticText(path) } : {}) };
        }
    } catch { /* A diagnostic cannot replace the original failure. */ }
    return fallback;
}

/** One running App owns one backend handle, one receiver and its actual in-flight work. */
export class AppWorkerHost {
    readonly interaction: InstanceInteraction;
    readonly appInstanceId: string;
    private readonly receiver: SemanticSnapshotReceiver;
    private readonly control: Hosted['control'];
    private readonly timeout: number;
    private readonly identity: Readonly<{ appId: AppID; desktopId: DesktopID; instanceId: string }>;

    private connection?: ExecutionConnection;
    private capacityRelease?: () => void;
    private issuedInitialize = false;
    private started = false;
    private running = false;
    private closing = false;
    private closedChannel = false;
    private exited = false;
    private released = false;
    private releaseTask?: Promise<void>;
    private interactionClosing = false;
    private interactionReleased = false;
    private receiverReleased = false;
    private terminateAttempt?: () => void;
    private readonly releaseWaiters = new Set<() => void>();

    private readonly pending = new Map<string, PendingControl>();
    private business?: Business;
    private inClose?: UnresolvedInvocation;
    private cleanup: AppExecutionCleanup | { status: 'pending' } = { status: 'not-required' };
    private readonly failures: CloseFailure[] = [];
    private runtimeIssue?: Issue;
    private handle?: CloseHandle;
    private settled?: CloseReport;

    constructor(private readonly options: AppWorkerHostConfig) {
        const { appId, desktopId, instanceId, toolsEnabled = true } = options;
        this.identity = { appId, desktopId, instanceId };
        this.appInstanceId = instanceId;
        this.timeout = (options.runtimeConfig?.worker ?? WORKER_DEFAULTS).timeoutMs;
        this.receiver = new SemanticSnapshotReceiver(appId, instanceId);
        const hosted = this.receiver.interaction(signal => this.sample(signal), toolsEnabled, (source, input, context) => {
            const request = this.operation('00000000-0000-0000-0000-000000000000', source, input, context);
            const { appId, instanceId } = this.identity;
            if (this.options.command && !this.options.backend) {
                const { kind, ...fields } = request;
                const maxLineBytes = (this.options.runtimeConfig?.worker ?? WORKER_DEFAULTS).commandMaxLineBytes;
                try {
                    checkWireJson({ type: kind, ...fields, appId, instanceId }, {
                        ...EXECUTION_MESSAGE_LIMITS,
                        maxCanonicalBytes: maxLineBytes,
                    });
                } catch (error) {
                    if (isSnapshotDataError(error)) {
                        const kindLimit = (error as { limit?: string }).limit;
                        const detail = kindLimit === 'nodes'
                            ? `Command dispatch packet exceeds ${EXECUTION_MESSAGE_LIMITS.maxNodes} JSON nodes limit (required >= ${EXECUTION_MESSAGE_LIMITS.maxNodes + 1} nodes). Pass smaller arguments or fewer Ref expansions.`
                            : kindLimit === 'depth'
                                ? `Command dispatch packet exceeds ${EXECUTION_MESSAGE_LIMITS.maxDepth} JSON depth limit (required >= ${EXECUTION_MESSAGE_LIMITS.maxDepth + 1} levels). Flatten arguments or Ref values.`
                                : `Command dispatch packet exceeds ${maxLineBytes} UTF-8 bytes limit (required >= ${maxLineBytes + 1} bytes). Pass smaller arguments, fewer Ref expansions, or raise worker.commandMaxLineBytes.`;
                        throw new SnapshotDataError('REF_ARGUMENT_BUDGET_EXCEEDED', error.path, detail);
                    }
                    throw error;
                }
            } else {
                try {
                    checkJsonLimits({ ...request, appId, instanceId }, WORKER_MESSAGE_LIMITS);
                } catch (error) {
                    if (isSnapshotDataError(error)) {
                        const kindLimit = (error as { limit?: string }).limit;
                        const detail = kindLimit === 'nodes'
                            ? `Worker dispatch packet exceeds ${WORKER_MESSAGE_LIMITS.maxNodes} JSON nodes limit (required >= ${WORKER_MESSAGE_LIMITS.maxNodes + 1} nodes). Pass smaller arguments or fewer Ref expansions.`
                            : kindLimit === 'depth'
                                ? `Worker dispatch packet exceeds ${WORKER_MESSAGE_LIMITS.maxDepth} JSON depth limit (required >= ${WORKER_MESSAGE_LIMITS.maxDepth + 1} levels). Flatten arguments or Ref values.`
                                : `Worker dispatch packet exceeds ${WORKER_MESSAGE_LIMITS.maxApproxBytes} approx B limit (required >= ${WORKER_MESSAGE_LIMITS.maxApproxBytes + 1} approx B). Pass smaller arguments or fewer Ref expansions.`;
                        throw new SnapshotDataError('REF_ARGUMENT_BUDGET_EXCEEDED', error.path, detail);
                    }
                    throw error;
                }
            }
        });
        this.interaction = hosted.interaction;
        this.control = hosted.control;
    }

    get appId(): AppID { return this.identity.appId; }
    get isClosing(): boolean { return this.closing; }
    get resourcesReleased(): boolean { return this.released; }
    get issue(): Issue | undefined { return this.runtimeIssue ?? (this.running ? this.receiver.issue : undefined); }
    inspectClose(): CloseReport { return this.report(this.settled || this.released ? 'settled' : 'closing'); }

    private notify(reason: UpdateSignal['reason']) {
        try { this.options.emitUpdate?.(Object.freeze({ ...this.identity, timestamp: Date.now(), reason })); }
        catch { this.record({ code: 'APP_UPDATE_FAILED', message: 'Could not notify the App owner of an update.' }); }
    }

    private notifyProjectionChange(previous: Issue | undefined) {
        const issue = this.receiver.issue;
        if (!this.closing && previous !== issue && (!previous || !issue || !sameIssue(previous, issue)))
            this.notify(issue ? 'projection_failed' : 'projection_recovered');
    }

    async start(): Promise<void> {
        if (this.started || this.closing) throw executionStartupError(unavailable, this.identity.appId, 'INIT');
        this.started = true;
        let phase: 'INIT' | 'OPEN' = 'INIT';
        try {
            const { backend, command, appModulePath, name, installationId, config, toolsEnabled = true } = this.options;
            this.capacityRelease = this.options.workerCapacity?.reserve();
            const duringStart: TransportEvent[] = [];
            const terminalDuringStart = new Set<string>();
            let ordinaryDuringStart = 0;
            let startupOverflow = false;
            this.connection = startExecutionBackend(backend ?? (command ? localCommandBackend((this.options.runtimeConfig?.worker ?? WORKER_DEFAULTS).commandMaxLineBytes) : nodeWorkerBackend), {
                ...this.identity, installationId, name, toolsEnabled, timeoutMs: this.timeout,
                ...(command ? { command } : {}), ...(appModulePath ? { modulePath: appModulePath } : {}),
                ...(config === undefined ? {} : { config }),
            }, event => {
                if (this.connection) { this.receive(event); return; }
                if (event.kind === 'channelEnded' || event.kind === 'exited') {
                    if (terminalDuringStart.has(event.kind)) return;
                    terminalDuringStart.add(event.kind);
                } else {
                    if (ordinaryDuringStart >= maxStartupEvents) { startupOverflow = true; return; }
                    ordinaryDuringStart++;
                }
                duringStart.push(event);
            });
            if (this.closing) this.connection.startup?.sealStartup();
            for (const event of duringStart) this.receive(event);
            if (startupOverflow) throw { code: 'APP_STARTUP_CAPACITY', message: 'The backend emitted too many events before returning its handle.' };
            if (this.closing) throw unavailable;
            const ready = await this.request('initialize');
            if (!ready.ok) throw ready.error ?? ready.issue;
            if (this.closing) throw unavailable;
            phase = 'OPEN';
            const opened = await this.request('open');
            if (!opened.ok) throw opened.error ?? opened.issue;
            if (this.closing) throw unavailable;
            this.running = true;
        } catch (error) {
            const reason = failure(error, { code: phase === 'INIT' ? 'E_INIT_FAILED' : 'E_OPEN_FAILED', message: 'The App could not open.' });
            this.runtimeIssue ??= reason;
            if (!this.closing) {
                this.record(reason);
                this.beginClose();
            }
            throw executionStartupError(error, this.identity.appId, phase);
        }
    }

    async preview(): Promise<PreviewResult> {
        if (!this.running) return { status: 'rejected', issue: unavailable };
        const result = await this.request('observe');
        return result.ok ? this.interaction.preview() : { status: 'rejected', issue: result.issue };
    }

    private async sample(signal: CancellationSignal): Promise<Sample | { status: 'rejected'; issue: Issue }> {
        if (!this.running) return { status: 'rejected', issue: unavailable };
        const result = await this.request('observe', signal);
        if (!result.ok) return { status: 'rejected', issue: result.issue };
        return result.sample ?? { status: 'rejected', issue: protocolInvalid };
    }

    private request(kind: ControlKind, observeSignal?: CancellationSignal): Promise<ControlResult> {
        if (!this.connection || this.closedChannel) return Promise.resolve({ ok: false, issue: unavailable });
        if (observeSignal?.aborted) return Promise.resolve({ ok: false, issue: abandonedObservation });
        if (kind === 'observe') {
            const outstanding = [...this.pending.values()].filter(request => request.kind === 'observe');
            if (outstanding.length >= maxOutstandingObserves) {
                const stalled = outstanding.some(request => request.timedOut);
                return Promise.resolve({ ok: false, issue: stalled ?
                    { code: 'APP_OBSERVE_STALLED', message: 'The App still owns timed-out observations. Close the App to recover its capacity.' } :
                    { code: 'SNAPSHOT_CAPACITY', message: 'The App has no receive capacity for an additional outstanding observation.' } });
            }
        }
        const id = randomUUID();
        const knownSourceEpoch = kind === 'observe' && this.connection.startup !== undefined && this.running && !this.closing
            ? this.receiver.knownHealthyEpoch()
            : undefined;
        return new Promise(resolve => {
            const pending: PendingControl = {
                kind, observeSignal, resolve,
                ...(knownSourceEpoch === undefined ? {} : { knownSourceEpoch }),
            };
            this.pending.set(id, pending);
            if (kind !== 'stop' && kind !== 'close') pending.timer = setTimeout(() => {
                const issue = { code: 'APP_REQUEST_TIMEOUT', message: 'No reply was received for ' + kind + '.' };
                if (kind === 'observe') {
                    pending.timedOut = true;
                    this.abandon(pending, issue);
                } else this.complete(id, { ok: false, issue });
            }, this.timeout);
            if (observeSignal) {
                const cancel = () => this.abandon(pending, abandonedObservation);
                pending.detach = () => observeSignal.removeEventListener('abort', cancel);
                observeSignal.addEventListener('abort', cancel, { once: true });
                if (observeSignal.aborted || this.pending.get(id) !== pending || this.closing) {
                    this.complete(id, { ok: false, issue: observeSignal.aborted ? abandonedObservation : unavailable });
                    return;
                }
            }
            try {
                if (kind === 'initialize') this.issuedInitialize = true;
                this.connection!.transport.send(kind === 'observe' && knownSourceEpoch !== undefined
                    ? { kind, id, knownSourceEpoch }
                    : { kind, id });
            } catch (error) {
                const issue = failure(error, { code: 'APP_REQUEST_SEND_FAILED', message: 'Could not send ' + kind + '.' });
                if (kind === 'observe' || kind === 'close') this.abandon(pending, issue);
                else this.complete(id, { ok: false, issue });
            }
        });
    }

    private abandon(request: PendingControl, issue: Issue) {
        request.abandoned = true;
        request.detach?.();
        request.detach = undefined;
        request.resolve({ ok: false, issue });
    }

    private complete(id: string, result: ControlResult) {
        const request = this.pending.get(id);
        if (!request) return;
        this.pending.delete(id);
        clearTimeout(request.timer);
        request.detach?.();
        request.resolve(result);
    }

    private readonly execution: ExecutionResolver = {
        resolve: () => ({ execute: (context, viewContext) => this.invoke(context, viewContext) }),
    };

    private operation(id: string, source: InvocationContext['source'], input?: JsonObject, context?: JsonObject): AppExecutionRequest {
        const receiver = { kind: 'invoke' as const, id, ...source.receiver,
            viewType: source.kind === 'tool' ? source.tool.viewType : source.viewType,
            ...(context === undefined ? {} : { context }) };
        return source.kind === 'tool' ? { ...receiver, operation: 'tool', tool: source.tool.name, input: input! }
            : { ...receiver, operation: 'closeView' };
    }

    private invoke({ source, effectiveArgs, turnId, invocationId }: InvocationContext, context?: JsonObject): Promise<ExecutionFact> {
        if (!this.running || this.closedChannel || !this.connection)
            return Promise.resolve({ status: 'rejected', issue: unavailable });
        if (this.options.toolsEnabled === false)
            return Promise.resolve({ status: 'rejected', issue: { code: 'TOOL_UNAVAILABLE', message: 'App operations are disabled.' } });
        if (this.business) throw new Error('The Core dispatched more than one operation for this App.');
        const id = randomUUID();
        const request = this.operation(id, source, effectiveArgs, context);
        return new Promise(resolve => {
            this.business = { id, turnId, invocationId, resolve };
            try { this.connection!.transport.send(request); }
            catch { this.control.reportUnknown(); }
        });
    }

    private receive(event: TransportEvent) {
        if (this.released || !event || typeof event !== 'object') return;
        switch (Object.getOwnPropertyDescriptor(event, 'kind')?.value) {
            case 'reply': {
                if (this.closedChannel) return;
                const reply = readExecutionReply(event);
                if (reply?.appId !== this.identity.appId || reply.instanceId !== this.identity.instanceId) return;
                if (reply.kind === 'reply') this.reply(reply);
                else this.failReply(reply.id);
                break;
            }
            case 'update': {
                if (this.closedChannel || this.closing) return;
                const update = captureExecutionUpdate(event);
                if (update?.appId !== this.identity.appId || update.instanceId !== this.identity.instanceId) return;
                if (update.reason === 'projection_failed') {
                    const previous = this.receiver.issue;
                    this.receiver.reportFailure(update.sourceEpoch, update.issue);
                    this.notifyProjectionChange(previous);
                } else this.notify(update.reason);
                break;
            }
            case 'waitFailed': {
                if (this.closedChannel) return;
                const own = (key: string) => {
                    const desc = Object.getOwnPropertyDescriptor(event, key);
                    return desc && 'value' in desc ? desc.value : undefined;
                };
                const id = own('id');
                if (typeof id !== 'string' || id.length === 0 || id.length > 256) return;
                const errorDesc = Object.getOwnPropertyDescriptor(event, 'error');
                if (!errorDesc) {
                    if (own('appId') === this.identity.appId && own('instanceId') === this.identity.instanceId) {
                        const issue = captureExecutionIssue(own('issue'));
                        this.failReply(id, issue, own('requestUncertain') === true);
                    }
                    return;
                }
                if (!('value' in errorDesc) || this.pending.get(id)?.kind !== 'initialize') return;
                const error = errorDesc.value instanceof Error ? errorDesc.value : undefined;
                this.complete(id, { ok: false, ...(error ? { error } : {}),
                    issue: failure(errorDesc.value, { code: 'APP_REQUEST_SEND_FAILED', message: 'Could not initialize the App.' }) });
                break;
            }
            case 'channelEnded':
                if (event.kind === 'channelEnded') this.endChannel(captureExecutionIssue(event.issue));
                break;
            case 'exited':
                if (event.kind !== 'exited' || this.exited) return;
                this.exited = true;
                this.endChannel();
                const reason = captureExecutionIssue(event.issue);
                if (reason) this.record(reason);
                this.returnResources();
                break;
        }
    }

    private failReply(id: string, issue: Issue = protocolInvalid, requestUncertain = false) {
        if (this.failBusinessProtocol(id, issue)) return;
        const pending = this.pending.get(id);
        if (pending?.kind === 'close' || pending?.kind === 'observe' && requestUncertain) this.abandon(pending, issue);
        else this.complete(id, { ok: false, issue });
    }

    private failBusinessProtocol(id: string, issue: Issue = protocolInvalid): boolean {
        if (this.business?.id !== id) return false;
        this.record(issue);
        this.control.reportUnknown();
        if (this.inClose?.turnId === this.business.turnId && this.inClose.invocationId === this.business.invocationId && this.inClose.status === 'pending')
            this.inClose = { ...this.inClose, status: 'unknown' };
        return true;
    }

    private reply(reply: ExecutionReply) {
        const { id, status } = reply;
        if (this.business?.id === id) {
            if (status === 'tool') this.finishBusiness(reply.terminal);
            else this.failBusinessProtocol(id);
            return;
        }
        const pending = this.pending.get(id);
        if (!pending) return;
        const { kind, observeSignal } = pending;
        // A late reply releases its pending slot without installing abandoned observations.
        if (kind === 'observe' && (pending.abandoned || observeSignal?.aborted)) {
            this.complete(id, { ok: false, issue: abandonedObservation });
            return;
        }
        const previous = kind === 'observe' ? this.receiver.issue : undefined;
        let result: ControlResult = { ok: false, issue: protocolInvalid };
        if (status === 'failed' && (!reply.cleanup || kind === 'close')) {
            if (kind === 'close') {
                this.cleanup = reply.cleanup ?? { status: 'unknown', issue: reply.issue };
                if (!reply.cleanup || !('issue' in reply.cleanup) || !sameIssue(reply.issue, reply.cleanup.issue))
                    this.record(reply.issue);
            } else if (kind === 'stop') this.record(reply.issue);
            result = { ok: false, issue: reply.issue };
        } else if (kind === 'observe' && status === 'projection_failed') {
            const reported = this.receiver.reportFailure(reply.sourceEpoch, reply.issue);
            result = { ok: false, issue: reported.status === 'rejected' ? reported.issue : reply.issue };
        } else if (kind === 'observe' && status === 'unchanged') {
            if (pending.knownSourceEpoch === undefined || reply.sourceEpoch !== pending.knownSourceEpoch) {
                result = { ok: false, issue: protocolInvalid };
            } else if (!this.running || this.closing || this.closedChannel || this.released || !this.connection) {
                result = { ok: false, issue: unavailable };
            } else {
                const reused = this.receiver.acquireUnchanged(reply.sourceEpoch, !!observeSignal);
                if (!reused.ok) {
                    result = { ok: false, issue: reused.issue };
                } else if (observeSignal) {
                    result = reused.hold
                        ? { ok: true, sample: { status: 'sampled', hold: reused.hold, execution: this.execution } }
                        : { ok: false, issue: protocolInvalid };
                } else {
                    result = { ok: true };
                }
            }
        } else if (kind === 'initialize' && status === 'ready') {
            result = { ok: true };
        } else if (status === 'done') {
            if (kind === 'close' && reply.cleanup && reply.frame === undefined && reply.viewTypes === undefined &&
                (reply.cleanup.status === 'completed' || reply.cleanup.status === 'not-required')) {
                this.cleanup = reply.cleanup;
                result = { ok: true };
            } else if (kind === 'stop' && reply.frame === undefined && reply.viewTypes === undefined && reply.cleanup === undefined) {
                result = { ok: true };
            } else if ((kind === 'open' || kind === 'observe') && reply.frame !== undefined && !reply.cleanup &&
                       ((kind === 'open') === (reply.viewTypes !== undefined))) {
                const accepted = this.receiver.accept(reply.frame, reply.viewTypes);
                if (accepted.status === 'rejected') {
                    result = { ok: false, issue: accepted.issue };
                } else if (observeSignal) {
                    const held = this.receiver.hold(accepted.snapshot.id);
                    result = held.status === 'acquired' ? { ok: true, sample: { status: 'sampled', hold: held.hold, execution: this.execution } }
                        : { ok: false, issue: held.issue };
                } else result = { ok: true };
            }
        }
        this.complete(id, result);
        if (kind === 'close' && this.cleanup.status !== 'pending') this.terminateAttempt?.();
        if (kind === 'observe') this.notifyProjectionChange(previous);
    }

    private finishBusiness(fact: ExecutionFact) {
        const business = this.business;
        if (!business) return;
        this.business = undefined;
        if (this.inClose?.turnId === business.turnId && this.inClose.invocationId === business.invocationId && this.inClose.status === 'pending')
            this.inClose = fact.status === 'unknown' ? { ...this.inClose, status: 'unknown' } : undefined;
        business.resolve(fact);
    }

    private endChannel(reason?: Issue) {
        if (this.closedChannel) return;
        this.closedChannel = true;
        const lost = reason ?? { code: 'EXECUTION_CHANNEL_ENDED', message: 'The execution result channel closed.' };
        if (reason || !this.closing || this.business) this.record(lost);
        for (const id of this.pending.keys()) this.complete(id, { ok: false, issue: lost });
        if (!this.closing) this.beginClose();
        if (this.business) {
            this.control.reportUnknown();
            if (this.inClose) this.inClose = { ...this.inClose, status: 'unknown' };
        }
        if (this.cleanup.status === 'pending') this.cleanup = { status: 'unknown', issue: lost };
        // The channel cannot give another result, but the business slot and
        // execution resources remain occupied until an actual exit.
        if (this.exited) this.finishBusiness({ status: 'unknown', issue: unknown });
        else this.terminateAttempt?.();
    }

    private record(issue: Issue) {
        this.runtimeIssue ??= issue;
        if (this.failures.length < maxCloseFailures && !this.failures.some(value => sameIssue(value, issue)))
            this.failures.push({ ...issue, ...this.identity });
    }

    beginClose(): CloseHandle {
        if (this.handle && (!this.settled || this.settled.resourcesReleased)) return this.handle;
        const first = !this.closing;
        if (first) {
            this.closing = true;
            this.running = false;
            this.control.blockDispatch(unavailable);
            this.receiver.stop();
            const active = this.control.readStats().activeInvocation;
            if (active && (active.status === 'pending' || active.status === 'unknown'))
                this.inClose = { ...active, status: active.status, desktopId: this.identity.desktopId };
            const startup = this.connection?.startup?.sealStartup();
            if (this.issuedInitialize && startup !== 'not-dispatched')
                this.cleanup = { status: 'pending' };
            for (const [id, pending] of this.pending) {
                if (pending.kind === 'observe') this.abandon(pending, unavailable);
                else this.complete(id, { ok: false, issue: unavailable });
            }
        }
        this.settled = undefined;
        const completion = Promise.resolve().then(() => this.closeAttempt(first));
        const handle = createCloseHandle(() => this.report('closing'), completion);
        this.handle = handle;
        if (first) this.notify('app_runtime_changed');
        return handle;
    }

    private report(state: CloseReport['state']): CloseReport {
        const cleanup: AppCleanup = { ...this.identity, ...this.cleanup };
        return snapshotClose({
            scope: 'app', ...this.identity, state, resourcesReleased: this.released,
            appCleanup: [cleanup], unresolvedInvocations: this.inClose ? [{ ...this.inClose }] : [],
            failures: [...this.failures],
        });
    }

    private closeAttempt(first: boolean): Promise<CloseReport> {
        return new Promise(resolve => {
            let completed = false, requestedTermination = false;
            const finish = () => {
                if (completed) return;
                completed = true;
                clearTimeout(timer);
                this.releaseWaiters.delete(finish);
                if (this.terminateAttempt === terminate) this.terminateAttempt = undefined;
                this.settled = this.report('settled');
                resolve(this.settled);
            };
            const terminate = () => {
                if (!this.connection || this.exited || requestedTermination) return;
                requestedTermination = true;
                const failed = (error: unknown) => {
                    const problem = failure(error, { code: 'EXECUTION_TERMINATION_FAILED', message: 'The backend refused termination.' });
                    this.record({ ...problem, code: 'EXECUTION_TERMINATION_FAILED' });
                    finish();
                };
                try { void Promise.resolve(this.connection.terminate()).catch(failed); }
                catch (error) { failed(error); }
            };
            const timer = setTimeout(() => {
                if (!this.released) {
                    const issue = { code: 'APP_CLOSE_DEADLINE_EXCEEDED', message: 'The App did not release its resources within the close grace.' };
                    this.record(issue);
                    terminate();
                }
                finish();
            }, this.timeout);
            this.releaseWaiters.add(finish);
            this.terminateAttempt = terminate;
            if (this.released) { finish(); return; }
            if (!this.connection || this.exited) { this.returnResources(); return; }
            if (!first || this.closedChannel || this.connection.startup?.cleanupRequired === false || !this.issuedInitialize) {
                terminate();
                return;
            }
            void (async () => {
                const stopped = await this.request('stop');
                if (!stopped.ok) this.record(stopped.issue);
                if (completed || this.closedChannel) return;
                const closed = await this.request('close');
                if (!closed.ok && this.cleanup.status === 'pending') {
                    this.record(closed.issue);
                }
                if (!completed && this.cleanup.status !== 'pending') terminate();
            })().catch(error => this.record(failure(error, protocolInvalid)));
        });
    }

    private returnResources() {
        if (this.released || this.releaseTask || this.connection && !this.exited) return;
        this.releaseTask = Promise.resolve().then(async () => {
            if (this.business) this.finishBusiness({ status: 'unknown', issue: unknown });
            if (this.cleanup.status === 'pending') {
                this.cleanup = { status: 'unknown', issue: { code: 'APP_CLEANUP_UNCONFIRMED', message: 'The App exited before reporting cleanup.' } };
            }
            this.capacityRelease?.();
            this.capacityRelease = undefined;
            if (!this.interactionClosing) {
                this.interaction.close();
                this.interactionClosing = true;
            }
            if (!this.interactionReleased) {
                await this.interaction.whenClosed();
                const issue = this.control.readStats().issue;
                if (issue) this.record(issue);
                this.interactionReleased = true;
            }
            if (!this.receiverReleased) {
                this.receiver.dispose();
                this.receiverReleased = true;
            }
            const issue = this.options.onRelease?.();
            if (issue) this.record(issue);
            this.released = true;
        }).catch(error => this.record(failure(error, {
            code: 'APP_OWNER_RELEASE_FAILED', message: 'Could not finish releasing the App owner.',
        }))).finally(() => {
            this.releaseTask = undefined;
            for (const wake of this.releaseWaiters) wake();
        });
    }
}
