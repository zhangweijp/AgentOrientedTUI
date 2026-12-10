import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { checkJsonLimits, checkWireJson, isSnapshotDataError, sanitizeDiagnosticText, SnapshotDataError, type AppCapability, type VersionedStaticSnapshot, type AppID, type AppLaunchConfig, type CancellationSignal, type DesktopID, type ExecutionOperationRef, type Issue, type JsonObject, type PreviewResult, type SnapshotEvidence } from '@aotui/core';
import type { ExecutionFact, InstanceInteraction, InvocationContext, ExecutionResolver, SnapshotHold } from '@aotui/core/host';
import { startExecutionBackend, type ExecutionConnection, type TransportEvent } from '../../transport/execution-transport.js';
import { executionStartupError } from '../../transport/initialization-error.js';
import { localCommandBackend } from '../../transport/local-command-backend.js';
import { nodeWorkerBackend } from '../../transport/node-worker-transport.js';
import { SemanticSnapshotReceiver } from '../../transport/snapshot/receiver.js';
import { captureExecutionIssue, captureExecutionUpdate, EXECUTION_MESSAGE_LIMITS, readExecutionReply, WORKER_MESSAGE_LIMITS } from '../../transport/worker-message-capture.js';
import { WORKER_DEFAULTS, type WorkerConfig } from '../../spi/config/index.js';
import type { UpdateSignal } from '../../spi/core/signals.js';
import type { AppExecutionIdentity, LifecycleFact, LifecyclePhaseEvidence } from '../../spi/runtime/managed-execution.js';
import { lifecycleOrigin, managedUnavailable, workerTarget, type ExecutionJournal, type ManagedCall } from '../managed-execution.js';
import type { AppCleanup, CloseOptions, CloseFailure, CloseHandle, CloseReport, UnresolvedInvocation } from '../../spi/runtime/close.interface.js';
import type { AppExecutionBackend, AppExecutionCleanup, AppExecutionRequest, ExecutionReply } from '../../spi/runtime/execution-backend.js';
import { createCloseHandle, snapshotClose, ReleaseSignal } from '../core/close-handle.js';
import type { WorkerCapacity } from './worker-capacity.js';

