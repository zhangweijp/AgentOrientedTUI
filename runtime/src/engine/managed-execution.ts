import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson, checkWireJson, copyWireJson, type ExecutionOperationRef, type InvokeResult, type Issue, type JsonObject, type JsonValue } from '@aotui/core';
import type { ExecutionFact, InvocationContext } from '@aotui/core/host';
import type { AppExecutionIdentity, DispatchCall, ExecutionRecoveryResult, InvocationLocator, LateBackendReceipt, LifecycleFact, LifecyclePhaseEvidence, ReconcileBackendReceipt,
    ManagedRuntimeExecution, MatchingCapture, MatchingTarget, RuntimeDispatchEvidence, RuntimeFactCommit,
    RuntimeGateDecision, RuntimeToolFact } from '../spi/runtime/managed-execution.js';
import type { IDesktop } from '../spi/runtime/kernel.interface.js';

export const managedUnavailable = Object.freeze({ code: 'MANAGED_EXECUTION_UNAVAILABLE', message: 'The original managed execution binding is unavailable.' });
const storageIssue = Object.freeze({ code: 'EXECUTION_RECORD_UNCONFIRMED', message: 'The execution journal could not confirm the original record.' });
const missingMatch: MatchingCapture = Object.freeze({ mode: 'insufficient_evidence', issue: Object.freeze({
    code: 'MATCHING_TARGET_UNAVAILABLE', message: 'The original authorized target and complete arguments could not be established.',
}) });
const matchingLimits = { maxCanonicalBytes: 64 * 1024, maxNodes: 4096, maxDepth: 32 };
const retentionLimits = { maxCanonicalBytes: 64 * 1024 * 1024, maxNodes: 2_000_000, maxDepth: 128 };
const lifecycleOrigins = new WeakMap<object, ExecutionOperationRef>();
export function lifecycleOptions<T extends object>(options: T, operation?: ExecutionOperationRef): T {
    if (operation) lifecycleOrigins.set(options, operation);
    return options;
}
export function lifecycleOrigin(options?: object) { return options && lifecycleOrigins.get(options); }

export const desktopJournals = new WeakMap<IDesktop, ExecutionJournal>();

function boundedMatch(capture: MatchingCapture): MatchingCapture {
    try { return copyWireJson(capture, matchingLimits) as unknown as MatchingCapture; }
    catch { return { mode: 'insufficient_evidence', issue: { code: 'MATCHING_CAPTURE_LIMIT',
        message: 'The complete matching evidence exceeds its bounded representation.' } }; }
}

export function workerTarget(app: AppExecutionIdentity, source: InvocationContext['source'], context?: JsonObject): MatchingTarget {
    return { tool: source.kind === 'tool' ? { kind: 'view-tool', viewType: source.tool.viewType, toolName: source.tool.name } :
        { kind: 'system', operation: 'close_view' }, receiver: { scope: 'view', app, ...source.receiver },
        ...(context === undefined ? {} : { originalViewContext: context }) };
}

/** Selectors are represented by the original receiver, including the parsed Ref path. */
export function systemMatch(target: MatchingTarget, input: JsonObject): MatchingCapture {
    const { app_id, view_id, installation_id, address, ...args } = input;
    return boundedMatch({ mode: 'effective', target, effectiveArgs: args });
}

type Fact = RuntimeToolFact | LifecycleFact;
type RecordEntry = { readonly eventId: string; commit: RuntimeFactCommit };
type FactDetails = RuntimeToolFact extends infer T ? T extends RuntimeToolFact ?
    Omit<T, 'eventId' | 'operation' | 'locator' | 'matching' | 'callId' | 'publicToolName'> : never : never;

function validIssue(value: unknown): value is Issue {
    return !!value && typeof value === 'object' && 'code' in value && typeof value.code === 'string' &&
        'message' in value && typeof value.message === 'string';
}

/** One per Runtime. Only the original factual event can be replayed after storage recovery. */
export class ExecutionJournal {
    private readonly operations = new WeakMap<ExecutionOperationRef, ManagedCall>();
    private readonly backlog = new Map<string, { fact: Fact; record: RecordEntry; bytes: number }>();
    private readonly late = new Map<string, { receipt: LateBackendReceipt; bytes: number }>();
    private bufferedBytes = 0;
    private overflow = false;
    private sealed = false;
    private conflict?: Issue;
    private writing = false;

    constructor(readonly hooks: ManagedRuntimeExecution) {}
    get blocked() { return this.sealed || this.writing; }

    requireReconciliation(issue: Issue) { this.sealed = true; this.conflict ??= issue; }

    find(operation: ExecutionOperationRef) { return this.operations.get(operation); }
    begin(call: DispatchCall, names?: { callId: string; publicToolName: string }) {
        if (this.operations.has(call.operation)) return;
        let id: unknown;
        try { id = Object.getOwnPropertyDescriptor(call.operation, 'operationId')?.value; } catch { return; }
        if (typeof id !== 'string' || !id.length || id.length > 1024) return;
        // Retain only the opaque durable identifier, never caller-owned mutable intent data.
        const operation = Object.freeze({ operationId: id });
        const owner = new ManagedCall(this, call, operation, names);
        this.operations.set(operation, owner);
        this.operations.set(call.operation, owner);
        return owner;
    }

