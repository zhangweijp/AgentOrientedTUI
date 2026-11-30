import type { AppID, AppLaunchConfig, DesktopID, Issue, JsonObject, JsonValue, RefScope } from '@aotui/core';
import type { MinimalViewType, ViewToolInvocationTerminal } from '@aotui/core/producer';

export type ExecutionViewType = MinimalViewType;
type Opening = Readonly<{ id: string; type: string; viewInstanceId: string }>;
type ExecutionView = Opening | (Opening & Readonly<{
    name: string; body: string; tools: readonly string[]; canClose: boolean;
}>);
type ExecutionRef = Readonly<{
    viewId: string; id: string; scope: RefScope;
    refType?: string; itemType?: string; valueSchema: JsonObject; value: JsonValue;
}>;

/** One complete App sample. Only open carries the shared declarations. */
export interface AppExecutionProjection {
    readonly sourceEpoch: number;
    readonly views: readonly ExecutionView[];
    readonly refs: readonly ExecutionRef[];
}

export interface AppExecutionLaunch {
    readonly appId: AppID;
    readonly desktopId: DesktopID;
    readonly instanceId: string;
    readonly installationId: string;
    readonly name: string;
    readonly command?: readonly string[];
    readonly modulePath?: string;
    readonly config?: AppLaunchConfig;
    readonly toolsEnabled: boolean;
    readonly timeoutMs: number;
}

type InvokeOperation =
    | Readonly<{ operation: 'tool'; tool: Readonly<{ viewType: string; name: string }>; input: JsonObject }>
    | Readonly<{ operation: 'closeView' }>;

export type AppExecutionRequest = Readonly<{ id: string }> & (
    | Readonly<{ kind: 'initialize' | 'open' | 'stop' | 'close' | 'releaseSample' }>
    | Readonly<{ kind: 'observe'; retain: boolean }>
    | (Readonly<{ kind: 'invoke'; sampleId: string; viewId: string }> & InvokeOperation)
);

export type AppExecutionIssue = Issue;
export type AppExecutionCleanup =
    | Readonly<{ status: 'not-required' | 'completed' }>
    | Readonly<{ status: 'failed' | 'unknown'; issue: AppExecutionIssue }>;

export type ExecutionReply = Readonly<{ kind: 'reply'; id: string; appId: AppID; instanceId: string }> & (
    | Readonly<{ status: 'ready' }>
    | Readonly<{ status: 'done'; frame?: AppExecutionProjection; viewTypes?: readonly ExecutionViewType[]; cleanup?: AppExecutionCleanup }>
    | Readonly<{ status: 'failed'; issue: AppExecutionIssue; cleanup?: AppExecutionCleanup }>
    | Readonly<{ status: 'tool'; terminal: ViewToolInvocationTerminal }>
);
export type ExecutionUpdate = Readonly<{
    kind: 'update'; appId: AppID; instanceId: string;
    reason: 'view_updated' | 'projection_failed' | 'projection_recovered' | 'attention_requested';
    issue?: AppExecutionIssue;
}>;

export type AppExecutionEvent = ExecutionReply | ExecutionUpdate
    /** All complete receipts precede channelEnded. The execution may still be live. */
    | Readonly<{ kind: 'channelEnded'; issue?: AppExecutionIssue }>
    /** Actual execution exit and receipt channel drain. */
    | Readonly<{ kind: 'exited'; issue?: AppExecutionIssue }>;

export interface AppExecutionHandle {
    /** Report confirmed non-entry with a terminal reply. A thrown send can leave the actual outcome unknown. */
    send(request: AppExecutionRequest): void;
    /** Request termination. The backend reports confirmed exit separately. */
    terminate(): void | Promise<void>;
}

export interface AppExecutionBackend {
    /** Return one fresh handle synchronously. Throw only if there is no execution to release. */
    start(launch: AppExecutionLaunch, emit: (event: AppExecutionEvent) => void): AppExecutionHandle;
}
