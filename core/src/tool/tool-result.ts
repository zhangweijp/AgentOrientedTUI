import { sanitizeDiagnosticText } from '../snapshot/json.js';
import type { JsonValue } from '../snapshot/types.js';

type JsonObject = Readonly<Record<string, JsonValue>>;
/** Public transport data. Local Error instances, stack and cause are not wire errors. */
export type ToolError = {
    readonly code: string;
    readonly message: string;
    readonly context?: JsonObject;
};
type Success = Readonly<{ success: true; data?: JsonObject; error?: never }>;
type Failure = Readonly<{ success: false; error: ToolError; data?: JsonObject }>;
/** A short application receipt. */
export type ToolResult = Success | Failure;

export interface ToolResultDiagnostic {
    readonly code: 'TOOL_RESULT_INVALID';
    readonly path: string;
    readonly message: string;
}

function fieldPath(base: string, key: string): string {
    return base + '[' + JSON.stringify(sanitizeDiagnosticText(key, 129, '…')) + ']';
}

/** Diagnose the first structural violation in a captured JSON ToolResult without exposing business values. */
export function diagnoseToolResultData(value: unknown): ToolResultDiagnostic | undefined {
    const object = (input: unknown): input is Readonly<Record<string, unknown>> =>
        input !== null && typeof input === 'object' && !Array.isArray(input);
    if (!object(value))
        return { code: 'TOOL_RESULT_INVALID', path: '$.result', message: 'Expected ToolResult to be a JSON object.' };
    const unexpected = Object.keys(value).find(key => !['success', 'data', 'error'].includes(key));
    if (unexpected !== undefined)
        return { code: 'TOOL_RESULT_INVALID', path: fieldPath('$.result', unexpected), message: 'Unexpected field on ToolResult.' };
    if (value.success !== true && value.success !== false)
        return { code: 'TOOL_RESULT_INVALID', path: '$.result.success', message: 'Expected ToolResult.success to be a boolean.' };
    if (Object.hasOwn(value, 'data') && !object(value.data))
        return { code: 'TOOL_RESULT_INVALID', path: '$.result.data', message: 'Expected ToolResult.data to be a JSON object.' };
    if (value.success) {
        if (Object.hasOwn(value, 'error'))
            return { code: 'TOOL_RESULT_INVALID', path: '$.result.error', message: 'Successful ToolResult cannot include error.' };
        return undefined;
    }
    const error = value.error;
    if (!object(error))
        return { code: 'TOOL_RESULT_INVALID', path: '$.result.error', message: 'Failed ToolResult must include an error object.' };
    const unexpectedError = Object.keys(error).find(key => !['code', 'message', 'context'].includes(key));
    if (unexpectedError !== undefined)
        return { code: 'TOOL_RESULT_INVALID', path: fieldPath('$.result.error', unexpectedError), message: 'Unexpected field on ToolResult.error.' };
    if (typeof error.code !== 'string' || error.code.length === 0)
        return { code: 'TOOL_RESULT_INVALID', path: '$.result.error.code', message: 'Expected ToolResult.error.code to be a non-empty string.' };
    if (typeof error.message !== 'string')
        return { code: 'TOOL_RESULT_INVALID', path: '$.result.error.message', message: 'Expected ToolResult.error.message to be a string.' };
    if (Object.hasOwn(error, 'context') && !object(error.context))
        return { code: 'TOOL_RESULT_INVALID', path: '$.result.error.context', message: 'Expected ToolResult.error.context to be a JSON object.' };
    return undefined;
}

/** Validate a result after the existing boundary has captured it as bounded JSON. */
export function isToolResultData(value: unknown): value is ToolResult {
    return diagnoseToolResultData(value) === undefined;
}
