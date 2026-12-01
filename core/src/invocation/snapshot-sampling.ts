import { currentPublishedEpoch, currentPublishedSnapshot, isSnapshotSourceActive } from '../snapshot/store.js';
import { SNAPSHOT_SCHEMA_VERSION, type AppIdentityReader, type SnapshotHold, type SnapshotStore, type StoredSnapshot } from '../snapshot/types.js';
import type { AppInteractionPolicy, AppSnapshot, ExecutionResolver, Issue, ObserveResult, PreviewResult, RetainedExecution } from './app-interaction-types.js';
import { projectSnapshot, snapshotFailure, SnapshotRequestError } from './snapshot-selection.js';

export const noCleanupIssues: readonly Issue[] = Object.freeze([]);
const releaseFailure: Issue = Object.freeze({ code: 'SNAPSHOT_RELEASE_FAILED', message: 'A sample owner could not release its retained resources.' });
const unavailable: Issue = Object.freeze({ code: 'SNAPSHOT_UNAVAILABLE', message: 'The original App sample is unavailable.' });
const sampleFailed: Issue = Object.freeze({ code: 'SNAPSHOT_SAMPLE_FAILED', message: 'The App sample could not be captured.' });

export function collectCleanup(releases: readonly (() => void)[]): readonly Issue[] {
    const issues: Issue[] = [];
    for (const release of releases) {
        try { release(); } catch { issues.push(releaseFailure); }
    }
    return issues.length ? Object.freeze(issues) : noCleanupIssues;
}

function rejected(error: unknown, cleanup: readonly Issue[] = noCleanupIssues) {
    const issue = error instanceof SnapshotRequestError ? error.issue : sampleFailed;
    return Object.freeze({ status: 'rejected' as const, issue: cleanup.length === 0 ? issue :
        Object.freeze({ ...issue, message: issue.message + ' Releasing the failed sample also failed.' }) });
}

function ready(store: SnapshotStore, appId: string, instanceId: string): StoredSnapshot {
    const read = store.readLatest(appId);
    if (read.status === 'degraded') snapshotFailure(read.issue.code, read.issue.message, read.issue.path);
    if (read.status !== 'ready') snapshotFailure(read.status === 'stopped' ? 'APP_STOPPED' : 'SNAPSHOT_UNREADY',
        'The App has no current healthy projection.');
    if (read.snapshot.appId !== appId || read.snapshot.instanceId !== instanceId)
        snapshotFailure('APP_INSTANCE_MISMATCH', 'The sample belongs to a different App instance.');
    return read.snapshot;
}

export function previewCommittedApp(store: SnapshotStore, appId: string, instanceId: string): PreviewResult {
    try {
        const source = ready(store, appId, instanceId);
        const views = source.views.map(({ toolIds: _, canClose: __, ...view }) => Object.freeze(view));
        return Object.freeze({ status: 'previewed', appId: source.appId, instanceId, views: Object.freeze(views) });
    } catch (error) { return rejected(error); }
}

export interface SnapshotReservation { readonly reservation: true }

type Sampled = Readonly<{ status: 'sampled'; hold: SnapshotHold; execution: ExecutionResolver }>;
type CaptureExecution = (snapshot: StoredSnapshot, sourceEpoch: number) => RetainedExecution;
interface RetainedSample {
    readonly hold: SnapshotHold;
    readonly execution: ExecutionResolver;
    readonly retention?: RetainedExecution;
}

export interface SnapshotOwner {
    readonly id: string;
    source(): StoredSnapshot | undefined;
    isAvailable(): boolean;
    execution(): ExecutionResolver | undefined;
    retainExecution(): (() => void) | { issue: Issue } | undefined;
    detachExecution(): (() => readonly Issue[]) | undefined;
    detach(): (() => readonly Issue[]) | undefined;
    release(): readonly Issue[];
}
const snapshotOwners = new WeakMap<AppSnapshot, SnapshotOwner>();

export function getSnapshotOwner(handle: AppSnapshot): SnapshotOwner | undefined {
    return snapshotOwners.get(handle);
}

/** Called only after verification, without invoking caller code. */
export function transferSnapshotOwner(handle: AppSnapshot): void {
    snapshotOwners.delete(handle);
}

let sampleSequence = 0;