    arm(input: RuntimeDispatchEvidence | LifecyclePhaseEvidence): Issue | undefined {
        if (this.blocked) return storageIssue;
        this.writing = true;
        try {
            const reply: RuntimeGateDecision = 'entry' in input ? this.hooks.armDispatch(input) : this.hooks.armLifecyclePhase(input);
            if (reply?.status === 'armed' && typeof reply.authorizationRef === 'string' && reply.authorizationRef.length)
                return this.sealed ? storageIssue : undefined;
            if (reply?.status === 'rejected' && validIssue(reply.issue)) return reply.issue;
        } catch { /* A thrown or malformed arm has no usable authorization. */ }
        finally { this.writing = false; }
        this.sealed = true;
        return storageIssue;
    }

    private write(fact: Fact): RuntimeFactCommit {
        if (!this.writing) {
            this.writing = true;
            try {
                const reply = this.hooks.recordExecutionFact(fact);
                if (reply?.status === 'committed' && typeof reply.recordRef === 'string' && reply.recordRef.length)
                    return Object.freeze({ status: 'committed', recordRef: reply.recordRef });
                if (reply?.status === 'unconfirmed' && validIssue(reply.issue))
                    return Object.freeze({ status: 'unconfirmed', issue: reply.issue });
            } catch { /* Keep the event under its original identity. */ }
            finally { this.writing = false; }
        }
        return { status: 'unconfirmed', issue: storageIssue };
    }

    record(fact: Fact): RecordEntry {
        const record = { eventId: fact.eventId, commit: this.write(fact) };
        if (record.commit.status === 'committed') return record;
        this.sealed = true;
        try {
            if (this.backlog.size + this.late.size >= 256) throw new RangeError();
            checkWireJson(fact, { ...retentionLimits, maxCanonicalBytes: retentionLimits.maxCanonicalBytes - this.bufferedBytes });
            const bytes = Buffer.byteLength(JSON.stringify(fact));
            this.backlog.set(fact.eventId, { fact, record, bytes });
            this.bufferedBytes += bytes;
        } catch { this.overflow = true; }
        return record;
    }

    retainLate(target: AppExecutionIdentity, backendRequestId: string, result: ExecutionFact) {
        this.sealed = true;
        const eventId = createHash('sha256').update(backendRequestId).update('\0').update(target.instanceId).update('\0')
            .update(canonicalJson(result as unknown as JsonValue)).digest('hex');
        if (this.late.has(eventId)) return;
        const receipt = Object.freeze({ eventId, target, backendRequestId, result });
        try {
            if (this.backlog.size + this.late.size >= 256) throw new RangeError();
            checkWireJson(receipt, { ...retentionLimits, maxCanonicalBytes: retentionLimits.maxCanonicalBytes - this.bufferedBytes });
            const bytes = Buffer.byteLength(JSON.stringify(receipt));
            this.late.set(eventId, { receipt, bytes });
            this.bufferedBytes += bytes;
        } catch { this.overflow = true; }
    }

    retry(reconcile?: ReconcileBackendReceipt): ExecutionRecoveryResult {
        if (this.writing) return { status: 'unconfirmed', issue: storageIssue };
        for (const [id, entry] of this.backlog) {
            entry.record.commit = this.write(entry.fact);
            if (entry.record.commit.status === 'unconfirmed') return entry.record.commit;
            this.backlog.delete(id);
            this.bufferedBytes -= entry.bytes;
        }
        for (const [eventId, {receipt, bytes}] of this.late) {
            this.writing = true;
            try {
                const proof = reconcile?.(receipt);
                if (!proof || proof.status === 'unconfirmed' || !proof.recordRef || !['duplicate', 'conflict'].includes(proof.status))
                    return this.pendingLate();
                if (proof.status === 'conflict') this.requireReconciliation({code: 'EXECUTION_FACT_CONFLICT',
                    message: 'The original durable operation has conflicting terminal receipts.'});
                this.late.delete(eventId);
                this.bufferedBytes -= bytes;
            } catch { return this.pendingLate(); }
            finally { this.writing = false; }
        }
        if (this.overflow) return { status: 'unconfirmed', issue: { code: 'EXECUTION_EVIDENCE_CAPACITY',
            message: 'Offline reconciliation is required for evidence exceeding the recovery buffer.' } };
        if (this.conflict) return { status: 'unconfirmed', issue: this.conflict };
        this.sealed = false;
        return { status: 'ready' };
    }

    private pendingLate(): ExecutionRecoveryResult {
        return Object.freeze({ status: 'unconfirmed', issue: { code: 'LATE_RECEIPT_RECONCILIATION_REQUIRED',
            message: 'Match these late replies to their durable dispatch and first terminal record before resuming.' },
            backendReceipts: Object.freeze([...this.late.values()].map(entry => entry.receipt)) });
    }
}

