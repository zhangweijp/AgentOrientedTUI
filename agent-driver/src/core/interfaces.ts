/**
 * @aotui/agent-driver - Core Interfaces
 * 
 * 定义 Agent Driver 的核心接口：
 * - ContextDrivenSource: 本轮上下文驱动源接口
 * - MessageWithTimestamp: 带时间戳的消息
 * - ToolResult: 工具执行结果
 * - AgentDriverConfig: 配置接口
 * 
 * 基于 Vercel AI SDK v6
 */

import type { AcceptedToolIntent, ConfirmedPresentation, DriverCleanupEvidence, ManagedToolExecution,
    ManagedWorkLoop, SourceSidecar } from './managed-contracts.js';
import type { ModelFinish, ModelInputMeasurement, ToolResult } from './model-execution-types.js';
export type { ModelFinish, ModelInputMeasurement, ToolConsoleScope, ToolOutcomeStatus, ToolResult, ToolSubcallFact } from './model-execution-types.js';
import type { LanguageModelUsage, ModelMessage, Tool, ToolModelMessage } from 'ai';

/**
 * AgentState - AgentDriver 状态
 * 
 * - **idle**: 空闲，等待信号
 * - **thinking**: 收到信号，正在整合消息并调用 LLM
 * - **executing**: LLM 返回 ToolCalls，正在执行工具
 */
export type AgentState = 'idle' | 'thinking' | 'executing';
export type ContextRegion = 'static' | 'session' | 'projection';

/**
 * MessageWithTimestamp - 带时间戳的消息
 * 
 * 扩展 ModelMessage，添加时间戳用于排序
 * 
 * @example
 * const message: MessageWithTimestamp = {
 *   role: 'user',
 *   content: [{ type: 'text', text: 'Hello' }],
 *   timestamp: Date.now()
 * };
 */
export type MessageWithTimestamp = ModelMessage & {
    /** Unix timestamp (ms) */
    timestamp: number;
    /** Logical region for Driver assembly: frozen static prefix, session history/tail, or current text projection. */
    region?: ContextRegion;
    /** A trusted, settled history summary belongs before the current Projection. */
    settledPrefix?: true;
};

export type MeasureModelRequest = (candidate: DrivenSourceContext, feedback?: object) => Promise<ModelInputMeasurement>;

export interface FittedModelRequest {
    /** Omit when the original presentation fits. */
    readonly context?: DrivenSourceContext;
    readonly measurement: ModelInputMeasurement;
    readonly feedback?: object;
    /** Store the exact report used when sealing the Tool message. */
    readonly retainFeedback?: () => void;
}

/** One source's messages, tools and invocation route captured for one model turn. */
export interface DrivenSourceContext {
    readonly sidecar?: SourceSidecar;
    /** The captured presentation must be rebuilt and freshly captured before a managed send. */
    readonly requiresPresentationRebuild?: boolean;
    confirmAcceptedPresentation?(confirmation: ConfirmedPresentation): void;
    /** Tools whose managed executor itself is the local side-effect boundary. Other managed executors arm their actual underlying dispatch. */
    readonly driverArmedTools?: ReadonlySet<string>;
    executeManagedTool?(intent: AcceptedToolIntent, args: unknown, signal: AbortSignal): Promise<ManagedToolExecution>;
    /** Observe actual release of this capture, including resources whose original release was uncertain. */
    waitForRelease?(): Promise<readonly DriverCleanupEvidence[]>;
    messages: MessageWithTimestamp[];
    tools: Record<string, Tool>;
    /** Adopt this prepared context for a model turn; diagnostic reads do not call it. */
    adopt?: () => void | Promise<void>;
    /** Request admission must preserve the tools supplied by this context. */
    preserveTools?: boolean;
    /** Evaluate layouts using the captured data before adopting a context. */
    fitModelBudget?: (measure: MeasureModelRequest, includeToolFeedback: boolean) => Promise<FittedModelRequest>;
    /** Contains only management tools and their required directory. */
    managementOnly?: boolean;
    /** Captured executors that complete promptly on abort with their original result or receipt. */
    toolsSettlingOnAbort?: ReadonlySet<string>;
    /** Uses the bindings captured with this context, rather than a later source read. */
    executeTool?: (
        toolName: string,
        args: unknown,
        toolCallId: string,
        signal?: AbortSignal,
    ) => Promise<ToolResult | undefined>;
    /** Releases resources held by this context after model and tool execution finish. */
    release?: () => void | Promise<void>;
}

