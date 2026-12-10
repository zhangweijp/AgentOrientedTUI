/** Public Runtime assembly and Host contracts. */
import { Kernel } from './kernel/index.js';
import { defineRuntimeConfig, type RuntimeConfigInput } from './spi/config/index.js';
import type { IKernel } from './spi/runtime/kernel.interface.js';

export function createRuntime(input: RuntimeConfigInput = {}): IKernel {
    return new Kernel(defineRuntimeConfig(input));
}

export { defineRuntimeConfig, type RuntimeConfig, type RuntimeConfigInput } from './spi/config/index.js';
export { createDesktopId } from './spi/core/id-factory.js';
export { readAppManifest, type AppManifest } from './engine/app/manifest.js';
export { AOTUIError } from '@aotui/core';
export type {
    AdoptTurnResult, AppCapability, AppID, AppLaunchConfig, AppObservation, AppObserveResult, AppSelection, DesktopID, ErrorCode, InspectRefMode, InspectRefResult,
    ExecutionOperationRef, InvocationOptions, Invocation, InvokeResult, Issue, JsonObject, JsonValue, ObserveResult, PreviewResult, RefValue, ReadRefsResult,
    Receipt, ReceiptLocator, RefConsumer, RefDescriptor, RefGrant, RefIdentity, RefPath, ToolDescriptor, SnapshotEvidence, SampledPreview, VersionedStaticEntry, VersionedStaticSnapshot,
    ToolError, ToolResult, Turn, TurnSelection, ViewGrant, ViewSnapshot, WaitOptions,
} from '@aotui/core';
export type { ExecutionFact, InvocationContext } from '@aotui/core/host';
export type { UpdateSignal } from './spi/core/signals.js';
export type {
    AppDiscoveryInfo, CreateDesktopOptions, IDesktop, IKernel, OpenAppOptions,
    RegisterAppOptions, RunningApp, RunningAppResult,
} from './spi/runtime/kernel.interface.js';
export type {
    AppExecutionBackend, AppExecutionEvent, AppExecutionHandle, AppExecutionIssue, AppExecutionLaunch,
    AppExecutionProjection, AppExecutionRequest,
} from './spi/runtime/execution-backend.js';
export type { AppCleanup, CloseHandle, CloseOptions, CloseReport, CloseWaitResult, ReleaseWaitResult } from './spi/runtime/close.interface.js';

export type * from './spi/runtime/managed-execution.js';