export class ManagedCall {
    matching = missingMatch;
    locator?: InvocationLocator;
    nativeCloseViewInput?: JsonObject;
    delivery?: RecordEntry;
    attempted = false;
    private armed = false;
    private readonly terminalDigests = new Set<string>();
    private readonly records = new Map<RuntimeToolFact['kind'], RecordEntry>();

    constructor(private readonly journal: ExecutionJournal, readonly call: DispatchCall, readonly operation: ExecutionOperationRef,
        readonly names?: { callId: string; publicToolName: string }) {}

    captureRaw(target: MatchingTarget, rawArgs: JsonObject, refSlots: readonly string[]) {
        this.matching = boundedMatch({ mode: 'raw_rejected', target, rawArgs, refSlots, originalTurnId: this.call.turnId });
    }

    arm(input: RuntimeDispatchEvidence): Issue | undefined {
        if (this.armed || this.records.size || input.desktopId !== this.call.desktopId || input.turnId !== this.call.turnId ||
            input.invocationId !== this.call.invocationId || input.operation !== this.call.operation) return managedUnavailable;
        if (input.entry === 'worker') {
            const target = workerTarget(input.target, input.source, input.originalViewContext);
            this.matching = input.source.kind === 'tool'
                ? boundedMatch({ mode: 'effective', target, effectiveArgs: input.effectiveArgs })
                : systemMatch(target, input.nativeCloseViewInput ?? input.effectiveArgs);
        } else if (input.entry === 'native-local') {
            this.matching = systemMatch({ tool: { kind: 'system', operation: input.kind }, receiver: input.target,
                ...(input.originalViewContext === undefined ? {} : { originalViewContext: input.originalViewContext }) }, input.effectiveArgs);
        } else {
            this.matching = systemMatch({ tool: { kind: 'system', operation: input.kind }, receiver: input.kind === 'open_app'
                ? { scope: 'installation', desktopId: input.desktopId, installationId: input.installationId, registrationId: input.registrationId }
                : { scope: 'app', app: input.target } }, input.effectiveArgs);
        }
        this.armed = true;
        return this.journal.arm({ ...input, operation: this.operation, matching: this.matching });
    }

    record(details: FactDetails): RecordEntry {
        const prior = this.records.get(details.kind);
        if (prior) return prior;
        const entry = this.journal.record(Object.freeze({ ...details, eventId: randomUUID(), operation: this.operation,
            ...(this.locator ? { locator: this.locator } : {}), ...this.names, matching: this.matching }));
        this.records.set(details.kind, entry);
        return entry;
    }

    rejected(issue: Issue, admitted = false) {
        return this.record({ kind: 'rejected-before-dispatch', admitted, issue });
    }

    terminal(result: ExecutionFact, admitted?: boolean, removal?: 'unconfirmed') {
        return this.record({ kind: 'terminal', dispatch: 'attempted', result,
            ...(admitted === undefined ? {} : { admitted }), ...(removal ? { removal } : {}) });
    }

    observedTerminal(result: ExecutionFact, closeView: boolean, target: AppExecutionIdentity, backendRequestId: string) {
        const fingerprint = createHash('sha256').update(canonicalJson(result as unknown as JsonValue)).digest('hex');
        if (this.terminalDigests.has(fingerprint)) return;
        const removal = closeView && result.status === 'completed' && result.result.success ? 'unconfirmed' as const : undefined;
        const first = this.records.get('terminal');
        if (!first) { this.terminalDigests.add(fingerprint); this.terminal(result, true, removal); return; }
        this.journal.requireReconciliation({ code: 'EXECUTION_FACT_CONFLICT', message: 'Conflicting terminal replies require reconciliation of the original operation.' });
        if (this.terminalDigests.size >= 8) return this.journal.retainLate(target, backendRequestId, result);
        this.terminalDigests.add(fingerprint);
        this.journal.record(Object.freeze({ kind: 'terminal', dispatch: 'attempted', admitted: true, eventId: randomUUID(),
            conflictsWithEventId: first.eventId, operation: this.operation, locator: this.locator, ...this.names, matching: this.matching,
            result, ...(removal ? { removal } : {}) }));
    }

    firstDelivery(result: InvokeResult) {
        if (!result.admitted) return this.delivery ??= this.rejected(result.issue);
        if (result.status === 'pending' && !this.attempted)
            return this.records.get('rejected-before-dispatch');
        if (result.status === 'pending')
            return this.delivery ??= this.record({ kind: 'pending', dispatch: 'attempted', admitted: true });
        if (result.status === 'unavailable' || result.status === 'unknown' && !this.records.has('terminal')) {
            return this.delivery ??= this.record({ kind: 'result-unavailable', dispatch: 'uncertain', admitted: true, issue: result.issue });
        }
        const actual = this.records.get('rejected-before-dispatch') ?? this.records.get('terminal');
        if (actual) this.delivery ??= actual;
        return this.delivery;
    }
}
