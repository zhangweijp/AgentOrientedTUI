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
    AdoptTurnResult, AppID, AppLaunchConfig, AppObservation, AppObserveResult, AppSelection, DesktopID, ErrorCode, InspectRefMode, InspectRefResult,
    Invocation, InvokeResult, Issue, JsonObject, JsonValue, ObserveResult, PreviewResult, PublicRefValue, ReadPublicRefsResult,
    Receipt, ReceiptAccess, ReceiptLocator, RefConsumer, RefDescriptor, RefGrant, RefIdentity, RefPath, RefSlot, ToolDescriptor,
    ToolError, ToolResult, Turn, TurnSelection, ViewGrant, ViewSnapshot, WaitOptions,
} from '@aotui/core';
export type { AppInteractionPolicy, InvocationContext, ReceiptMetadata } from '@aotui/core/host';
export type { UpdateSignal } from './spi/core/signals.js';
export type {
    AppDiscoveryInfo, AppPolicyTarget, CreateDesktopOptions, IDesktop, IKernel, OpenAppOptions,
    RegisterAppOptions, RunningApp, RunningAppResult,
} from './spi/runtime/kernel.interface.js';
export type {
    AppExecutionBackend, AppExecutionEvent, AppExecutionHandle, AppExecutionIssue, AppExecutionLaunch,
    AppExecutionProjection, AppExecutionRequest,
} from './spi/runtime/execution-backend.js';
export type { AppCleanup, CloseHandle, CloseReport, CloseWaitResult } from './spi/runtime/close.interface.js';
