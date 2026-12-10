import type { ModelMessage, ToolModelMessage } from 'ai';
import type { ModelFinish, ModelInputMeasurement, ToolResult } from './model-execution-types.js';

import type { ModelResponseValidationReason } from './model-validation.js';
export type { ModelResponseValidationReason } from './model-validation.js';

export type Awaitable<T> = T | Promise<T>;
export type DriverIssue = Readonly<{ code: string; message: string; path?: string; validationReason?: ModelResponseValidationReason; httpStatus?: number }>;
export type GateRejected = Readonly<{ status: 'rejected'; issue: DriverIssue }>;
export type ArmDecision =
  | Readonly<{ status: 'armed'; authorizationRef: string }>
  | GateRejected;
export type JournalCommit =
  | Readonly<{ status: 'committed'; recordRef: string }>
  | Readonly<{ status: 'unconfirmed'; issue: DriverIssue }>;

export interface RunPermit {
  readonly permitId: string;
  isCurrent(): boolean;
  release(): void;
}

export type RunAdmission =
  | Readonly<{ status: 'granted'; permit: RunPermit }>
  | Readonly<{ status: 'parked'; issue: DriverIssue }>;

export interface ManagedRun {
  readonly runId: string;
  readonly permitId: string;
}

export interface DriverWorkState {
  readonly running: boolean;
  readonly paused: boolean;
  readonly sealed: boolean;
  readonly debounceArmed: boolean;
  readonly pending: boolean;
  readonly demand: 'update' | 'explicit' | null;
  readonly waitingAdmission: boolean;
  readonly preparing: boolean;
  readonly runInFlight: boolean;
  readonly settling: boolean;
}

export interface ManagedWorkLoop {
  readonly autoStart?: false;
  readonly maxWaitMs: number;
  acquireRunPermit(signal: AbortSignal): Promise<RunAdmission>;
  prepareRun(run: ManagedRun, signal: AbortSignal):
    Awaitable<Readonly<{ status: 'ready' }> | GateRejected>;
  onWorkChanged?(snapshot: DriverWorkState): void;
  readonly execution: ManagedExecutionHooks;
  readonly recovery: ManagedBudgetRecovery;
}


export interface DriverCleanupEvidence {
  readonly stage: 'model' | 'tool' | 'feedback' | 'context' | 'preview' | 'runtime' | 'delivery';
  readonly resourceRef?: string;
  readonly issue?: DriverIssue;
  readonly state: 'released' | 'failed' | 'unconfirmed';
}

export type DriverQuiescence =
  | Readonly<{ status: 'quiescent'; sealed: boolean; evidence: readonly DriverCleanupEvidence[] }>
  | Readonly<{ status: 'unconfirmed'; sealed: boolean; evidence: readonly DriverCleanupEvidence[]; issue: DriverIssue }>;

export interface DriverDrainOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface ModelRequestRef {
  readonly run: ManagedRun;
  readonly requestCorrelation: string;
  readonly purpose: 'business' | 'compaction';
  readonly mode: 'normal' | 'managementOnly';
}

export interface ModelAttempt extends ModelRequestRef {
  readonly attemptOrdinal: number;
  readonly inputDigest: string;
}

export interface FinalWireAttempt {
  readonly attempt: ModelAttempt;
  readonly encodedBody: string;
  readonly inputBytes: number;
  readonly expectedProjectionText?: string;
  readonly sources: readonly SourceContribution[];
  /** All captures consulted for this request, including borrowed or trimmed inputs. */
  readonly inputCaptures: readonly object[];
}

export type TransportPreparation =
  | Readonly<{ status: 'prepared'; commitBeforeSend(): ArmDecision }>
  | GateRejected;

export interface ModelToolIntent {
  readonly ordinal: number;
  readonly toolCallId: string;
  readonly publicToolName: string;
  readonly args: unknown;
}

export interface AcceptedToolIntent extends Omit<ModelToolIntent, 'args'> {
  readonly attempt: ModelAttempt;
  readonly batchRef: string;
  readonly operationId: string;
}

export interface ResponseCandidate {
  readonly attempt: ModelAttempt;
  readonly finish: ModelFinish;
  readonly classification: 'final' | 'tool-round' | 'unacceptable';
  readonly issue?: DriverIssue;
  readonly assistant?: ModelMessage;
  readonly calls: readonly ModelToolIntent[];
  readonly providerToolMessages: readonly ToolModelMessage[];
}

export type ResponseAcceptance =
  | Readonly<{
      status: 'committed';
      batchRef: string;
      intents: readonly AcceptedToolIntent[];
      presentations: readonly Readonly<{ captureRef: object; finalWireProof: object }>[];
      readonly omittedEvidence?: readonly object[];
    }>
  | Readonly<{ status: 'not-accepted'; issue: DriverIssue }>;

export interface DriverDispatchEvidence {
  readonly intent: AcceptedToolIntent;
  readonly executor: object;
}

export type DriverExecutionFact =
  | Readonly<{ kind: 'not-dispatched'; issue: DriverIssue }>
  | Readonly<{ kind: 'source-result'; dispatch: 'attempted' | 'uncertain'; proof: object }>;

