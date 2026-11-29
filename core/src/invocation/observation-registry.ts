import { isInstanceName, SNAPSHOT_SCHEMA_VERSION } from '../snapshot/types.js';
import { utf8Size } from '../snapshot/json.js';
import type { AppIdentityReader, AppSnapshot, SnapshotHold, SnapshotStore } from '../snapshot/types.js';
import { currentPublishedEpoch, currentPublishedSnapshot } from '../snapshot/store.js';
import { sameToolDefinition, viewToolReceiver } from '../tool/source-binding.js';
import type { AppPreviewResult, ExecutionResolver, Issue, InvocationSource, ObservationSample, RetainedExecution, ViewCloseReceiver } from './app-interaction-types.js';
import { refKey as rawRefKey } from '../snapshot/snapshot-support.js';
import { DEFAULT_PROJECTION_LIMITS, normalizeProjectionLimits,
    plainConfigObject as configuration } from '../snapshot/projection-limits.js';
import {
    boundedObservationJson as bounded,
    checkViewCount,
    failRegistry as fail,
    hostedObservationCapacityIssue,
    hostedObservationNamespace,
    observationId,
    observationIssue as issue,
    observedViews,
    projectCompleteViews,
    projectObservedTools,
    RegistryFailure,
} from './observation-projection.js';
import type {
    Observation, ObservationGrant,
    ObservationRegistryOptions, ObservationRegistryStats, ObservationRejected, ObservationSource, ObservationIssue,
    ObservedRef, ProjectionLimits, RefGrant, RefIdentity, ReservationHandle, ViewIdentity,
} from './observation-types.js';

export {
    DEFAULT_PROJECTION_LIMITS,
    hostedObservationCapacityIssue,
    hostedObservationNamespace,
    normalizeProjectionLimits,
    projectCompleteViews,
};

type ObservationFrame = Pick<AppSnapshot, 'views' | 'refs' | 'tools'>;

export function previewCommittedApp(store: SnapshotStore, appId: string, instanceId: string): AppPreviewResult {
    const result = store.readLatest(appId);
    if (result.status === 'degraded') return { status: 'rejected', issue: result.issue };
    if (result.status !== 'ready' || result.snapshot.instanceId !== instanceId) return { status: 'rejected',
        issue: { code: 'APP_INTERACTION_UNAVAILABLE', message: 'Current App projection is unavailable' } };
    const snapshot = result.snapshot;
    return Object.freeze({ status: 'previewed', source: Object.freeze({ appId, instanceId, snapshotId: snapshot.id,
        revision: snapshot.revision }), views: Object.freeze(observedViews(snapshot)) });
}

const rejected = (error: unknown): ObservationRejected => Object.freeze({ status: 'rejected', issue: issue(error) });
function object(value: unknown, keys: readonly string[], code: Parameters<typeof fail>[0] = 'OBSERVATION_INVALID',
    optional: readonly string[] = [], path?: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code, path);
    const record = value as Record<string, unknown>;
    if (keys.some(key => !Object.hasOwn(record, key)) ||
        Object.keys(record).some(key => !keys.includes(key) && !optional.includes(key))) fail(code, path);
    return record;
}
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const refKey = (ref: RefIdentity): string => rawRefKey(ref.viewId, ref.viewInstanceId, ref.refId);

function validateRefGrant(ref: RefGrant): void {
    const invalid = 'OBSERVATION_PROJECTION_INVALID';
    object(ref, ['viewId', 'viewInstanceId', 'refId'], invalid, ['consumers']);
    if (!text(ref.viewId) || !text(ref.viewInstanceId) || !text(ref.refId)) fail(invalid);
    if (ref.consumers === undefined) return;
    if (!Array.isArray(ref.consumers)) fail(invalid, '$.refs.consumers', 'Expected a list of receiving View mounts.');
    for (const entry of ref.consumers) {
        const consumer = object(entry, ['appId', 'instanceId', 'viewId', 'viewInstanceId'], invalid);
        if (!isInstanceName(consumer.appId) || !isInstanceName(consumer.viewId) ||
            !text(consumer.instanceId) || !text(consumer.viewInstanceId))
            fail(invalid, '$.refs.consumers', 'Expected the actual receiving App instance and View mount.');
    }
}

