import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { LLMResponse, DrivenSourceContext, ToolResult } from './interfaces.js';
import type {
    AcceptedToolIntent, DriverCleanupEvidence, DriverIssue, FinalWireAttempt, JournalCommit, ManagedRun,
    ManagedWorkLoop, ModelAttempt, ModelAttemptSettlement, ModelAttemptUsage, ModelRequestRef, ResponseAcceptance,
    ResponseCandidate, RunPermit, RunSettlement, SourceContribution,
} from './managed-contracts.js';

export class ManagedFailure extends Error {
    constructor(readonly issue: DriverIssue) { super(issue.message); }
}

export function fail(code: string, message: string): never {
    throw new ManagedFailure({ code, message });
}

export function asIssue(error: unknown, code: string): DriverIssue {
    return error instanceof ManagedFailure ? error.issue : { code, message: error instanceof Error ? error.message : String(error) };
}

export function committed(value: JournalCommit): string {
    if (value?.status === 'committed' && value.recordRef) return value.recordRef;
    if (value?.status === 'unconfirmed') throw new ManagedFailure(value.issue);
    return fail('E_JOURNAL_UNCONFIRMED', 'The journal did not confirm the original record.');
}

export function validateManagedConfig(config: ManagedWorkLoop): void {
    if (config.autoStart !== undefined && config.autoStart !== false ||
        !Number.isFinite(config.maxWaitMs) || config.maxWaitMs < 0 || config.maxWaitMs > 2_147_483_647)
        throw new TypeError('Managed admission requires a finite maxWaitMs and explicit start.');
    const hooks = [config.acquireRunPermit, config.prepareRun, config.execution?.transportGate,
        config.execution?.acceptResponse, config.execution?.armToolDispatch, config.execution?.recordToolOutcome,
        config.execution?.publishToolBatch, config.execution?.settleRun, config.recovery?.choose,
        config.recovery?.compactHistory, config.recovery?.rebuildPresentation];
    if (hooks.some(hook => typeof hook !== 'function')) throw new TypeError('Managed execution requires complete admission, execution and recovery hooks.');
}

type AttemptState = { -readonly [K in keyof ModelAttemptSettlement]: ModelAttemptSettlement[K] };
type ObserveResponse = (original: Response, reportUsage: (usage: ModelAttemptUsage) => void) => Response;

export class ManagedRunExecution {
    readonly run: ManagedRun;
    readonly attempts: AttemptState[] = [];
    readonly batches: string[] = [];
    readonly unresolved = new Set<string>();
    readonly omitted = new Set<object>();
    readonly candidates = new Set<object>();
    readonly supplied = new Set<object>();
    readonly cleanup: DriverCleanupEvidence[] = [];
    readonly releaseObservers = new Map<string, () => Promise<boolean>>();
    readonly unconfirmedResources = new Set<string>();
    kind: RunSettlement['kind'] = 'incomplete-or-failed';
    issue?: DriverIssue;

    constructor(readonly config: ManagedWorkLoop, readonly permit: RunPermit) {
        this.run = Object.freeze({ permitId: permit.permitId, runId: randomUUID() });
    }

    check(signal: AbortSignal): void {
        signal.throwIfAborted();
        if (!this.permit.isCurrent()) fail('E_PERMIT_EXPIRED', 'The original Run permit is no longer current.');
    }

    request(mode: ModelRequestRef['mode'], purpose: ModelRequestRef['purpose'],
        sources: readonly SourceContribution[], projection: string | undefined, checkSources: () => void, inputCaptures: readonly object[] = []): ManagedRequest {
        return new ManagedRequest(this, Object.freeze({ run: this.run, requestCorrelation: randomUUID(), purpose, mode }),
            sources, projection, checkSources, inputCaptures);
    }

    observeCleanup(evidence: DriverCleanupEvidence, resource: string): void {
        const previous = [...this.cleanup].reverse().find(fact => fact.resourceRef === resource);
        if (previous?.state === evidence.state && previous.issue?.code === evidence.issue?.code) return;
        this.cleanup.push({ ...evidence, resourceRef: resource });
        if (evidence.state === 'released') this.unconfirmedResources.delete(resource);
        else this.unconfirmedResources.add(resource);
    }

