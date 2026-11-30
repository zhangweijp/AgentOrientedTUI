import { randomUUID } from 'node:crypto';
import { checkWireJson, type AppID, type AppLaunchConfig, type DesktopID, type Issue, type PreviewResult } from '@aotui/core';
import type { AppInteractionPolicy, ExecutionFact, InstanceInteraction, InvocationContext, RetainedExecution, SnapshotHold } from '@aotui/core/host';
import { TOOL_REQUEST_LIMITS } from '@aotui/core/producer';
import { startExecutionBackend, type ExecutionConnection, type TransportEvent } from '../../adapters/execution-transport.js';
import { executionStartupError } from '../../adapters/initialization-error.js';
import { localCommandBackend } from '../../adapters/local-command-backend.js';
import { nodeWorkerBackend } from '../../adapters/node-worker-transport.js';
import { SemanticSnapshotReceiver } from '../../adapters/snapshot/receiver.js';
import { captureExecutionIssue, captureExecutionUpdate, readExecutionReply } from '../../adapters/worker-message-capture.js';
import { WORKER_DEFAULTS, type WorkerConfig } from '../../spi/config/index.js';
import type { UpdateSignal } from '../../spi/core/signals.js';
import type { AppCleanup, CloseFailure, CloseHandle, CloseReport, UnresolvedInvocation } from '../../spi/runtime/close.interface.js';
import type { AppExecutionBackend, AppExecutionCleanup, AppExecutionRequest, ExecutionReply } from '../../spi/runtime/execution-backend.js';
import { createCloseHandle, snapshotClose } from '../core/close-handle.js';
import type { WorkerCapacity } from './worker-capacity.js';

export interface AppWorkerHostConfig {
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
    readonly policy?: AppInteractionPolicy;
    readonly emitUpdate?: (signal: UpdateSignal) => void;
    readonly onRelease?: () => void;
}

type Hosted = ReturnType<SemanticSnapshotReceiver['interaction']>;
type Sample = Readonly<{ status: 'sampled'; hold: SnapshotHold }> & RetainedExecution;
type ControlResult = { ok: true; sample?: Sample } | { ok: false; issue: Issue; error?: Error };
type ControlKind = 'initialize' | 'open' | 'observe' | 'stop' | 'close';
type PendingControl = {
    readonly kind: ControlKind;
    readonly retain: boolean;
    readonly resolve: (result: ControlResult) => void;
    timer?: ReturnType<typeof setTimeout>;
};
type Business = Readonly<{
    id: string; invocationId: string; resolve: (fact: ExecutionFact) => void;
}>;
const unavailable = Object.freeze({ code: 'APP_STOPPED', message: 'The App execution is unavailable.' });
const protocolInvalid = Object.freeze({ code: 'APP_PROTOCOL_INVALID', message: 'The App reply does not match its request.' });
const unknown = Object.freeze({ code: 'RESULT_UNKNOWN', message: 'The execution ended without a confirmed business result.' });
const sameIssue = (left: Issue, right: Issue) => left.code === right.code && left.message === right.message && left.path === right.path;

const defaultPolicy: AppInteractionPolicy = {
    project: ({ source }) => ({
        toolIds: Object.keys(source.tools),
        refs: Object.values(source.refs).map(({ ownerViewId: viewId, id: refId }) => ({ viewId, refId })),
        closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
    }),
    authorize: () => true,
    canReadReceipt: () => true,
};