function projectObservation(frame: ObservationFrame, source: ObservationSource, id: string,
    grant: ObservationGrant, limits: ProjectionLimits, canExposeTools?: () => boolean) {
    const invalid = 'OBSERVATION_PROJECTION_INVALID';
    object(grant, ['refs', 'toolIds'], invalid, ['closeViews']);
    if (!Array.isArray(grant.refs) || !Array.isArray(grant.toolIds)) fail(invalid);
    if (grant.refs.length > limits.maxRefs) fail('OBSERVATION_CAPACITY', '$.refs');
    if (grant.toolIds.length > limits.maxTools) fail('OBSERVATION_CAPACITY', '$.tools');
    const sourceRefs = Object.values(frame.refs);
    const originalRefs = new Set(sourceRefs.map(ref => refKey({
        viewId: ref.ownerViewId, viewInstanceId: ref.ownerViewInstanceId, refId: ref.id,
    })));
    const refs = new Map<string, RefGrant>();
    for (const ref of grant.refs) {
        validateRefGrant(ref);
        const key = refKey(ref);
        if (!originalRefs.has(key) || refs.has(key)) fail(invalid);
        refs.set(key, ref);
    }
    const toolIds = new Set<string>();
    for (const toolId of grant.toolIds) {
        if (!text(toolId) || !Object.hasOwn(frame.tools, toolId) || toolIds.has(toolId)) fail(invalid);
        toolIds.add(toolId);
    }

    const closeViews = new Set<string>();
    if (grant.closeViews !== undefined) {
        if (!Array.isArray(grant.closeViews) || grant.closeViews.length > frame.views.length) fail(invalid, '$.closeViews');
        for (const entry of grant.closeViews) {
            const target = object(entry, ['viewId', 'viewInstanceId'], invalid, [], '$.closeViews');
            const view = frame.views.find(v => v.id === target.viewId && v.viewInstanceId === target.viewInstanceId);
            if (!view?.closeActivationId || closeViews.has(view.viewInstanceId)) fail(invalid, '$.closeViews');
            closeViews.add(view.viewInstanceId);
        }
    }
    const exposeTools = canExposeTools === undefined || canExposeTools();
    const tools = exposeTools ? projectObservedTools(frame, toolIds) : [];
    const projectedRefs: ObservedRef[] = sourceRefs.flatMap(ref => {
        const grant = refs.get(rawRefKey(ref.ownerViewId, ref.ownerViewInstanceId, ref.id));
        return grant ? [{ ...grant, scope: ref.scope, refType: ref.refType,
            ...(ref.array ? { array: ref.array } : {}), valueSchema: ref.valueSchema }] : [];
    });
    const output = bounded<Observation>({ observationId: id, source,
        views: observedViews(frame, exposeTools ? closeViews : new Set()), refs: projectedRefs, tools }, limits.observation, 'OBSERVATION_CAPACITY', '$.observation');
    const metadata = exposeTools ? Object.freeze({ ...grant, toolIds: Object.freeze([...toolIds]) }) : Object.freeze({ refs: grant.refs, toolIds: Object.freeze([]), closeViews: Object.freeze([]) });
    return { observation: output.value, metadata };
}

interface Hold {
    readonly source: AppSnapshot;
    readonly hold: SnapshotHold;
    readonly execution?: ExecutionResolver;
    readonly retention?: RetainedExecution;
    readonly revokedViews: Set<string>;
    readonly revokedCloseViews: Set<string>;
}
type SelectedWindows = Readonly<{ body: ReadonlySet<string>; close: ReadonlySet<string> }>;
export interface Reservation extends Hold {
    readonly observationId: string;
    cancelled: boolean;
}
export interface RegisteredObservation extends Hold {
    readonly observation: Observation;
    readonly metadata: ObservationGrant;
    selected?: SelectedWindows & { readonly toolIds: ReadonlySet<string> };
}
export interface ObservationState {
    readonly appId: string;
    readonly instanceId: string;
    readonly reservations: Map<ReservationHandle, Reservation>;
    readonly observations: Map<string, RegisteredObservation>;
    adoptedObservationId?: string;
    closing: boolean;
}