/**
 * Atomic source contract. A model turn owns one captured set of messages, tools,
 * and tool bindings, so callers do not need to implement split-read methods.
 */
export interface ContextDrivenSource {
    readonly name: string;
    getContext(toolSchema?: import('./provider-tool-schema.js').ProviderToolSchemaPolicy, signal?: AbortSignal): Promise<DrivenSourceContext>;
    onUpdate(callback: () => void): () => void;
}

export interface AdoptedModelRequest {
    readonly messages: readonly ModelMessage[];
    readonly toolNames: readonly string[];
    readonly sources: ReadonlyArray<Readonly<{
        name: string;
        messages: readonly MessageWithTimestamp[];
    }>>;
}

/**
 * AgentDriverConfig - 配置接口
 */
export interface AgentDriverConfig {
    readonly managed?: ManagedWorkLoop;
    /** Driven Sources 列表 */
    sources: ContextDrivenSource[];

    /** 
     * LLM 配置
     * 
     * 支持多种配置格式，详见 LLMConfig 接口文档
     */
    llm: LLMConfig;

    /** 工作循环配置 */
    workLoop?: {
        /** 信号防抖时间 (ms)，默认 300 */
        debounceMs?: number;
    };

    /** 
     * Assistant Message 事件监听器
     * 
     * 当 LLM 返回 assistant message 时触发
     * 
     * @param message - Save the complete assistant message, including ordered provider-executed parts.
     * 
     * @example
     * onAssistantMessage: (message) => {
     *   console.log('LLM returned:', message);
     *   messageService.addMessage(topicId, message);
     * }
     */
    onAssistantMessage?: (message: ModelMessage) => void;

    /** 
     * ToolResult Message 事件监听器
     * 
     * 当 ToolCall 执行完成，生成 toolresult message 时触发
     * 
     * @param message - Tool Message (包含一个或多个 tool-result)
     * @param results - Source execution results in part order. An SDK-generated protocol result has no Source results.
     * Return the save promise when persistence is asynchronous so session close can await it.
     * 
     * @example
     * onToolResult: (message) => {
     *   console.log('Tool executed:', message);
     *   messageService.addMessage(topicId, message);
     * }
     */
    onToolResult?: (message: ModelMessage, results: readonly ToolResult[]) => void | Promise<void>;

    /** Usage reported for a successful model response, separate from session messages. */
    onLLMUsage?: (usage: LanguageModelUsage) => void;

    /** Read-only response observer, including responses with no visible assistant text or usage.
     * A finish reason is not a business completion or a tool execution receipt.
     */
    onModelFinish?: (finish: ModelFinish) => void;

    /** 状态变化监听器 (可选，用于调试) */
    onStateChange?: (oldState: AgentState, newState: AgentState) => void;

    /**
     * Text Delta 事件监听器 (流式输出)
     *
     * 当 LLM 逐 token 输出文本时触发，用于实现流式渲染。
     * 每次回调包含一个增量文本片段 (delta)。
     * 完整的 assistant message 仍通过 onAssistantMessage 在流结束后触发。
     *
     * @param delta - 增量文本片段
     */
    onTextDelta?: (delta: string) => void;

    /**
     * Reasoning Delta 事件监听器 (流式推理输出)
     *
     * 当 LLM 逐 token 输出推理/思考过程时触发（如 Claude extended thinking）。
     * 每次回调包含一个增量推理文本片段 (delta)。
     *
     * @param delta - 增量推理文本片段
     */
    onReasoningDelta?: (delta: string) => void;

    /**
     * 工作循环错误监听器
     *
     * 当 AgentDriver 在 run loop 中遇到异常（如 LLM 调用失败、网络异常等）时触发。
     */
    onRunError?: (error: Error) => void;

    /**
     * Optional Host history compaction hook invoked during pre-send budget convergence
     * or after a confirmed Provider context-length overflow (max 1 rebuild per run).
     * Return true when history was compacted and contexts should be re-captured.
     */
    onCompactHistory?: (reason: string) => boolean | Promise<boolean>;