function failure(error: unknown, fallback: Issue): Issue {
    try {
        if (error !== null && typeof error === 'object') {
            const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
            const message = Object.getOwnPropertyDescriptor(error, 'message')?.value;
            const path = Object.getOwnPropertyDescriptor(error, 'path')?.value;
            return { code: typeof code === 'string' && code.length <= 128 ? code : fallback.code,
                message: typeof message === 'string' ? message.slice(0, 4096) : fallback.message,
                ...(typeof path === 'string' && path.length <= 2048 ? { path } : {}) };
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
    private readonly releaseWaiters = new Set<() => void>();

    private readonly pending = new Map<string, PendingControl>();
    private readonly sampleIds = new Set<string>();
    private readonly samplePrefix = randomUUID() + ':';
    private lastSample = 0;
    private business?: Business;
    private inClose?: UnresolvedInvocation;
    private cleanup: AppExecutionCleanup | { status: 'pending' } = { status: 'not-required' };
    private readonly failures: CloseFailure[] = [];
    private currentIssue?: { readonly issue: Issue; readonly producer?: true };
    private handle?: CloseHandle;
    private settled?: CloseReport;

    constructor(private readonly options: AppWorkerHostConfig) {
        const { appId, desktopId, instanceId, policy, toolsEnabled = true } = options;
        this.identity = { appId, desktopId, instanceId };
        this.appInstanceId = instanceId;
        this.timeout = (options.runtimeConfig?.worker ?? WORKER_DEFAULTS).timeoutMs;
        this.receiver = new SemanticSnapshotReceiver(appId, instanceId);
        const hosted = this.receiver.interaction(policy ?? defaultPolicy, () => this.sample(), toolsEnabled);
        this.interaction = hosted.interaction;
        this.control = hosted.control;
    }

    get appId(): AppID { return this.identity.appId; }
    get isClosing(): boolean { return this.closing; }
    get resourcesReleased(): boolean { return this.released; }
    get issue(): Issue | undefined { return this.currentIssue?.issue; }
    inspectClose(): CloseReport { return this.report(this.settled || this.released ? 'settled' : 'closing'); }

    private notify(reason: UpdateSignal['reason']) {
        this.options.emitUpdate?.(Object.freeze({ ...this.identity, timestamp: Date.now(), reason }));
    }

    async start(): Promise<void> {
        if (this.started || this.closing) throw executionStartupError(unavailable, this.identity.appId, 'INIT');
        this.started = true;
        let phase: 'INIT' | 'OPEN' = 'INIT';
        try {
            const { backend, command, appModulePath, name, installationId, config, toolsEnabled = true } = this.options;
            this.capacityRelease = this.options.workerCapacity?.reserve();
            const duringStart: TransportEvent[] = [];
            this.connection = startExecutionBackend(backend ?? (command ? localCommandBackend : nodeWorkerBackend), {
                ...this.identity, installationId, name, toolsEnabled, timeoutMs: this.timeout,
                ...(command ? { command } : {}), ...(appModulePath ? { modulePath: appModulePath } : {}),
                ...(config === undefined ? {} : { config }),
            }, event => { if (this.connection) this.receive(event); else duringStart.push(event); });
            for (const event of duringStart) this.receive(event);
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
            this.currentIssue ??= { issue: reason };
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

    private async sample(): Promise<Sample | { status: 'rejected'; issue: Issue }> {
        if (!this.running) return { status: 'rejected', issue: unavailable };
        const result = await this.request('observe', true);
        if (!result.ok) return { status: 'rejected', issue: result.issue };
        return result.sample ?? { status: 'rejected', issue: protocolInvalid };
    }

    private newSampleId(): string {
        if (this.lastSample >= Number.MAX_SAFE_INTEGER) throw new RangeError('Sample request identity exhausted');
        return this.samplePrefix + ++this.lastSample;
    }
    private issuedSample(id: string): boolean {
        if (!id.startsWith(this.samplePrefix)) return false;
        const text = id.slice(this.samplePrefix.length);
        const ordinal = Number(text);
        return Number.isSafeInteger(ordinal) && ordinal > 0 && ordinal <= this.lastSample && String(ordinal) === text;
    }

    private request(kind: ControlKind, retain = false): Promise<ControlResult> {
        if (!this.connection || this.closedChannel) return Promise.resolve({ ok: false, issue: unavailable });
        const id = retain ? this.newSampleId() : randomUUID();
        return new Promise(resolve => {
            const pending: PendingControl = { kind, retain, resolve };
            this.pending.set(id, pending);
            if (kind !== 'stop' && kind !== 'close') pending.timer = setTimeout(() => {
                const issue = { code: 'APP_REQUEST_TIMEOUT', message: 'No reply was received for ' + kind + '.' };
                this.complete(id, { ok: false, issue });
                if (retain) this.releaseSample(id);
            }, this.timeout);
            try {
                if (kind === 'initialize') this.issuedInitialize = true;
                this.connection!.transport.send(kind === 'observe' ? { kind, id, retain } : { kind, id });
            } catch (error) {
                const issue = failure(error, { code: 'APP_REQUEST_SEND_FAILED', message: 'Could not send ' + kind + '.' });
                this.complete(id, { ok: false, issue });
                if (retain) this.releaseSample(id);
            }
        });
    }

    private complete(id: string, result: ControlResult) {
        const request = this.pending.get(id);
        if (!request) return;
        this.pending.delete(id);
        clearTimeout(request.timer);
        request.resolve(result);
    }

    private releaseSample(id: string) {
        if (!this.connection || this.closedChannel) return;
        try { this.connection.transport.send({ kind: 'releaseSample', id }); }
        catch (error) {
            this.record(failure(error, { code: 'EXECUTION_RELEASE_FAILED', message: 'The sample release could not be sent.' }));
            this.beginClose();
        }
    }

    private ownSample(id: string, hold: SnapshotHold): Sample {
        this.sampleIds.add(id);
        let references = 1;
        let ownerReleased = false;
        const release = () => {
            if (--references !== 0) return;
            this.sampleIds.delete(id);
            this.releaseSample(id);
        };
        return {
            status: 'sampled', hold,
            execution: { resolve: source => references > 0 ? { execute: context => this.invoke(id, context) } : null },
            retainExecution() {
                if (references === 0) throw new Error('The sampled execution is no longer retained.');
                references++;
                let released = false;
                return () => { if (!released) { released = true; release(); } };
            },
            release() { if (!ownerReleased) { ownerReleased = true; release(); } },
        };
    }

    private invoke(sampleId: string, { source, effectiveInput, invocationId }: InvocationContext): Promise<ExecutionFact> {
        if (!this.running || this.closedChannel || !this.connection)
            return Promise.resolve({ status: 'rejected', issue: unavailable });
        if (this.options.toolsEnabled === false)
            return Promise.resolve({ status: 'rejected', issue: { code: 'TOOL_UNAVAILABLE', message: 'App operations are disabled.' } });
        if (this.business) throw new Error('The Core dispatched more than one operation for this App.');
        const id = randomUUID();
        const receiver = { kind: 'invoke' as const, id, sampleId, viewId: source.receiver.viewId };
        const request: AppExecutionRequest = source.kind === 'tool'
            ? { ...receiver, operation: 'tool', tool: { viewType: source.tool.viewType, name: source.tool.name }, input: effectiveInput }
            : { ...receiver, operation: 'closeView' };
        try { checkWireJson(request, TOOL_REQUEST_LIMITS); }
        catch {
            return Promise.resolve({ status: 'rejected', issue: {
                code: 'REF_ARGUMENT_BUDGET_EXCEEDED', message: 'The complete execution request exceeds the transport budget.',
            } });
        }
        return new Promise(resolve => {
            this.business = { id, invocationId, resolve };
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
                else this.rejectSampleReply(reply.id);
                break;
            }
            case 'update': {
                if (this.closedChannel || this.closing) return;
                const update = captureExecutionUpdate(event);
                if (update?.appId !== this.identity.appId || update.instanceId !== this.identity.instanceId) return;
                if (update.issue && (!this.currentIssue || this.currentIssue.producer))
                    this.currentIssue = { issue: update.issue, producer: true };
                else if (update.reason === 'projection_recovered' && this.currentIssue?.producer) this.currentIssue = undefined;
                this.notify(update.reason);
                break;
            }
            case 'waitFailed': {
                if (event.kind !== 'waitFailed' || this.closedChannel) return;
                if (!('error' in event)) {
                    if (event.appId === this.identity.appId && event.instanceId === this.identity.instanceId)
                        this.rejectSampleReply(event.id);
                    return;
                }
                if (this.pending.get(event.id)?.kind !== 'initialize') return;
                this.complete(event.id, { ok: false, error: event.error,
                    issue: failure(event.error, { code: 'APP_REQUEST_SEND_FAILED', message: 'Could not initialize the App.' }) });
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

    private rejectSampleReply(id: string) {
        if (!this.issuedSample(id) || this.sampleIds.has(id)) return;
        this.complete(id, { ok: false, issue: protocolInvalid });
        this.releaseSample(id);
    }

    private reply(reply: ExecutionReply) {
        const { id, status } = reply;
        if (this.business?.id === id) {
            if (status === 'tool') this.finishBusiness(reply.terminal);
            return;
        }
        const pending = this.pending.get(id);
        if (!pending) {
            // Timed-out observations no longer occupy a request slot. A late
            // reply may have acquired its producer hold after the first release.
            if (status === 'done' && this.issuedSample(id) && !this.sampleIds.has(id)) this.releaseSample(id);
            return;
        }
        const { kind, retain } = pending;
        let result: ControlResult = { ok: false, issue: protocolInvalid };
        let supersededSample = false;
        if (status === 'failed' && (!reply.cleanup || kind === 'close')) {
            if (kind === 'close') {
                this.cleanup = reply.cleanup ?? { status: 'unknown', issue: reply.issue };
                if (!reply.cleanup || !('issue' in reply.cleanup) || !sameIssue(reply.issue, reply.cleanup.issue))
                    this.record(reply.issue);
            } else if (kind === 'stop') this.record(reply.issue);
            result = { ok: false, issue: reply.issue };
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
                    supersededSample = accepted.issue.code === 'SNAPSHOT_SEQUENCE_STALE';
                } else if (retain) {
                    const held = this.receiver.hold(accepted.snapshot.id);
                    result = held.status === 'acquired' ? { ok: true, sample: this.ownSample(id, held.hold) }
                        : { ok: false, issue: held.issue };
                } else result = { ok: true };
            }
        }
        this.complete(id, result);
        if (retain && !result.ok) this.releaseSample(id);
        if (kind === 'observe' && !supersededSample && !this.closing) {
            const previous = this.issue;
            if (result.ok) this.currentIssue = undefined;
            // A failed reply can also describe a protocol or frame preparation error.
            else if (!(status === 'failed' && !reply.cleanup && this.currentIssue?.producer &&
                       sameIssue(this.currentIssue.issue, result.issue))) this.currentIssue = { issue: result.issue };
            const current = this.issue;
            if (previous?.code !== current?.code || previous?.path !== current?.path)
                this.notify(current ? 'projection_failed' : 'projection_recovered');
        }
    }

    private finishBusiness(fact: ExecutionFact) {
        const business = this.business;
        if (!business) return;
        this.business = undefined;
        if (this.inClose?.invocationId === business.invocationId && this.inClose.status === 'pending')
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
    }

    private record(issue: Issue) {
        this.currentIssue ??= { issue };
        if (!this.failures.some(value => sameIssue(value, issue)))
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
            if (this.issuedInitialize && this.connection?.startup?.cleanupRequired !== false)
                this.cleanup = { status: 'pending' };
            for (const id of this.pending.keys()) this.complete(id, { ok: false, issue: unavailable });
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
            if (this.released) { finish(); return; }
            if (!this.connection || this.exited) { this.returnResources(); return; }
            if (!first) { terminate(); return; }
            if (this.closedChannel) return;
            const startup = this.connection.startup?.sealStartup();
            if (startup === 'not-dispatched' || !this.issuedInitialize) { terminate(); return; }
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
        if (this.releaseTask || this.connection && !this.exited) return;
        if (this.business) this.finishBusiness({ status: 'unknown', issue: unknown });
        if (this.cleanup.status === 'pending') {
            this.cleanup = { status: 'unknown', issue: { code: 'APP_CLEANUP_UNCONFIRMED', message: 'The App exited before reporting cleanup.' } };
        }
        this.capacityRelease?.();
        this.capacityRelease = undefined;
        this.releaseTask = Promise.resolve().then(async () => {
            this.interaction.close();
            await this.interaction.whenClosed();
            const issue = this.control.readStats().issue;
            if (issue) this.record(issue);
            this.receiver.dispose();
            this.sampleIds.clear();
            this.released = true;
            // The Manager may now let a new App instance take the same installation.
            this.options.onRelease?.();
            for (const wake of this.releaseWaiters) wake();
        }).catch(error => this.record(failure(error, {
            code: 'APP_OWNER_RELEASE_FAILED', message: 'Could not finish releasing the App owner.',
        })));
    }
}
