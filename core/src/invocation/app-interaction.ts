import { copyJson, isSnapshotDataError, JsonCopyLimitError, measureJson } from '../snapshot/json.js';
import { originalViewContext } from '../snapshot/store.js';
import { plainConfigObject } from '../snapshot/projection-limits.js';
import { EXECUTION_ALLOCATION_LIMITS, INVOCATION_INPUT_LIMITS } from '../snapshot/snapshot-support.js';
import type { AppIdentityReader, JsonObject, SnapshotHold, SnapshotStore } from '../snapshot/types.js';
import { isAppId } from '../snapshot/types.js';
import type { RefPath } from '../tool/ref-path.js';
import { getCapturedToolParameters } from '../tool/tool-parameters.js';
import { normalizeRefSlots, prepareViewTypeParameters, type SnapshotValueRefSource } from '../tool/snapshot-value-arguments.js';
import { collectCleanup, createSnapshotOperations, noCleanupIssues, previewCommittedApp, type SampleResult } from './snapshot-sampling.js';
import { captureOperation, registerRequestSource, type BoundTurn, type SelectedApp } from './request-sources.js';
import { exactFields, jsonObject, mapExecutionFact, unknownOutcome, type ExecutionMapping } from './invocation-outcome.js';
import type {
    AppInteractionSource, CancellationSignal, ExecutionBinding, ExecutionResolver, InstanceInteraction,
    Invocation, InvocationContext, InvokeResult, Issue, Receipt, ReceiptAccess, ReceiptLocator, ReceiptLookup, WaitOptions,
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
const stoppedSampling = issue('APP_STOPPED', 'The App stopped before returning the sample.');
const resultUnavailable = Object.freeze({ status: 'unavailable' as const,
    issue: issue('RESULT_UNAVAILABLE', 'The original receipt is unavailable.') });
const internal = issue('INVOCATION_INTERNAL_ERROR', 'The App interaction could not be completed.');
const inactiveTurn = issue('TURN_NOT_ACTIVE', 'Use the current adopted Desktop turn.');
const busy = issue('INVOCATION_BUSY', 'This App already has work in flight.');
const capacity = issue('INVOCATION_CAPACITY', 'The App has insufficient capacity for another outstanding request or receipt record.');
const dispatchCapacity = issue('REF_ARGUMENT_BUDGET_EXCEEDED', 'The complete operation exceeds available execution resources.');
const alreadyAdmitted = issue('INVOCATION_ALREADY_ADMITTED',
    'This invocation was already admitted in this Turn. Read its original receipt before deciding what to do next.');
const waitEndedBeforeAdmission = issue('INVOCATION_WAIT_ENDED', 'The wait ended before this invocation was admitted.');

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
// above that bound before looking them up without encoding a second copy.
const validLookupId = (value: unknown): value is string => nonEmpty(value) && value.length < requestLimits.maxApproxBytes;

function dataProperties(raw: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
    const data = plainConfigObject(raw, [...required, ...optional], '$');
    if (required.some(key => !Object.hasOwn(data, key))) throw new TypeError('Missing required field');
    return data;
}

function captureEnvelope(raw: unknown): Record<string, unknown> & Pick<Invocation, 'appId' | 'invocationId'> {
    let data: Record<string, unknown>;
    try {
        data = dataProperties(raw, ['kind', 'appId', 'invocationId'], ['viewId', 'toolId', 'args', 'refSlots', 'input']);
    } catch { return fail(invalidRequest('$')); }
    if (!validLookupId(data.invocationId) || !isAppId(data.appId)) return fail(invalidRequest('$'));
    const { appId, invocationId, kind, viewId } = data;
    const base = ['kind', 'appId', 'invocationId', 'viewId'];
    if (kind === 'tool') {
        if (Object.hasOwn(data, 'input'))
            return fail(invalidRequest('$.input', 'Supply business parameters in args and identify Ref slots in refSlots.'));
        if (!nonEmpty(viewId)) return fail(invalidRequest('$.viewId', 'Supply the receiving View ID in viewId.'));
        if (nonEmpty(data.toolId) && exactFields(data, [...base, 'toolId', 'args',
            ...(Object.hasOwn(data, 'refSlots') ? ['refSlots'] : [])])) return { ...data, appId, invocationId };
    } else if (kind === 'closeView' && nonEmpty(viewId) && exactFields(data, base)) {
        return { ...data, appId, invocationId };
    }
    return fail(invalidRequest('$'));
}

function invalidRequest(path: string, message = 'Supply a complete bounded Tool or close invocation.'): Issue {
    return Object.freeze({ code: 'INVOCATION_INVALID', message, path });
}

function capturedRequest(envelope: ReturnType<typeof captureEnvelope>, admittedBytes: number): Invocation {
    try {
        const data = copyJson(envelope, { ...requestLimits, maxApproxBytes: admittedBytes });
        if (!jsonObject(data)) return fail(invalidRequest('$'));
        const { appId, invocationId } = envelope;
        if (data.kind === 'closeView') return Object.freeze({ kind: 'closeView', appId, invocationId, viewId: data.viewId as string });
        if (!jsonObject(data.args)) return fail(invalidRequest('$'));
        const slots = data.refSlots;
        if (slots !== undefined && !Array.isArray(slots)) return fail(invalidRequest('$.refSlots', 'Supply an array of Ref slots.'));
        for (const [index, slot] of (slots ?? []).entries()) {
            if (typeof slot !== 'string') return fail(invalidRequest('$.refSlots[' + index + ']', 'Supply a string path relative to args.'));
        }
        return Object.freeze({ appId, invocationId, kind: 'tool', toolId: data.toolId as string, viewId: data.viewId as string,
            args: data.args, ...(slots?.length ? { refSlots: slots as readonly string[] } : {}) });
    } catch (error) {
        if (error instanceof InteractionFailure) throw error;
        return fail(invalidRequest(isSnapshotDataError(error) ? error.path.slice(0, 512) : '$'));
    }
}

const monotonicMs = (): number => globalThis.performance.now();
const defaultRetentionNow = (): number => Math.floor(globalThis.performance.now());

type Wait = { readonly deadline?: number; readonly signal?: CancellationSignal };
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
    return wait.signal?.aborted === true || (wait.deadline !== undefined && monotonicMs() >= wait.deadline);
}

