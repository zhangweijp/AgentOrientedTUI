import { diagnoseToolResultData, isToolResultData, type ToolResult } from '../tool/tool-result.js';
import { copyWireJson, isSnapshotDataError, JsonCopyLimitError, sanitizeDiagnosticText } from '../snapshot/json.js';
import type { JsonValue } from '../snapshot/types.js';
import type { Issue } from './app-interaction-types.js';

export function jsonObject(value: unknown): value is Readonly<Record<string, JsonValue>> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function exactFields(value: object, required: readonly string[]): boolean {
    return Object.keys(value).length === required.length && required.every(key => Object.hasOwn(value, key));
}
export type ExecutionMapping = Readonly<{ status: 'completed'; result: ToolResult & JsonValue }> |
    Readonly<{ status: 'rejected' | 'unknown'; issue: Pick<Issue, 'code' | 'message' | 'path'> }>;

export interface ExecutionResultDiagnostic {
    readonly code: 'TOOL_RESULT_INVALID' | 'TOOL_RESULT_CAPACITY';
    readonly path: string;
    readonly message: string;
    readonly cause?: unknown;
}
export type ExecutionResultMapping = Readonly<{
    terminal: ExecutionMapping;
    diagnostic?: ExecutionResultDiagnostic;
}>;

export const unknownOutcome = Object.freeze({ status: 'unknown' as const, issue: Object.freeze({
    code: 'ACTION_OUTCOME_UNKNOWN', message: 'The final business outcome could not be established',
}) });

const factLimits = Object.freeze({ maxDepth: 52, maxNodes: 32_032, maxCanonicalBytes: 520 * 1024 });

export function mapExecutionResult(result: unknown, limits: Parameters<typeof copyWireJson>[1] = factLimits): ExecutionResultMapping {
    if (result === undefined) {
        return {
            terminal: unknownOutcome,
            diagnostic: {
                code: 'TOOL_RESULT_INVALID',
                path: '$.result',
                message: 'Expected ToolResult to be a JSON object; handler returned undefined.',
            },
        };
    }
    try {
        const fact = copyWireJson({ status: 'completed', result }, limits);
        if (!jsonObject(fact) || !exactFields(fact, ['status', 'result'])) {
            return {
                terminal: unknownOutcome,
                diagnostic: { code: 'TOOL_RESULT_INVALID', path: '$.result', message: 'Expected ToolResult to be a JSON object.' },
            };
        }
        const issue = diagnoseToolResultData(fact.result);
        if (!issue) return { terminal: Object.freeze({ status: 'completed', result: fact.result as ToolResult & JsonValue }) };
        return { terminal: unknownOutcome, diagnostic: issue };
    } catch (error) {
        if (error instanceof JsonCopyLimitError) {
            const detail = error.limit === 'bytes'
                ? `ToolResult exceeds the ${limits.maxCanonicalBytes} B compact UTF-8 limit (required >= ${limits.maxCanonicalBytes + 1} B). Return smaller data or store large content in App Views.`
                : error.limit === 'nodes'
                    ? `ToolResult exceeds the ${limits.maxNodes} JSON node limit (required >= ${limits.maxNodes + 1} nodes). Return fewer or flatter JSON values.`
                    : `ToolResult exceeds the ${limits.maxDepth} JSON nesting depth limit (required >= ${limits.maxDepth + 1} levels). Flatten the returned JSON structure.`;
            return {
                terminal: unknownOutcome,
                diagnostic: {
                    code: 'TOOL_RESULT_CAPACITY',
                    path: sanitizeDiagnosticText(error.path, 2048),
                    message: sanitizeDiagnosticText(detail, 2048),
                },
            };
        }
        if (isSnapshotDataError(error)) {
            return {
                terminal: unknownOutcome,
                diagnostic: {
                    code: 'TOOL_RESULT_INVALID',
                    path: sanitizeDiagnosticText(error.path, 2048),
                    message: sanitizeDiagnosticText(error.message, 2048),
                },
            };
        }
        return {
            terminal: unknownOutcome,
            diagnostic: {
                code: 'TOOL_RESULT_INVALID',
                path: '$.result',
                message: 'ToolResult could not be captured as strict JSON.',
                cause: error,
            },
        };
    }
}

export function mapExecutionFact(raw: unknown, limits: Parameters<typeof copyWireJson>[1] = factLimits): ExecutionMapping {
    try {
        const fact = copyWireJson(raw, limits);
        if (!jsonObject(fact)) return unknownOutcome;
        const { status, result, issue } = fact;
        if (status === 'completed' && exactFields(fact, ['status', 'result']) && isToolResultData(result))
            return Object.freeze({ status, result });
        if ((status === 'rejected' || status === 'unknown') && exactFields(fact, ['status', 'issue']) && jsonObject(issue)) {
            const hasPath = Object.hasOwn(issue, 'path');
            const { code, message, path } = issue;
            if (exactFields(issue, hasPath ? ['code', 'message', 'path'] : ['code', 'message']) &&
                typeof code === 'string' && code.length > 0 && typeof message === 'string' &&
                (path === undefined || typeof path === 'string')) {
                return Object.freeze({ status, issue: Object.freeze({ code, message, ...(path === undefined ? {} : { path }) }) });
            }
        }
    } catch { /* A malformed or unrepresentable fact cannot establish a business result. */ }
    return unknownOutcome;
}
