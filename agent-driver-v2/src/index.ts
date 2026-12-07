/**
 * @aotui/agent-driver-v2 - Main Entry Point
 */

export { AgentDriverV2 } from './core/agent-driver-v2.js';
export { ModelInputError, isConfirmedContextOverflowError } from './core/llm-client.js';
export {
    MAX_MODEL_TOOL_RESULT_BYTES,
    NEUTRAL_TOOL_RESULT_OMITTED,
    attachTrustedToolOutcomes,
    compactToolResultPartForHistory,
    readTrustedToolOutcome,
    type ToolResultPartLike,
    type TrustedToolOutcome,
} from './core/tool-result-budget.js';
export { createLanguageModel, resolveProviderEndpoint } from './core/provider-factory.js';
export { createProviderToolSchemaPolicy, ProviderToolSchemaError, type ProviderToolSchemaPolicy } from './core/provider-tool-schema.js';
// Source adapters construct tools through the same AI SDK contract as Driver.
export { jsonSchema } from 'ai';
export type { LanguageModelUsage, Tool } from 'ai';
export type {
    ContextDrivenSource,
    DrivenSourceContext,
    MessageWithTimestamp,
    ToolResult,
    ToolOutcomeStatus,
    ToolConsoleScope,
    ToolSubcallFact,
    AgentDriverV2Config,
    LLMConfig,
    ModelInputLimits,
    ModelInputMeasurement,
    MeasureModelRequest,
    FittedModelRequest,
} from './core/interfaces.js';
