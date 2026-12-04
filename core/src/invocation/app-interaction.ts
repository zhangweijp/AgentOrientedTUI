import { canonicalJson, copyJson, isSnapshotDataError, JsonCopyLimitError, measureJson, measureWireJson } from '../snapshot/json.js';
import { originalViewContext } from '../snapshot/store.js';
import { plainConfigObject } from '../snapshot/projection-limits.js';
import { EXECUTION_ALLOCATION_LIMITS, INVOCATION_INPUT_LIMITS } from '../snapshot/snapshot-support.js';
import type { AppIdentityReader, JsonObject, JsonValue, SnapshotHold, SnapshotStore } from '../snapshot/types.js';
import { isAppId } from '../snapshot/types.js';
import type { RefPath } from '../tool/ref-path.js';
import { getCapturedToolParameters } from '../tool/tool-parameters.js';
import { normalizeRefSlots, prepareViewTypeParameters, type SnapshotValueRefSource } from '../tool/snapshot-value-arguments.js';
import { collectCleanup, createSnapshotOperations, noCleanupIssues, previewCommittedApp,
    type SampleResult, type SnapshotReservation } from './snapshot-sampling.js';
import { captureOperation, registerRequestSource, type BoundTurn, type SelectedApp } from './request-sources.js';
import { exactFields, jsonObject, mapExecutionFact, unknownOutcome, type ExecutionMapping } from './invocation-outcome.js';
import type {
    AppInteractionPolicy, AppInteractionSource, CancellationSignal, ExecutionBinding, ExecutionResolver, InstanceInteraction,
    Invocation, InvocationContext, InvokeResult, Issue, Receipt, ReceiptAccess, ReceiptLocator,
    ReceiptMetadata, WaitOptions,
} from './app-interaction-types.js';

type CapturedInvocation = Extract<Invocation, { kind: 'closeView' }> |
    (Omit<Extract<Invocation, { kind: 'tool' }>, 'refSlots'> & Readonly<{ refSlots?: readonly RefPath[] }>);

const requestLimits = INVOCATION_INPUT_LIMITS;
const maxWorkBytes = 96 * 1024 * 1024;
const maxPendingWork = 128;
const maxRecordBytes = 4 * 1024 * 1024;
const maxReceiptBytes = 32 * 1024 * 1024;
const receiptTtlMs = 60_000;
const maxRetiredReceiptBytes = 16 * 1024 * 1024;
const EMPTY_ARGS = Object.freeze({});
const EMPTY_REFS: readonly SnapshotValueRefSource[] = Object.freeze([]);

function issue(code: string, message: string): Issue { return Object.freeze({ code, message }); }
const appUnavailable = issue('APP_INTERACTION_UNAVAILABLE', 'The original App instance is unavailable.');
const resultUnavailable = Object.freeze({ status: 'unavailable' as const,
    issue: issue('RESULT_UNAVAILABLE', 'The original receipt is unavailable.') });
const internal = issue('INVOCATION_INTERNAL_ERROR', 'The App interaction could not be completed.');
const inactiveTurn = issue('TURN_NOT_ACTIVE', 'Use the current adopted Desktop turn.');
const busy = issue('INVOCATION_BUSY', 'This App already has work in flight.');
const capacity = issue('INVOCATION_CAPACITY', 'The App has insufficient capacity for another outstanding request or receipt record.');
const dispatchCapacity = issue('REF_ARGUMENT_BUDGET_EXCEEDED', 'The complete operation exceeds available execution resources.');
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
const validLookupId = (value: unknown): value is string => nonEmpty(value) && value.length < requestLimits.maxApproxBytes;

function dataProperties(raw: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
    const data = plainConfigObject(raw, [...required, ...optional], '$');
    if (required.some(key => !Object.hasOwn(data, key))) throw new TypeError('Missing required field');
    return data;
}