export interface ObservationAdoption {
    readonly visibleRefs: readonly ObservedRef[];
    verify(): ObservationIssue | undefined;
    recheck(): ObservationIssue | undefined;
    install(): void;
}

export function installObservationAdoptions(plans: readonly ObservationAdoption[], isCurrent: () => boolean) {
    for (const plan of plans) {
        const failure = plan.verify();
        if (failure) return failure;
    }
    // Verification can call an injected store. From this check through installation only Core-owned state is touched.
    if (!isCurrent()) return issue(new RegistryFailure('OBSERVATION_UNAVAILABLE'));
    for (const plan of plans) {
        const failure = plan.recheck();
        if (failure) return failure;
    }
    for (const plan of plans) plan.install();
}

const releaseFailure = Object.freeze({ code: 'OBSERVATION_RELEASE_FAILED', message: 'A retired observation could not release its source hold.' });
export const noObservationCleanupIssues: readonly Issue[] = Object.freeze([]);

export function releaseObservationHolds(releases: readonly ((() => void) | undefined)[]): readonly Issue[] {
    const issues: Issue[] = [];
    for (const release of releases) try { release?.(); } catch { issues.push(releaseFailure); }
    return issues.length ? Object.freeze(issues) : noObservationCleanupIssues;
}

function releaseHold(hold: SnapshotHold | undefined, retention: RetainedExecution | undefined): void {
    try { hold?.release(); } finally { retention?.release(); }
}

