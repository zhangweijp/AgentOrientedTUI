export { createApp } from './app-factory/createApp.js';
export type { AppAuthorContext, AppExecutionDiagnostic, AppLifecycleCallbacks, CreateAppConfig, VersionedAppFrame, PublishResult } from './app-factory/createApp.js';
export type { BuildFrame, MultipleFrame, SingleFrame, ViewFrame } from './app-factory/frames.js';
export type { FrameRef } from './app-factory/refs.js';
export { defineViewType } from './tools/view-type-tool.js';
export type { ArgsOf, DeepReadonly, JsonSchemaObject, ViewType } from './tools/view-type-tool.js';
export type { StandardJSONSchemaV1 } from './tools/schema-types.js';
export type { AppCapability, VersionedStaticEntry, VersionedStaticSnapshot, AppID, AppLaunchConfig, DesktopID, Issue, JsonValue, ToolError, ToolResult, TUIAppFactory, ViewMultiplicity } from '@aotui/core';
