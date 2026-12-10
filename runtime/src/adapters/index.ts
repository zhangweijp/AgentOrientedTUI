/** Driver-neutral Runtime presentation resources. */
export { DEFAULT_AOTUI_SYSTEM_INSTRUCTION } from './system-instruction.js';
export { DESKTOP_TOOL_NAMES } from './public-tool-name.js';
export { buildViewMessageMarkup, collapsedWindowText, escapeXmlText, escapeXmlAttribute, diagnosticXmlText } from './view-message.js';
export { fitWindowPresentation, type WindowPresentation, type WindowRequestCost } from './window-budget.js';
export { projectNativeToolSchema, type PresentedRef } from './tool-projection.js';
export { projectDesktop, captureSystemInput, inspectRefSchema, type DesktopCapability, type ToolEntrance, type NativeTool, type PtcTool,
    type ViewPresentation, type DeliveredApp, type DeliveredView, type PresentationAdoption, type PresentationPlan,
    type AppTarget, type ViewTarget, type SystemRoute } from './desktop-presentation.js';
export { adoptPresentation, type BoundPresentation, type NativeInvocationOptions, type ManagedNativeInvocationOptions, type ManagedNativeInvocationResult,
    type ManagedLocalResult, type LocalExecutionOptions, type LocalExecutionAction, type StandardInvocationResult,
    type WindowState, type WindowTransition } from './standard-invocation.js';
export { runStandardStdio } from './stdio.js';
