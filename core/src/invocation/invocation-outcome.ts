import { isToolResultData, type ToolResult } from '../tool/tool-result.js';
import { copyWireJson } from '../snapshot/json.js';
import type { JsonValue } from '../snapshot/types.js';
import type { Issue } from './app-interaction-types.js';

export function jsonObject(value: unknown): value is Readonly<Record<string, JsonValue>> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function exactFields(value: Readonly<Record<string, JsonValue>>, required: readonly string[]): boolean {
    return Object.keys(value).length === required.length && required.every(key => Object.hasOwn(value, key));
}
export type ExecutionMapping = Readonly<{ status: 'completed'; result: ToolResult & JsonValue }> |
    Readonly<{ status: 'rejected' | 'unknown'; issue: Pick<Issue, 'code' | 'message' | 'path'> }>;

export const unknownOutcome = Object.freeze({ status: 'unknown' as const, issue: Object.freeze({
    code: 'ACTION_OUTCOME_UNKNOWN', message: 'The final business outcome could not be established',
}) });

const factLimits = Object.freeze({ maxDepth: 52, maxNodes: 32_032, maxCanonicalBytes: 520 * 1024 });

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
