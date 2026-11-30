import { canonicalJson, checkWireJson, copyWireJson, isSnapshotDataError, utf8Size } from '../snapshot/json.js';
import { plainConfigObject } from '../snapshot/projection-limits.js';
import { RAW_TOOL_ARGUMENT_LIMITS, TOOL_REQUEST_LIMITS } from '../snapshot/snapshot-support.js';
import type { AppIdentityReader, JsonObject, SnapshotHold, SnapshotStore } from '../snapshot/types.js';
import { isAppId } from '../snapshot/types.js';
import { getCapturedToolParameters } from '../tool/tool-parameters.js';
import { prepareViewTypeParameters, type SnapshotValueRefSource } from '../tool/snapshot-value-arguments.js';
import { createSnapshotOperations, previewCommittedApp, type SnapshotReservation } from './snapshot-sampling.js';
import { captureOperation, registerRequestSource, type BoundTurn, type SelectedApp } from './request-sources.js';
import { exactFields, jsonObject, mapExecutionFact, unknownOutcome, type ExecutionMapping } from './invocation-outcome.js';
import type {
    AppInteractionPolicy, AppInteractionSource, CancellationSignal, ExecutionBinding, InstanceInteraction,
    Invocation, InvocationContext, InvokeResult, Issue, ObserveResult, Receipt, ReceiptAccess, ReceiptLocator,
    ReceiptMetadata, RetainedExecution, WaitOptions,
} from './app-interaction-types.js';

const requestLimits = Object.freeze({
    maxDepth: RAW_TOOL_ARGUMENT_LIMITS.maxDepth + 1,
    // The request root and five scalar fields surround the complete raw input.
    maxNodes: RAW_TOOL_ARGUMENT_LIMITS.maxNodes + 6,
    maxCanonicalBytes: TOOL_REQUEST_LIMITS.maxCanonicalBytes,
});
const receiptTtlMs = 60_000;
const maxRetiredReceiptBytes = 16 * 1024 * 1024;
const EMPTY_INPUT = Object.freeze({});
const EMPTY_REFS: readonly SnapshotValueRefSource[] = Object.freeze([]);

function issue(code: string, message: string): Issue { return Object.freeze({ code, message }); }
const appUnavailable = issue('APP_INTERACTION_UNAVAILABLE', 'The original App instance is unavailable.');
const resultUnavailable = Object.freeze({ status: 'unavailable' as const,
    issue: issue('RESULT_UNAVAILABLE', 'The original receipt is unavailable.') });
const internal = issue('INVOCATION_INTERNAL_ERROR', 'The App interaction could not be completed.');
const inactiveTurn = issue('TURN_NOT_ACTIVE', 'Use the current adopted Desktop turn.');
const busy = issue('INVOCATION_BUSY', 'This App already has work in flight.');
const conflict = issue('INVOCATION_ID_CONFLICT', 'This call ID is already bound to a different request or turn.');
const waitEndedBeforeAdmission = issue('INVOCATION_WAIT_ENDED', 'The wait ended before this invocation was admitted.');
const interrupted = Symbol();
const policyFailed = Symbol();

class InteractionFailure {
    constructor(readonly issue: Issue) {}
}
function fail(value: Issue): never { throw new InteractionFailure(value); }
function problem(error: unknown): Issue { return error instanceof InteractionFailure ? error.issue : internal; }
function rejected(reason: Issue, invocationId?: string): InvokeResult {
    return Object.freeze({ status: 'rejected', admitted: false, issue: reason, ...(invocationId === undefined ? {} : { invocationId }) });
}
const observeRejected = (reason: Issue) => Object.freeze({ status: 'rejected' as const, issue: reason });
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
// Any admitted ID fit inside the complete request JSON. The lookup can reject strings
// above that bound before hashing them without encoding a second copy.
const validLookupId = (value: unknown): value is string => nonEmpty(value) && value.length < requestLimits.maxCanonicalBytes;