interface AppWorkerHostConfig {
    readonly registrationId?: string;
    readonly requires?: readonly AppCapability[];
    readonly staticBaseline?: { read(): VersionedStaticSnapshot | undefined; accept(value: VersionedStaticSnapshot): void };
    readonly journal?: ExecutionJournal;
    readonly startupOperation?: ExecutionOperationRef;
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
type Sample = Readonly<{ status: 'sampled'; sourceEpoch: number; hold: SnapshotHold; execution: ExecutionResolver }>;
type ControlResult = { ok: true; sample?: Sample; preview?: PreviewResult } | { ok: false; issue: Issue; error?: Error };
const maxOutstandingObserves = 4;
const maxStartupEvents = 16;
const maxCloseFailures = 16;
type ControlKind = 'initialize' | 'open' | 'observe' | 'stop' | 'close';
type PendingControl = {
    readonly kind: ControlKind;
    readonly preview: boolean;
    readonly observeSignal: CancellationSignal | undefined;
    readonly knownSourceEpoch?: number;
    readonly resolve: (result: ControlResult) => void;
    timer?: ReturnType<typeof setTimeout>;
    detach?: () => void;
    abandoned?: true;
    timedOut?: true;
};
type Business = Readonly<{
    id: string; turnId: string; invocationId: string; managed?: ManagedCall; closeView?: true; resolve: (fact: ExecutionFact) => void;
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

    private readonly physicalRelease = new ReleaseSignal();
    private readonly target?: AppExecutionIdentity;
    private readonly phases = new Map<string, { phase: LifecyclePhaseEvidence; attempted: boolean; unknown?: true }>();
    private terminateOnly = false;
    private closingOperation?: ExecutionOperationRef;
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
    private readonly settledBusiness = new Map<string, { owner: ManagedCall; closeView: boolean }>();
    // Preserve the UUID-sized protocol id and recognize old ids without storing an unbounded receipt index.
    private readonly correlationKey = randomBytes(32);
    private nextBusiness = 0;
    private retiredBusiness = 0;
    private inClose?: UnresolvedInvocation;
    private cleanup: AppExecutionCleanup | { status: 'pending' } = { status: 'not-required' };
    private readonly failures: CloseFailure[] = [];
    private runtimeIssue?: Issue;
    private handle?: CloseHandle;
    private settled?: CloseReport;

    constructor(private readonly options: AppWorkerHostConfig) {
        const { appId, desktopId, instanceId, toolsEnabled = true } = options;
        this.identity = { appId, desktopId, instanceId };
        if (options.registrationId) this.target = Object.freeze({ ...this.identity, installationId: options.installationId, registrationId: options.registrationId });
        this.appInstanceId = instanceId;
        this.timeout = (options.runtimeConfig?.worker ?? WORKER_DEFAULTS).timeoutMs;
        this.receiver = new SemanticSnapshotReceiver(appId, instanceId, options.staticBaseline);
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
        }, options.journal && {
            onDelivery: (operation, result) => { options.journal!.find(operation)?.firstDelivery(result); },
            onRejectedInput: (operation, source, raw, slots, context, locator, issue) => {
                if (!this.target) return;
                const call = { operation, desktopId: this.identity.desktopId, turnId: locator.turnId, invocationId: locator.invocationId };
                const owner = options.journal!.find(operation) ?? options.journal!.begin(call);
                if (!owner || owner.attempted || owner.call.turnId !== call.turnId || owner.call.invocationId !== call.invocationId ||
                    owner.call.desktopId !== call.desktopId) return;
                owner.locator = Object.freeze({ ...locator, desktopId: call.desktopId });
                owner.captureRaw(workerTarget(this.target, source, context), raw, slots);
                owner.rejected(issue);
            },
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

    private phase(kind: LifecyclePhaseEvidence['phase'], backendRequestId?: string): LifecyclePhaseEvidence {
        const origin = (kind === 'stop' || kind === 'close') ? this.closingOperation : this.options.startupOperation;
        const operation = origin && this.options.journal?.find(origin)?.operation;
        return Object.freeze({ target: this.target!, phase: kind, ...(operation ? { operation } : {}),
            ...(backendRequestId ? { backendRequestId } : {}) });
    }

    private phaseFact(phase: LifecyclePhaseEvidence, status: LifecycleFact['status'], issue?: Issue) {
        return this.options.journal!.record(Object.freeze({ eventId: randomUUID(), phase, status, ...(issue ? { issue } : {}) })).commit;
    }

    private beforeControl = (kind: Exclude<ControlKind, 'observe'>, id: string) => {
        const entry = this.phases.get(id);
        const cleanup = kind === 'stop' || kind === 'close';
        const valid = () => this.pending.has(id) && !this.closedChannel && !this.terminateOnly && (cleanup ? this.closing : !this.closing);
        const issue = !entry || !valid() ? unavailable : this.options.journal!.arm(entry.phase) ?? (valid() ? undefined : unavailable);
        if (issue) {
            if (cleanup || this.options.journal!.blocked) this.terminateOnly = true;
            if (entry) this.finishPhase(id, 'not-dispatched', issue);
            throw Object.assign(new Error(issue.message), issue);
        }
        entry!.attempted = true;
    };

    private finishPhase(id: string, status: LifecycleFact['status'], issue?: Issue) {
        const entry = this.phases.get(id);
        if (!entry) return;
        if (!entry.attempted) status = 'not-dispatched';
        if (status === 'unknown' && entry.unknown) return;
        if (status === 'unknown') entry.unknown = true;
        else this.phases.delete(id);
        if (this.phaseFact(entry.phase, status, issue).status === 'unconfirmed') this.terminateOnly = true;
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
            const startPhase = this.options.journal && this.phase('backend_start');
            if (startPhase) {
                const issue = !this.target || backend ? managedUnavailable : this.options.journal!.arm(startPhase) ?? (this.closing ? unavailable : undefined);
                if (issue) {
                    this.phaseFact(startPhase, 'not-dispatched', issue);
                    throw issue;
                }
            }
            try {
                this.connection = startExecutionBackend(backend ?? (command ? localCommandBackend((this.options.runtimeConfig?.worker ?? WORKER_DEFAULTS).commandMaxLineBytes) : nodeWorkerBackend), {
                    ...this.identity, installationId, name, toolsEnabled, timeoutMs: this.timeout,
                    ...(this.options.requires ? { requires: this.options.requires } : {}),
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
            } catch (error) {
                if (startPhase) this.phaseFact(startPhase, 'failed', failure(error, unavailable));
                throw error;
            }
            if (startPhase) {
                this.connection.startup!.setControlGate(this.beforeControl);
                if (this.phaseFact(startPhase, 'completed').status === 'unconfirmed') this.terminateOnly = true;
            }
            if (this.closing) this.connection.startup?.sealStartup();
            for (const event of duringStart) this.receive(event);
            if (startupOverflow) throw { code: 'APP_STARTUP_CAPACITY', message: 'The backend emitted too many events before returning its handle.' };
            if (this.closing || this.terminateOnly) throw unavailable;
            const ready = await this.request('initialize');
            if (!ready.ok) throw ready.error ?? ready.issue;
            if (this.closing || this.terminateOnly) throw unavailable;
            phase = 'OPEN';
            const opened = await this.request('open');
            if (!opened.ok) throw opened.error ?? opened.issue;
            if (this.closing || this.terminateOnly) throw unavailable;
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

    isSampleCurrent(sample: SnapshotEvidence): boolean {
        return this.running && !this.closing && !this.closedChannel && !this.runtimeIssue && this.receiver.isSampleCurrent(sample);
    }

    async preview(options?: Readonly<{ signal?: CancellationSignal }>): Promise<PreviewResult> {
        if (!this.running) return { status: 'rejected', issue: unavailable };
        const result = await this.request('observe', options?.signal, true);
        if (options?.signal?.aborted) return { status: 'rejected', issue: abandonedObservation };
        return result.ok && result.preview ? result.preview : { status: 'rejected', issue: result.ok ? protocolInvalid : result.issue };
    }

    private async sample(signal: CancellationSignal): Promise<Sample | { status: 'rejected'; issue: Issue }> {
        if (!this.running) return { status: 'rejected', issue: unavailable };
        const result = await this.request('observe', signal);
        if (!result.ok) return { status: 'rejected', issue: result.issue };
        return result.sample ?? { status: 'rejected', issue: protocolInvalid };
    }

    private request(kind: ControlKind, observeSignal?: CancellationSignal, preview = false): Promise<ControlResult> {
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
                kind, observeSignal, resolve, preview,
                ...(knownSourceEpoch === undefined ? {} : { knownSourceEpoch }),
            };
            this.pending.set(id, pending);
            if (this.options.journal && kind !== 'observe') this.phases.set(id, { phase: this.phase(kind, id), attempted: false });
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

    private complete(id: string, result: ControlResult, phaseStatus?: LifecycleFact['status']) {
        const request = this.pending.get(id);
        if (!request) return;
        this.pending.delete(id);
        this.finishPhase(id, phaseStatus ?? (result.ok ? 'completed' : 'unknown'), result.ok ? undefined : result.issue);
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

    private businessId(serial: number): string {
        const counter = serial.toString(16).padStart(12, '0');
        const mac = createHmac('sha256', this.correlationKey).update(counter).digest('hex');
        return mac.slice(0, 8) + '-' + mac.slice(8, 12) + '-' + mac.slice(12, 16) + '-' + mac.slice(16, 20) + '-' + counter;
    }

    private invoke(invocation: InvocationContext, context?: JsonObject): Promise<ExecutionFact> {
        const { source, effectiveArgs, turnId, invocationId, operation } = invocation;
        const { journal } = this.options;
        const call = operation && { operation, desktopId: this.identity.desktopId, turnId, invocationId };
        const managed = call && (journal?.find(call.operation) ?? journal?.begin(call));
        const reject = (issue: Issue): Promise<ExecutionFact> => {
            managed?.rejected(issue, true);
            return Promise.resolve({ status: 'rejected', issue });
        };
        if (managed && (managed.call.desktopId !== this.identity.desktopId || managed.call.turnId !== turnId || managed.call.invocationId !== invocationId || managed.attempted))
            return Promise.resolve({ status: 'rejected', issue: managedUnavailable });
        if (managed) managed.locator = Object.freeze({ ...this.identity, turnId, invocationId });
        if ((journal || operation) && (!managed || !this.target || !call)) return reject(managedUnavailable);
        if (!this.running || this.closedChannel || !this.connection)
            return reject(unavailable);
        if (this.options.toolsEnabled === false)
            return reject({ code: 'TOOL_UNAVAILABLE', message: 'App operations are disabled.' });
        if (this.business) return reject({ code: 'APP_BUSY', message: 'The original App execution slot is still occupied.' });
        const id = managed ? this.businessId(++this.nextBusiness) : randomUUID();
        const request = this.operation(id, source, effectiveArgs, context);
        const connection = this.connection;
        if (managed && call) {
            try {
                const valid = () => this.running && !this.closing && !this.closedChannel && !this.business &&
                    this.connection === connection && !invocation.signal.aborted && invocation.isDispatchCurrent?.() === true;
                if (!valid()) return reject(unavailable);
                const issue = managed.arm({ ...call, entry: 'worker', target: this.target!, source, effectiveArgs, backendRequestId: id,
                    ...(context === undefined ? {} : { originalViewContext: context }),
                    ...(managed.nativeCloseViewInput ? { nativeCloseViewInput: managed.nativeCloseViewInput } : {}) });
                if (issue || !valid()) return reject(issue ?? unavailable);
            } catch { return reject(managedUnavailable); }
        }
        return new Promise(resolve => {
            this.business = { id, turnId, invocationId, managed, ...(source.kind === 'closeView' ? { closeView: true } : {}), resolve };
            if (managed) managed.attempted = true;
            try { connection.transport.send(request); }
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
            if (status === 'tool') this.finishBusiness(reply.terminal, true);
            else this.failBusinessProtocol(id);
            return;
        }
        if (status === 'tool') {
            const settled = this.settledBusiness.get(id);
            if (settled) settled.owner.observedTerminal(reply.terminal, settled.closeView, this.target!, id);
            else if (this.retiredBusiness && this.target && id.length === 36 && /^[0-9a-f]{12}$/.test(id.slice(24))) {
                const serial = parseInt(id.slice(24), 16);
                if (serial > 0 && serial <= this.retiredBusiness && id === this.businessId(serial))
                    this.options.journal!.retainLate(this.target, id, reply.terminal);
            }
            return;
        }
        const pending = this.pending.get(id);
        if (!pending) {
            const phase = this.phases.get(id)?.phase.phase;
            if (phase) {
                if (status === 'failed') this.finishPhase(id, 'failed', reply.issue);
                else if (phase === 'initialize' ? status === 'ready' : status === 'done') this.finishPhase(id, 'completed');
            }
            return;
        }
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
                const reused = this.receiver.acquireUnchanged(reply.sourceEpoch, !pending.preview && !!observeSignal);
                if (!reused.ok) {
                    result = { ok: false, issue: reused.issue };
                } else if (pending.preview) {
                    result = { ok: true, preview: this.receiver.previewAt(reply.sourceEpoch) };
                } else if (observeSignal) {
                    result = reused.hold
                        ? { ok: true, sample: { status: 'sampled', sourceEpoch: reply.sourceEpoch, hold: reused.hold, execution: this.execution } }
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
                const accepted = this.receiver.accept(reply.frame, reply.viewTypes, this.connection?.startup?.versionedStatic);
                if (accepted.status === 'rejected') {
                    result = { ok: false, issue: accepted.issue };
                } else if (pending.preview) {
                    const epoch = this.receiver.knownHealthyEpoch();
                    result = epoch === undefined ? { ok: false, issue: protocolInvalid } : { ok: true, preview: this.receiver.previewAt(epoch) };
                } else if (observeSignal) {
                    const held = this.receiver.hold(accepted.snapshot.id);
                    result = held.status === 'acquired' ? { ok: true, sample: { status: 'sampled', sourceEpoch: this.receiver.knownHealthyEpoch()!, hold: held.hold, execution: this.execution } }
                        : { ok: false, issue: held.issue };
                } else result = { ok: true };
            }
        }
        this.complete(id, result, status === 'failed' ? 'failed' : undefined);
        if (kind === 'close' && this.cleanup.status !== 'pending') this.terminateAttempt?.();
        if (kind === 'observe') this.notifyProjectionChange(previous);
    }

    private finishBusiness(fact: ExecutionFact, received = false) {
        const business = this.business;
        if (!business) return;
        if (received && business.managed) {
            business.managed.observedTerminal(fact, business.closeView === true, this.target!, business.id);
            business.managed.nativeCloseViewInput = undefined;
            this.settledBusiness.set(business.id, { owner: business.managed, closeView: business.closeView === true });
            if (this.settledBusiness.size > 256) {
                const oldest = this.settledBusiness.keys().next().value!;
                this.retiredBusiness = parseInt(oldest.slice(24), 16);
                this.settledBusiness.delete(oldest);
            }
        } else if (business.managed) business.managed.record({ kind: 'result-unavailable', admitted: true, dispatch: 'uncertain',
            issue: fact.status === 'unknown' ? fact.issue : unknown });
        this.business = undefined;
        if (this.inClose?.turnId === business.turnId && this.inClose.invocationId === business.invocationId && this.inClose.status === 'pending')
            this.inClose = fact.status === 'unknown' ? { ...this.inClose, status: 'unknown' } : undefined;
        business.resolve(fact);
    }

    private endChannel(reason?: Issue) {
        if (this.closedChannel) return;
        this.closedChannel = true;
        this.settledBusiness.clear();
        const lost = reason ?? { code: 'EXECUTION_CHANNEL_ENDED', message: 'The execution result channel closed.' };
        if (reason || !this.closing || this.business) this.record(lost);
        for (const id of this.pending.keys()) this.complete(id, { ok: false, issue: lost });
        this.phases.clear();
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

    beginClose(options?: CloseOptions): CloseHandle {
        if (options?.terminateOnly || this.options.journal?.blocked) {
            this.terminateOnly = true;
            this.terminateAttempt?.();
        }
        if (!this.closing) this.closingOperation = lifecycleOrigin(options) ?? (!this.running ? this.options.startupOperation : undefined);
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
        const handle = createCloseHandle(() => this.inspectClose(), completion, this.physicalRelease);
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
                if (this.terminateOnly && this.options.backend) {
                    this.record({ code: 'TERMINATION_UNVERIFIED', message: 'The custom backend has no certified terminate-only path. Its original resource remains quarantined until actual exit.' });
                    finish();
                    return;
                }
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
            if (this.terminateOnly || !first || this.closedChannel || this.connection.startup?.cleanupRequired === false || !this.issuedInitialize) {
                terminate();
                return;
            }
            void (async () => {
                const stopped = await this.request('stop');
                if (!stopped.ok) this.record(stopped.issue);
                if (completed || this.closedChannel) return;
                if (this.terminateOnly || this.options.journal?.blocked) { terminate(); return; }
                const closed = await this.request('close');
                if (!closed.ok && this.cleanup.status === 'pending') {
                    this.record(closed.issue);
                }
                if (!completed && (this.terminateOnly || this.cleanup.status !== 'pending')) terminate();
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
            if (this.target) {
                try { this.options.journal?.hooks.onAppResourcesReleased?.(Object.freeze({ ...this.target, resourcesReleased: true })); }
                catch { this.record({ code: 'APP_RELEASE_NOTIFICATION_FAILED', message: 'Could not deliver confirmed App release to the Host.' }); }
            }
            this.physicalRelease.notify();
        }).catch(error => this.record(failure(error, {
            code: 'APP_OWNER_RELEASE_FAILED', message: 'Could not finish releasing the App owner.',
        }))).finally(() => {
            this.releaseTask = undefined;
            for (const wake of this.releaseWaiters) wake();
        });
    }
}
