import type { AppID, DesktopID, ExecutionOperationRef, Issue, JsonObject, ReceiptLocator, RefPath } from '@aotui/core';
import type { ExecutionFact, InvocationContext } from '@aotui/core/host';

export interface AppExecutionIdentity {
  readonly desktopId: DesktopID;
  readonly installationId: string;
  readonly registrationId: string;
  readonly appId: AppID;
  readonly instanceId: string;
}

export type InvocationLocator = ReceiptLocator & Readonly<{ desktopId: DesktopID }>;

export type RuntimeGateDecision =
  | Readonly<{ status: 'armed'; authorizationRef: string }>
  | Readonly<{ status: 'rejected'; issue: Issue }>;

export type RuntimeFactCommit =
  | Readonly<{ status: 'committed'; recordRef: string }>
  | Readonly<{ status: 'unconfirmed'; issue: Issue }>;

export type NativeDispatchTarget =
  | Readonly<{ scope: 'desktop'; desktopId: DesktopID }>
  | Readonly<{ scope: 'app'; app: AppExecutionIdentity }>
  | Readonly<{
      scope: 'view'; app: AppExecutionIdentity;
      viewId: string; viewInstanceId: string;
    }>
  | Readonly<{
      scope: 'ref'; app: AppExecutionIdentity;
      viewId: string; viewInstanceId: string; refId: string; path: RefPath;
    }>;

export type NativeLocalKind = 'inspect_ref' | 'read_window_budget' |
  'collapse_app' | 'expand_app' | 'collapse_view' | 'expand_view';
export type NativeSystemKind = NativeLocalKind | 'open_app' | 'close_app' | 'close_view';

export interface DispatchCall {
  readonly operation: ExecutionOperationRef;
  readonly desktopId: DesktopID;
  readonly turnId: string;
  readonly invocationId: string;
}

export type RuntimeDispatchEvidence = DispatchCall & Readonly<{ matching?: MatchingCapture }> & (
  | Readonly<{
      entry: 'worker';
      target: AppExecutionIdentity;
      source: InvocationContext['source'];
      effectiveArgs: JsonObject;
      originalViewContext?: JsonObject;
      backendRequestId: string;
      nativeCloseViewInput?: JsonObject;
    }>
  | Readonly<{
      entry: 'native-local';
      kind: NativeLocalKind;
      target: NativeDispatchTarget;
      effectiveArgs: JsonObject;
      originalViewContext?: JsonObject;
    }>
  | Readonly<{
      entry: 'app-lifecycle-tool';
      kind: 'open_app';
      installationId: string;
      registrationId: string;
      effectiveArgs: JsonObject;
    }>
  | Readonly<{
      entry: 'app-lifecycle-tool';
      kind: 'close_app';
      target: AppExecutionIdentity;
      effectiveArgs: JsonObject;
    }>
);

export interface LifecyclePhaseEvidence {
  readonly target: AppExecutionIdentity;
  readonly phase: 'backend_start' | 'initialize' | 'open' | 'stop' | 'close';
  readonly operation?: ExecutionOperationRef;
  readonly backendRequestId?: string;
}

export type RuntimeToolFact = Readonly<{
  eventId: string;
  operation: ExecutionOperationRef;
  locator?: InvocationLocator;
  callId?: string;
  publicToolName?: string;
  matching: MatchingCapture;
}> & (
  | Readonly<{ kind: 'rejected-before-dispatch'; admitted?: boolean; issue: Issue }>
  | Readonly<{
      kind: 'pending' | 'result-unavailable';
      admitted: true;
      dispatch: 'attempted' | 'uncertain';
      issue?: Issue;
    }>
  | Readonly<{
      kind: 'terminal';
      conflictsWithEventId?: string;
      dispatch: 'attempted' | 'uncertain';
      admitted?: boolean;
      result: ExecutionFact;
      removal?: 'unconfirmed';
    }>
);

/** A real reply whose completed in-memory correlation has expired. Join its backend id to durable E/F before releasing dispatch. */
export interface LateBackendReceipt {
  readonly eventId: string;
  readonly target: AppExecutionIdentity;
  readonly backendRequestId: string;
  readonly result: ExecutionFact;
}
export type ReconcileBackendReceipt = (receipt: LateBackendReceipt) => Readonly<{
  status: 'duplicate' | 'conflict'; recordRef: string;
}> | Readonly<{ status: 'unconfirmed'; issue: Issue }>;
export type ExecutionRecoveryResult = Readonly<{ status: 'ready' }> |
  Readonly<{ status: 'unconfirmed'; issue: Issue; backendReceipts?: readonly LateBackendReceipt[] }>;

export type LifecycleFact = Readonly<{
  eventId: string;
  phase: LifecyclePhaseEvidence;
  status: 'not-dispatched' | 'completed' | 'failed' | 'unknown';
  issue?: Issue;
}>;

export type AppResourcesReleased = AppExecutionIdentity & Readonly<{
  resourcesReleased: true;
}>;

export interface ManagedRuntimeExecution {
  armDispatch(input: RuntimeDispatchEvidence): RuntimeGateDecision;
  armLifecyclePhase(input: LifecyclePhaseEvidence): RuntimeGateDecision;
  recordExecutionFact(fact: RuntimeToolFact | LifecycleFact): RuntimeFactCommit;
  onAppResourcesReleased?(proof: AppResourcesReleased): void;
}

export type StableToolIdentity =
  | Readonly<{ kind: 'view-tool'; viewType: string; toolName: string }>
  | Readonly<{ kind: 'system'; operation: NativeSystemKind }>;

export type MatchingReceiver = NativeDispatchTarget | Readonly<{
      scope: 'installation'; desktopId: DesktopID;
      installationId: string; registrationId: string;
}>;

export interface MatchingTarget {
  readonly tool: StableToolIdentity;
  readonly receiver: MatchingReceiver;
  readonly originalViewContext?: JsonObject;
}

export type MatchingCapture =
  | Readonly<{ mode: 'effective'; target: MatchingTarget; effectiveArgs: JsonObject }>
  | Readonly<{
      mode: 'raw_rejected'; target: MatchingTarget; rawArgs: JsonObject;
      refSlots: readonly string[]; originalTurnId: string;
    }>
  | Readonly<{ mode: 'insufficient_evidence'; issue: Issue }>;
