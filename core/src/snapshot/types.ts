import type { Issue } from '../errors.js';
import type { AppID } from '../app/identity.js';

export const SNAPSHOT_SCHEMA_VERSION = 10 as const;

type DeclaredTool = Readonly<{ name: string; description: string; inputSchema: JsonValue }>;
export type MinimalViewType =
    | Readonly<{ name: string; id: string; staticText: string }>
    | Readonly<{ name: string; multiplicity: 'single'; id: string; tools: readonly DeclaredTool[] }>
    | Readonly<{ name: string; multiplicity: 'multiple'; tools: readonly DeclaredTool[] }>;
export type ViewTypeSeal = Readonly<{ types: readonly MinimalViewType[]; first: boolean }>;
export const ViewMultiplicity = Object.freeze({ Single: 'single', Multiple: 'multiple' } as const);
export type ViewMultiplicity = typeof ViewMultiplicity[keyof typeof ViewMultiplicity];
export type RefScope = 'private' | 'protected' | 'public';

export function isInstanceName(value: unknown): value is string {
    return typeof value === 'string' && /[A-Za-z_]/.test(value) && !/[^A-Za-z0-9_]/.test(value);
}
export function isAppId(value: unknown): value is AppID {
    return isInstanceName(value);
}
export function isViewTypeName(value: unknown): value is string {
    return typeof value === 'string' && /[A-Za-z]/.test(value) && !/[^A-Za-z0-9_]/.test(value);
}
export function isRefId(value: unknown): value is string {
    return typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}
/**
 * Runtime Core semantic snapshot types.
 *
 * No DOM, Worker, UI framework, Node builtins, business state, or model SDK.
 */
export type JsonValue =
    | null
    | boolean
    | number
    | string
    | readonly JsonValue[]
    | Readonly<{ [key: string]: JsonValue }>;

export type JsonObject = Readonly<Record<string, JsonValue>>;

export type RefTarget = Readonly<{ kind: 'snapshot-value'; payload: JsonValue }>;

/**
 * Semantic snapshots present the currently active ViewType capabilities alongside
 * data References owned by real View instances. Each View carries only the
 * identity of its enabled bindings. Definitions are shared in the Tool table.
 */
export interface ViewSnapshot {
    readonly id: string;
    readonly viewInstanceId: string;
    readonly type: string;
    readonly name: string;
    readonly body: string;
    readonly static?: true;
    readonly canClose: boolean;
    readonly toolIds: readonly string[];
}
export type ViewToolReceiver = Readonly<{ viewId: string; viewInstanceId: string }>;
export interface StoredRef {
    readonly id: string;
    readonly ownerViewId: string;
    readonly ownerViewInstanceId: string;
    readonly refType?: string;
    readonly itemType?: string;
    readonly scope: RefScope;
    readonly valueSchema: JsonObject;
    readonly target: RefTarget;
}
export interface ToolDescriptor {
    readonly id: string;
    readonly name: string;
    readonly viewType: string;
    readonly multiplicity: ViewMultiplicity;
    readonly description: string;
    readonly inputSchema: JsonObject;
}

export type ToolRoute = Pick<ToolDescriptor, 'id' | 'name' | 'viewType'>;
export interface PreparedAppSnapshotDraft {
    readonly schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
    readonly appId: AppID;
    readonly instanceId: string;
    readonly sourceEpoch: number;
    readonly capturedAt: number;
    readonly views: readonly ViewSnapshot[];
    readonly refs: Readonly<Record<string, StoredRef>>;
    readonly tools: Readonly<Record<string, ToolDescriptor>>;
}
export interface StoredSnapshot {
    readonly schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
    readonly id: string;
    readonly appId: AppID;
    readonly instanceId: string;
    readonly revision: number;
    readonly createdAt: number;
    readonly views: readonly ViewSnapshot[];
    readonly refs: Readonly<Record<string, StoredRef>>;
    readonly tools: Readonly<Record<string, ToolDescriptor>>;
    readonly contentDigest: string;
}
export type SnapshotDraftEnvelope = Readonly<{
    appId: string;
    instanceId: string;
    sourceEpoch: number;
}>;

export type SnapshotHealth = 'unready' | 'ready' | 'degraded' | 'stopped';