function dataProperties(raw: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
    const data = plainConfigObject(raw, [...required, ...optional], '$');
    if (required.some(key => !Object.hasOwn(data, key))) throw new TypeError('Missing required field');
    return data;
}

function capturedRequest(raw: unknown): { request: Invocation; fingerprint: string } {
    try {
        const data = copyWireJson(raw, requestLimits);
        if (!jsonObject(data) || !nonEmpty(data.invocationId) || !isAppId(data.appId)) throw new TypeError();
        const common = { invocationId: data.invocationId, appId: data.appId };
        const fields = ['kind', 'invocationId', 'appId'];
        if (data.kind === 'tool' && exactFields(data, [...fields, 'toolId', 'input',
            ...(Object.hasOwn(data, 'viewId') ? ['viewId'] : [])]) && nonEmpty(data.toolId) && jsonObject(data.input) &&
            (data.viewId === undefined || nonEmpty(data.viewId))) {
            checkWireJson(data.input, RAW_TOOL_ARGUMENT_LIMITS);
            return { fingerprint: canonicalJson(data), request: Object.freeze({ ...common, kind: 'tool', toolId: data.toolId, input: data.input,
                ...(data.viewId === undefined ? {} : { viewId: data.viewId }) }) };
        }
        if (data.kind === 'closeView' && exactFields(data, [...fields, 'viewId']) && nonEmpty(data.viewId))
            return { fingerprint: canonicalJson(data), request: Object.freeze({ ...common, kind: 'closeView', viewId: data.viewId }) };
        throw new TypeError();
    } catch (error) {
        fail(Object.freeze({ code: 'INVOCATION_INVALID', message: 'Supply a complete bounded Tool or close invocation.',
            path: isSnapshotDataError(error) ? error.path.slice(0, 512) : '$',
        }));
    }
}

type Wait = Readonly<{ deadline?: number; signal?: CancellationSignal }>;
function isCancellationSignal(value: unknown): value is CancellationSignal {
    return !!value && typeof value === 'object' &&
        'aborted' in value && typeof value.aborted === 'boolean' &&
        'addEventListener' in value && typeof value.addEventListener === 'function' &&
        'removeEventListener' in value && typeof value.removeEventListener === 'function';
}

function captureWait(raw: WaitOptions | undefined): Wait {
    if (raw === undefined) return {};
    const invalid = issue('INVOCATION_INVALID', 'Supply a valid wait deadline or cancellation signal.');
    let fields: Record<string, unknown>;
    try { fields = dataProperties(raw, [], ['timeoutMs', 'signal']); } catch { return fail(invalid); }
    const { timeoutMs, signal } = fields;
    if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 0 || timeoutMs > 2_147_483_647)) return fail(invalid);
    if (signal !== undefined && !isCancellationSignal(signal)) return fail(invalid);
    return { ...(timeoutMs === undefined ? {} : { deadline: Date.now() + timeoutMs }),
        ...(signal === undefined ? {} : { signal }) };
}

function waitEnded(wait: Wait): boolean {
    return wait.signal?.aborted === true || (wait.deadline !== undefined && Date.now() >= wait.deadline);
}
function waitFor<T>(wait: Wait, subscribe: (complete: (value: T) => void) => (() => void) | void,
    stopped?: AbortSignal): Promise<T | typeof interrupted> {
    return new Promise(resolve => {
        let timer: ReturnType<typeof setTimeout> | undefined, unsubscribe: (() => void) | void, done = false;
        function finish(value: T | typeof interrupted) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { wait.signal?.removeEventListener('abort', cancel); }
            catch { /* A caller's signal cleanup cannot prevent ending this wait. */ }
            stopped?.removeEventListener('abort', cancel);
            unsubscribe?.();
            resolve(value);
        }
        const cancel = () => finish(interrupted);
        if (waitEnded(wait) || stopped?.aborted) { cancel(); return; }
        unsubscribe = subscribe(finish);
        if (done) { unsubscribe?.(); return; }
        if (wait.deadline !== undefined) timer = setTimeout(cancel, Math.max(0, wait.deadline - Date.now()));
        try { wait.signal?.addEventListener('abort', cancel, { once: true }); }
        catch { cancel(); return; }
        if (done) return;
        stopped?.addEventListener('abort', cancel, { once: true });
        if (waitEnded(wait) || stopped?.aborted) cancel();
    });
}

