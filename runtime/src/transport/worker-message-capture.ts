import { copyWireJson, isToolResultData, type JsonObject, type JsonValue, type ViewToolInvocationTerminal } from '@aotui/core';
import type { AppExecutionIssue, ExecutionReply, ExecutionUpdate } from '../spi/runtime/execution-backend.js';

export const MAX_EXECUTION_MESSAGE_BYTES = 16 * 1024 * 1024;
export const WORKER_MESSAGE_LIMITS = Object.freeze({
    maxDepth: 164, maxNodes: 1_048_576, nodeBytes: 48, maxApproxBytes: 48 * 1024 * 1024,
});
export const EXECUTION_MESSAGE_LIMITS = Object.freeze({
    ...WORKER_MESSAGE_LIMITS,
    maxCanonicalBytes: MAX_EXECUTION_MESSAGE_BYTES,
});
const diagnosticLimits = { maxDepth: 3, maxNodes: 16, maxCanonicalBytes: 24 * 1024 };
const terminalLimits = { maxDepth: 52, maxNodes: 32_032, maxCanonicalBytes: 520 * 1024 };
const replyEnvelopeLimits = {
    maxDepth: terminalLimits.maxDepth + 1, maxNodes: terminalLimits.maxNodes + 16,
    maxCanonicalBytes: terminalLimits.maxCanonicalBytes + diagnosticLimits.maxCanonicalBytes,
};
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
export function isSourceEpoch(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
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

function captureExecutionTerminal(input: unknown): ViewToolInvocationTerminal | undefined {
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
        if (!invocationObject(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) return;
        const fieldsToRead = new Set([discriminator, 'id', 'appId', 'instanceId', 'status', 'frame', 'viewTypes', 'cleanup', 'issue', 'sourceEpoch', 'terminal']);
        const envelope: Record<string, unknown> = Object.create(null);
        const projection: Record<string, unknown> = Object.create(null);
        for (const key of Reflect.ownKeys(input)) {
            if (typeof key !== 'string' || !fieldsToRead.has(key)) return;
            const field = Object.getOwnPropertyDescriptor(input, key);
            if (!field?.enumerable || !('value' in field) || field.value === undefined) return;
            // The synchronous Receiver is the sole owner that deep-captures Frame data.
            (key === 'frame' || key === 'viewTypes' ? projection : envelope)[key] = field.value;
        }
        const checked = copyWireJson(envelope, replyEnvelopeLimits);
        if (!invocationObject(checked) || checked[discriminator] !== 'reply' ||
            !text(checked.id) || !text(checked.appId) || !text(checked.instanceId)) return;
        const value = Object.freeze({ ...checked, ...projection }) as JsonObject;
        const fields = [discriminator, 'id', 'appId', 'instanceId', 'status'];
        switch (value.status) {
            case 'ready':
                if (!exact(value, fields)) return;
                break;
            case 'done':
                // The Receiver checks the complete frame and sealed declarations.
                if (!exact(value, fields, ['frame', 'viewTypes', 'cleanup'])) return;
                break;
            case 'unchanged':
                if (!exact(value, [...fields, 'sourceEpoch']) || !isSourceEpoch(value.sourceEpoch)) return;
                break;
            case 'failed':
                if (!exact(value, [...fields, 'issue'], ['cleanup']) || !issue(value.issue)) return;
                break;
            case 'projection_failed':
                if (!exact(value, [...fields, 'sourceEpoch', 'issue']) || !isSourceEpoch(value.sourceEpoch) || !issue(value.issue)) return;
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
    return reply ?? failedExecutionReply(input, discriminator);
}

export function failedExecutionReply(input: unknown, discriminator: Discriminator = 'kind') {
    if (!invocationObject(input)) return;
    try {
        // A malformed or oversized reply can still be correlated to the original pending or business request.
        const field = (key: string): unknown => {
            const descriptor = Object.getOwnPropertyDescriptor(input, key);
            return descriptor?.enumerable && 'value' in descriptor ? descriptor.value : undefined;
        };
        if (field(discriminator) !== 'reply') return;
        const id = field('id'), appId = field('appId'), instanceId = field('instanceId');
        if (!text(id) || id.length > 256 || !text(appId) || appId.length > 128 || !text(instanceId) || instanceId.length > 256) return;
        return { kind: 'waitFailed' as const, id, appId, instanceId };
    } catch { /* No usable correlation to an original request. */ }
}

export function captureExecutionUpdate(input: unknown, discriminator: Discriminator = 'kind'): ExecutionUpdate | undefined {
    if (discriminator === 'kind' && invocationObject(input) && captured.has(input) && input.kind === 'update')
        return input as unknown as ExecutionUpdate;
    try {
        const value = copyWireJson(input, diagnosticLimits);
        if (!invocationObject(value) || value[discriminator] !== 'update' || !text(value.appId) || !text(value.instanceId)) return;
        const { reason } = value;
        const fields = [discriminator, 'appId', 'instanceId', 'reason'];
        if (reason === 'projection_failed') {
            if (!exact(value, [...fields, 'sourceEpoch', 'issue']) || !isSourceEpoch(value.sourceEpoch) || !issue(value.issue)) return;
        } else if ((reason !== 'view_updated' && reason !== 'projection_recovered' && reason !== 'attention_requested') ||
                   !exact(value, fields)) return;
        const event = normalize(value, discriminator);
        captured.add(event);
        return event as unknown as ExecutionUpdate;
    } catch { /* Reject the invalid envelope. */ }
}
