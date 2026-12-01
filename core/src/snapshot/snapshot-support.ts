import { SNAPSHOT_SCHEMA_VERSION, SNAPSHOT_PREPARE_ISSUE_CODES, type SnapshotPrepareIssue } from './types.js';

// Allocation guard for the local JavaScript JSON walker. These are not wire rules.
export const LOCAL_JSON_LIMITS = Object.freeze({
    maxDepth: 160,
    maxNodes: 2_000_000,
    maxApproxBytes: 96 * 1024 * 1024,
    nodeBytes: 48,
});

export function snapshotId(appId: string, instanceId: string, revision: number): string {
    return 'aotui-app-snapshot:v' + SNAPSHOT_SCHEMA_VERSION + ':' + JSON.stringify([appId, instanceId, revision]);
}

// Runtime capture includes a separate current/held admission at the Store.
export const SNAPSHOT_RECEIVE_LIMITS = Object.freeze({ ...LOCAL_JSON_LIMITS, maxApproxBytes: 48 * 1024 * 1024 });
export const INVOCATION_INPUT_LIMITS = Object.freeze({ ...LOCAL_JSON_LIMITS, maxApproxBytes: 32 * 1024 * 1024 });
export const EXECUTION_ALLOCATION_LIMITS = Object.freeze({ ...LOCAL_JSON_LIMITS, maxDepth: 164, maxApproxBytes: 48 * 1024 * 1024 });
export const REF_SOURCE_ESTIMATE_BYTES = 256;
const KiB = 1024;

// Actual Schema compilation safety, not a field quota on a published Frame.
export const TOOL_SCHEMA_COMPILATION_BYTES = 64 * KiB;

const jsonProfile = (maxDepth: number, maxNodes: number, bytes: number) => Object.freeze({
    maxDepth, maxNodes, maxCanonicalBytes: bytes,
});
// Bound explicit Ref reads and their returned result independently of invocation.
export const REF_READ_ADDRESS_LIMITS = jsonProfile(24, 10_000, 128 * KiB);
export const REF_READ_RESULT_LIMITS = jsonProfile(160, 200_000, 4 * 1024 * KiB);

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
