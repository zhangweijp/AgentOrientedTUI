import type { FinishReason } from 'ai';

/**
 * ToolResult - 工具执行结果
 */
export type ToolOutcomeStatus = 'succeeded' | 'rejected' | 'failed' | 'accepted' | 'unknown';
export type ToolConsoleScope = 'retained' | 'reset' | 'lost';

export interface ToolSubcallFact {
    readonly invocationId: string;
    readonly toolName: string;
    readonly status: string;
    readonly admitted?: boolean;
    readonly code?: string;
}

export interface ToolResult {
    /** Tool Call ID，用于匹配 ToolCall */
    toolCallId: string;
    /** 工具名称 */
    toolName: string;
    /** Internal execution classification for metrics; never a model-facing result envelope. */
    outcomeStatus?: ToolOutcomeStatus;
    /** Tool output or recovery details. Core receipts belong to the source. */
    result?: unknown;
    /** 受控错误信息；配合 outcomeStatus 区分拒绝、失败和未知。 */
    error?: {
        code: string;
        message: string;
    };
    /** Trusted Console scope state produced by `run_code` execution; never inferred from business JSON. */
    scope?: ToolConsoleScope;
    /** Trusted child call execution facts recorded by `run_code` dispatch; never inferred from business JSON. */
    subcalls?: readonly ToolSubcallFact[];
}

export interface ModelInputMeasurement {
    readonly method: 'utf8-bytes';
    readonly inputBytes: number;
    readonly safety: number;
    readonly estimated: number;
    readonly inputLimit: number;
    readonly outputReserved: number;
}

/** Actual SDK-normalized and Provider-reported termination of a returned model response. */
export interface ModelFinish {
    readonly finishReason: FinishReason;
    readonly rawFinishReason?: string;
}
