import { checkStaticTransition } from './versioned-static.js';
import type { Issue } from '../errors.js';
import type {
    JsonObject, StoredSnapshot, CommitResult, HoldResult, SnapshotCommitter, SnapshotCore,
    SnapshotHealth, SnapshotHold, SnapshotLookup, SnapshotRead,
    SnapshotStoreOptions, SnapshotStoreStats, AppIdentityRead, SnapshotDraftEnvelope, MinimalViewType,
} from './types.js';
import { boundedDiagnosticText, isSnapshotDataError, sameJson, measureJson, SnapshotDataError, utf8Size } from './json.js';
import { SNAPSHOT_RECEIVE_LIMITS, snapshotId } from './snapshot-support.js';
import { captureSnapshotDraftEnvelope, captureViewTypes, prepareSnapshotContent } from './validate-snapshot.js';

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
type SeenState = 'none' | 'accepted' | 'failed' | 'retention-blocked' | 'conflict';
const sameIssue = (left: Issue, right: Issue): boolean =>
    left.code === right.code && left.message === right.message && left.path === right.path;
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

function issue(code: Issue['code'], message: string, path?: string): Issue {
    const safeCode = typeof code === 'string' ? boundedDiagnosticText(code, 64) : 'SNAPSHOT_INVALID';
    return Object.freeze({
        code: typeof code === 'string' && safeCode === code && code.length <= 64 && utf8Size(code) <= 64 ? code : 'SNAPSHOT_INVALID',
        message: boundedDiagnosticText(typeof message === 'string' ? message : 'Invalid projection failure', 512),
        ...(path !== undefined ? { path: boundedDiagnosticText(typeof path === 'string' ? path : '', 512) } : {}),
    });
}
function capacity(label: string, limit: number, actual: number): never {
    throw Object.assign(new Error('Snapshot capacity exceeded: ' + label + ' (limit ' + limit + ' bytes; required >= ' + actual + '); reduce identity size.'), { code: 'SNAPSHOT_CAPACITY' });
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
    const identityUnits = appId.length + instanceId.length;
    if (identityUnits > retention.maxIdentityBytes) capacity('maxIdentityBytes', retention.maxIdentityBytes, identityUnits);
    const identityBytes = utf8Size(appId) + utf8Size(instanceId);
    if (identityBytes > retention.maxIdentityBytes) capacity('maxIdentityBytes', retention.maxIdentityBytes, identityBytes);
    let identity: Readonly<{ appId: string; instanceId: string }> | undefined = { appId, instanceId };
    let status: SnapshotHealth | RejectionStatus = 'unready';
    let current: SnapshotEntry | undefined;
    let sealedViewTypes: readonly MinimalViewType[] | undefined;
    let sealedViewTypeBytes = 0;
    let activeHolds = 0;
    let heldBytes = 0;
    let lastIssue: Issue | undefined;
    let seenSourceEpoch = 0;
    let seenState: SeenState = 'none';
    let mountHighWater = 0;
    const entries = new Map<string, SnapshotEntry>();
    const readReady = Object.assign(() => status === 'ready' ? current?.snapshot : undefined, {
        epoch: () => status === 'ready' ? seenSourceEpoch : undefined,
        active: () => identity !== undefined && status !== 'stopped',
    });
    const isStopped = () => status === 'stopped';
    const liveReader = new WeakRef(readReady);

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
    function rejected(code: Issue['code'], message: string, path?: string): CommitResult {
        return Object.freeze({ status: 'rejected', issue: issue(code, message, path) });
    }
    function staleEpoch(): CommitResult {
        return rejected('SNAPSHOT_SEQUENCE_STALE', 'The sample predates the latest known App Commit');
    }
    function markDegraded(problem: Issue, nextStatus: RejectionStatus = 'degraded'): Issue {
        status = nextStatus;
        lastIssue = issue(problem.code, problem.message, problem.path);
        return lastIssue;
    }
    function epochConflict(message: string): CommitResult {
        seenState = 'conflict';
        const fault = markDegraded(issue('SNAPSHOT_SOURCE_EPOCH_CONFLICT', message), 'degraded');
        return Object.freeze({ status: 'rejected', issue: fault });
    }
    function recordFailureAtEpoch(sourceEpoch: number, problem: Issue, allowZero = false): CommitResult {
        if (!Number.isSafeInteger(sourceEpoch) || (allowZero ? sourceEpoch < 0 : sourceEpoch <= 0)) {
            return rejected('SNAPSHOT_INVALID', 'Invalid source epoch', '$.sourceEpoch');
        }
        if (seenState !== 'none' && sourceEpoch < seenSourceEpoch) return staleEpoch();
        const normalized = issue(problem.code, problem.message, problem.path);
        if (seenState !== 'none' && sourceEpoch === seenSourceEpoch) {
            if (seenState === 'conflict') return Object.freeze({ status: 'rejected', issue: lastIssue! });
            if (seenState === 'accepted' || seenState === 'retention-blocked') {
                return epochConflict('Published failure conflicts with healthy snapshot at the same source epoch');
            }
            if (lastIssue && sameIssue(normalized, lastIssue)) {
                return Object.freeze({ status: 'rejected', issue: lastIssue });
            }
            return epochConflict('Conflicting failure diagnostic at the same source epoch');
        }
        seenSourceEpoch = sourceEpoch;
        seenState = 'failed';
        return Object.freeze({ status: 'rejected', issue: markDegraded(normalized, 'degraded') });
    }

    const lifecycle = Object.freeze({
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
            if (!envelope) {
                return Object.freeze({ status: 'rejected', issue: issue(problem.code, problem.message, problem.path) });
            }
            return recordFailureAtEpoch(envelope.sourceEpoch, problem, false);
        },
        reportPrepareFailure(failure: Parameters<SnapshotCommitter['reportPrepareFailure']>[0]): CommitResult {
            const source = identity;
            if (!source) return rejected('APP_STOPPED', 'Snapshot Core is closed');
            if (source.appId !== failure.appId || source.instanceId !== failure.instanceId) {
                return rejected('APP_INSTANCE_MISMATCH', 'Producer failure source is not an active App instance');
            }
            if (status === 'stopped') {
                return rejected('APP_STOPPED', 'App instance stopped');
            }
            return recordFailureAtEpoch(failure.sourceEpoch, failure.issue, true);
        },
        accept(input: unknown, declarations?: readonly MinimalViewType[]): CommitResult {
            const source = identity;
            if (!source || isStopped()) return rejected('APP_STOPPED', 'Snapshot Core is closed');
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
                    declarationBytes = measureJson(types, { ...limits, capacityLabel: 'Snapshot sealed ViewTypes' });
                }
                const frameBudget = retention.maxCurrentBytes - declarationBytes;
                checked = prepareSnapshotContent(input, { ...limits, maxApproxBytes: Math.min(limits.maxApproxBytes, frameBudget) },
                    types, frameBudget);
                // Input capture can reenter. Check the actual owner after all caller data has been read.
                if (first && sealedViewTypes !== undefined) throw duplicate();
            } catch (error) {
                const problem = isSnapshotDataError(error) ? error :
                    new SnapshotDataError('SNAPSHOT_INVALID', '$.viewTypes', 'Invalid ViewType declarations');
                checked = { ok: false, issue: problem, envelope: captureSnapshotDraftEnvelope(input) };
            }
            if (!checked.ok) return rejectValidation(checked);
            const data = checked.value;
            const draft = data.draft;

            function rejectValidation(failure: { issue: Issue; envelope?: SnapshotDraftEnvelope }): CommitResult {
                if (!identity) return rejected('APP_STOPPED', 'Snapshot Core is closed');
                const { envelope, issue: problem } = failure;
                if (envelope?.appId === appId && envelope.instanceId === instanceId && status !== 'stopped') {
                    return recordFailureAtEpoch(envelope.sourceEpoch, problem, false);
                }
                return Object.freeze({ status: 'rejected', issue: issue(problem.code, problem.message, problem.path) });
            }

            if (!identity) return rejected('APP_STOPPED', 'Snapshot Core is closed');
            if (source.appId !== draft.appId) {
                return rejected('APP_NOT_REGISTERED', 'Draft belongs to a different App');
            }
            if (source.instanceId !== draft.instanceId) {
                return rejected('APP_INSTANCE_MISMATCH', 'Draft belongs to a different App instance');
            }
            if (status === 'stopped') {
                return rejected('APP_STOPPED', 'App instance has stopped');
            }
            if (seenState !== 'none' && draft.sourceEpoch < seenSourceEpoch) return staleEpoch();
            function rejectDraft(problem: Issue, nextStatus: RejectionStatus = 'degraded'): CommitResult {
                seenSourceEpoch = draft.sourceEpoch;
                seenState = nextStatus === 'retention-blocked' ? 'retention-blocked' : 'failed';
                const fault = markDegraded(problem, nextStatus);
                return Object.freeze({ status: 'rejected', issue: fault });
            }
            // Execution equivalence includes private Context, compared separately from the public frame.
            const matchingContent = current?.canonical === data.canonicalContent ? current : undefined;
            const equal = matchingContent !== undefined && sameJson(matchingContent.viewContexts, draft.viewContexts);
            if (seenState !== 'none' && draft.sourceEpoch === seenSourceEpoch) {
                if (seenState === 'conflict') {
                    return Object.freeze({ status: 'rejected', issue: lastIssue! });
                }
                if (seenState === 'failed') {
                    return epochConflict('Healthy snapshot conflicts with confirmed failure at the same source epoch');
                }
                if (seenState === 'accepted') {
                    if (!equal) {
                        return epochConflict('Semantic data changed without advancing the source epoch');
                    }
                    return Object.freeze({ status: 'unchanged', snapshot: current!.snapshot });
                }
                // seenState === 'retention-blocked': allow full validation and re-acceptance of the same healthy epoch once holds clear.
            }
            // Opening identities advance only when a frame is actually accepted.
            const previous = current?.snapshot;
            try { checkStaticTransition(previous?.vstatic, draft.vstatic); }
            catch (error) {
                return rejectDraft(isSnapshotDataError(error) ? error : issue('SNAPSHOT_INVALID', 'Invalid Static transition.', '$.vstatic'));
            }
            let mounts = mountHighWater;
            const oldViews = new Map(previous?.views.map(view => [view.viewInstanceId, view]));
            for (const [i, view] of draft.views.entries()) {
                const old = oldViews.get(view.viewInstanceId);
                const path = '$.views[' + i + ']';
                const mount = Number(view.viewInstanceId.slice(2));
                if (old ? old.id !== view.id || old.type !== view.type : mount <= mountHighWater) {
                    if (seenState === 'retention-blocked' && draft.sourceEpoch === seenSourceEpoch) {
                        return epochConflict('Invalid View opening identity conflicts with prior healthy snapshot at the same source epoch');
                    }
                    return rejectDraft(issue('SNAPSHOT_INVALID', 'Invalid View opening identity', path + '.viewInstanceId'));
                }
                mounts = Math.max(mounts, mount);
            }
            function acceptWatermarks() {
                seenSourceEpoch = draft.sourceEpoch;
                seenState = 'accepted';
                mountHighWater = mounts;
            }
            if (status === 'ready' && current && equal) {
                acceptWatermarks();
                return Object.freeze({ status: 'unchanged', snapshot: current.snapshot });
            }
            const revision = (current?.snapshot.revision ?? 0) + 1;
            if (!Number.isSafeInteger(revision)) {
                return rejectDraft(issue('SNAPSHOT_CAPACITY', 'Committed revision counter exhausted'));
            }
            if (heldBytes + activeHolds * 192 > maxHeldSnapshotBytes) {
                // A later sample of the same commit can recheck the actual holds.
                return rejectDraft(issue('SNAPSHOT_CAPACITY', 'Held snapshot budget prevents a safe commit (limit ' + maxHeldSnapshotBytes + ' bytes; required ' + (heldBytes + activeHolds * 192) + '); release old observations or wait for actual execution leases.'), 'retention-blocked');
            }
            const snapshot = Object.freeze({
                id: snapshotId(draft.appId, draft.instanceId, revision),
                appId: draft.appId,
                instanceId: draft.instanceId,
                revision,
                ...(draft.vstatic ? { vstatic: draft.vstatic } : {}),
                views: data.draft.views,
                refs: data.draft.refs,
                tools: data.draft.tools,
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
            if (snapshot) return Object.freeze({ status: 'ready', sourceEpoch: seenSourceEpoch, snapshot });
            if (status === 'degraded' || status === 'retention-blocked') {
                return Object.freeze({
                    status: 'degraded',
                    issue: lastIssue ?? issue('SNAPSHOT_INVALID', 'Unknown projection failure'),
                });
            }
            return Object.freeze({ status: status === 'stopped' ? 'stopped' as const : 'unready' as const });
        },
        getById(id: string): SnapshotLookup {
            const entry = entries.get(id);
            if (entry) return Object.freeze({ status: 'found', snapshot: entry.snapshot });
            return Object.freeze({
                status: 'rejected',
                issue: issue('SNAPSHOT_UNAVAILABLE', 'Snapshot unavailable'),
            });
        },
        acquire(id: string): HoldResult {
            const entry = entries.get(id);
            if (!entry) return Object.freeze({ status: 'rejected',
                issue: issue('SNAPSHOT_UNAVAILABLE', 'Snapshot unavailable') });
            // Each handle owns bookkeeping even when its frame storage is shared.
            const handleBytes = 192;
            const historicalCharge = entry === current || entry.holds > 0 ? 0 : entry.bytes;
            const heldCurrentBytes = current && current.holds > 0 ? current.bytes : 0;
            if (heldBytes - heldCurrentBytes + historicalCharge + (activeHolds + 1) * handleBytes > maxHeldSnapshotBytes)
                return Object.freeze({ status: 'rejected',
                    issue: issue('SNAPSHOT_CAPACITY', 'No Runtime capacity for another Snapshot hold (limit ' + maxHeldSnapshotBytes + ' bytes; required ' + (heldBytes - heldCurrentBytes + historicalCharge + (activeHolds + 1) * handleBytes) + '); release old observations or wait for actual execution leases.') });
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
