import type { Issue } from '../errors.js';
import { SNAPSHOT_SCHEMA_VERSION } from './types.js';
import type {
    JsonObject, StoredSnapshot, CommitResult, HoldResult, SnapshotCommitter, SnapshotCore,
    SnapshotHealth, SnapshotHold, SnapshotLookup, SnapshotRead,
    SnapshotStoreOptions, SnapshotStoreStats, AppIdentityRead, SnapshotDraftEnvelope, MinimalViewType,
} from './types.js';
import { diagnosticDigest, sameJson, measureJson, SnapshotDataError, utf8Size } from './json.js';
import { SNAPSHOT_RECEIVE_LIMITS, snapshotId } from './snapshot-support.js';
import { captureSnapshotDraftEnvelope, captureViewTypes, prepareSnapshotContent, rejectPreparedContent } from './validate-snapshot.js';

interface SnapshotEntry {
    readonly snapshot: StoredSnapshot;
    canonical: string | undefined;
    readonly canonicalBytes: number;
    readonly bytes: number;
    holds: number;
    readonly viewContexts?: Readonly<Record<string, JsonObject>>;
}
const DEFAULT_HELD_SNAPSHOT_BYTES = 32 * 1024 * 1024;

type LiveReader = (() => StoredSnapshot | undefined) & { epoch(): number | undefined; active(): boolean };
type RejectionStatus = 'degraded' | 'retention-blocked';
const liveReaders = new WeakMap<StoredSnapshot, WeakRef<LiveReader>>();

const originalContexts = new WeakMap<StoredSnapshot, Readonly<Record<string, JsonObject>>>();

export function originalViewContext(snapshot: StoredSnapshot, viewId: string): JsonObject | undefined {
    return originalContexts.get(snapshot)?.[viewId];
}

/** Read the actual publisher without reentering a Host's store adapter. */
export function currentPublishedSnapshot(source: StoredSnapshot): StoredSnapshot | undefined {
    return liveReaders.get(source)?.deref()?.();
}

/** A publication can change its execution table while reusing the same snapshot. */
export function currentPublishedEpoch(source: StoredSnapshot): number | undefined {
    return liveReaders.get(source)?.deref()?.epoch();
}

/** Instance stop/disposal is independent of the latest projection's readiness. */
export function isSnapshotSourceActive(source: StoredSnapshot): boolean | undefined {
    return liveReaders.get(source)?.deref()?.active();
}

function boundedText(value: string, limit: number): string {
    let prefix = '', bytes = 0;
    for (const char of value) {
        const size = utf8Size(char);
        if (bytes + size > limit) {
            while (utf8Size(prefix) > limit - 3) prefix = [...prefix].slice(0, -1).join('');
            return prefix + '…';
        }
        prefix += char;
        bytes += size;
    }
    return prefix;
}
function issue(
    code: Issue['code'], message: string,
    context: { appId?: string; instanceId?: string; snapshotId?: string; path?: string } = {},
): Issue {
    return Object.freeze({ ...context,
        code: typeof code === 'string' && code.length <= 64 && utf8Size(code) <= 64 ? code : 'SNAPSHOT_INVALID',
        message: boundedText(typeof message === 'string' ? message : 'Invalid projection failure', 512),
        ...(context.path !== undefined ? { path: boundedText(typeof context.path === 'string' ? context.path : '', 512) } : {}),
    });
}
function capacity(label: string): never {
    throw Object.assign(new Error('Snapshot capacity exceeded: ' + label), { code: 'SNAPSHOT_CAPACITY' });
}
function nonNegativeInteger(value: number, label: string): void {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(label + ' must be a non-negative safe integer');
    }
}
function nonEmpty(value: string, label: string): void {
    if (typeof value !== 'string' || !value.trim()) throw new TypeError(label + ' must be non-empty');
}
/**
 * A Snapshot Core belongs to one App run. The trusted owner binds its identity
 * at construction and controls stop/dispose. Only the committer can publish.
 *
 * The Producer supplies a complete frame. The Core publishes it in one synchronous commit.
 */