    settlement(): RunSettlement {
        return { run: this.run, kind: this.unconfirmedResources.size ? 'cleanup-incomplete' : this.kind,
            attempts: this.attempts.map(state => ({ ...state })), committedBatchRefs: [...this.batches],
            unresolvedOperationIds: [...this.unresolved], cleanup: [...this.cleanup], omittedEvidence: [...new Set([...this.omitted, ...[...this.candidates].filter(proof => !this.supplied.has(proof))])],
            ...(this.issue && { issue: this.issue }) };
    }
}

export type CommittedResponse = Extract<ResponseAcceptance, {status: 'committed'}>;

export class ManagedRequest {
    private ordinal = 0;
    private received?: AttemptState;
    private denied?: DriverIssue;
    private lastAttempt?: AttemptState;
    private closed = false;
    private work = new Set<Promise<Response>>();

    constructor(readonly owner: ManagedRunExecution, readonly ref: ModelRequestRef,
        readonly sources: readonly SourceContribution[], readonly projection: string | undefined,
        private readonly checkSources: () => void, readonly inputCaptures: readonly object[]) {}

    /** Guards are owned even if the SDK races an abort against an in-flight fetch or preparation. */
    send(body: string, signal: AbortSignal, send: () => Promise<Response>, observe: ObserveResponse): Promise<Response> {
        if (this.closed || this.denied) return Promise.reject(new ManagedFailure(this.denied ??
            { code: 'E_REQUEST_CLOSED', message: 'The original model request has closed.' }));
        const work = this.dispatch(body, signal, send, observe);
        this.work.add(work);
        void work.then(() => this.work.delete(work), () => this.work.delete(work));
        return work;
    }

    private async dispatch(body: string, signal: AbortSignal, send: () => Promise<Response>, observe: ObserveResponse): Promise<Response> {
        const attempt: ModelAttempt = Object.freeze({ ...this.ref, attemptOrdinal: ++this.ordinal,
            inputDigest: createHash('sha256').update(body, 'utf8').digest('hex') });
        const state: AttemptState = { attempt, transport: 'not-dispatched', acceptance: 'not-applicable' };
        this.lastAttempt = state;
        this.received = undefined;
        this.owner.attempts.push(state);
        const wire: FinalWireAttempt = { attempt, encodedBody: body, inputBytes: Buffer.byteLength(body),
            sources: this.sources, expectedProjectionText: this.projection, inputCaptures: this.inputCaptures };
        try {
            this.owner.check(signal);
            this.checkSources();
            const gate = await this.owner.config.execution.transportGate(wire, signal);
            this.owner.check(signal);
            this.checkSources();
            if (gate.status !== 'prepared') throw new ManagedFailure(gate.issue);
            const decision = gate.commitBeforeSend();
            if (decision.status !== 'armed') throw new ManagedFailure(decision.issue);
            if (!decision.authorizationRef) fail('E_ARM_UNCONFIRMED', 'Missing transport authorization reference.');
            // The journal hook and the actual fetch share one JS execution segment.
            this.owner.check(signal);
            this.checkSources();
            state.transport = 'uncertain';
            state.acceptance = 'not-accepted';
            const response = await send();
            state.transport = 'attempted';
            if (response.status >= 100 && response.status <= 599) state.httpStatus = response.status;
            if (signal.aborted) {
                await response.body?.cancel();
                signal.throwIfAborted();
            }
            if (response.ok) {
                this.received = state;
                return observe(response, usage => { state.usage = usage; });
            }
            state.issue = { code: 'E_PROVIDER_HTTP', httpStatus: state.httpStatus, message: 'The Provider returned an unsuccessful HTTP response.' };
            return response;
        } catch (error) {
            state.issue = state.transport === 'uncertain'
                ? { code: 'E_TRANSPORT_UNCERTAIN', message: 'The dispatched request returned no confirmed HTTP response.' }
                : asIssue(error, state.transport === 'not-dispatched' ? 'E_TRANSPORT_DENIED' : 'E_RESPONSE_INTERRUPTED');
            if (state.transport === 'not-dispatched') this.denied = state.issue;
            throw error;
        }
    }