export function createObservationOperations(store: SnapshotStore & AppIdentityReader, options: ObservationRegistryOptions,
    state: ObservationState, refresh: () => number) {
    let hasIdentity = false;
    try { hasIdentity = typeof store.readAppIdentity === 'function'; } catch { /* Invalid trusted capability. */ }
    if (!hasIdentity) throw new TypeError('Invalid observation registry store');
    let namespace: string, limits: ProjectionLimits;
    try {
        const config = configuration(options, ['namespace', 'limits'], 'options');
        if (!text(config.namespace) || utf8Size(config.namespace) > 128) throw 0;
        namespace = config.namespace;
        limits = normalizeProjectionLimits(config.limits, 'options.limits');
    } catch { throw new TypeError('Invalid observation registry configuration'); }
    let sequence = 0;
    const nextObservationId = (): string => {
        if (sequence === Number.MAX_SAFE_INTEGER) fail('OBSERVATION_CAPACITY');
        const value = observationId(namespace, ++sequence);
        if (utf8Size(value) > 256) fail('OBSERVATION_CAPACITY');
        return value;
    };
    function detachObservation(key: string, value: RegisteredObservation): () => void {
        state.observations.delete(key);
        if (state.adoptedObservationId === key) state.adoptedObservationId = undefined;
        return value.hold.release;
    }
    function detach(observationId: string): (() => void) | undefined {
        const value = state.observations.get(observationId);
        return value && detachObservation(observationId, value);
    }
    function releaseAll(): void {
        for (const value of state.reservations.values()) value.cancelled = true;
        releaseObservationHolds([...state.observations].map(([key, value]) => detachObservation(key, value)));
    }
    function isCurrent(): boolean {
        if (state.closing) return false;
        const identity = store.readAppIdentity(state.appId);
        return identity.status === 'active' && identity.instanceId === state.instanceId;
    }
    function requireActive(): void {
        if (state.closing) fail('APP_INTERACTION_UNAVAILABLE');
    }
    function ready(): AppSnapshot {
        const latest = store.readLatest(state.appId);
        if (latest.status !== 'ready') fail(latest.status === 'stopped' ? 'APP_STOPPED' : 'SNAPSHOT_UNREADY');
        if (latest.snapshot.instanceId !== state.instanceId) fail('APP_INSTANCE_MISMATCH');
        if (latest.snapshot.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) fail('SNAPSHOT_INVALID');
        return latest.snapshot;
    }
    function requireSource(source: AppSnapshot): void {
        const latest = ready();
        if (latest.admissionSinceRevision !== source.admissionSinceRevision) fail('OBSERVATION_WINDOW_CHANGED');
        const result = store.getById(source.id);
        if (result.status === 'rejected') fail(result.issue.code);
        if (result.snapshot.schemaVersion !== SNAPSHOT_SCHEMA_VERSION || result.snapshot.appId !== state.appId ||
            result.snapshot.instanceId !== state.instanceId) fail('APP_INSTANCE_MISMATCH');
    }
    function adopted(observationId: string): RegisteredObservation {
        refresh(); requireActive();
        const value = state.observations.get(observationId);
        if (!value) fail('OBSERVATION_UNAVAILABLE');
        if (state.adoptedObservationId !== observationId) fail('OBSERVATION_NOT_ADOPTED');
        return value;
    }
    function eligible(value: RegisteredObservation, view: ViewIdentity): boolean {
        return value.selected?.body.has(view.viewInstanceId) === true && !value.revokedViews.has(view.viewInstanceId);
    }
    function revokeWindows(target?: ViewIdentity, channel: 'body' | 'close' | 'all' = 'body'): void {
        for (const held of [...state.observations.values(), ...state.reservations.values()]) {
            for (const view of held.source.views) {
                if (!target || (view.id === target.viewId && view.viewInstanceId === target.viewInstanceId)) {
                    if (channel !== 'close') held.revokedViews.add(view.viewInstanceId);
                    if (channel !== 'body') held.revokedCloseViews.add(view.viewInstanceId);
                }
            }
        }
    }
    function visibleRefs(value: RegisteredObservation) {
        return value.metadata.refs.filter(ref => eligible(value, ref));
    }
    function selectWindows(value: RegisteredObservation, input: unknown): SelectedWindows {
        if (input === undefined) return { body: new Set(value.source.views.map(view => view.viewInstanceId)), close: new Set() };
        const captured = bounded<unknown>(input, DEFAULT_PROJECTION_LIMITS.metadata, 'OBSERVATION_INVALID', '$.windows').value;
        const selection = object(captured, ['activeViews'], 'OBSERVATION_INVALID', ['closeViews'], '$.windows');
        const views = new Map(value.source.views.map(view => [view.viewInstanceId, view.id]));
        function select(entries: unknown, field: 'activeViews' | 'closeViews'): ReadonlySet<string> {
            const path = '$.' + field;
            if (!Array.isArray(entries) || entries.length > views.size) fail('OBSERVATION_INVALID', path);
            const result = new Set<string>();
            for (const entry of entries) {
                const { viewId, viewInstanceId } = object(entry, ['viewId', 'viewInstanceId'], 'OBSERVATION_INVALID', [], path);
                if (!text(viewId) || !text(viewInstanceId) || views.get(viewInstanceId) !== viewId || result.has(viewInstanceId) ||
                    field === 'closeViews' && !value.metadata.closeViews?.some(v => v.viewId === viewId && v.viewInstanceId === viewInstanceId))
                    fail('OBSERVATION_INVALID', path, 'Select each granted mount once from the candidate observation.');
                result.add(viewInstanceId);
            }
            return result;
        }
        return { body: select(selection.activeViews, 'activeViews'),
            close: select(Object.hasOwn(selection, 'closeViews') ? selection.closeViews : [], 'closeViews') };
    }
    function selectTools(candidate: RegisteredObservation, body: ReadonlySet<string>, ...tools: [] | [unknown]): ReadonlySet<string> {
        if (!tools.length && candidate.selected) return candidate.selected.toolIds;
        const granted = new Set(candidate.observation.tools.map(tool => tool.id));
        const eligible = new Set<string>();
        for (const view of candidate.source.views) {
            if (!body.has(view.viewInstanceId)) continue;
            for (const { toolId } of view.toolBindings) {
                if (granted.has(toolId)) eligible.add(toolId);
            }
        }
        if (!tools.length) return eligible;
        const [input] = tools;
        if (!Array.isArray(input) || input.length > limits.maxTools)
            fail('OBSERVATION_INVALID', '$.toolIds', 'Expected a bounded array of original ordinary Tool IDs.');
        const ids = bounded<unknown[]>(input, limits.metadata, 'OBSERVATION_INVALID', '$.toolIds').value;
        const selected = new Set<string>();
        for (const [index, id] of ids.entries()) {
            if (!text(id) || !eligible.has(id) || selected.has(id))
                fail('OBSERVATION_INVALID', '$.toolIds[' + index + ']', 'Select each granted Tool once from the selected body mounts.');
            selected.add(id);
        }
        return selected;
    }
    function prepareAdoption(observationId: string, windows?: unknown, ...tools: [] | [unknown]): { status: 'ready'; plan: ObservationAdoption } | ObservationRejected {
        try {
            refresh(); requireActive();
            if (!text(observationId) || utf8Size(observationId) > 256) fail('OBSERVATION_INVALID');
            const candidate = state.observations.get(observationId);
            if (!candidate) fail('OBSERVATION_UNAVAILABLE');
            const previous = state.adoptedObservationId;
            const mounts = windows === undefined && candidate.selected ? candidate.selected : selectWindows(candidate, windows);
            const selected = { body: mounts.body, close: mounts.close, toolIds: selectTools(candidate, mounts.body, ...tools) };
            if (candidate.selected) {
                for (const key of ['body', 'close', 'toolIds'] as const) {
                    const prior = candidate.selected[key];
                    if (prior.size !== selected[key].size || [...selected[key]].some(id => !prior.has(id)))
                        fail('OBSERVATION_INVALID', key === 'toolIds' ? '$.toolIds' : '$.windows',
                            'Prepare a new observation to change its adopted selection.');
                }
            }
            const isRetained = () => !state.closing && state.adoptedObservationId === previous &&
                state.observations.get(observationId) === candidate;
            const verify = () => {
                try {
                    if (!isRetained()) fail('OBSERVATION_UNAVAILABLE');
                    ready();
                } catch (error) { return issue(error); }
            };
            const views = candidate.source.views.filter(view => selected.body.has(view.viewInstanceId));
            const closes = candidate.source.views.filter(view => selected.close.has(view.viewInstanceId));
            const changed = () => fail('OBSERVATION_WINDOW_CHANGED', '$.windows', 'A selected Window or its access changed. Prepare the request again.');
            const recheck = () => {
                try {
                    if (!isRetained()) fail('OBSERVATION_UNAVAILABLE');
                    const latest = currentPublishedSnapshot(candidate.source);
                    if (!latest) fail('SNAPSHOT_UNREADY');
                    if (latest.admissionSinceRevision !== candidate.source.admissionSinceRevision) changed();
                    if (views.some(view => candidate.revokedViews.has(view.viewInstanceId)) ||
                        closes.some(view => candidate.revokedCloseViews.has(view.viewInstanceId))) changed();
                    if (latest === candidate.source) return;
                    const live = new Map(latest.views.map(view => [view.viewInstanceId, view]));
                    for (const view of views) {
                        const mount = live.get(view.viewInstanceId);
                        if (!mount || mount.id !== view.id) return changed();
                        for (const { toolId, activationId } of view.toolBindings) {
                            if (!selected.toolIds.has(toolId)) continue;
                            const tool = latest.tools[toolId];
                            if (!tool || !sameToolDefinition(candidate.source.tools[toolId]!, tool) ||
                                !mount.toolBindings.some(binding => binding.toolId === toolId && binding.activationId === activationId)) changed();
                        }
                    }
                    for (const view of closes) {
                        const mount = live.get(view.viewInstanceId);
                        if (!mount || mount.id !== view.id || mount.closeActivationId !== view.closeActivationId) changed();
                    }
                    for (const ref of candidate.observation.refs) {
                        if (!selected.body.has(ref.viewInstanceId)) continue;
                        const publication = latest.refs[refKey(ref)];
                        const original = candidate.source.refs[refKey(ref)];
                        const lane = ref.scope === 'public' ? 2 : ref.scope === 'protected' ? 1 : 0;
                        if (!publication || !original?.continuity[lane] || publication.continuity[lane] !== original.continuity[lane]) changed();
                    }
                } catch (error) { return issue(error); }
            };
            return { status: 'ready', plan: {
                visibleRefs: candidate.observation.refs.filter(ref => selected.body.has(ref.viewInstanceId)),
                recheck, verify,
                install() {
                    if (state.adoptedObservationId !== observationId)
                        for (const pending of state.reservations.values()) pending.cancelled = true;
                    state.adoptedObservationId = observationId;
                    candidate.selected = selected;
                },
            } };
        } catch (error) { return rejected(error); }
    }
    function original(observationId: string): RegisteredObservation {
        requireActive();
        const value = state.observations.get(observationId);
        if (!value) fail('OBSERVATION_UNAVAILABLE');
        if (state.adoptedObservationId !== observationId) fail('OBSERVATION_NOT_ADOPTED');
        return value;
    }
    function captureTool(observationId: string, toolId: string, viewId: unknown) {
        const value = original(observationId);
        const tool = value.selected?.toolIds.has(toolId) ? value.source.tools[toolId] : undefined;
        if (!tool) fail('TOOL_UNAVAILABLE', undefined, 'The original observation did not grant this Tool.');
        const single = tool.multiplicity === 'single';
        if (single ? viewId !== undefined : !isInstanceName(viewId)) fail('TOOL_INVALID_ARGS', '$.view_id',
            single ? 'Omit view_id for a single-instance ViewType.' : 'Supply the receiving page XML view_id.');
        const view = value.source.views.find(candidate => candidate.type === tool.viewType && (single || candidate.id === viewId));
        const receiver = view && viewToolReceiver(view, toolId);
        if (!receiver || !value.selected?.body.has(receiver.viewInstanceId))
            fail('TOOL_UNAVAILABLE', '$.view_id', 'The selected View could not receive this Tool in the original observation.');
        const source = Object.freeze({ ...value.observation.source, admissionSinceRevision: value.source.admissionSinceRevision,
            kind: 'tool' as const, tool, receiver });
        return Object.freeze({ status: 'found' as const, snapshotId: source.snapshotId, tool, receiver, source, visibleRefs: visibleRefs(value) });
    }
    function captureClose(observationId: string, target: ViewIdentity) {
        const value = original(observationId);
        const view = value.source.views.find(v => v.id === target.viewId && v.viewInstanceId === target.viewInstanceId);
        if (!view?.closeActivationId || !value.selected?.close.has(view.viewInstanceId))
            fail('VIEW_CLOSE_NOT_GRANTED', '$.viewId', 'The original observation did not grant this close action.');
        const receiver: ViewCloseReceiver = Object.freeze({ viewId: view.id, viewInstanceId: view.viewInstanceId,
            closeActivationId: view.closeActivationId });
        const source = Object.freeze({ ...value.observation.source, admissionSinceRevision: value.source.admissionSinceRevision,
            kind: 'closeView' as const, viewType: view.type, receiver });
        return Object.freeze({ status: 'found' as const, snapshotId: source.snapshotId, source, visibleRefs: Object.freeze([]) });
    }
    function verifyOperation(observationId: string, source: InvocationSource, latest: AppSnapshot | undefined): void {
        const value = original(observationId);
        const close = source.kind === 'closeView';
        const stale = close ? 'VIEW_CLOSE_SOURCE_STALE' : 'TOOL_SOURCE_STALE';
        if (!latest) fail('SNAPSHOT_UNREADY');
        if (latest.instanceId !== state.instanceId || latest.appId !== state.appId) fail('APP_INSTANCE_MISMATCH');
        if (latest.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) fail('SNAPSHOT_INVALID');
        if (value.source.id !== source.snapshotId || latest.admissionSinceRevision !== source.admissionSinceRevision)
            fail(stale, '$.view_id', 'The original admission period ended. Observe the current Views.');
        const receiver = source.receiver;
        const live = latest.views.find(v => v.id === receiver.viewId && v.viewInstanceId === receiver.viewInstanceId);
        if (!live) fail('VIEW_INSTANCE_REVOKED', '$.view_id', 'The receiving View closed or was replaced. Observe the current Views.');
        if (close) {
            if (!value.selected?.close.has(receiver.viewInstanceId) || value.revokedCloseViews.has(receiver.viewInstanceId))
                fail('VIEW_CLOSE_NOT_GRANTED');
            if (live.closeActivationId !== source.receiver.closeActivationId || live.type !== source.viewType) fail(stale);
        } else {
            if (!eligible(value, receiver)) fail('TOOL_UNAVAILABLE', '$.view_id', 'The selected View changed visibility.');
            const liveTool = latest.tools[source.tool.id];
            if (!liveTool || !sameToolDefinition(source.tool, liveTool) ||
                viewToolReceiver(live, source.tool.id)?.activationId !== source.receiver.activationId) fail(stale, '$.view_id');
        }
    }
    function settle(token: ReservationHandle, value: Reservation, transferred = false): void {
        state.reservations.delete(token);
        if (!transferred) value.hold.release();
    }
    function stats(error?: unknown): ObservationRegistryStats {
        return Object.freeze({ closed: state.closing, observations: state.observations.size, reservations: state.reservations.size,
            cancelledReservations: [...state.reservations.values()].filter(reservation => reservation.cancelled).length,
            observationSlots: state.observations.size + state.reservations.size,
            ...(error === undefined ? {} : { issue: issue(error) }) });
    }
    return Object.freeze({
        isCurrent, releaseAll, stats, visibleRefs, prepareAdoption, detach, revokeWindows,
        stillEligible(observationId: string, view: ViewIdentity): boolean {
            const value = state.observations.get(observationId);
            return !state.closing && state.adoptedObservationId === observationId && !!value && eligible(value, view);
        },
        isRefView(observationId: string, view: ViewIdentity): boolean {
            try { return eligible(adopted(observationId), view); } catch { return false; }
        },
        begin(sample?: Extract<ObservationSample, { status: 'sampled' }>,
            capture?: (snapshot: AppSnapshot, sourceEpoch: number) => ExecutionResolver | RetainedExecution) {
            let hold = sample?.hold;
            let retention: RetainedExecution | undefined = sample;
            try {
                refresh(); requireActive();
                if (state.reservations.size || state.observations.size > (state.adoptedObservationId ? 1 : 0))
                    fail('OBSERVATION_CAPACITY');
                const latest = ready();
                if (!hold) {
                    const acquired = store.acquire(latest.id);
                    if (acquired.status === 'rejected') fail(acquired.issue.code);
                    hold = acquired.hold;
                    if (hold.snapshot.id !== latest.id) fail('SNAPSHOT_UNAVAILABLE');
                }
                // The read adapter can copy a snapshot. The hold supplies the actual publication.
                const source = hold.snapshot;
                if (source.appId !== state.appId || source.instanceId !== state.instanceId) fail('APP_INSTANCE_MISMATCH');
                if (source.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) fail('SNAPSHOT_INVALID');
                const published = currentPublishedSnapshot(source);
                if (published?.admissionSinceRevision !== source.admissionSinceRevision || (!sample && published !== source))
                    fail('OBSERVATION_WINDOW_CHANGED');
                const epoch = currentPublishedEpoch(source);
                if (epoch === undefined) fail('OBSERVATION_WINDOW_CHANGED');
                checkViewCount(source, limits);
                const captured = retention ?? capture?.(source, epoch);
                if (captured && 'execution' in captured) retention = captured;
                const execution = retention?.execution ?? (captured && 'resolve' in captured ? captured : undefined);
                requireActive();
                if (state.closing) fail('RESERVATION_UNAVAILABLE');
                if (!sample && currentPublishedEpoch(source) !== epoch) fail('OBSERVATION_WINDOW_CHANGED');
                const acquiredHold = hold, retainedExecution = retention;
                const owned = retainedExecution
                    ? Object.freeze({ snapshot: source, release: () => releaseHold(acquiredHold, retainedExecution) })
                    : acquiredHold;
                const token = Object.freeze({ reservation: true as const });
                const value: Reservation = { source, hold: owned, ...(retainedExecution ? { retention: retainedExecution } : {}),
                    ...(execution ? { execution } : {}),
                    revokedViews: new Set<string>(), revokedCloseViews: new Set<string>(), observationId: nextObservationId(), cancelled: false };
                state.reservations.set(token, value);
                hold = undefined;
                retention = undefined;
                return Object.freeze({ status: 'reserved' as const, reservation: token, source });
            } catch (error) { return rejected(error); }
            finally { releaseObservationHolds([hold || retention ? () => releaseHold(hold, retention) : undefined]); }
        },
        complete(token: ReservationHandle, input: unknown, canExposeTools?: () => boolean) {
            const value = state.reservations.get(token);
            let transferred = false;
            try {
                refresh();
                if (!value || state.closing || value.cancelled) fail('RESERVATION_UNAVAILABLE');
                requireSource(value.source);
                const grant = bounded<ObservationGrant>(input, limits.metadata, 'OBSERVATION_PROJECTION_INVALID', '$.metadata').value;
                const { appId, instanceId, id: snapshotId, revision } = value.source;
                const source = { appId, instanceId, snapshotId, revision };
                const projected = projectObservation(value.source, source, value.observationId, grant, limits, canExposeTools);
                if (state.closing || value.cancelled) fail('RESERVATION_UNAVAILABLE');
                const latest = currentPublishedSnapshot(value.source);
                if (!latest || latest.admissionSinceRevision !== value.source.admissionSinceRevision) fail('OBSERVATION_WINDOW_CHANGED');
                state.observations.set(value.observationId, { ...projected, source: value.source, hold: value.hold,
                    ...(value.retention ? { retention: value.retention } : {}),
                    ...(value.execution ? { execution: value.execution } : {}),
                    revokedViews: value.revokedViews, revokedCloseViews: value.revokedCloseViews });
                transferred = true;
                return Object.freeze({ status: 'observed' as const, observation: projected.observation });
            } catch (error) { return rejected(error); }
            finally { if (value) settle(token, value, transferred); }
        },
        abandon(token: ReservationHandle): void {
            try { refresh(); } catch { /* Explicit settlement remains possible with a failed clock. */ }
            const value = state.reservations.get(token);
            if (value) settle(token, value);
        },
        readAdopted(observationId: string) {
            try {
                const value = adopted(observationId);
                const latest = ready();
                if (latest.admissionSinceRevision !== value.source.admissionSinceRevision) fail('OBSERVATION_WINDOW_CHANGED');
                return { status: 'found' as const, value, latest };
            } catch (error) { return rejected(error); }
        },
        captureTool({ observationId, toolId, viewId }: { observationId: string; toolId: string; viewId?: unknown }) {
            try { return captureTool(observationId, toolId, viewId); } catch (error) { return rejected(error); }
        },
        captureClose(observationId: string, target: ViewIdentity) {
            try { return captureClose(observationId, target); } catch (error) { return rejected(error); }
        },
        resolveTool({ observationId, toolId, viewId }: { observationId: string; toolId: string; viewId?: unknown }) {
            try {
                const selected = captureTool(observationId, toolId, viewId);
                verifyOperation(observationId, selected.source, ready());
                return selected;
            } catch (error) { return rejected(error); }
        },
        resolveClose(observationId: string, target: ViewIdentity) {
            try {
                const selected = captureClose(observationId, target);
                verifyOperation(observationId, selected.source, ready());
                return selected;
            } catch (error) { return rejected(error); }
        },
        verifyOperation(observationId: string, source: InvocationSource, latest: AppSnapshot | undefined): ObservationIssue | undefined {
            try { verifyOperation(observationId, source, latest); } catch (error) { return issue(error); }
        },
        adoptObservation(observationId: string, windows?: unknown, ...tools: [] | [unknown]) {
            const reuse = state.adoptedObservationId === observationId;
            const prepared = prepareAdoption(observationId, windows, ...tools);
            if (prepared.status === 'rejected') return prepared;
            const failure = installObservationAdoptions([prepared.plan], () => true);
            if (failure) return Object.freeze({ status: 'rejected' as const, issue: failure });
            const cleanupIssues = reuse ? noObservationCleanupIssues
                : releaseObservationHolds([...state.observations.keys()].filter(key => key !== observationId).map(detach));
            return Object.freeze({ status: 'adopted' as const, ...(cleanupIssues.length ? { cleanupIssues } : {}) });
        },
        releaseObservation(observationId: string): void {
            try { refresh(); } catch { /* Explicit release does not require advancing time. */ }
            detach(observationId)?.();
        },
    });
}
