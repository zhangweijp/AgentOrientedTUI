import { SNAPSHOT_SCHEMA_VERSION, SNAPSHOT_PREPARE_ISSUE_CODES, type SnapshotLimits, type SnapshotPrepareIssue, type SnapshotStoreOptions } from './types.js';

export function snapshotId(appId: string, instanceId: string, revision: number): string {
    return 'aotui-app-snapshot:v' + SNAPSHOT_SCHEMA_VERSION + ':' + JSON.stringify([appId, instanceId, revision]);
}

export const DEFAULT_SNAPSHOT_LIMITS: Readonly<SnapshotLimits> = Object.freeze({
    maxDepth: 48,
    maxNodes: 100_000,
    maxSnapshotBytes: 8 * 1024 * 1024,
});

/** Delivery metadata is bounded independently of the App's logical frame. */
export function deliveryMetadataBytes(value: unknown): number {
    if (!value || typeof value !== 'object') return 0;
    let bytes = 0;
    for (const key of ['sourceEpoch', 'capturedAt'] as const) {
        const field = Object.getOwnPropertyDescriptor(value, key);
        if (field?.enumerable && 'value' in field && Number.isSafeInteger(field.value) && field.value >= 0)
            bytes += key.length + 4 + String(field.value).length;
    }
    return bytes;
}

export function captureSnapshotLimits(options: SnapshotStoreOptions): SnapshotLimits {
    const property = Object.getOwnPropertyDescriptor(options, 'limits');
    if (!property && !('limits' in options)) return DEFAULT_SNAPSHOT_LIMITS;
    if (!property?.enumerable || !Object.hasOwn(property, 'value')) {
        throw new TypeError('limits must be an own enumerable data property');
    }
    const input: unknown = property.value;
    if (input === undefined) return DEFAULT_SNAPSHOT_LIMITS;
    if (input === null || typeof input !== 'object' || Array.isArray(input) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
        throw new TypeError('limits must be a plain object');
    }

    const captured = { ...DEFAULT_SNAPSHOT_LIMITS };
    for (const key of Reflect.ownKeys(input)) {
        const label = `limits.${String(key)}`;
        if (typeof key !== 'string' || !Object.hasOwn(DEFAULT_SNAPSHOT_LIMITS, key)) {
            throw new TypeError(`Unknown Snapshot limit ${label}`);
        }
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
            throw new TypeError(`${label} must be an own enumerable data property`);
        }
        const field = key as keyof SnapshotLimits;
        const value: unknown = descriptor.value;
        if (value === undefined) continue;
        const max = DEFAULT_SNAPSHOT_LIMITS[field];
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
            throw new RangeError(`${label} must be a safe integer between 0 and ${max}`);
        }
        captured[field] = value;
    }
    return Object.freeze(captured);
}

const KiB = 1024;

// Actual Schema compilation safety, not a field quota on a published Frame.
export const TOOL_SCHEMA_COMPILATION_BYTES = 64 * KiB;

const jsonProfile = (maxDepth: number, maxNodes: number, bytes: number) => Object.freeze({
    maxDepth, maxNodes, maxCanonicalBytes: bytes,
});
export const RAW_TOOL_ARGUMENT_LIMITS = jsonProfile(24, 10_000, 128 * KiB);
// Bound the complete effective invocation input once, after Ref expansion.
export const RESOLVED_TOOL_ARGUMENT_LIMITS = jsonProfile(DEFAULT_SNAPSHOT_LIMITS.maxDepth,
    DEFAULT_SNAPSHOT_LIMITS.maxNodes, 4 * 1024 * KiB);
export const TOOL_REQUEST_LIMITS = jsonProfile(RESOLVED_TOOL_ARGUMENT_LIMITS.maxDepth + 2,
    RESOLVED_TOOL_ARGUMENT_LIMITS.maxNodes + 7_100 + RAW_TOOL_ARGUMENT_LIMITS.maxNodes,
    RESOLVED_TOOL_ARGUMENT_LIMITS.maxCanonicalBytes + RAW_TOOL_ARGUMENT_LIMITS.maxCanonicalBytes + TOOL_SCHEMA_COMPILATION_BYTES + 96 * KiB);

export function isSnapshotPrepareIssueCode(code: unknown): code is SnapshotPrepareIssue['code'] {
    return SNAPSHOT_PREPARE_ISSUE_CODES.some(allowed => allowed === code);
}

export function captureSnapshotPrepareIssue(input: { code?: unknown; message?: unknown; path?: unknown } | null | undefined): SnapshotPrepareIssue {
    const { code, message, path } = input ?? {};
    return {
        code: isSnapshotPrepareIssueCode(code) ? code : 'SNAPSHOT_INVALID',
        message: typeof message === 'string' ? message.slice(0, 160) : 'Semantic producer failed',
        ...(typeof path === 'string' ? { path: path.slice(0, 512) } : {}),
    };
}

/** Structured key for one Ref owned by one mounted View instance. */
export function refKey(viewId: string, viewInstanceId: string, refId: string): string {
    return JSON.stringify([viewId, viewInstanceId, refId]);
}