const pending = (locator: ReceiptLocator) => Object.freeze({ ...locator, status: 'pending' as const, admitted: true as const });
const admittedUnavailable = (locator: ReceiptLocator) => Object.freeze({ ...locator, admitted: true as const, ...resultUnavailable });

/**
 * Attach the caller's signal before admission, then register only a local waiter with the accepted execution.
 * Pre-admission checks enforce monotonic deadlines strictly; once admitted, first delivery settles to whichever
 * occurs first between wait termination (`pending`) and a bounded terminal `Receipt` (including synchronous
 * execution that finishes before the macrotask timer fires).
 */
function prepareFirstDelivery(wait: Wait, locator: ReceiptLocator) {
    let resolve!: (result: InvokeResult) => void;
    const outcome = new Promise<InvokeResult>(done => { resolve = done; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let detach: (() => void) | undefined;
    let aborted = false, listening = false;
    function dispose() {
        clearTimeout(timer);
        if (listening) {
            listening = false;
            try { wait.signal?.removeEventListener('abort', cancel); }
            catch { /* A caller's signal cleanup cannot prevent ending this wait. */ }
        }
    }
    function finish(result: InvokeResult) {
        const unregister = detach;
        if (!unregister) return;
        detach = undefined;
        unregister();
        resolve(result);
        dispose();
    }
    function cancel() {
        aborted = true;
        finish(pending(locator));
    }
    if (wait.deadline !== undefined)
        timer = setTimeout(cancel, Math.max(0, Math.ceil(wait.deadline - monotonicMs())));
    if (wait.signal) {
        listening = true;
        try { wait.signal.addEventListener('abort', cancel, { once: true }); }
        catch { aborted = true; }
    }
    return {
        result: outcome,
        aborted: () => aborted,
        attach(unregister: () => void) { detach = unregister; },
        deliver(receipt?: Receipt) { finish(receipt ?? admittedUnavailable(locator)); },
        dispose,
    };
}

interface TurnRecords {
    readonly id: string;
    readonly calls: Map<string, Entry | null>;
    retired: boolean;
}

interface Entry {
    readonly locator: ReceiptLocator;
    readonly bucket: TurnRecords;
    terminal?: Receipt['status'];
    receipt?: Receipt;
    expiresAt: number;
    bytes: number;
}

const entryOverhead = 288;
const markerCharge = (invocationId: string) => 96 + 2 * invocationId.length;
const bucketCharge = (turnId: string) => 128 + 2 * turnId.length;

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
    const { appId, instanceId, retain, sampleProjection, canExposeTools, checkDispatch, now } = (() => {
        try {
            const config = dataProperties(options, ['appId', 'instanceId'], ['execution', 'sampleProjection', 'now', 'canExposeTools', 'checkDispatch']);
            if (typeof store?.readAppIdentity !== 'function' || !isAppId(config.appId) || !nonEmpty(config.instanceId) ||
                (config.now !== undefined && typeof config.now !== 'function') ||
                (config.canExposeTools !== undefined && typeof config.canExposeTools !== 'function') ||
                (config.checkDispatch !== undefined && typeof config.checkDispatch !== 'function') ||
                Object.hasOwn(config, 'execution') === Object.hasOwn(config, 'sampleProjection')) throw new TypeError();
            let retain: LocalRetention['retain'] | undefined, sampleProjection: SampleProjection | undefined;
            if (Object.hasOwn(config, 'execution')) {
                const adapter = dataProperties(config.execution, ['retain']);
                if (typeof adapter.retain !== 'function') throw new TypeError();
                retain = adapter.retain.bind(config.execution);
            } else {
                if (typeof config.sampleProjection !== 'function') throw new TypeError();
                sampleProjection = config.sampleProjection.bind(options);
            }
            return { appId: config.appId, instanceId: config.instanceId, retain, sampleProjection,
                canExposeTools: config.canExposeTools?.bind(options), checkDispatch: config.checkDispatch?.bind(options),
                now: config.now?.bind(options) ?? defaultRetentionNow };
        } catch { throw new TypeError('Invalid App interaction configuration'); }
    })();

    let closed = false;
    let dispatchIssue: Issue | undefined;
    let cleanupIssue: Issue | undefined;
    const operations = createSnapshotOperations(store, appId, instanceId, () => !closed);
    const records = new Map<string, TurnRecords>();
    const expiring = new Set<Entry>();
    const retired = new Set<Entry>();
    const pendingTasks = new Set<AbortController>();
    let active: { entry: Entry; controller: AbortController; deliver?(receipt?: Receipt): void; release(): void } | undefined;
    let receiptBytes = 0, retiredBytes = 0, lastNow = -1;
    let workBytes = 0, pendingWork = 0, recordBytes = 0, receiptEntries = 0;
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

    function forget(bucket: TurnRecords, invocationId: string) {
        const entry = bucket.calls.get(invocationId);
        if (!bucket.calls.delete(invocationId)) return;
        receiptEntries--;
        recordBytes -= markerCharge(invocationId) + (entry ? entryOverhead : 0);
        if (bucket.calls.size === 0) {
            records.delete(bucket.id);
            recordBytes -= bucketCharge(bucket.id);
        }
    }

    function dropBody(entry: Entry) {
        if (entry.receipt) {
            expiring.delete(entry);
            if (retired.delete(entry)) retiredBytes -= entry.bytes;
            receiptBytes -= entry.bytes;
            entry.bytes = 0;
            entry.receipt = undefined;
        }
        if (entry === active?.entry) return;
        const { bucket, locator: { invocationId } } = entry;
        if (bucket.retired) forget(bucket, invocationId);
        else if (bucket.calls.get(invocationId) === entry) {
            bucket.calls.set(invocationId, null);
            recordBytes -= entryOverhead;
        }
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

    function retireTurn(turnId: string) {
        const bucket = records.get(turnId);
        if (!bucket || bucket.retired) return;
        bucket.retired = true;
        for (const [invocationId, entry] of bucket.calls) {
            if (!entry) forget(bucket, invocationId);
            else if (entry.receipt) {
                retired.add(entry);
                retiredBytes += entry.bytes;
            } else dropBody(entry);
        }
        trimRetired();
    }

    function finish(entry: Entry, outcome: ExecutionMapping) {
        if (entry.terminal !== undefined) return;
        entry.terminal = outcome.status;
        const receipt = Object.freeze({ ...entry.locator, admitted: true as const, ...outcome });
        let live: Receipt | undefined;
        if (!closed) {
            try {
                const bytes = measureJson(receipt, EXECUTION_ALLOCATION_LIMITS);
                live = receipt;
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
                        if (entry.bucket.retired) {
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
        if (active?.entry === entry) active.deliver?.(closed ? undefined : live);
    }

    async function execute(task: NonNullable<typeof active>, handler: ExecutionBinding['execute'], context: InvocationContext, viewContext?: JsonObject) {
        let result: ExecutionMapping;
        try { result = mapExecutionFact(await handler(context, viewContext)); }
        catch { result = unknownOutcome; }
        try { finish(task.entry, result); }
        finally {
            releaseOwned(task.release);
            active = undefined;
            if (!task.entry.receipt) dropBody(task.entry);
            settleClose();
        }
    }

    async function readReceipt(lookup: ReceiptLookup, options?: WaitOptions): Promise<ReceiptAccess> {
        try {
            if (closed) return resultUnavailable;
            const { turnId, invocationId } = dataProperties(lookup, ['turnId', 'invocationId']);
            if (!nonEmpty(turnId) || turnId.length > 128 || !validLookupId(invocationId)) return resultUnavailable;
            const wait = captureWait(options);
            expire();
            if (waitEnded(wait) || closed) return resultUnavailable;
            const entry = records.get(turnId)?.calls.get(invocationId);
            return entry?.receipt ?? (entry && entry.terminal === undefined ? pending(entry.locator) : resultUnavailable);
        } catch { return resultUnavailable; }
    }

    async function invoke(raw: unknown, options: WaitOptions | undefined, turn: BoundTurn, app: SelectedApp): Promise<InvokeResult> {
        let invocationId: string | undefined;
        let release: (() => void) | undefined, releaseRequest: (() => void) | undefined;
        let unboundDelivery: ReturnType<typeof prepareFirstDelivery> | undefined;
        let slotCharge = 0;
        try {
            const envelope = captureEnvelope(raw);
            const id = invocationId = envelope.invocationId;
            const turnId = turn.id;
            function recheck(wait?: Wait) {
                const elapsed = wait && waitEnded(wait);
                if (!turn.isCurrent() || turn.apps.get(appId) !== app || envelope.appId !== appId) fail(inactiveTurn);
                if (closed) fail(appUnavailable);
                if (records.get(turnId)?.calls.has(id)) fail(alreadyAdmitted);
                if (dispatchIssue) fail(dispatchIssue);
                if (!app.isRetained()) fail(appUnavailable);
                if (elapsed) fail(waitEndedBeforeAdmission);
                if (active) fail(busy);
            }
            recheck();
            const wait = captureWait(options);
            const time = expire();
            recheck(wait);
            if (time === undefined) fail(issue('INVOCATION_CLOCK_INVALID', 'The App interaction clock is unavailable.'));

            let inputCharge: number;
            try {
                inputCharge = measureJson(envelope, { ...requestLimits, maxApproxBytes: Math.min(requestLimits.maxApproxBytes, maxWorkBytes - workBytes) });
            } catch (error) {
                if (error instanceof JsonCopyLimitError) return fail(capacity);
                return fail(issue('INVOCATION_INVALID', 'Supply a complete JSON invocation.'));
            }
            releaseRequest = reserveWork(inputCharge);
            const captured = capturedRequest(envelope, inputCharge);
            let request: CapturedInvocation;
            if (captured.kind === 'tool') {
                const { refSlots, ...tool } = captured;
                const normalized = refSlots && normalizeRefSlots(refSlots, maxWorkBytes - workBytes);
                if (normalized?.status === 'rejected') fail(normalized.issue);
                if (normalized) {
                    slotCharge = normalized.charge;
                    workBytes += slotCharge;
                }
                request = normalized ? { ...tool, refSlots: normalized.slots } : tool;
            } else request = captured;
            recheck(wait);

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
            const context = { turnId, invocationId: id, source, rawArgs, effectiveArgs, refSources };
            recheck(wait);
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

            const locator: ReceiptLocator = Object.freeze({ appId, instanceId, turnId, invocationId: id });
            const delivery = unboundDelivery = prepareFirstDelivery(wait, locator);
            const available = app.isExecutable();
            // Everything that can reenter has returned. Verify the original slot before installing any admission state.
            recheck(wait);
            if (!available) fail(appUnavailable);
            if (delivery.aborted()) fail(waitEndedBeforeAdmission);

            const dispatchBytes = inputCharge + dispatchCharge + sourceCharge;
            if (pendingWork >= maxPendingWork || dispatchBytes > maxWorkBytes - workBytes) fail(capacity);
            const existingBucket = records.get(turnId);
            const charge = markerCharge(id) + entryOverhead + (existingBucket ? 0 : bucketCharge(turnId));
            if (charge > maxRecordBytes - recordBytes) {
                for (const previous of retired) {
                    dropBody(previous);
                    if (charge <= maxRecordBytes - recordBytes) break;
                }
                if (charge > maxRecordBytes - recordBytes) fail(capacity);
            }
            const controller = new AbortController();
            const releaseDispatch = reserveWork(dispatchBytes);
            const bucket: TurnRecords = existingBucket ?? { id: turnId, calls: new Map(), retired: false };
            const entry: Entry = { locator, bucket, expiresAt: 0, bytes: 0 };
            const releaseBinding = release;
            const task: NonNullable<typeof active> = { entry, controller, deliver: delivery.deliver,
                release() { try { releaseBinding(); } finally { releaseDispatch(); } } };
            release = undefined;
            records.set(turnId, bucket);
            bucket.calls.set(id, entry);
            receiptEntries++;
            recordBytes += charge;
            active = task;
            delivery.attach(() => { task.deliver = undefined; });
            unboundDelivery = undefined;
            void execute(task, executeOriginal, Object.freeze({ ...context, signal: controller.signal }), viewContext);
            return delivery.result;
        } catch (error) { return rejected(error instanceof JsonCopyLimitError ? capacity : problem(error), invocationId); }
        finally {
            unboundDelivery?.dispose();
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
        pendingTasks.add(controller);
        const cancel = () => controller.abort();
        const cancelled = (issues = noCleanupIssues): SampleResult => {
            cleanupIssue ??= issues[0];
            return Object.freeze({ status: 'rejected', issue: signal.aborted ? inactiveTurn : stoppedSampling,
                ...(issues.length ? { cleanupIssues: issues } : {}) });
        };
        try {
            signal.addEventListener('abort', cancel, { once: true });
            if (signal.aborted || controller.signal.aborted) return cancelled();
            const sample = sampleProjection ? await sampleProjection(controller.signal) : undefined;
            if (controller.signal.aborted)
                return cancelled(sample?.status === 'sampled' ? collectCleanup([() => sample.hold.release()]) : noCleanupIssues);
            if (sample?.status === 'rejected') return sample;
            const result = operations.sample(sample ?? ((snapshot, sourceEpoch) => retain!({ snapshot, sourceEpoch })),
                canExposeTools, controller.signal);
            if (controller.signal.aborted)
                return cancelled(result.status === 'observed' ? result.owner.release() : result.cleanupIssues);
            return result;
        } catch (error) { return controller.signal.aborted ? cancelled() : observeRejected(problem(error)); }
        finally {
            try { signal.removeEventListener('abort', cancel); }
            catch { /* Listener cleanup cannot prevent draining the work. */ }
            releaseWork();
            pendingTasks.delete(controller);
            settleClose();
        }
    }

    function stats() {
        return Object.freeze({
            closed, activeInvocations: active ? 1 : 0,
            receiptEntries, receiptContents: expiring.size, receiptBytes, retiredReceiptBytes: retiredBytes,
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
                    for (const bucket of records.values()) {
                        bucket.retired = true;
                        for (const [invocationId, entry] of bucket.calls) {
                            if (entry) dropBody(entry);
                            else forget(bucket, invocationId);
                        }
                    }
                    clearTimeout(timeout);
                    timeout = undefined;
                    scheduledExpiry = undefined;
                    for (const controller of pendingTasks) controller.abort();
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