function capturedRequest(raw: unknown, admittedBytes: number): Invocation {
    const invalidRequest = (path: string, message = 'Supply a complete bounded Tool or close invocation.'): never =>
        fail(Object.freeze({ code: 'INVOCATION_INVALID', message, path }));
    try {
        const data = copyJson(raw, { ...requestLimits, maxApproxBytes: admittedBytes });
        if (!jsonObject(data) || !nonEmpty(data.invocationId) || !isAppId(data.appId)) throw new TypeError();
        const common = { invocationId: data.invocationId, appId: data.appId };
        const fields = ['kind', 'invocationId', 'appId'];
        if (data.kind === 'tool' && Object.hasOwn(data, 'input'))
            invalidRequest('$.input', 'Supply business parameters in args and identify Ref slots in refSlots.');
        if (data.kind === 'tool' && (!Object.hasOwn(data, 'viewId') || !nonEmpty(data.viewId)))
            invalidRequest('$.viewId', 'Supply the receiving View ID in viewId.');
        if (data.kind === 'tool' && exactFields(data, [...fields, 'toolId', 'viewId', 'args',
            ...(Object.hasOwn(data, 'refSlots') ? ['refSlots'] : [])]) &&
            nonEmpty(data.toolId) && nonEmpty(data.viewId) && jsonObject(data.args)) {
            const slots = data.refSlots;
            if (slots !== undefined && !Array.isArray(slots)) return invalidRequest('$.refSlots', 'Supply an array of Ref slots.');
            for (const [index, slot] of (slots ?? []).entries()) {
                if (typeof slot !== 'string')
                    return invalidRequest('$.refSlots[' + index + ']', 'Supply a string path relative to args.');
            }
            return Object.freeze({ ...common, kind: 'tool', toolId: data.toolId, viewId: data.viewId, args: data.args,
                ...(slots?.length ? { refSlots: slots as readonly string[] } : {}) });
        }
        if (data.kind === 'closeView' && exactFields(data, [...fields, 'viewId']) && nonEmpty(data.viewId))
            return Object.freeze({ ...common, kind: 'closeView', viewId: data.viewId });
        throw new TypeError();
    } catch (error) {
        if (error instanceof InteractionFailure) throw error;
        return invalidRequest(isSnapshotDataError(error) ? error.path.slice(0, 512) : '$');
    }
}

const monotonicMs = (): number => globalThis.performance.now();
const defaultRetentionNow = (): number => Math.floor(globalThis.performance.now());

type Wait = { readonly deadline?: number; readonly signal?: CancellationSignal; timedOut?: boolean };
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
    return { ...(timeoutMs === undefined ? {} : { deadline: monotonicMs() + timeoutMs }),
        ...(signal === undefined ? {} : { signal }) };
}

function waitEnded(wait: Wait): boolean {
    return wait.timedOut === true || wait.signal?.aborted === true || (wait.deadline !== undefined && monotonicMs() >= wait.deadline);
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
        const onTimeout = () => {
            wait.timedOut = true;
            cancel();
        };
        if (waitEnded(wait) || stopped?.aborted) { cancel(); return; }
        unsubscribe = subscribe(finish);
        if (done) { unsubscribe?.(); return; }
        if (wait.deadline !== undefined) timer = setTimeout(onTimeout, Math.max(0, Math.ceil(wait.deadline - monotonicMs())));
        try { wait.signal?.addEventListener('abort', cancel, { once: true }); }
        catch { cancel(); return; }
        if (done) return;
        stopped?.addEventListener('abort', cancel, { once: true });
        if (waitEnded(wait) || stopped?.aborted) cancel();
    });
}

type LiveReceipt = Readonly<{ receipt: Receipt; bytes: number }>;

interface Entry {
    readonly metadata: ReceiptMetadata;
    readonly locator: ReceiptLocator;
    readonly turn: symbol;
    fingerprint?: string;
    terminal?: Receipt['status'];
    receipt?: Receipt;
    expiresAt: number;
    bytes: number;
    readonly waiters: Set<(live: LiveReceipt | undefined) => void>;
    readonly recordBytes: number;
}

type LocalRetention = AppInteractionSource['execution'];
type SampleProjection = (signal: CancellationSignal) => Promise<(Readonly<{ status: 'sampled'; hold: SnapshotHold; execution: ExecutionResolver }>) |
    Readonly<{ status: 'rejected'; issue: Issue }>>;
type CommonConfig = Readonly<Omit<AppInteractionSource, 'execution'> & {
    /** Receipt retention clock. Wait deadlines use the platform clock and timers. */
    now?: () => number;
    canExposeTools?: () => boolean;
    checkDispatch?: (source: InvocationContext['source'], input: JsonObject | undefined, context: JsonObject | undefined) => void;
}>;
type LocalConfig = CommonConfig & { readonly execution: LocalRetention; readonly sampleProjection?: never };
type HostedConfig = LocalConfig |
    (CommonConfig & { readonly execution?: never; readonly sampleProjection: SampleProjection });