export const SNAPSHOT_PREPARE_ISSUE_CODES = Object.freeze([
    'SNAPSHOT_INVALID', 'SNAPSHOT_SERIALIZATION_ERROR', 'SNAPSHOT_CAPACITY', 'TOOL_BINDING_INVALID', 'VIEW_TYPE_INVALID',
    'TOOL_SCHEMA_INVALID', 'TOOL_SCHEMA_UNSUPPORTED', 'TOOL_SCHEMA_CAPACITY',
] as const);
type SnapshotPrepareIssueCode = typeof SNAPSHOT_PREPARE_ISSUE_CODES[number];

export type SnapshotPrepareIssue = Pick<Issue, 'message' | 'path'> & { readonly code: SnapshotPrepareIssueCode };

export type CommitResult =
    | Readonly<{ status: 'published' | 'unchanged'; snapshot: StoredSnapshot }>
    | Readonly<{ status: 'rejected'; issue: Issue }>;

export type SnapshotRead =
    | Readonly<{ status: 'ready'; snapshot: StoredSnapshot }>
    | Readonly<{ status: 'unready' }>
    | Readonly<{ status: 'degraded'; issue: Issue }>
    | Readonly<{ status: 'stopped' }>;

export type SnapshotLookup =
    | Readonly<{ status: 'found'; snapshot: StoredSnapshot }>
    | Readonly<{ status: 'rejected'; issue: Issue }>;

export interface SnapshotHold {
    readonly snapshot: StoredSnapshot;
    /** Idempotently relinquishes this hold. */
    release(): void;
}

export type HoldResult =
    | Readonly<{ status: 'acquired'; hold: SnapshotHold }>
    | Readonly<{ status: 'rejected'; issue: Issue }>;

export interface SnapshotLimits {
    readonly maxDepth: number;
    readonly maxNodes: number;
    readonly maxSnapshotBytes: number;
}

export interface SnapshotStoreOptions {
    readonly appId: string;
    readonly instanceId: string;
    readonly now?: () => number;
    /** Captured at Core creation. Omitted or undefined fields use their defaults.
     * Overrides are safe integers from zero to their default, inclusive.
     * Invalid property shapes throw TypeError; invalid values throw RangeError. */
    readonly limits?: Partial<{ [Field in keyof SnapshotLimits]: SnapshotLimits[Field] | undefined }> | undefined;
    readonly maxHeldSnapshotBytes?: number;
    readonly maxIdentityBytes?: number;
    readonly maxCurrentBytes?: number;
}

export interface SnapshotStoreStats {
    readonly state: 'active' | 'disposed';
    readonly currentBytes: number;
    readonly diagnosticBytes: number;
    readonly currentSnapshots: number;
    readonly heldSnapshots: number;
    readonly heldSnapshotBytes: number;
    readonly activeHolds: number;
}

export interface SnapshotStore {
    readLatest(appId: string): SnapshotRead;
    getById(snapshotId: string): SnapshotLookup;
    acquire(snapshotId: string): HoldResult;
    inspect(): SnapshotStoreStats;
}

export interface SnapshotCommitter {
    /** The first accepted full frame declares all ViewTypes. Later frames omit the declarations. */
    accept(input: unknown, viewTypes?: readonly MinimalViewType[]): CommitResult;
    /** Trusted bound transport rejects an untranslatable Frame; this is not a Producer fault. */
    rejectPrepared(envelope: SnapshotDraftEnvelope | undefined, issue: Issue): CommitResult;
    /** Trusted transport reports a Producer failure before a Draft could be created. */
    reportPrepareFailure(failure: SnapshotDraftEnvelope & { readonly issue: Issue }): CommitResult;
}

export interface SnapshotLifecycle {
    dispose(): void;
    /** Revoke the current projection while preserving the open App identity. */
    invalidatePublication(issue: Issue): void;
    /** Must be called by the trusted Runtime owner, never from producer payload. */
    stop(): void;
}

export interface SnapshotCore {
    readonly store: SnapshotStore & AppIdentityReader;
    readonly committer: SnapshotCommitter;
    readonly lifecycle: SnapshotLifecycle;
}

/** Lifecycle identity is independent from projection readiness. */
export type AppIdentityRead =
    | Readonly<{ status: 'absent' }>
    | Readonly<{ status: 'active'; instanceId: string }>
    | Readonly<{ status: 'stopped'; instanceId: string }>;

export interface AppIdentityReader {
    readAppIdentity(appId: string): AppIdentityRead;
}

