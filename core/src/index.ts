export { AOTUIError, type ErrorCode, type Issue } from './errors.js';
export { captureAppMetadata, type AppMetadata } from './app/app-metadata.js';
export { APP_PROTOCOL, APP_PROTOCOL_MAJOR, readAppFactory, type TUIAppFactory } from './app/app-factory.interface.js';
export type { ViewToolInvocationTerminal } from './tool/invocation-terminal.js';
export type { AppLaunchConfig } from './app/app-config.interface.js';
export type { AppID, DesktopID } from './app/identity.js';
export { isInstanceName, isRefId, isToolName, isViewTypeName } from './snapshot/types.js';
export type { JsonObject, JsonValue, MinimalViewType, ToolDescriptor, ViewMultiplicity, ViewSnapshot } from './snapshot/types.js';
export {
    canonicalJson, checkJsonLimits, checkWireJson, copyJson, copyWireJson,
    isSafeJsonNumber, isSnapshotDataError, MAX_SAFE_JSON_NUMBER, sanitizeDiagnosticText, SnapshotDataError, utf8Size,
    type JsonCopyLimits,
} from './snapshot/json.js';
export { compileToolParameters, compileValueSchema } from './tool/tool-parameters.js';
export type { ParameterDiagnostic, ToolParameterCompileResult, ToolParameterContract, ToolParameterValidation } from './tool/tool-parameters.js';
export { isToolResultData, type ToolError, type ToolResult } from './tool/tool-result.js';
export type { RefPath } from './tool/ref-path.js';
export type { PublishResult } from './projection/coordinator.js';
export type {
    AdoptTurnResult, AppObservation, AppObserveResult, AppSelection, CancellationSignal, SampledPreview, InspectRefMode, InspectRefResult, ExecutionOperationRef, Invocation, InvocationOptions, InvokeResult,
    ObserveResult, PreviewResult, RefValue, ReadRefsResult, Receipt, ReceiptLocator,
    RefConsumer, RefDescriptor, RefGrant, RefIdentity, Turn, TurnSelection, ViewGrant, WaitOptions,
} from './invocation/app-interaction-types.js';

export { captureVersionedStatic, captureAppCapabilities, type AppCapability, type VersionedStaticEntry, type VersionedStaticSnapshot, type SnapshotEvidence } from './snapshot/versioned-static.js';
