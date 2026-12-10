import { currentPublishedEpoch, currentPublishedSnapshot, isSnapshotSourceActive } from '../snapshot/store.js';
import type { AppIdentityReader, SnapshotHold, SnapshotStore, StoredSnapshot } from '../snapshot/types.js';
import type { AppObservation, CancellationSignal, ExecutionResolver, Issue, PreviewResult, SampledPreview, RetainedExecution } from './app-interaction-types.js';
import { describeSnapshot, snapshotFailure, SnapshotRequestError } from './snapshot-selection.js';

export const noCleanupIssues: readonly Issue[] = Object.freeze([]);
const releaseNothing = () => {};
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
    return Object.freeze({ status: 'rejected' as const, issue, ...(cleanup.length ? { cleanupIssues: cleanup } : {}) });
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

export function previewSnapshot(source: StoredSnapshot, sourceEpoch?: number): SampledPreview {
    const views = source.views.map(({ toolIds: _, canClose: __, ...view }) => Object.freeze(view));
    return Object.freeze({ status: 'previewed', appId: source.appId, instanceId: source.instanceId, views: Object.freeze(views),
        ...(sourceEpoch === undefined ? {} : { sample: Object.freeze({ snapshotId: source.id, sourceEpoch }) }),
        ...(source.vstatic ? { vstatic: source.vstatic } : {}) });
}

export function previewCommittedApp(store: SnapshotStore, appId: string, instanceId: string): PreviewResult {
    try {
        const source = ready(store, appId, instanceId);
        return previewSnapshot(source, source.vstatic ? currentPublishedEpoch(source) : undefined);
    } catch (error) { return rejected(error); }
}

type Sampled = Readonly<{ status: 'sampled'; hold: SnapshotHold; sourceEpoch?: number; execution: ExecutionResolver }>;
type CaptureExecution = (snapshot: StoredSnapshot, sourceEpoch: number) => RetainedExecution;
interface RetainedSample {
    readonly hold: SnapshotHold;
    readonly snapshot: StoredSnapshot;
    readonly execution: ExecutionResolver;
    readonly retention?: RetainedExecution;
}

export interface SnapshotOwner {
    readonly id: string;
    source(): StoredSnapshot | undefined;
    isAvailable(): boolean;
    isRetained(): boolean;
    execution(): ExecutionResolver | undefined;
    retainExecution(): (() => void) | { issue: Issue } | undefined;
    detach(): (() => readonly Issue[]) | undefined;
    release(): readonly Issue[];
}
export type SampleResult = Readonly<{ status: 'observed'; observation: AppObservation; owner: SnapshotOwner }>
    | Readonly<{ status: 'rejected'; issue: Issue; cleanupIssues?: readonly Issue[] }>;

let sampleSequence = 0;

export function createSnapshotOperations(store: SnapshotStore & AppIdentityReader, appId: string, instanceId: string, isActive: () => boolean) {
    const owners = new Set<SnapshotOwner>();
    let closed = false;

    function isLive(): boolean {
        if (closed || !isActive()) return false;
        const source = store.readAppIdentity(appId);
        return source.status === 'active' && source.instanceId === instanceId && !closed && isActive();
    }

    function own(id: string, sample: RetainedSample): SnapshotOwner {
        let held: RetainedSample | undefined = sample;
        function available(): RetainedSample | undefined {
            const record = held;
            if (record && !closed && isActive() && record.hold.snapshot === record.snapshot &&
                isSnapshotSourceActive(record.snapshot) === true && held === record && !closed && isActive()) return record;
        }
        const owner: SnapshotOwner = {
            id,
            source() {
                const record = held;
                if (record && record.hold.snapshot === record.snapshot && held === record) return record.snapshot;
            },
            isAvailable: () => available() !== undefined,
            isRetained: () => held !== undefined && !closed && isActive() && isSnapshotSourceActive(held.snapshot) === true,
            execution: () => available()?.execution,
            retainExecution() {
                const original = available();
                if (!original) return;
                const releases: (() => void)[] = [];
                try {
                    // Hosted resolves an independent operation from the retained Turn.
                    // Preserve the original Store identity check without another hold.
                    if (original.retention === undefined) {
                        const stored = store.getById(original.snapshot.id);
                        if (stored.status === 'rejected') snapshotFailure(stored.issue.code, stored.issue.message, stored.issue.path);
                        if (stored.snapshot !== original.snapshot || available() !== original)
                            snapshotFailure(unavailable.code, unavailable.message);
                        return releaseNothing;
                    }
                    const acquired = store.acquire(original.snapshot.id);
                    if (acquired.status === 'rejected') snapshotFailure(acquired.issue.code, acquired.issue.message, acquired.issue.path);
                    const { hold } = acquired;
                    releases.push(() => hold.release());
                    if (hold.snapshot !== original.snapshot || available() !== original)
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
            detach() {
                const record = held;
                held = undefined;
                owners.delete(owner);
                if (!record) return;
                const releases = [() => record.hold.release()];
                const { retention } = record;
                if (retention) releases.push(() => retention.release());
                return () => collectCleanup(releases);
            },
            release: () => owner.detach()?.() ?? noCleanupIssues,
        };
        owners.add(owner);
        return owner;
    }

    return Object.freeze({
        isLive,
        sample(input: Sampled | CaptureExecution, canExposeTools?: () => boolean, signal?: CancellationSignal): SampleResult {
            const sample = typeof input === 'function' ? undefined : input;
            const suppliedHold = sample?.hold;
            let hold = suppliedHold;
            let retention: RetainedExecution | undefined;
            let owner: SnapshotOwner | undefined;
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
                if (isSnapshotSourceActive(source) !== true)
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
                if (signal?.aborted) snapshotFailure('TURN_NOT_ACTIVE', 'The Turn released its observation.');
                owner = own('snapshot:' + ++sampleSequence, { hold, snapshot: source, execution, retention });
                const toolsEnabled = canExposeTools ? canExposeTools() : true;
                const stillAvailable = isLive() && owner.isAvailable();
                if (signal?.aborted) snapshotFailure('TURN_NOT_ACTIVE', 'The Turn released its observation.');
                if (!stillAvailable) snapshotFailure('APP_STOPPED', 'The App stopped before returning the sample.');
                if (typeof toolsEnabled !== 'boolean')
                    snapshotFailure('SNAPSHOT_PROJECT_INVALID', 'The Tool visibility callback must return a boolean.', '$');
                const observation = describeSnapshot(source, toolsEnabled, sample?.sourceEpoch ?? (source.vstatic ? epoch : undefined));
                return Object.freeze({ status: 'observed', observation, owner });
            } catch (error) { return rejected(error, owner ? owner.release() : collectCleanup(releases)); }
        },
        close(): readonly Issue[] {
            closed = true;
            const retirements = [...owners].map(owner => owner.detach());
            const issues = retirements.flatMap(retire => retire?.() ?? noCleanupIssues);
            return issues.length ? Object.freeze(issues) : noCleanupIssues;
        },
    });
}
