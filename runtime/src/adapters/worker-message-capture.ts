import { copyWireJson, isToolResultData, type JsonObject, type JsonValue } from '@aotui/core';
import type { ViewToolInvocationTerminal } from '@aotui/core/producer';
import type { AppExecutionIssue, ExecutionReply, ExecutionUpdate } from '../spi/runtime/execution-backend.js';

export const MAX_EXECUTION_MESSAGE_BYTES = 16 * 1024 * 1024;
export const EXECUTION_MESSAGE_LIMITS = Object.freeze({
    maxDepth: 52, maxNodes: 200_032,
    maxApproxBytes: MAX_EXECUTION_MESSAGE_BYTES * 2,
    maxCanonicalBytes: MAX_EXECUTION_MESSAGE_BYTES,
});
const diagnosticLimits = { maxDepth: 3, maxNodes: 16, maxCanonicalBytes: 24 * 1024 };
const terminalLimits = { maxDepth: 52, maxNodes: 32_032, maxCanonicalBytes: 520 * 1024 };
const captured = new WeakSet<object>();
type Discriminator = 'kind' | 'type';

export function invocationObject(value: unknown): value is JsonObject {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function exact(value: JsonObject, keys: readonly string[], optional: readonly string[] = []): boolean {
    return keys.every(key => Object.hasOwn(value, key)) &&
        Object.keys(value).every(key => keys.includes(key) || optional.includes(key));
}
export function text(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}
function issue(value: JsonValue | undefined): boolean {
    return invocationObject(value) && exact(value, ['code', 'message'], ['path']) &&
        text(value.code) && value.code.length <= 128 && typeof value.message === 'string' && value.message.length <= 4096 &&
        (!Object.hasOwn(value, 'path') || text(value.path) && value.path.length <= 2048);
}
export function captureExecutionIssue(input: unknown): AppExecutionIssue | undefined {
    try {
        const value = copyWireJson(input, diagnosticLimits);
        if (issue(value)) return value as unknown as AppExecutionIssue;
    } catch { /* Invalid transport diagnostic. */ }
}

export function captureExecutionTerminal(input: unknown): ViewToolInvocationTerminal | undefined {
    try {
        const value = copyWireJson(input, terminalLimits);
        if (!invocationObject(value)) return;
        if (value.status === 'completed' && exact(value, ['status', 'result']) && isToolResultData(value.result))
            return Object.freeze({ status: 'completed', result: value.result });
        if ((value.status === 'rejected' || value.status === 'unknown') && exact(value, ['status', 'issue']) && issue(value.issue))
            return value as unknown as ViewToolInvocationTerminal;
    } catch { /* An invalid reply cannot establish a terminal fact. */ }
}
function cleanup(value: JsonValue | undefined): boolean {
    if (!invocationObject(value)) return false;
    const { status } = value;
    if (status === 'completed' || status === 'not-required') return exact(value, ['status']);
    return (status === 'failed' || status === 'unknown') && exact(value, ['status', 'issue']) && issue(value.issue);
}
function normalize(value: JsonObject, discriminator: Discriminator): JsonObject {
    if (discriminator === 'kind') return value;
    const { type, ...fields } = value;
    return Object.freeze({ kind: type, ...fields });
}

export function captureExecutionReply(input: unknown, discriminator: Discriminator = 'kind'): ExecutionReply | undefined {
    if (discriminator === 'kind' && invocationObject(input) && captured.has(input) && input.kind === 'reply')
        return input as unknown as ExecutionReply;
    try {
        const value = copyWireJson(input, EXECUTION_MESSAGE_LIMITS);
        if (!invocationObject(value) || value[discriminator] !== 'reply' ||
            !text(value.id) || !text(value.appId) || !text(value.instanceId)) return;
        const fields = [discriminator, 'id', 'appId', 'instanceId', 'status'];
        switch (value.status) {
            case 'ready':
                if (!exact(value, fields)) return;
                break;
            case 'done':
                // The Receiver checks the complete frame and sealed declarations.
                if (!exact(value, fields, ['frame', 'viewTypes', 'cleanup'])) return;
                break;
            case 'failed':
                if (!exact(value, [...fields, 'issue'], ['cleanup']) || !issue(value.issue)) return;
                break;
            case 'tool':
                if (!exact(value, [...fields, 'terminal']) || !captureExecutionTerminal(value.terminal)) return;
                break;
            default: return;
        }
        if (Object.hasOwn(value, 'cleanup') && !cleanup(value.cleanup)) return;
        const reply = normalize(value, discriminator);
        captured.add(reply);
        return reply as unknown as ExecutionReply;
    } catch { /* Reject the invalid envelope. */ }
}

export function readExecutionReply(input: unknown, discriminator: Discriminator = 'kind') {
    const reply = captureExecutionReply(input, discriminator);
    if (reply || !invocationObject(input)) return reply;
    try {
        // A failed frame validation must still let the owner release its original sample.
        const field = (key: string): unknown => Object.getOwnPropertyDescriptor(input, key)?.value;
        if (field(discriminator) !== 'reply' || field('status') !== 'done') return;
        const id = field('id'), appId = field('appId'), instanceId = field('instanceId');
        if (!text(id) || !text(appId) || !text(instanceId)) return;
        return { kind: 'waitFailed' as const, id, appId, instanceId };
    } catch { /* No usable correlation to an original control request. */ }
}

export function captureExecutionUpdate(input: unknown, discriminator: Discriminator = 'kind'): ExecutionUpdate | undefined {
    if (discriminator === 'kind' && invocationObject(input) && captured.has(input) && input.kind === 'update')
        return input as unknown as ExecutionUpdate;
    try {
        const value = copyWireJson(input, diagnosticLimits);
        if (!invocationObject(value) || value[discriminator] !== 'update' ||
            !exact(value, [discriminator, 'appId', 'instanceId', 'reason'], ['issue']) ||
            !text(value.appId) || !text(value.instanceId)) return;
        const { reason } = value;
        if (reason !== 'view_updated' && reason !== 'projection_failed' && reason !== 'projection_recovered' && reason !== 'attention_requested') return;
        if (Object.hasOwn(value, 'issue') && (reason !== 'projection_failed' || !issue(value.issue))) return;
        const event = normalize(value, discriminator);
        captured.add(event);
        return event as unknown as ExecutionUpdate;
    } catch { /* Reject the invalid envelope. */ }
}