export function createSnapshotOperations(store: SnapshotStore & AppIdentityReader, appId: string, instanceId: string, isActive: () => boolean) {
    const reservations = new Map<SnapshotReservation, SnapshotOwner>();
    const owners = new Set<SnapshotOwner>();
    let closed = false;

    function isLive(): boolean {
        if (closed || !isActive()) return false;
        const source = store.readAppIdentity(appId);
        return source.status === 'active' && source.instanceId === instanceId && !closed && isActive();
    }

    function own(id: string, sample: RetainedSample): SnapshotOwner {
        let held: RetainedSample | Pick<RetainedSample, 'hold'> | undefined = sample;
        function available(): RetainedSample | undefined {
            const record = held;
            if (record && 'execution' in record && !closed && isActive() &&
                isSnapshotSourceActive(record.hold.snapshot) === true && held === record) return record;
        }
        const owner: SnapshotOwner = {
            id,
            source: () => held?.hold.snapshot,
            isAvailable: () => available() !== undefined,
            execution: () => available()?.execution,
            retainExecution() {
                const original = available();
                if (!original) return;
                const releases: (() => void)[] = [];
                try {
                    const acquired = store.acquire(original.hold.snapshot.id);
                    if (acquired.status === 'rejected') snapshotFailure(acquired.issue.code, acquired.issue.message, acquired.issue.path);
                    const { hold } = acquired;
                    releases.push(() => hold.release());
                    if (hold.snapshot !== original.hold.snapshot || available() !== original)
                        snapshotFailure(unavailable.code, unavailable.message);
                    if (original.retention) {
                        const releaseExecution = original.retention.retainExecution();
                        if (typeof releaseExecution !== 'function') snapshotFailure(unavailable.code, unavailable.message);
                        releases.push(releaseExecution);
                    }
                    if (available() !== original) snapshotFailure(unavailable.code, unavailable.message);
                    let released = false;
                    return () => {
                        if (released) return;
                        released = true;
                        const issues = collectCleanup(releases);
                        if (issues.length) throw new SnapshotRequestError(releaseFailure.code, releaseFailure.message);
                    };
                } catch (error) {
                    const cleanup = collectCleanup(releases);
                    const issue = error instanceof SnapshotRequestError ? error.issue : unavailable;
                    return { issue: cleanup.length ? Object.freeze({ ...issue, message: issue.message + ' Releasing the invocation hold also failed.' }) : issue };
                }
            },
            detachExecution() {
                if (!held || !('execution' in held)) return;
                const { hold, retention } = held;
                held = { hold };
                return retention && (() => collectCleanup([() => retention.release()]));
            },
            detach() {
                const record = held;
                held = undefined;
                owners.delete(owner);
                if (!record) return;
                const releases = [() => record.hold.release()];
                if ('execution' in record && record.retention) releases.push(() => record.retention!.release());
                return () => collectCleanup(releases);
            },
            release: () => owner.detach()?.() ?? noCleanupIssues,
        };
        owners.add(owner);
        return owner;
    }

    return Object.freeze({
        isLive,
        begin(input: Sampled | CaptureExecution) {
            const sample = typeof input === 'function' ? undefined : input;
            const suppliedHold = sample?.hold;
            let hold = suppliedHold;
            let retention: RetainedExecution | undefined;
            const releases: (() => void)[] = [];
            if (suppliedHold) releases.push(() => suppliedHold.release());
            try {
                if (!isLive()) snapshotFailure('APP_STOPPED', 'The App cannot provide a new sample.');
                let epoch: number | undefined;
                if (!hold) {
                    if (typeof input !== 'function') snapshotFailure(unavailable.code, unavailable.message);
                    const latest = ready(store, appId, instanceId);
                    const acquired = store.acquire(latest.id);
                    if (acquired.status === 'rejected') snapshotFailure(acquired.issue.code, acquired.issue.message, acquired.issue.path);
                    hold = acquired.hold;
                    releases.push(() => acquired.hold.release());
                    if (hold.snapshot.id !== latest.id || currentPublishedSnapshot(hold.snapshot) !== hold.snapshot)
                        snapshotFailure('SNAPSHOT_UNAVAILABLE', 'The source changed before the sample was captured.');
                    epoch = currentPublishedEpoch(hold.snapshot);
                    if (epoch === undefined) snapshotFailure('SNAPSHOT_UNAVAILABLE', 'The source changed before the sample was captured.');
                }
                const source = hold.snapshot;
                if (source.appId !== appId || source.instanceId !== instanceId)
                    snapshotFailure('APP_INSTANCE_MISMATCH', 'The sample belongs to a different App instance.');
                if (source.schemaVersion !== SNAPSHOT_SCHEMA_VERSION || isSnapshotSourceActive(source) !== true)
                    snapshotFailure('SNAPSHOT_UNAVAILABLE', 'The original sample source is stopped or unavailable.');
                if (sample) {
                    const retained = store.getById(source.id);
                    if (retained.status !== 'found' || retained.snapshot !== source)
                        snapshotFailure('SNAPSHOT_UNAVAILABLE', 'The sample belongs to a different Receiver.');
                }

                if (typeof input === 'function' && epoch !== undefined) {
                    const captured = input(source, epoch);
                    retention = captured;
                    if (captured) releases.push(() => captured.release());
                }
                const execution = sample?.execution ?? retention?.execution;
                if (!execution || typeof execution.resolve !== 'function' ||
                    (retention && (typeof retention.retainExecution !== 'function' || typeof retention.release !== 'function')))
                    snapshotFailure('SNAPSHOT_UNAVAILABLE', 'The execution binding for this sample is unavailable.');
                if (closed || !isActive() || isSnapshotSourceActive(source) !== true)
                    snapshotFailure('APP_STOPPED', 'The App stopped while obtaining the sample.');
                if (!sample && (currentPublishedSnapshot(source) !== source || currentPublishedEpoch(source) !== epoch))
                    snapshotFailure('SNAPSHOT_UNAVAILABLE', 'The source changed before the sample was captured.');

                if (sampleSequence === Number.MAX_SAFE_INTEGER)
                    snapshotFailure('SNAPSHOT_CAPACITY', 'The App sample identifier sequence is exhausted.');
                const id = 'snapshot:' + ++sampleSequence;
                const reservation = Object.freeze({ reservation: true as const });
                const projectSource: Parameters<AppInteractionPolicy['project']>[0]['source'] = Object.freeze({
                    id, appId: source.appId, instanceId, views: source.views, refs: source.refs, tools: source.tools,
                });
                reservations.set(reservation, own(id, { hold, execution, ...(retention === undefined ? {} : { retention }) }));
                return Object.freeze({ status: 'reserved' as const, reservation, source: projectSource });
            } catch (error) { return rejected(error, collectCleanup(releases)); }
        },
        complete(reservation: SnapshotReservation, grant: unknown, canExposeTools?: () => boolean): ObserveResult {
            const owner = reservations.get(reservation);
            if (!owner) return Object.freeze({ status: 'rejected', issue: unavailable });
            reservations.delete(reservation);
            try {
                const source = owner.source();
                if (!source || !owner.isAvailable()) snapshotFailure('APP_STOPPED', 'The App stopped before returning the sample.');
                const metadata = projectSnapshot(source, grant, canExposeTools);
                if (!owner.isAvailable()) snapshotFailure('APP_STOPPED', 'The App stopped before returning the sample.');
                const snapshot: AppSnapshot = Object.freeze({
                    appId: source.appId, instanceId, id: owner.id, ...metadata,
                    release() {
                        const unadopted = snapshotOwners.get(snapshot);
                        snapshotOwners.delete(snapshot);
                        return unadopted?.release() ?? noCleanupIssues;
                    },
                });
                snapshotOwners.set(snapshot, owner);
                return Object.freeze({ status: 'observed', snapshot });
            } catch (error) { return rejected(error, owner.release()); }
        },
        abandon(reservation: SnapshotReservation): readonly Issue[] {
            const owner = reservations.get(reservation);
            reservations.delete(reservation);
            return owner?.release() ?? noCleanupIssues;
        },
        close(): readonly Issue[] {
            closed = true;
            // A pending project still reads the frozen data. Its execution association can already retire.
            const projects = new Set(reservations.values());
            const retirements = [...owners].map(owner => projects.has(owner) ? owner.detachExecution() : owner.detach());
            const issues = retirements.flatMap(retire => retire?.() ?? noCleanupIssues);
            return issues.length ? Object.freeze(issues) : noCleanupIssues;
        },
    });
}