export function createSnapshotCore(options: SnapshotStoreOptions): SnapshotCore {
    const { appId, instanceId } = options;
    nonEmpty(appId, 'appId');
    nonEmpty(instanceId, 'instanceId');
    const now = options.now ?? Date.now;
    function resourceLimit(key: 'maxHeldSnapshotBytes' | 'maxIdentityBytes' | 'maxCurrentBytes', fallback: number) {
        const field = Object.getOwnPropertyDescriptor(options, key);
        if (!field && !(key in options)) return fallback;
        if (!field?.enumerable || !('value' in field)) throw new TypeError(key + ' must be an own data property');
        if (field.value === undefined) return fallback;
        nonNegativeInteger(field.value, key);
        return field.value as number;
    }
    const maxHeldSnapshotBytes = resourceLimit('maxHeldSnapshotBytes', DEFAULT_HELD_SNAPSHOT_BYTES);

    const ceilings = { maxIdentityBytes: 8 * 1024 * 1024, maxCurrentBytes: 96 * 1024 * 1024 };
    const retention = {
        maxIdentityBytes: resourceLimit('maxIdentityBytes', ceilings.maxIdentityBytes),
        maxCurrentBytes: resourceLimit('maxCurrentBytes', 64 * 1024 * 1024),
    };
    for (const key of Object.keys(retention) as Array<keyof typeof retention>) {
        if (retention[key] > ceilings[key]) throw new RangeError(key + ' exceeds hard limit');
    }
    if (appId.length + instanceId.length > retention.maxIdentityBytes ||
        utf8Size(appId) + utf8Size(instanceId) > retention.maxIdentityBytes) capacity('maxIdentityBytes');
    let identity: Readonly<{ appId: string; instanceId: string }> | undefined = { appId, instanceId };
    let status: SnapshotHealth | RejectionStatus = 'unready';
    let current: SnapshotEntry | undefined;
    let sealedViewTypes: readonly MinimalViewType[] | undefined;
    let sealedViewTypeBytes = 0;
    let activeHolds = 0;
    let heldBytes = 0;
    let lastIssue: Issue | undefined;
    let seenSourceEpoch = 0;
    let acceptedEpoch = 0, mountHighWater = 0;
    const entries = new Map<string, SnapshotEntry>();
    const readReady = Object.assign(() => status === 'ready' ? current?.snapshot : undefined, {
        epoch: () => status === 'ready' ? acceptedEpoch : undefined,
        active: () => identity !== undefined && status !== 'stopped',
    });
    const isStopped = () => status === 'stopped';
    const liveReader = new WeakRef(readReady);

    function clock(): number {
        const value = now();
        if (!Number.isFinite(value) || value < 0) throw new RangeError('Clock must provide finite non-negative milliseconds');
        return value;
    }
    function discard(entry: SnapshotEntry): void {
        originalContexts.delete(entry.snapshot);
        entries.delete(entry.snapshot.id);
    }
    function retire(entry: SnapshotEntry): void {
        entry.canonical = undefined;
        if (entry.holds === 0) discard(entry);
    }
    function releaseHold(id: string): () => void {
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const entry = entries.get(id);
            if (!entry) return;
            entry.holds--;
            activeHolds--;
            if (entry.holds === 0) {
                heldBytes -= entry.bytes;
                if (entry !== current) discard(entry);
            }
        };
    }
    function rejected(code: Issue['code'], message: string, context: Parameters<typeof issue>[2] = {}): CommitResult {
        return Object.freeze({ status: 'rejected', issue: issue(code, message, context) });
    }
    function staleEpoch(appId: string): CommitResult {
        return rejected('SNAPSHOT_SEQUENCE_STALE', 'The sample predates the latest known App Commit', { appId });
    }
    function recordFailureEpoch(sourceEpoch: number): boolean {
        if (!Number.isSafeInteger(sourceEpoch) || sourceEpoch < seenSourceEpoch) return false;
        seenSourceEpoch = sourceEpoch;
        return true;
    }
    function markDegraded(source: NonNullable<typeof identity>, problem: Issue, nextStatus: RejectionStatus = 'degraded'): Issue {
        status = nextStatus;
        lastIssue = issue(problem.code, problem.message, {
            ...source, ...(problem.path !== undefined ? { path: problem.path } : {}),
        });
        return lastIssue;
    }

    const lifecycle = Object.freeze({
        invalidatePublication(problem: Issue): void {
            if (identity && status !== 'stopped') markDegraded(identity, problem);
        },
        stop(): void {
            if (!identity || status === 'stopped') return;
            status = 'stopped';
            sealedViewTypes = undefined;
            sealedViewTypeBytes = 0;
            lastIssue = undefined;
            const previous = current;
            current = undefined;
            if (previous) retire(previous);
        },
        dispose(): void {
            if (!identity) return;
            identity = undefined;
            sealedViewTypes = undefined;
            sealedViewTypeBytes = 0;
            current = undefined;
            lastIssue = undefined;
            activeHolds = 0;
            heldBytes = 0;
            for (const entry of entries.values()) discard(entry);
        },
    });

    const committer = Object.freeze({
        rejectPrepared(envelope: SnapshotDraftEnvelope | undefined, problem: Issue): CommitResult {
            const source = identity;
            if (!source || isStopped()) return rejected('APP_STOPPED', 'Snapshot Core is closed');
            if (envelope && (envelope.appId !== source.appId || envelope.instanceId !== source.instanceId))
                return rejected('APP_INSTANCE_MISMATCH', 'Draft belongs to a different App instance');
            if (envelope && !recordFailureEpoch(envelope.sourceEpoch)) return staleEpoch(source.appId);
            const fault = markDegraded(source, problem);
            return Object.freeze({ status: 'rejected', issue: fault });
        },
        reportPrepareFailure(failure: Parameters<SnapshotCommitter['reportPrepareFailure']>[0]): CommitResult {
            const source = identity;
            if (!source) return rejected('APP_STOPPED', 'Snapshot Core is closed');
            if (source.appId !== failure.appId || source.instanceId !== failure.instanceId) {
                return rejected('APP_INSTANCE_MISMATCH', 'Producer failure source is not an active App instance',
                    { appId: failure.appId, instanceId: failure.instanceId });
            }
            if (status === 'stopped') {
                return rejected('APP_STOPPED', 'App instance stopped', { appId: failure.appId });
            }
            if (!recordFailureEpoch(failure.sourceEpoch)) return staleEpoch(source.appId);
            return Object.freeze({ status: 'rejected', issue: markDegraded(source, failure.issue) });
        },
        accept(input: unknown, declarations?: readonly MinimalViewType[]): CommitResult {
            const source = identity;
            if (!source || isStopped()) return rejected('APP_STOPPED', 'Snapshot Core is closed');
            const time = clock();
            let types = sealedViewTypes;
            const first = types === undefined;
            let declarationBytes = sealedViewTypeBytes;
            let checked: ReturnType<typeof prepareSnapshotContent>;
            const duplicate = () => new SnapshotDataError('SNAPSHOT_INVALID', '$.viewTypes', 'ViewTypes already sealed');
            try {
                if (!first && declarations !== undefined) throw duplicate();
                const limits = { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: Math.min(retention.maxCurrentBytes, SNAPSHOT_RECEIVE_LIMITS.maxApproxBytes) };
                if (types === undefined) {
                    types = captureViewTypes(declarations, limits);
                    declarationBytes = measureJson(types, limits);
                }
                const frameBudget = retention.maxCurrentBytes - declarationBytes;
                checked = prepareSnapshotContent(input, { ...limits, maxApproxBytes: Math.min(limits.maxApproxBytes, frameBudget) },
                    (appId, instanceId) =>
                    appId === source.appId && instanceId === source.instanceId ? current?.snapshot.tools : undefined,
                    types, frameBudget);
                // Input capture can reenter. Check the actual owner after all caller data has been read.
                if (first && sealedViewTypes !== undefined) throw duplicate();
            } catch (error) {
                const problem = error instanceof SnapshotDataError ? error :
                    new SnapshotDataError('SNAPSHOT_INVALID', '$.viewTypes', 'Invalid ViewType declarations');
                checked = { ok: false, issue: problem, envelope: captureSnapshotDraftEnvelope(input) };
            }
            if (!checked.ok) return rejectValidation(checked);
            const data = checked.value;
            const draft = data.draft;
            return decide();

            function rejectValidation(failure: { issue: Issue; envelope?: SnapshotDraftEnvelope }): CommitResult {
                if (!identity) return rejected('APP_STOPPED', 'Snapshot Core is closed');
                const { envelope, issue: problem } = failure;
                if (envelope?.appId === source!.appId && envelope.instanceId === source!.instanceId && status !== 'stopped') {
                    if (!recordFailureEpoch(envelope.sourceEpoch)) return staleEpoch(source!.appId);
                    markDegraded(source!, problem);
                }
                return Object.freeze({ status: 'rejected', issue: issue(problem.code, problem.message, problem) });
            }

            function decide(preparedDigest?: string): CommitResult {
                if (!identity) return rejected('APP_STOPPED', 'Snapshot Core is closed');
                if (first && sealedViewTypes !== undefined) return rejectValidation(rejectPreparedContent(duplicate(), draft));
                if (source!.appId !== draft.appId) {
                    return rejected('APP_NOT_REGISTERED', 'Draft belongs to a different App', { appId: draft.appId });
                }
                if (source!.instanceId !== draft.instanceId) {
                    return rejected('APP_INSTANCE_MISMATCH', 'Draft belongs to a different App instance', {
                        appId: draft.appId, instanceId: draft.instanceId,
                    });
                }
                if (status === 'stopped') {
                    return rejected('APP_STOPPED', 'App instance has stopped', {
                        appId: draft.appId, instanceId: draft.instanceId,
                    });
                }
                if (draft.sourceEpoch < seenSourceEpoch) return staleEpoch(draft.appId);
                function rejectDraft(problem: Issue, nextStatus?: RejectionStatus): CommitResult {
                    seenSourceEpoch = draft.sourceEpoch;
                    markDegraded(source!, problem, nextStatus);
                    return Object.freeze({ status: 'rejected', issue: problem });
                }
                // Execution equivalence includes private data. Keep the public digest
                // independent and compare owned Context directly without encoding it.
                const matchingContent = current?.canonical === data.canonicalContent ? current : undefined;
                const equal = matchingContent !== undefined && sameJson(matchingContent.viewContexts, draft.viewContexts);
                if (current && draft.sourceEpoch === acceptedEpoch && !equal) {
                    return rejectDraft(issue('SNAPSHOT_SOURCE_EPOCH_CONFLICT',
                        'Semantic data changed without advancing the source epoch', { appId: draft.appId }));
                }
                if (status === 'degraded' && draft.sourceEpoch === seenSourceEpoch) {
                    return Object.freeze({ status: 'rejected', issue: lastIssue! });
                }
                // Opening identities advance only when a frame is actually accepted.
                const previous = current?.snapshot;
                let mounts = mountHighWater;
                const oldViews = new Map(previous?.views.map(view => [view.viewInstanceId, view]));
                for (const [i, view] of draft.views.entries()) {
                    const old = oldViews.get(view.viewInstanceId);
                    const path = '$.views[' + i + ']';
                    const mount = Number(view.viewInstanceId.slice(2));
                    if (old ? old.id !== view.id || old.type !== view.type : mount <= mountHighWater)
                        return rejectDraft(issue('SNAPSHOT_INVALID', 'Invalid View opening identity', {
                            appId: draft.appId, path: path + '.viewInstanceId',
                        }));
                    mounts = Math.max(mounts, mount);
                }
                function acceptWatermarks() {
                    seenSourceEpoch = acceptedEpoch = draft.sourceEpoch;
                    mountHighWater = mounts;
                }
                if (status === 'ready' && current && equal) {
                    acceptWatermarks();
                    return Object.freeze({ status: 'unchanged', snapshot: current.snapshot });
                }
                const revision = (current?.snapshot.revision ?? 0) + 1;
                if (!Number.isSafeInteger(revision)) {
                    return rejectDraft(issue('SNAPSHOT_CAPACITY', 'Committed revision counter exhausted', { appId: draft.appId }));
                }
                const retained = heldBytes + activeHolds * 192;
                if (retained > maxHeldSnapshotBytes) {
                    // A later sample of the same commit can recheck the actual holds.
                    return rejectDraft(issue('SNAPSHOT_CAPACITY', 'Held snapshot budget prevents a safe commit', { appId: draft.appId }), 'retention-blocked');
                }
                let contentDigest = matchingContent?.snapshot.contentDigest ?? preparedDigest;
                if (contentDigest === undefined) {
                    const epochBeforeEncoding = seenSourceEpoch;
                    const statusBeforeEncoding = status;
                    try {
                        contentDigest = diagnosticDigest(new TextEncoder().encode(data.canonicalContent));
                    } catch (error) {
                        return rejectValidation(rejectPreparedContent(first && sealedViewTypes !== undefined ? duplicate() : error, draft));
                    }
                    // Encoding may reenter. Decide against the new owner and hold state with the same captured bytes.
                    if (identity !== source || status !== statusBeforeEncoding || seenSourceEpoch !== epochBeforeEncoding ||
                        current?.snapshot !== previous || heldBytes + activeHolds * 192 !== retained) return decide(contentDigest);
                }
                const snapshot = Object.freeze({
                    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
                    id: snapshotId(draft.appId, draft.instanceId, revision),
                    appId: draft.appId,
                    instanceId: draft.instanceId,
                    revision,
                    createdAt: time,
                    views: data.draft.views,
                    refs: data.draft.refs,
                    tools: data.draft.tools,
                    contentDigest,
                }) satisfies StoredSnapshot;
                const record: SnapshotEntry = {
                    snapshot, canonical: data.canonicalContent, canonicalBytes: data.canonicalBytes, bytes: data.bytes,
                    holds: 0,
                    ...(draft.viewContexts === undefined ? {} : { viewContexts: draft.viewContexts }),
                };
                // The following mutation block has no await and publishes one pointer.
                if (current) retire(current);
                entries.set(snapshot.id, record);
                liveReaders.set(snapshot, liveReader);
                if (draft.viewContexts !== undefined) originalContexts.set(snapshot, draft.viewContexts);
                current = record;
                sealedViewTypes = types;
                sealedViewTypeBytes = declarationBytes;
                acceptWatermarks();
                lastIssue = undefined;
                status = 'ready';
                return Object.freeze({ status: 'published', snapshot });
            }
        },
    });

    const store = Object.freeze({
        readAppIdentity(appId: string): AppIdentityRead {
            if (!identity || identity.appId !== appId) return Object.freeze({ status: 'absent' });
            return Object.freeze({ status: status === 'stopped' ? 'stopped' : 'active', instanceId: identity.instanceId });
        },
        readLatest(appId: string): SnapshotRead {
            if (!identity) return Object.freeze({ status: 'stopped' });
            if (identity.appId !== appId) return Object.freeze({ status: 'unready' });
            const snapshot = readReady();
            if (snapshot) return Object.freeze({ status: 'ready', snapshot });
            if (status === 'degraded' || status === 'retention-blocked') {
                return Object.freeze({
                    status: 'degraded',
                    issue: lastIssue ?? issue('SNAPSHOT_INVALID', 'Unknown projection failure', { appId }),
                });
            }
            return Object.freeze({ status: status === 'stopped' ? 'stopped' as const : 'unready' as const });
        },
        getById(id: string): SnapshotLookup {
            const entry = entries.get(id);
            if (entry) return Object.freeze({ status: 'found', snapshot: entry.snapshot });
            return Object.freeze({
                status: 'rejected',
                issue: issue('SNAPSHOT_UNAVAILABLE', 'Snapshot unavailable', { snapshotId: id }),
            });
        },
        acquire(id: string): HoldResult {
            const entry = entries.get(id);
            if (!entry) return Object.freeze({ status: 'rejected',
                issue: issue('SNAPSHOT_UNAVAILABLE', 'Snapshot unavailable', { snapshotId: id }) });
            // Each handle owns bookkeeping even when its frame storage is shared.
            const handleBytes = 192;
            const historicalCharge = entry === current || entry.holds > 0 ? 0 : entry.bytes;
            const heldCurrentBytes = current && current.holds > 0 ? current.bytes : 0;
            if (heldBytes - heldCurrentBytes + historicalCharge + (activeHolds + 1) * handleBytes > maxHeldSnapshotBytes)
                return Object.freeze({ status: 'rejected',
                    issue: issue('SNAPSHOT_CAPACITY', 'No Runtime capacity for another Snapshot hold', { snapshotId: id }) });
            if (entry.holds === 0) heldBytes += entry.bytes;
            entry.holds++;
            activeHolds++;
            const hold: SnapshotHold = Object.freeze({ snapshot: entry.snapshot, release: releaseHold(id) });
            return Object.freeze({ status: 'acquired', hold });
        },
        inspect(): SnapshotStoreStats {
            const heldCurrentBytes = current && current.holds > 0 ? current.bytes : 0;
            return Object.freeze({
                state: identity ? 'active' : 'disposed',
                currentBytes: (current ? current.bytes + current.canonicalBytes : 0) + sealedViewTypeBytes,
                diagnosticBytes: lastIssue ? utf8Size(lastIssue.code) + utf8Size(lastIssue.message) + utf8Size(lastIssue.path ?? '') : 0,
                currentSnapshots: current ? 1 : 0,
                heldSnapshots: entries.size - (current ? 1 : 0),
                heldSnapshotBytes: heldBytes - heldCurrentBytes,
                activeHolds,
            });
        },
    });
    return Object.freeze({ store, committer, lifecycle });
}
