import type { SnapshotEvidence, VersionedStaticSnapshot } from '../snapshot/versioned-static.js';
import type { AppID } from '../app/identity.js';
import type { JsonObject, JsonValue, StoredSnapshot, ToolDescriptor, ViewSnapshot, ViewToolReceiver } from '../snapshot/types.js';
import type { RefPath } from '../tool/ref-path.js';
import type { ViewToolInvocationTerminal } from '../tool/invocation-terminal.js';

import type { Issue } from '../errors.js';
export type { Issue } from '../errors.js';

/** Structural cancellation contract for hosts that do not load DOM declarations. */
export interface CancellationSignal {
    readonly aborted: boolean;
    addEventListener(type: 'abort', listener: () => void, options?: Readonly<{ once?: boolean }>): void;
    removeEventListener(type: 'abort', listener: () => void): void;
}
export type WaitOptions = Readonly<{ timeoutMs?: number; signal?: CancellationSignal }>;
export type ExecutionOperationRef = Readonly<{ operationId: string }>;
export interface InvocationOptions extends WaitOptions {
    readonly operation?: ExecutionOperationRef;
}
type AppIdentity = Readonly<{ appId: AppID; instanceId: string }>;
export type RefIdentity = Readonly<{ viewId: string; refId: string }>;
export type RefConsumer = AppIdentity & Readonly<{ viewId: string; viewInstanceId: string }>;
export type RefGrant = RefIdentity & Readonly<{ consumers?: readonly RefConsumer[] }>;
export interface RefDescriptor extends RefIdentity {
    readonly valueSchema: JsonObject;
}

/** Read-only metadata from the original sample owned by its Turn. */
export interface AppObservation extends AppIdentity {
    readonly sample?: SnapshotEvidence;
    readonly vstatic?: VersionedStaticSnapshot;
    readonly views: readonly ViewSnapshot[];
    readonly tools: readonly ToolDescriptor[];
    readonly refs: readonly RefDescriptor[];
}
export type AppObserveResult = Readonly<{ status: 'observed'; observation: AppObservation }>
    | Readonly<AppIdentity & { status: 'rejected'; issue: Issue; cleanupIssues?: readonly Issue[] }>;
export type ObserveResult = Readonly<{ status: 'observed'; apps: readonly AppObserveResult[] }>
    | Readonly<{ status: 'rejected'; issue: Issue; cleanupIssues?: readonly Issue[] }>;
export type SampledPreview = Readonly<AppIdentity & { status: 'previewed';
    sample?: SnapshotEvidence; vstatic?: VersionedStaticSnapshot;
    views: readonly Pick<ViewSnapshot, 'id' | 'type' | 'name' | 'viewInstanceId' | 'static' | 'body'>[] }>;
export type PreviewResult = SampledPreview | Readonly<{ status: 'rejected'; issue: Issue }>;
export type ViewGrant = Readonly<{ viewId: string; toolIds: readonly string[] }>;
export type AppSelection = Readonly<{
    views: readonly ViewGrant[];
    refs: readonly RefGrant[];
    closeViewIds: readonly string[];
}>;
export interface TurnSelection {
    readonly turn: Turn<never>;
    readonly apps: readonly (AppIdentity & AppSelection)[];
}
export type AdoptTurnResult = Readonly<{ status: 'adopted'; cleanupIssues: readonly Issue[] }>
    | Readonly<{ status: 'rejected'; issue: Issue }>;
export type Invocation = Readonly<{ invocationId: string; appId: AppID }> & (
    | Readonly<{ kind: 'tool'; toolId: string; viewId: string; args: JsonObject; refSlots?: readonly string[] }>
    | Readonly<{ kind: 'closeView'; viewId: string }>
);
export type InspectRefMode = 'schema' | 'value';
export type InspectRefResult = Readonly<{ status: 'ready'; schema: JsonObject; path: RefPath }>
    | Readonly<{ status: 'ready'; value: JsonValue }> | Readonly<{ status: 'rejected'; issue: Issue }>;
export type RefValue = Readonly<{ appId: AppID; viewId: string; refId: string; path: RefPath; value: JsonValue }>;
export type ReadRefsResult = Readonly<{ status: 'ready'; refs: readonly RefValue[] }>
    | Readonly<{ status: 'rejected'; issue: Issue }>;
export interface Turn<App = InstanceInteraction> {
    readonly id: string;
    readonly isCurrent: boolean;
    observe(apps: readonly App[]): Promise<ObserveResult>;
    /** Original observations, available after observe settles and before adoption or release. */
    readObservations(): readonly AppObserveResult[] | undefined;
    adopt(selection: TurnSelection): AdoptTurnResult;
    invoke(request: Invocation, options?: InvocationOptions): Promise<InvokeResult>;
    inspectRef(address: string, mode: InspectRefMode): InspectRefResult;
    readRefs(addresses?: readonly string[]): ReadRefsResult;
    release(): readonly Issue[];
}

export type ReceiptLocator = AppIdentity & Readonly<{ turnId: string; invocationId: string }>;
export type Receipt = ReceiptLocator & Readonly<{ admitted: true }> & ViewToolInvocationTerminal;
export type Pending = ReceiptLocator & Readonly<{ status: 'pending'; admitted: true }>;
type Refused = Readonly<{ status: 'rejected'; admitted: false; issue: Issue; invocationId?: string }>;
type ReceiptUnavailable = ReceiptLocator & Readonly<{ status: 'unavailable'; admitted: true; issue: Issue }>;
export type InvokeResult = Receipt | Pending | Refused | ReceiptUnavailable;

export type InvocationSource = AppIdentity & Readonly<{ snapshotId: string }> & (
    | Readonly<{ kind: 'tool'; tool: ToolDescriptor; receiver: ViewToolReceiver }>
    | Readonly<{ kind: 'closeView'; viewType: string; receiver: ViewToolReceiver }>
);
export interface InvocationContext {
    readonly operation?: ExecutionOperationRef;
    /** Synchronous final validation at the actual backend boundary. */
    readonly isDispatchCurrent?: () => boolean;
    readonly turnId: string;
    readonly invocationId: string;
    readonly source: InvocationSource;
    readonly effectiveArgs: JsonObject;
    readonly signal: CancellationSignal;
}
export type ExecutionFact = ViewToolInvocationTerminal;
export interface ExecutionBinding {
    /** Settle only when the backend confirms the work has actually ended. Report earlier transport loss separately. */
    execute(context: InvocationContext, originalViewContext?: JsonObject): ExecutionFact | Promise<ExecutionFact>;
}
export interface ExecutionResolver {
    /** Resolve the original callable in this publication. The producer tests the original opening at handler entry. */
    resolve(source: InvocationSource): ExecutionBinding | null;
}
export interface RetainedExecution {
    readonly execution: ExecutionResolver;
    /** An admitted call keeps the original resolver usable after the sample releases its own hold. */
    retainExecution(): () => void;
    release(): void;
}
export interface AppInteractionSource {
    readonly appId: string;
    readonly instanceId: string;
    readonly execution: {
        retain(publication: Readonly<{ snapshot: StoredSnapshot; sourceEpoch: number }>): RetainedExecution;
    };
}
interface InteractionStats {
    readonly closed: boolean;
    readonly activeInvocations: number;
    readonly activeInvocation?: ReceiptLocator & Readonly<{ status: Pending['status'] | Receipt['status'] }>;
    readonly issue?: Issue;
}
export interface InstanceInteraction {
    preview(): Promise<PreviewResult>;
    inspect(): InteractionStats;
    close(): InteractionStats;
    whenClosed(): Promise<void>;
}
