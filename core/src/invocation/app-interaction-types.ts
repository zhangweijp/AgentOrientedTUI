import type { AppID } from '../app/identity.js';
import type { JsonObject, JsonValue, RefScope, StoredSnapshot, ToolDescriptor, ViewSnapshot, ViewToolReceiver } from '../snapshot/types.js';
import type { RefPath } from '../tool/ref-path.js';
import type { SnapshotValueRefSource } from '../tool/snapshot-value-arguments.js';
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
type AppIdentity = Readonly<{ appId: AppID; instanceId: string }>;
export type RefIdentity = Readonly<{ viewId: string; refId: string }>;
export type RefConsumer = AppIdentity & Readonly<{ viewId: string; viewInstanceId: string }>;
export type RefGrant = RefIdentity & Readonly<{ consumers?: readonly RefConsumer[] }>;
export interface RefDescriptor extends RefGrant {
    readonly scope: RefScope;
    readonly refType?: string;
    readonly itemType?: string;
    readonly valueSchema: JsonObject;
}

/** Read-only metadata within the original project grant. Its Turn owns the sample. */
export interface AppObservation extends AppIdentity {
    readonly views: readonly ViewSnapshot[];
    readonly tools: readonly ToolDescriptor[];
    readonly refs: readonly RefDescriptor[];
}
export type AppObserveResult = Readonly<{ status: 'observed'; observation: AppObservation }>
    | Readonly<AppIdentity & { status: 'rejected'; issue: Issue; cleanupIssues?: readonly Issue[] }>;
export type ObserveResult = Readonly<{ status: 'observed'; apps: readonly AppObserveResult[] }>
    | Readonly<{ status: 'rejected'; issue: Issue; cleanupIssues?: readonly Issue[] }>;
export type PreviewResult = Readonly<AppIdentity & { status: 'previewed';
    views: readonly Pick<ViewSnapshot, 'id' | 'type' | 'name' | 'viewInstanceId' | 'static' | 'body'>[] }>
    | Readonly<{ status: 'rejected'; issue: Issue }>;
export type ViewGrant = Readonly<{ viewId: string; toolIds: readonly string[] }>;
export type AppSelection = Readonly<{
    views: readonly ViewGrant[];
    refs: readonly RefGrant[];
    closeViewIds: readonly string[];
}>;
export interface TurnSelection {
    readonly turn?: Turn<never>;
    readonly apps: readonly (AppIdentity & AppSelection)[];
}
export type AdoptTurnResult = Readonly<{ status: 'adopted'; cleanupIssues: readonly Issue[] }>
    | Readonly<{ status: 'rejected'; issue: Issue }>;
export type RefSlot = Readonly<{ param: string; index?: number }>;
export type Invocation = Readonly<{ invocationId: string; appId: AppID }> & (
    | Readonly<{ kind: 'tool'; toolId: string; viewId: string; args: JsonObject; refSlots?: readonly RefSlot[] }>
    | Readonly<{ kind: 'closeView'; viewId: string }>
);
export type InspectRefMode = 'schema' | 'value';
export type InspectRefResult = Readonly<{ status: 'ready'; schema: JsonObject; path: RefPath }>
    | Readonly<{ status: 'ready'; value: JsonValue }> | Readonly<{ status: 'rejected'; issue: Issue }>;
export type PublicRefValue = Readonly<{ appId: AppID; viewId: string; refId: string; path: RefPath; value: JsonValue }>;
export type ReadPublicRefsResult = Readonly<{ status: 'ready'; refs: readonly PublicRefValue[] }>
    | Readonly<{ status: 'rejected'; issue: Issue }>;
export interface Turn<App = InstanceInteraction> {
    readonly isCurrent: boolean;
    observe(apps: readonly App[]): Promise<ObserveResult>;
    /** Original observations, available after observe settles and before adoption or release. */
    readObservations(): readonly AppObserveResult[] | undefined;
    adopt(selection: TurnSelection): AdoptTurnResult;
    invoke(request: Invocation, options?: WaitOptions): Promise<InvokeResult>;
    inspectRef(address: string, mode: InspectRefMode): InspectRefResult;
    readPublicRefs(addresses?: readonly string[]): ReadPublicRefsResult;
    release(): readonly Issue[];
}

export type ReceiptLocator = AppIdentity & Readonly<{ invocationId: string }>;
export type Receipt = ReceiptLocator & Readonly<{ admitted: true }> & ViewToolInvocationTerminal;
export type Pending = ReceiptLocator & Readonly<{ status: 'pending'; admitted: true }>;
export type Refused = Readonly<{ status: 'rejected'; admitted: false; issue: Issue; invocationId?: string }>;
export type ReceiptUnavailable = Readonly<{ status: 'unavailable'; issue: Issue }>;
export type InvokeResult = Receipt | Pending | Refused | (ReceiptUnavailable & (
    | (ReceiptLocator & Readonly<{ admitted: true }>)
    | { readonly [Field in keyof ReceiptLocator | 'admitted']?: never }
));
export type ReceiptAccess = Receipt | Pending | ReceiptUnavailable;

export type InvocationSource = AppIdentity & Readonly<{ snapshotId: string }> & (
    | Readonly<{ kind: 'tool'; tool: ToolDescriptor; receiver: ViewToolReceiver }>
    | Readonly<{ kind: 'closeView'; viewType: string; receiver: ViewToolReceiver }>
);
export interface InvocationContext {
    readonly invocationId: string;
    readonly source: InvocationSource;
    readonly rawArgs: JsonObject;
    readonly effectiveArgs: JsonObject;
    readonly refSources: readonly SnapshotValueRefSource[];
    readonly signal: CancellationSignal;
}
export type ReceiptMetadata = ReceiptLocator & Readonly<{ snapshotId: string; operation:
    | Readonly<{ kind: 'tool'; toolId: string; viewId: string; viewInstanceId: string }>
    | Readonly<{ kind: 'closeView'; viewId: string; viewInstanceId: string }> }>;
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
export interface AppInteractionPolicy {
    project(context: Readonly<{ source: Pick<StoredSnapshot, 'id' | 'appId' | 'instanceId' | 'views' | 'refs' | 'tools'>; signal: CancellationSignal }>):
        AppSelection | Promise<AppSelection>;
    authorize(context: InvocationContext): boolean | Promise<boolean>;
    canReadReceipt(metadata: ReceiptMetadata, signal: CancellationSignal): boolean | Promise<boolean>;
}
export interface AppInteractionSource {
    readonly appId: string;
    readonly instanceId: string;
    readonly policy: AppInteractionPolicy;
    readonly execution: {
        retain(publication: Readonly<{ snapshot: StoredSnapshot; sourceEpoch: number }>): RetainedExecution;
    };
}
export interface InteractionStats {
    readonly closed: boolean;
    readonly activeInvocations: number;
    readonly activeReads: number;
    readonly activeAuthorizations: number;
    readonly activeProjects: number;
    readonly receiptEntries: number;
    readonly receiptContents: number;
    readonly receiptBytes: number;
    readonly retiredReceiptBytes: number;
    readonly activeInvocation?: ReceiptLocator & Readonly<{ status: Pending['status'] | Receipt['status'] }>;
    readonly issue?: Issue;
}
export interface InstanceInteraction {
    preview(): Promise<PreviewResult>;
    readReceipt(invocationId: string, options?: WaitOptions): Promise<ReceiptAccess>;
    inspect(): InteractionStats;
    close(): InteractionStats;
    whenClosed(): Promise<void>;
}