export type ManagedToolExecution =
  | Readonly<{ status: 'needs-recording'; result: ToolResult; fact: DriverExecutionFact }>
  | Readonly<{ status: 'recorded'; result: ToolResult; executionRecordRef: string }>
  | Readonly<{ status: 'unconfirmed'; issue: DriverIssue }>;

export type ModelResultPart = Extract<ToolModelMessage['content'][number], { type: 'tool-result' }>;

export type ToolOutcomeRecord =
  | Readonly<{ phase: 'execution'; intent: AcceptedToolIntent; result: ToolResult; fact: DriverExecutionFact }>
  | Readonly<{ phase: 'delivery'; intent: AcceptedToolIntent; executionRecordRef: string; part: ModelResultPart }>;

export interface CompleteToolBatch {
  readonly attempt: ModelAttempt;
  readonly batchRef: string;
  readonly toolMessage: ToolModelMessage;
  readonly deliveryRecordRefs: readonly string[];
}

export interface ModelAttemptUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
}

export interface ModelAttemptSettlement {
  readonly attempt: ModelAttempt;
  readonly transport: 'not-dispatched' | 'attempted' | 'uncertain';
  /** Actual HTTP response status, present only when its headers reached this transport attempt. */
  readonly httpStatus?: number;
  /** Counters reported by this attempt's original completed provider stream. Missing counters are omitted. */
  readonly usage?: ModelAttemptUsage;
  readonly acceptance: 'committed' | 'not-accepted' | 'unconfirmed' | 'not-applicable';
  readonly issue?: DriverIssue;
}

export interface RunSettlement {
  readonly run: ManagedRun;
  readonly kind: 'normal-final' | 'tool-round' | 'input-skipped' | 'denied-or-cancelled' |
    'incomplete-or-failed' | 'cleanup-incomplete';
  readonly attempts: readonly ModelAttemptSettlement[];
  readonly committedBatchRefs: readonly string[];
  readonly unresolvedOperationIds: readonly string[];
  readonly cleanup: readonly DriverCleanupEvidence[];
  readonly omittedEvidence: readonly object[];
  readonly issue?: DriverIssue;
}

export interface ManagedExecutionHooks {
  transportGate(input: FinalWireAttempt, signal: AbortSignal): Awaitable<TransportPreparation>;
  acceptResponse(input: ResponseCandidate, signal: AbortSignal): Awaitable<ResponseAcceptance>;
  armToolDispatch(input: DriverDispatchEvidence): ArmDecision;
  recordToolOutcome(input: ToolOutcomeRecord): Awaitable<JournalCommit>;
  publishToolBatch(input: CompleteToolBatch): Awaitable<JournalCommit>;
  settleRun(input: RunSettlement): Awaitable<JournalCommit>;
}

export interface SourceSidecar {
  isCurrent?(): boolean;
  readonly captureRef: object;
  readonly messages: readonly Readonly<{
    index: number;
    proof: object;
    retention?: 'protected' | 'settled';
  }>[];
}

export interface SourceContribution {
  readonly captureRef: object;
  readonly proof: object;
  readonly messageIndex: number;
  readonly contentIndex?: number;
  readonly textRange?: Readonly<{ startUtf8: number; endUtf8: number }>;
}

export interface ConfirmedPresentation {
  readonly attempt: ModelAttempt;
  readonly batchRef: string;
  readonly captureRef: object;
  readonly finalWireProof: object;
}

export type RecoveryDisposition =
  | Readonly<{ kind: 'presentation_rebuild'; hint: object }>
  | Readonly<{ kind: 'history_compaction'; hint: object }>
  | Readonly<{ kind: 'no_progress'; issue: DriverIssue }>;

export interface BudgetRecoveryInput {
  readonly run: ManagedRun;
  readonly reason: 'pre-send-budget' | 'confirmed-provider-overflow' | 'source-presentation-rebuild';
  readonly normalAttempt?: ModelInputMeasurement;
  readonly candidateEvidence: readonly object[];
}

export interface ManagedSummaryInput {
  readonly excerpt: string;
  readonly sourceEvidence: readonly object[];
}

export type ManagedSummaryResult =
  | Readonly<{ status: 'ready'; attempt: ModelAttempt; text: string }>
  | GateRejected;

export interface HistoryCompactionContext {
  readonly run: ManagedRun;
  readonly hint: object;
  readonly signal: AbortSignal;
  runSummary(input: ManagedSummaryInput): Promise<ManagedSummaryResult>;
}

export interface ManagedBudgetRecovery {
  choose(input: BudgetRecoveryInput): RecoveryDisposition;
  rebuildPresentation(run: ManagedRun, hint: object, signal: AbortSignal):
    Awaitable<Readonly<{ status: 'rebuilt' }> | GateRejected>;
  compactHistory(context: HistoryCompactionContext):
    Awaitable<Readonly<{ status: 'checkpoint-committed'; checkpointRef: string }> | GateRejected>;
}