function assembleAppInteraction(store: SnapshotStore & AppIdentityReader, options: HostedConfig) {
    // Capture trusted adapter functions once. Policy objects may hold live services.
    const { policy, appId, instanceId, retain, sampleProjection, canExposeTools, checkDispatch, now } = (() => {
        try {
            const config = dataProperties(options, ['appId', 'instanceId', 'policy'], ['execution', 'sampleProjection', 'now', 'canExposeTools', 'checkDispatch']);
            if (typeof store?.readAppIdentity !== 'function' || !isAppId(config.appId) || !nonEmpty(config.instanceId) ||
                (config.now !== undefined && typeof config.now !== 'function') ||
                (config.canExposeTools !== undefined && typeof config.canExposeTools !== 'function') ||
                (config.checkDispatch !== undefined && typeof config.checkDispatch !== 'function') ||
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
                canExposeTools: config.canExposeTools?.bind(options), checkDispatch: config.checkDispatch?.bind(options),
                now: config.now?.bind(options) ?? defaultRetentionNow };
        } catch { throw new TypeError('Invalid App interaction configuration'); }
    })();

    let closed = false;
    let dispatchIssue: Issue | undefined;
    let cleanupIssue: Issue | undefined;
    const operations = createSnapshotOperations(store, appId, instanceId, () => !closed);
    const records = new Map<string, Entry>();
    const expiring = new Set<Entry>();
    const retired = new Set<Entry>();
    const pendingTasks = new Map<AbortController, 'authorize' | 'read' | 'project' | 'fingerprint'>();
    let active: { entry: Entry; controller: AbortController; release(): void } | undefined;
    let receiptBytes = 0, retiredBytes = 0, lastNow = -1;
    let workBytes = 0, pendingWork = 0, recordBytes = 0;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let scheduledExpiry: number | undefined;
    let finishClose: (() => void) | undefined;
    const closedCompletion = new Promise<void>(resolve => { finishClose = resolve; });

    function reserveWork(bytes: number): () => void {
        if (pendingWork >= maxPendingWork || bytes > maxWorkBytes - workBytes) fail(capacity);
        workBytes += bytes;
        pendingWork++;
        return () => {
            workBytes -= bytes;
            pendingWork--;
        };
    }

    function settleClose() {
        if (closed && !active && pendingTasks.size === 0) {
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
        if (entry.fingerprint === undefined && entry !== active?.entry && records.delete(entry.locator.invocationId))
            recordBytes -= entry.recordBytes;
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
        if (closed) return;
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
        const receipt = Object.freeze({ ...entry.locator, admitted: true as const, ...outcome });
        let live: LiveReceipt | undefined;
        if (!closed) {
            try {
                const bytes = measureJson(receipt, EXECUTION_ALLOCATION_LIMITS);
                live = Object.freeze({ receipt, bytes });
                const time = expire();
                const validClock = !closed && time !== undefined && Number.isSafeInteger(time + receiptTtlMs);
                if (validClock) {
                    for (const previous of retired) {
                        if (bytes <= maxReceiptBytes - receiptBytes) break;
                        dropBody(previous);
                    }
                    if (bytes <= maxReceiptBytes - receiptBytes) {
                        entry.receipt = receipt;
                        entry.expiresAt = time + receiptTtlMs;
                        entry.bytes = bytes;
                        receiptBytes += bytes;
                        expiring.add(entry);
                        if (entry.fingerprint === undefined) {
                            retired.add(entry);
                            retiredBytes += bytes;
                            trimRetired();
                        }
                        scheduleExpiry(time);
                    }
                }
            } catch {
                // Over-budget receipts cannot be delivered; retention failures never suppress an already-measured live receipt.
            }
        }
        for (const wake of entry.waiters) wake(closed ? undefined : live);
    }

    async function execute(task: NonNullable<typeof active>, handler: ExecutionBinding['execute'], context: InvocationContext, viewContext?: JsonObject) {
        let result: ExecutionMapping;
        try { result = mapExecutionFact(await handler(context, viewContext)); }
        catch { result = unknownOutcome; }
        try { finish(task.entry, result); }
        finally {
            releaseOwned(task.release);
            active = undefined;
            if (!task.entry.receipt && task.entry.fingerprint === undefined) dropBody(task.entry);
            settleClose();
        }
    }

    async function requestFingerprint(request: CapturedInvocation, wait: Wait): Promise<string | typeof interrupted> {
        // Account for the canonical string, UTF-8 buffer and native digest input before encoding.
        let size: number;
        try {
            size = measureWireJson(request, { ...requestLimits, maxCanonicalBytes: Math.floor((maxWorkBytes - workBytes) / 4) });
        } catch { return fail(capacity); }
        const releaseWork = reserveWork(size * 4);
        let bytes: Uint8Array<ArrayBuffer>;
        try { bytes = new TextEncoder().encode(canonicalJson(request as unknown as JsonValue)); }
        catch (error) { releaseWork(); throw error; }
        const controller = new AbortController();
        pendingTasks.set(controller, 'fingerprint');
        const settled = (async () => {
            try {
                const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
                return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
            } catch { return undefined; }
            finally {
                releaseWork();
                pendingTasks.delete(controller);
                settleClose();
            }
        })();
        const fingerprint = await waitFor<string | undefined>(wait,
            complete => { void settled.then(complete); }, controller.signal);
        if (fingerprint === undefined) fail(internal);
        return fingerprint;
    }

    async function permission(kind: 'authorize' | 'read', wait: Wait,
        check: (signal: CancellationSignal) => boolean | Promise<boolean>, charge = 0): Promise<boolean | typeof policyFailed | typeof interrupted> {
        if (closed || waitEnded(wait)) return interrupted;
        const releaseWork = reserveWork(charge);
        const controller = new AbortController();
        pendingTasks.set(controller, kind);
        const settled: Promise<boolean | typeof policyFailed> = (async () => {
            try { return await check(controller.signal) === true; }
            catch { return policyFailed; }
            finally {
                releaseWork();
                pendingTasks.delete(controller);
                settleClose();
            }
        })();
        const decision = await waitFor<boolean | typeof policyFailed>(wait,
            complete => { void settled.then(complete); }, controller.signal);
        if (decision === interrupted) controller.abort();
        return decision;
    }

    async function allowRead(entry: Entry, wait: Wait, live?: LiveReceipt): Promise<boolean> {
        const canFindOriginal = () => live !== undefined || records.get(entry.locator.invocationId) === entry;
        if (closed || !canFindOriginal()) return false;
        const charge = live !== undefined ? live.bytes : entry.receipt !== undefined ? entry.bytes : entry.recordBytes;
        const decision = await permission('read', wait, signal => policy.canReadReceipt(entry.metadata, signal), charge);
        expire();
        return decision === true && !closed && !waitEnded(wait) && canFindOriginal();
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
            let live: LiveReceipt | undefined;
            if (entry.terminal === undefined) {
                if (!newlyAdmitted && !await allowRead(entry, wait)) return resultUnavailable;
                if (entry.terminal === undefined) {
                    const releaseWaiter = reserveWork(0);
                    try {
                        const outcome = await waitFor<LiveReceipt | undefined>(wait, complete => {
                            entry.waiters.add(complete);
                            return () => entry.waiters.delete(complete);
                        });
                        if (outcome !== interrupted) live = outcome;
                    } finally { releaseWaiter(); }
                }
                if (entry.terminal === undefined) return Object.freeze({ ...entry.locator, status: 'pending', admitted: true });
            }
            if (!await allowRead(entry, wait, live)) return unavailable(newlyAdmitted);
            const result = live?.receipt ?? access(entry);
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
        let invocationId: string | undefined;
        let release: (() => void) | undefined, releaseRequest: (() => void) | undefined;
        let slotCharge = 0;
        try {
            let inputCharge: number;
            try {
                inputCharge = measureJson(raw, { ...requestLimits, maxApproxBytes: Math.min(requestLimits.maxApproxBytes, maxWorkBytes - workBytes) });
            } catch (error) {
                if (error instanceof JsonCopyLimitError) return fail(capacity);
                return fail(issue('INVOCATION_INVALID', 'Supply a complete JSON invocation.'));
            }
            releaseRequest = reserveWork(inputCharge);
            const captured = capturedRequest(raw, inputCharge);
            invocationId = captured.invocationId;
            let request: CapturedInvocation;
            if (captured.kind === 'tool') {
                const { refSlots, ...tool } = captured;
                const normalized = refSlots && normalizeRefSlots(refSlots, maxWorkBytes - workBytes);
                if (normalized?.status === 'rejected') fail(normalized.issue);
                if (normalized) {
                    // Normalization shares the request's work slot and quotes the
                    // remaining allocation before reserving its captured paths.
                    slotCharge = normalized.charge;
                    workBytes += slotCharge;
                }
                request = normalized ? { ...tool, refSlots: normalized.slots } : tool;
            } else request = captured;
            if (request.appId !== appId) fail(inactiveTurn);
            const wait = captureWait(options);
            // Preserve the fast refusal of a new request against an occupied or
            // unavailable App. Existing IDs still require the original dedup check.
            if (!turn.isCurrent() || turn.apps.get(appId) !== app) fail(inactiveTurn);
            if (!records.has(invocationId)) {
                checkAdmission(turn, app, wait);
                if (active) fail(busy);
            }
            // Native hashing can yield and cannot be cancelled. Ending this
            // wait does not release its actual work or authorize a late entry.
            const fingerprint = await requestFingerprint(request, wait);
            if (fingerprint === interrupted) {
                if (!turn.isCurrent() || turn.apps.get(appId) !== app) fail(inactiveTurn);
                if (records.has(invocationId)) return resultUnavailable;
                checkAdmission(turn, app, wait);
                fail(waitEndedBeforeAdmission);
            }
            const earlier = () => {
                if (!turn.isCurrent() || turn.apps.get(appId) !== app) fail(inactiveTurn);
                const original = records.get(request.invocationId);
                if (original && (original.turn !== turn.identity || original.fingerprint !== fingerprint)) fail(conflict);
                return original;
            };
            const now = expire();
            const original = earlier();
            if (original) return awaitReceipt(original, wait, false);
            if (closed) fail(appUnavailable);
            if (now === undefined) fail(issue('INVOCATION_CLOCK_INVALID', 'The App interaction clock is unavailable.'));
            checkAdmission(turn, app, wait);
            if (active) fail(busy);

            const selection = captureOperation(app, request);
            if (selection.status === 'rejected') fail(selection.issue);
            const { source } = selection;
            const viewContext = originalViewContext(app.snapshot, source.receiver.viewId);
            let dispatchCharge = 0;
            function checkOperation(input?: JsonObject, sourceCharge = 0) {
                try {
                    // Each repeated Ref position is visited before materializing a full argument tree or validating the business Schema.
                    dispatchCharge = measureJson({ ...source.receiver, appId, instanceId,
                        viewType: source.kind === 'tool' ? source.tool.viewType : source.viewType,
                        operation: source.kind, ...(source.kind === 'tool' ? { tool: source.tool.name, input } : {}),
                        ...(viewContext === undefined ? {} : { context: viewContext }) }, EXECUTION_ALLOCATION_LIMITS);
                    if (dispatchCharge + sourceCharge > maxWorkBytes - workBytes) fail(capacity);
                    checkDispatch?.(source, input, viewContext);
                } catch (error) {
                    if (error instanceof InteractionFailure) throw error;
                    fail(dispatchCapacity);
                }
            }
            let effectiveArgs: JsonObject = EMPTY_ARGS;
            let refSources = EMPTY_REFS;
            let sourceCharge = 0;
            const rawArgs = request.kind === 'tool' ? request.args : EMPTY_ARGS;
            if (request.kind === 'tool' && source.kind === 'tool') {
                const contract = getCapturedToolParameters(source.tool.inputSchema);
                if (!contract) return rejected(issue('TOOL_SCHEMA_UNAVAILABLE', 'The original Tool schema is unavailable.'), invocationId);
                const receiver = { appId, instanceId, ...source.receiver };
                const prepared = prepareViewTypeParameters(turn.apps, receiver, contract, rawArgs, request.refSlots, checkOperation);
                if (prepared.status === 'rejected') fail(prepared.issue);
                effectiveArgs = prepared.effectiveArgs;
                refSources = prepared.refSources;
                sourceCharge = prepared.sourceCharge;
            } else checkOperation();
            const context = { invocationId: request.invocationId, source, rawArgs, effectiveArgs, refSources };
            const decision = await permission('authorize', wait, signal => policy.authorize(Object.freeze({ ...context, signal })),
                inputCharge + dispatchCharge + sourceCharge);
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
            const entryCharge = 384 + 2 * (locator.invocationId.length + metadata.snapshotId.length +
                metadata.appId.length + metadata.instanceId.length + operation.viewId.length + operation.viewInstanceId.length +
                (operation.kind === 'tool' ? operation.toolId.length : 0));
            if (entryCharge > maxRecordBytes - recordBytes) {
                for (const previous of retired) {
                    dropBody(previous);
                    if (entryCharge <= maxRecordBytes - recordBytes) break;
                }
                if (entryCharge > maxRecordBytes - recordBytes) fail(capacity);
            }
            const releaseDispatch = reserveWork(inputCharge + dispatchCharge + sourceCharge);
            const controller = new AbortController();
            const entry: Entry = { metadata, locator, turn: turn.identity, fingerprint, expiresAt: 0, bytes: 0, waiters: new Set(),
                recordBytes: entryCharge };
            const releaseBinding = release;
            const task = { entry, controller, release() { try { releaseBinding(); } finally { releaseDispatch(); } } };
            release = undefined;
            records.set(request.invocationId, entry);
            recordBytes += entryCharge;
            active = task;
            // A transport may settle while send is on the stack. Register the
            // live waiter before entering it, independently of history storage.
            const response = awaitReceipt(entry, wait, true);
            void execute(task, executeOriginal, Object.freeze({ ...context, signal: controller.signal }), viewContext);
            return response;
        } catch (error) { return rejected(error instanceof JsonCopyLimitError ? capacity : problem(error), invocationId); }
        finally {
            if (release) releaseOwned(release);
            workBytes -= slotCharge;
            releaseRequest?.();
        }
    }

    async function observe(signal: CancellationSignal): Promise<SampleResult> {
        if (signal.aborted) return observeRejected(inactiveTurn);
        if (!operations.isLive()) return observeRejected(appUnavailable);
        let releaseWork: () => void;
        try { releaseWork = reserveWork(0); } catch { return observeRejected(capacity); }
        const controller = new AbortController();
        pendingTasks.set(controller, 'project');
        let reservation: SnapshotReservation | undefined;
        let cancelledCleanup = noCleanupIssues;
        const cancel = () => {
            if (reservation) cancelledCleanup = operations.cancel(reservation);
            controller.abort();
        };
        const cancelled = (releases = noCleanupIssues): SampleResult => {
            const issues = [...cancelledCleanup, ...releases, ...(reservation ? operations.abandon(reservation) : [])];
            cleanupIssue ??= issues[0];
            return Object.freeze({ status: 'rejected', issue: inactiveTurn,
                ...(issues.length ? { cleanupIssues: Object.freeze(issues) } : {}) });
        };
        signal.addEventListener('abort', cancel, { once: true });
        try {
            const sample = sampleProjection ? await sampleProjection(signal) : undefined;
            if (sample?.status === 'rejected') return sample;
            if (signal.aborted) return cancelled(sample ? collectCleanup([() => sample.hold.release()]) : noCleanupIssues);
            const begun = operations.begin(sample ?? ((snapshot, sourceEpoch) => retain!({ snapshot, sourceEpoch })));
            if (begun.status === 'rejected') return begun;
            reservation = begun.reservation;
            if (signal.aborted) return cancelled();
            const grant = await policy.project(Object.freeze({ source: begun.source, signal: controller.signal }));
            if (signal.aborted) return cancelled();
            return operations.complete(reservation, grant, canExposeTools);
        } catch (error) { return signal.aborted ? cancelled() : observeRejected(problem(error)); }
        finally {
            signal.removeEventListener('abort', cancel);
            if (reservation) {
                const issues = operations.abandon(reservation);
                cleanupIssue ??= issues[0];
            }
            releaseWork();
            pendingTasks.delete(controller);
            settleClose();
        }
    }

    function stats() {
        return Object.freeze({
            closed, activeInvocations: active ? 1 : 0,
            activeReads: [...pendingTasks.values()].filter(kind => kind === 'read').length,
            activeAuthorizations: [...pendingTasks.values()].filter(kind => kind === 'authorize').length,
            activeProjects: [...pendingTasks.values()].filter(kind => kind === 'project').length,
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
                    timeout = undefined;
                    scheduledExpiry = undefined;
                    for (const controller of pendingTasks.keys()) controller.abort();
                    active?.controller.abort();
                    settleClose();
                }
            }
            return stats();
        },
        whenClosed: () => closedCompletion,
    });

    registerRequestSource(interaction, { appId, instanceId, observe, invoke, isLive: operations.isLive, retireTurn });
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