interface Entry {
    readonly metadata: ReceiptMetadata;
    readonly locator: ReceiptLocator;
    readonly turn: symbol;
    fingerprint?: string;
    terminal?: Receipt['status'];
    receipt?: Receipt;
    expiresAt: number;
    bytes: number;
    readonly waiters: Set<() => void>;
}

type LocalRetention = AppInteractionSource['execution'];
type SampleProjection = () => Promise<(Readonly<{ status: 'sampled'; hold: SnapshotHold }> & RetainedExecution) |
    Readonly<{ status: 'rejected'; issue: Issue }>>;
type CommonConfig = Readonly<Omit<AppInteractionSource, 'execution'> & {
    /** Receipt retention clock. Wait deadlines use the platform clock and timers. */
    now?: () => number;
    canExposeTools?: () => boolean;
}>;
type LocalConfig = CommonConfig & { readonly execution: LocalRetention; readonly sampleProjection?: never };
type HostedConfig = LocalConfig |
    (CommonConfig & { readonly execution?: never; readonly sampleProjection: SampleProjection });

function assembleAppInteraction(store: SnapshotStore & AppIdentityReader, options: HostedConfig) {
    // Capture trusted adapter functions once. Policy objects may hold live services.
    const { policy, appId, instanceId, retain, sampleProjection, canExposeTools, now } = (() => {
        try {
            const config = dataProperties(options, ['appId', 'instanceId', 'policy'], ['execution', 'sampleProjection', 'now', 'canExposeTools']);
            if (typeof store?.readAppIdentity !== 'function' || !isAppId(config.appId) || !nonEmpty(config.instanceId) ||
                (config.now !== undefined && typeof config.now !== 'function') ||
                (config.canExposeTools !== undefined && typeof config.canExposeTools !== 'function') ||
                Object.hasOwn(config, 'execution') === Object.hasOwn(config, 'sampleProjection')) throw new TypeError();
            const service = dataProperties(config.policy, ['project', 'authorize', 'canReadReceipt']);
            if (typeof service.project !== 'function' || typeof service.authorize !== 'function' ||
                typeof service.canReadReceipt !== 'function') throw new TypeError();
            const captured: AppInteractionPolicy = {
                project: service.project.bind(config.policy),
                authorize: service.authorize.bind(config.policy),
                canReadReceipt: service.canReadReceipt.bind(config.policy),
            };
            let retain: LocalRetention['retain'] | undefined, sampleProjection: SampleProjection | undefined;
            if (Object.hasOwn(config, 'execution')) {
                const adapter = dataProperties(config.execution, ['retain']);
                if (typeof adapter.retain !== 'function') throw new TypeError();
                retain = adapter.retain.bind(config.execution);
            } else {
                if (typeof config.sampleProjection !== 'function') throw new TypeError();
                sampleProjection = config.sampleProjection.bind(options);
            }
            return { appId: config.appId, instanceId: config.instanceId, policy: captured, retain, sampleProjection,
                canExposeTools: config.canExposeTools?.bind(options), now: config.now?.bind(options) ?? Date.now };
        } catch { throw new TypeError('Invalid App interaction configuration'); }
    })();

    let closed = false;
    let dispatchIssue: Issue | undefined;
    let cleanupIssue: Issue | undefined;
    const operations = createSnapshotOperations(store, appId, instanceId, () => !closed);
    const records = new Map<string, Entry>();
    const expiring = new Set<Entry>();
    const retired = new Set<Entry>();
    const policyTasks = new Map<AbortController, 'authorize' | 'read' | 'project'>();
    let active: { entry: Entry; controller: AbortController; release(): void } | undefined;
    let receiptBytes = 0, retiredBytes = 0, lastNow = -1;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let scheduledExpiry: number | undefined;
    let finishClose: (() => void) | undefined;
    const closedCompletion = new Promise<void>(resolve => { finishClose = resolve; });

    function settleClose() {
        if (closed && !active && policyTasks.size === 0) {
            finishClose?.();
            finishClose = undefined;
        }
    }

    function releaseOwned(release: () => void) {
        try { release(); }
        catch { cleanupIssue ??= issue('EXECUTION_RELEASE_FAILED', 'An execution hold could not be released.'); }
    }

    function dropBody(entry: Entry) {
        if (entry.receipt) {
            expiring.delete(entry);
            if (retired.delete(entry)) retiredBytes -= entry.bytes;
            receiptBytes -= entry.bytes;
            entry.bytes = 0;
            entry.receipt = undefined;
        }
        if (entry.fingerprint === undefined && entry !== active?.entry)
            records.delete(entry.locator.invocationId);
    }

    function clock(): number | undefined {
        try {
            const time = now();
            if (Number.isSafeInteger(time) && time >= 0 && time >= lastNow) {
                lastNow = time;
                return time;
            }
        } catch { /* A failing clock cannot establish a receipt retention deadline. */ }
        return undefined;
    }

    function scheduleExpiry(time: number) {
        const first = expiring.values().next().value;
        const next = first?.expiresAt;
        if (next === scheduledExpiry) return;
        clearTimeout(timeout);
        scheduledExpiry = next;
        timeout = next === undefined ? undefined : setTimeout(() => {
            timeout = undefined;
            scheduledExpiry = undefined;
            expire();
        }, Math.max(0, next - time));
        const handle: unknown = timeout;
        if (handle && typeof handle === 'object' && 'unref' in handle && typeof handle.unref === 'function') handle.unref();
    }

    function expire(): number | undefined {
        const time = clock();
        if (time === undefined || closed) return time;
        for (const entry of expiring) {
            if (entry.expiresAt > time) break;
            dropBody(entry);
        }
        scheduleExpiry(time);
        return time;
    }

    function trimRetired() {
        for (const entry of expiring) {
            if (retiredBytes <= maxRetiredReceiptBytes) break;
            if (retired.has(entry)) dropBody(entry);
        }
    }

    function retireTurn(identity: symbol) {
        for (const entry of records.values()) {
            if (entry.turn !== identity) continue;
            entry.fingerprint = undefined;
            if (entry.receipt) {
                if (!retired.has(entry)) {
                    retired.add(entry);
                    retiredBytes += entry.bytes;
                }
            } else dropBody(entry);
        }
        trimRetired();
    }

    function finish(entry: Entry, outcome: ExecutionMapping) {
        if (entry.terminal !== undefined) return;
        entry.terminal = outcome.status;
        const time = expire();
        if (!closed && time !== undefined && Number.isSafeInteger(time + receiptTtlMs)) {
            const receipt = Object.freeze({ ...entry.locator, admitted: true as const, ...outcome });
            entry.receipt = receipt;
            entry.expiresAt = time + receiptTtlMs;
            entry.bytes = utf8Size(canonicalJson(receipt));
            receiptBytes += entry.bytes;
            expiring.add(entry);
            if (entry.fingerprint === undefined) {
                retired.add(entry);
                retiredBytes += entry.bytes;
                trimRetired();
            }
            scheduleExpiry(time);
        }
        for (const wake of entry.waiters) wake();
    }

    async function execute(task: NonNullable<typeof active>, handler: ExecutionBinding['execute'], context: InvocationContext) {
        let result: ExecutionMapping;
        try { result = mapExecutionFact(await handler(context)); }
        catch { result = unknownOutcome; }
        try { finish(task.entry, result); }
        finally {
            releaseOwned(task.release);
            active = undefined;
            if (!task.entry.receipt && task.entry.fingerprint === undefined) dropBody(task.entry);
            settleClose();
        }
    }

    async function permission(kind: 'authorize' | 'read', wait: Wait,
        check: (signal: CancellationSignal) => boolean | Promise<boolean>): Promise<boolean | typeof policyFailed | typeof interrupted> {
        if (closed || waitEnded(wait)) return interrupted;
        const controller = new AbortController();
        policyTasks.set(controller, kind);
        const settled: Promise<boolean | typeof policyFailed> = (async () => {
            try { return await check(controller.signal) === true; }
            catch { return policyFailed; }
            finally {
                policyTasks.delete(controller);
                settleClose();
            }
        })();
        const decision = await waitFor<boolean | typeof policyFailed>(wait,
            complete => { void settled.then(complete); }, controller.signal);
        if (decision === interrupted) controller.abort();
        return decision;
    }

    async function allowRead(entry: Entry, wait: Wait): Promise<boolean> {
        if (closed || records.get(entry.locator.invocationId) !== entry) return false;
        const decision = await permission('read', wait, signal => policy.canReadReceipt(entry.metadata, signal));
        expire();
        return decision === true && !closed && !waitEnded(wait) && records.get(entry.locator.invocationId) === entry;
    }

    function access(entry: Entry): ReceiptAccess {
        if (entry.receipt) return entry.receipt;
        if (entry.terminal !== undefined) return resultUnavailable;
        return Object.freeze({ ...entry.locator, status: 'pending', admitted: true });
    }

    async function readReceipt(invocationId: string, options?: WaitOptions): Promise<ReceiptAccess> {
        try {
            if (closed || !validLookupId(invocationId)) return resultUnavailable;
            const wait = captureWait(options);
            expire();
            const entry = records.get(invocationId);
            if (!entry || (entry.terminal !== undefined && !entry.receipt) || !await allowRead(entry, wait))
                return resultUnavailable;
            return access(entry);
        } catch { return resultUnavailable; }
    }

    async function awaitReceipt(entry: Entry, wait: Wait, newlyAdmitted: boolean): Promise<InvokeResult> {
        const unavailable = (discloseAdmission: boolean) => discloseAdmission
            ? Object.freeze({ ...entry.locator, admitted: true as const, ...resultUnavailable }) : resultUnavailable;
        try {
            if (entry.terminal === undefined) {
                if (!newlyAdmitted && !await allowRead(entry, wait)) return resultUnavailable;
                if (entry.terminal === undefined) await waitFor<void>(wait, complete => {
                    const wake = () => complete();
                    entry.waiters.add(wake);
                    return () => entry.waiters.delete(wake);
                });
                if (entry.terminal === undefined) return Object.freeze({ ...entry.locator, status: 'pending', admitted: true });
            }
            if (!await allowRead(entry, wait)) return unavailable(newlyAdmitted);
            const result = access(entry);
            return result.status === 'unavailable' ? unavailable(true) : result;
        } catch { return unavailable(newlyAdmitted); }
    }

    function checkAdmission(turn: BoundTurn, app: SelectedApp, wait: Wait) {
        const elapsed = waitEnded(wait);
        if (closed) fail(appUnavailable);
        if (dispatchIssue) fail(dispatchIssue);
        if (!turn.isCurrent() || turn.apps.get(appId) !== app) fail(inactiveTurn);
        if (elapsed) fail(waitEndedBeforeAdmission);
    }

    async function invoke(raw: unknown, options: WaitOptions | undefined, turn: BoundTurn, app: SelectedApp): Promise<InvokeResult> {
        let invocationId: string | undefined, release: (() => void) | undefined;
        try {
            const { request, fingerprint } = capturedRequest(raw);
            invocationId = request.invocationId;
            if (request.appId !== appId) fail(inactiveTurn);
            const wait = captureWait(options);
            const earlier = () => {
                if (!turn.isCurrent() || turn.apps.get(appId) !== app) fail(inactiveTurn);
                const original = records.get(request.invocationId);
                if (original && (original.turn !== turn.identity || original.fingerprint !== fingerprint)) fail(conflict);
                return original;
            };
            const now = expire();
            const original = earlier();
            if (original) return awaitReceipt(original, wait, false);
            if (now === undefined) fail(issue('INVOCATION_CLOCK_INVALID', 'The App interaction clock is unavailable.'));
            checkAdmission(turn, app, wait);
            if (active) fail(busy);

            const selection = captureOperation(app, request);
            if (selection.status === 'rejected') fail(selection.issue);
            const { source } = selection;
            let effectiveInput: JsonObject = EMPTY_INPUT;
            let refSources = EMPTY_REFS;
            const rawInput = request.kind === 'tool' ? request.input : EMPTY_INPUT;
            if (source.kind === 'tool') {
                const contract = getCapturedToolParameters(source.tool.inputSchema);
                if (!contract) return rejected(issue('TOOL_SCHEMA_UNAVAILABLE', 'The original Tool schema is unavailable.'), invocationId);
                const receiver = { appId, instanceId, ...source.receiver };
                const prepared = prepareViewTypeParameters(turn.apps, receiver, contract, rawInput);
                if (prepared.status === 'rejected') fail(prepared.issue);
                effectiveInput = prepared.effectiveArgs;
                refSources = prepared.refSources;
            }
            const context = { invocationId: request.invocationId, source, rawInput, effectiveInput, refSources };
            const decision = await permission('authorize', wait, signal => policy.authorize(Object.freeze({ ...context, signal })));
            const concurrent = earlier();
            if (concurrent) return awaitReceipt(concurrent, wait, false);
            checkAdmission(turn, app, wait);
            if (decision === interrupted) fail(waitEndedBeforeAdmission);
            if (decision !== true) fail(decision === policyFailed
                ? issue('INVOCATION_AUTHORIZATION_FAILED', 'The App authorization check failed.')
                : issue('INVOCATION_PERMISSION_DENIED', 'The App did not authorize this operation.'));

            if (active) fail(busy);
            const retained = app.retainExecution();
            if (!retained) fail(appUnavailable);
            if (typeof retained !== 'function') fail(retained.issue);
            release = retained;
            const binding = app.execution()?.resolve(source);
            if (!binding) fail(issue('TOOL_EXECUTION_UNAVAILABLE', 'The original execution binding is unavailable.'));
            let executeOriginal: ExecutionBinding['execute'];
            try {
                const { execute } = dataProperties(binding, ['execute']);
                if (typeof execute !== 'function') throw new TypeError();
                executeOriginal = execute.bind(binding);
            } catch { return rejected(issue('EXECUTION_BINDING_FAILED', 'The original execution binding is invalid.'), invocationId); }

            const available = app.isExecutable();
            // The Store, adapter and execution resolver may reenter. Commit only after the final local checks.
            checkAdmission(turn, app, wait);
            const existing = earlier();
            if (existing) return awaitReceipt(existing, wait, false);
            if (!available) fail(appUnavailable);
            if (active) fail(busy);

            const locator: ReceiptLocator = Object.freeze({ appId, instanceId, invocationId: request.invocationId });
            const operation: ReceiptMetadata['operation'] = source.kind === 'tool'
                ? Object.freeze({ kind: 'tool', toolId: source.tool.id, ...source.receiver })
                : Object.freeze({ kind: 'closeView', ...source.receiver });
            const metadata: ReceiptMetadata = Object.freeze({ ...locator, snapshotId: source.snapshotId, operation });
            const controller = new AbortController();
            const entry: Entry = { metadata, locator, turn: turn.identity, fingerprint, expiresAt: 0, bytes: 0, waiters: new Set() };
            const task = { entry, controller, release };
            release = undefined;
            records.set(request.invocationId, entry);
            active = task;
            void execute(task, executeOriginal, Object.freeze({ ...context, signal: controller.signal }));
            return awaitReceipt(entry, wait, true);
        } catch (error) { return rejected(problem(error), invocationId); }
        finally { if (release) releaseOwned(release); }
    }

    async function observe(): Promise<ObserveResult> {
        if (!operations.isLive()) return observeRejected(appUnavailable);
        const controller = new AbortController();
        policyTasks.set(controller, 'project');
        let reservation: SnapshotReservation | undefined;
        try {
            const sample = sampleProjection ? await sampleProjection() : undefined;
            if (sample?.status === 'rejected') return sample;
            const begun = operations.begin(sample ?? ((snapshot, sourceEpoch) => retain!({ snapshot, sourceEpoch })));
            if (begun.status === 'rejected') return begun;
            reservation = begun.reservation;
            const grant = await policy.project(Object.freeze({ source: begun.source, signal: controller.signal }));
            return operations.complete(reservation, grant, canExposeTools);
        } catch (error) { return observeRejected(problem(error)); }
        finally {
            if (reservation) {
                const issues = operations.abandon(reservation);
                cleanupIssue ??= issues[0];
            }
            policyTasks.delete(controller);
            settleClose();
        }
    }

    function stats() {
        return Object.freeze({
            closed, activeInvocations: active ? 1 : 0,
            activeReads: [...policyTasks.values()].filter(kind => kind === 'read').length,
            activeAuthorizations: [...policyTasks.values()].filter(kind => kind === 'authorize').length,
            activeProjects: [...policyTasks.values()].filter(kind => kind === 'project').length,
            receiptEntries: records.size, receiptContents: expiring.size, receiptBytes, retiredReceiptBytes: retiredBytes,
            ...(active ? { activeInvocation: Object.freeze({ ...active.entry.locator,
                status: active.entry.terminal ?? 'pending' as const }) } : {}),
            ...(cleanupIssue ? { issue: cleanupIssue } : {}),
        });
    }

    const interaction: InstanceInteraction = Object.freeze({
        readReceipt,
        inspect() { expire(); return stats(); },
        async preview() {
            return operations.isLive() ? previewCommittedApp(store, appId, instanceId) : observeRejected(appUnavailable);
        },
        close() {
            if (!closed) {
                closed = true;
                try {
                    const issues = operations.close();
                    cleanupIssue ??= issues[0];
                } finally {
                    for (const entry of records.values()) {
                        entry.fingerprint = undefined;
                        dropBody(entry);
                    }
                    clearTimeout(timeout);
                    for (const controller of policyTasks.keys()) controller.abort();
                    active?.controller.abort();
                    settleClose();
                }
            }
            return stats();
        },
        whenClosed: () => closedCompletion,
    });

    registerRequestSource(interaction, { observe, invoke, isLive: operations.isLive, retireTurn });
    return Object.freeze({ interaction, control: Object.freeze({
        blockDispatch(reason: Issue) { dispatchIssue ??= reason; },
        // The transport can lose the outcome before actual execution ends.
        reportUnknown() { if (active) finish(active.entry, unknownOutcome); },
        readStats: stats,
    }) });
}

export function createAppInteraction(store: Parameters<typeof assembleAppInteraction>[0], options: LocalConfig): InstanceInteraction {
    return assembleAppInteraction(store, options).interaction;
}

export function createHostedAppInteraction(store: Parameters<typeof assembleAppInteraction>[0], options: HostedConfig) {
    return assembleAppInteraction(store, options);
}