    async closeTransport(): Promise<void> {
        this.closed = true;
        await Promise.allSettled([...this.work]);
    }

    get transportIssue(): DriverIssue | undefined { return this.lastAttempt?.issue; }

    async accept(response: LLMResponse, signal: AbortSignal): Promise<CommittedResponse> {
        const state = this.received;
        if (!state) fail('E_RESPONSE_UNCORRELATED', 'No actual successful transport belongs to this response.');
        const calls = response.toolCalls.map((call, ordinal) => ({
            ordinal, toolCallId: call.toolCallId, publicToolName: call.toolName, args: structuredClone(call.args),
        }));
        const candidate: ResponseCandidate = { attempt: state.attempt, finish: response.finish,
            classification: response.protocolIssue ? 'unacceptable' : calls.length ? 'tool-round' : 'final',
            issue: response.protocolIssue, assistant: response.assistantMessage, calls,
            providerToolMessages: response.toolMessages ?? [] };
        this.owner.check(signal);
        this.checkSources();
        state.acceptance = 'unconfirmed';
        let acceptance: ResponseAcceptance;
        try { acceptance = await this.owner.config.execution.acceptResponse(candidate, signal); }
        catch (error) { state.issue = asIssue(error, 'E_RESPONSE_COMMIT_UNCONFIRMED'); throw error; }
        if (acceptance.status !== 'committed' || response.protocolIssue) {
            state.acceptance = 'not-accepted';
            state.issue = response.protocolIssue ?? (acceptance.status === 'not-accepted' ? acceptance.issue : undefined);
            throw new ManagedFailure(state.issue ?? { code: 'E_RESPONSE_REJECTED', message: 'Response was not accepted.' });
        }
        const ids = new Set<string>();
        if (!acceptance.batchRef || acceptance.intents.length !== calls.length ||
            !acceptance.intents.every((intent, index) => {
                const call = response.toolCalls[index]!;
                if (!intent.operationId || ids.has(intent.operationId) || intent.batchRef !== acceptance.batchRef ||
                    intent.ordinal !== index || intent.publicToolName !== call.toolName ||
                    intent.toolCallId !== call.toolCallId || !isDeepStrictEqual(intent.attempt, state.attempt)) return false;
                ids.add(intent.operationId);
                return true;
            })) fail('E_RESPONSE_COMMIT_MISMATCH', 'Committed intents do not match this attempt and its original ordered calls.');
        state.acceptance = 'committed';
        this.owner.batches.push(acceptance.batchRef);
        for (const id of ids) this.owner.unresolved.add(id);
        for (const { proof } of this.sources) this.owner.supplied.add(proof);
        for (const proof of acceptance.omittedEvidence ?? []) this.owner.omitted.add(proof);
        return Object.freeze({ ...acceptance,
            intents: Object.freeze(acceptance.intents.map(intent => Object.freeze({ ...intent, attempt: state.attempt }))),
            presentations: Object.freeze(acceptance.presentations.map(presentation => Object.freeze({ ...presentation }))),
        });
    }

    get attempt(): ModelAttempt {
        if (!this.received) fail('E_RESPONSE_UNCORRELATED', 'No actual model response was received.');
        return this.received.attempt;
    }

    confirm(response: CommittedResponse, contexts: readonly DrivenSourceContext[]): void {
        if (this.ref.purpose !== 'business' || this.ref.mode !== 'normal') return;
        const wireCaptures = new Set(this.sources.map(source => source.captureRef));
        for (const presentation of response.presentations) {
            if (!wireCaptures.has(presentation.captureRef)) continue;
            const context = contexts.find(item => item.sidecar?.captureRef === presentation.captureRef);
            context?.confirmAcceptedPresentation?.({ ...presentation, attempt: this.attempt, batchRef: response.batchRef });
        }
    }
}

export function rejectedTool(intent: AcceptedToolIntent, issue: DriverIssue): ToolResult {
    return { toolCallId: intent.toolCallId, toolName: intent.publicToolName,
        outcomeStatus: 'rejected', error: { code: issue.code, message: issue.message } };
}