    /**
     * Read-only observer invoked once after a request passes deduplication and all
     * selected sources are adopted, immediately before sending to the Provider.
     */
    onModelRequest?: (request: AdoptedModelRequest) => void;
}


/**
 * ProviderConfig - LLM Provider 配置
 * 
 * 用于自定义 Provider 行为，支持：
 * - 自定义 baseURL (兼容 OpenRouter, models.dev 等)
 * - 自定义 headers
 * - Provider-specific 配置
 * 
 * @example
 * // 使用 OpenRouter
 * const config: ProviderConfig = {
 *   id: 'openrouter',
 *   baseURL: 'https://openrouter.ai/api/v1',
 *   headers: { 'HTTP-Referer': 'https://my-app.com' }
 * };
 * 
 * // 使用 Alibaba Qwen
 * const config: ProviderConfig = {
 *   id: 'alibaba',
 *   baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'
 * };
 */
export interface ProviderConfig {
    /** Restrict every OpenRouter request to this exact :free text model with zero-priced routing. */
    openRouterFreeOnly?: boolean;
    /** The selected Provider identifier. */
    id: string;

    /** 
     * 自定义 Base URL
     * 
     * 用于 OpenAI 兼容的 API 端点，例如:
     * - OpenRouter: 'https://openrouter.ai/api/v1'
     * - Alibaba: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'
     * - Moonshot: 'https://api.moonshot.cn/v1'
     */
    baseURL?: string;

    /** Function schema mode for OpenAI and DeepSeek. Non-strict is the default. */
    toolSchemaMode?: 'non-strict' | 'strict';

    /** Opt-in tool loading on the official OpenAI Responses route. */
    openaiResponsesTools?: {
        readonly search: 'hosted' | 'client';
        readonly additionalTools?: readonly string[];
        readonly deferredTools?: readonly string[];
    };

    /** 自定义 HTTP Headers */
    headers?: Record<string, string>;
}

export interface ModelInputLimits {
    readonly contextWindow: number;
    readonly maxInputTokens?: number;
    readonly maxOutputTokens: number;
    readonly capabilities?: LLMConfig['modelCapabilities'];
}

export interface LLMConfig {
    /** Require the caller's key and endpoint. No environment credential or endpoint discovery. */
    credentialMode?: 'explicit';
    /** Nonempty model ID sent to the selected Provider verbatim. */
    model: string;

    /** The Provider and its optional endpoint and headers. */
    provider: ProviderConfig;

    /** Defaults to the API key environment variable for the selected Provider. */
    apiKey?: string;

    /** 
     * 温度 (默认 0.7)
     * 
     * 控制生成的随机性，范围 0-2
     * The native DeepSeek adapter omits this setting when the model defaults to thinking.
     */
    temperature?: number;

    /** Trusted Host limit lookup for the actual provider and model used for this request. */
    inputBudget?: (target: Readonly<{ providerId: string; modelId: string }>) =>
        ModelInputLimits | undefined | Promise<ModelInputLimits | undefined>;

    /**
     * 模型能力（来自 models.dev 等上游元数据）
     */
    modelCapabilities?: {
        /** 是否支持 tool calls */
        toolCall?: boolean;
        /** 输入模态能力 */
        input?: {
            image?: boolean;
            pdf?: boolean;
        };
    };
}


/**
 * LLMResponse - LLM 响应
 */
export interface LLMResponse {
    protocolIssue?: import('./managed-contracts.js').DriverIssue;
    finish: ModelFinish;
    /** Calls the Driver must dispatch to a Source. */
    toolCalls: Array<{
        toolCallId: string;
        toolName: string;
        args: unknown;
    }>;
    /** Token 使用情况 */
    usage?: LanguageModelUsage;
    /** Assistant Message (用于构建消息历史) */
    assistantMessage?: ModelMessage;
    /** Protocol results already produced by the model SDK. */
    toolMessages?: ToolModelMessage[];
    /** Client-side SDK validation rejections (undeclared tool or invalid schema args) keyed by toolCallId. */
    invalidToolCalls?: ReadonlyMap<string, import('./managed-contracts.js').DriverIssue>;
}
