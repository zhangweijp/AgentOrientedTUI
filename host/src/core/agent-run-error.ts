import { ModelInputError, ProviderToolSchemaError } from '@aotui/agent-driver-v2';

export type AgentRunErrorCategory = 'model_input' | 'provider' | 'network' | 'rate_limit' | 'unknown';

export interface ClassifiedAgentRunError {
    category: AgentRunErrorCategory;
    userFacingMessage: string;
    isModelInputError: boolean;
}

export function classifyAgentRunError(error: Error): ClassifiedAgentRunError {
    if (error instanceof ModelInputError || error instanceof ProviderToolSchemaError) {
        return {
            category: 'model_input',
            userFacingMessage: error.message,
            isModelInputError: true,
        };
    }

    const raw = error.message || 'Unknown error';
    const normalized = raw.toLowerCase();

    if (
        normalized.includes('api key') ||
        normalized.includes('unauthorized') ||
        normalized.includes('invalid_api_key') ||
        normalized.includes('authentication') ||
        normalized.includes('forbidden') ||
        normalized.includes('401') ||
        normalized.includes('403')
    ) {
        return {
            category: 'provider',
            userFacingMessage: `LLM 调用失败：Provider 认证异常（API Key 或模型配置不可用）。\n请打开 Settings 检查 Provider、Model 与 API Key 后重试。\n\n技术详情：${raw}`,
            isModelInputError: false,
        };
    }

    if (
        normalized.includes('network') ||
        normalized.includes('fetch failed') ||
        normalized.includes('enotfound') ||
        normalized.includes('econnrefused') ||
        normalized.includes('etimedout') ||
        normalized.includes('socket hang up') ||
        normalized.includes('internet')
    ) {
        return {
            category: 'network',
            userFacingMessage: `LLM 调用失败：网络不可用或请求超时。\n请检查网络连接、代理配置或稍后重试。\n\n技术详情：${raw}`,
            isModelInputError: false,
        };
    }

    if (
        normalized.includes('rate limit') ||
        normalized.includes('too many requests') ||
        normalized.includes('quota') ||
        normalized.includes('429')
    ) {
        return {
            category: 'rate_limit',
            userFacingMessage: `LLM 调用失败：请求频率/额度受限。\n请稍后重试，或切换到其他可用模型。\n\n技术详情：${raw}`,
            isModelInputError: false,
        };
    }

    return {
        category: 'unknown',
        userFacingMessage: `LLM 调用失败：${raw}\n请检查当前 Provider 配置或稍后重试。`,
        isModelInputError: false,
    };
}
