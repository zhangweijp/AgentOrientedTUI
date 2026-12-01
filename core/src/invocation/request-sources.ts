import { plainConfigObject } from '../snapshot/projection-limits.js';
import { LOCAL_JSON_LIMITS } from '../snapshot/snapshot-support.js';
import { isAppId, isInstanceName } from '../snapshot/types.js';
import { viewToolReceiver } from '../tool/source-binding.js';
import type { RefArgumentSource } from '../tool/snapshot-value-arguments.js';
import type {
    AdoptTurnResult, AppObservation, AppObserveResult, CancellationSignal, ExecutionResolver, InspectRefMode, InstanceInteraction,
    Invocation, InvocationSource, InvokeResult, Issue, ObserveResult, Turn, TurnSelection, WaitOptions,
} from './app-interaction-types.js';
import { selectSnapshot, SnapshotRequestError } from './snapshot-selection.js';
import { collectCleanup, noCleanupIssues, type SampleResult, type SnapshotOwner } from './snapshot-sampling.js';
import { inspectTurnRef, readTurnPublicRefs } from './public-refs.js';

export interface SelectedApp extends RefArgumentSource {
    readonly viewIds: ReadonlySet<string>;
    readonly toolIds: ReadonlySet<string>;
    readonly closeViewIds: ReadonlySet<string>;
    isExecutable(): boolean;
    execution(): ExecutionResolver | undefined;
    retainExecution(): (() => void) | { issue: Issue } | undefined;
}

export interface BoundTurn {
    readonly identity: symbol;
    readonly apps: ReadonlyMap<string, SelectedApp>;
    isCurrent(): boolean;
}

export interface RequestSourceAuthority {
    readonly appId: AppObservation['appId'];
    readonly instanceId: string;
    observe(signal: CancellationSignal): Promise<SampleResult>;
    isLive(): boolean;
    invoke(request: unknown, options: WaitOptions | undefined, turn: BoundTurn, app: SelectedApp): Promise<InvokeResult>;
    retireTurn(identity: symbol): void;
}

const authorities = new WeakMap<InstanceInteraction, RequestSourceAuthority>();

export function registerRequestSource(interaction: InstanceInteraction, authority: RequestSourceAuthority): void {
    authorities.set(interaction, authority);
}

const inactive: Issue = Object.freeze({ code: 'TURN_NOT_ACTIVE', message: 'Use the current adopted Desktop turn.' });
const invalidTurn: Issue = Object.freeze({ code: 'TURN_SELECTION_INVALID', message: 'Choose from this Turn’s original observations.' });
const invalidObserve: Issue = Object.freeze({ code: 'TURN_OBSERVE_INVALID', message: 'Supply original App handles from this Desktop, once per App.' });
const observing: Issue = Object.freeze({ code: 'TURN_ALREADY_OBSERVED', message: 'A Turn can observe Apps once.' });
const incomplete: Issue = Object.freeze({ code: 'TURN_OBSERVE_INCOMPLETE', message: 'Wait for this Turn’s observation to settle before adopting.' });
const unavailable: Issue = Object.freeze({ code: 'SNAPSHOT_UNAVAILABLE', message: 'The original App sample is unavailable.' });
const invalidInvocation: Issue = Object.freeze({ code: 'INVOCATION_INVALID', message: 'Supply the target App ID in the invocation.' });
const unknownTarget: Issue = Object.freeze({ code: 'TOOL_UNAVAILABLE', message: 'The App is absent from the adopted turn.' });
const sampleFailed: Issue = Object.freeze({ code: 'SNAPSHOT_SAMPLE_FAILED', message: 'The App sample could not be captured.' });
const reject = (issue: Issue, cleanupIssues: readonly Issue[] = noCleanupIssues) =>
    Object.freeze({ status: 'rejected' as const, issue, ...(cleanupIssues.length ? { cleanupIssues: Object.freeze(cleanupIssues) } : {}) });
const refuse = (issue: Issue): InvokeResult => Object.freeze({ status: 'rejected', admitted: false, issue });

function rejectOperation(code: string, message: string, path?: string) {
    return reject(Object.freeze({ code, message, ...(path === undefined ? {} : { path }) }));
}

export function captureOperation(app: SelectedApp, request: Invocation) {
    const { appId, instanceId, views, tools } = app.snapshot;
    if (request.appId !== appId) return rejectOperation('APP_INSTANCE_MISMATCH', 'The request belongs to a different App.');
    const origin = { appId, instanceId, snapshotId: app.snapshotId };
    if (request.kind === 'closeView') {
        const view = app.closeViewIds.has(request.viewId) && views.find(view => view.id === request.viewId);
        if (!view || !view.canClose) return rejectOperation('VIEW_CLOSE_NOT_GRANTED', 'The adopted turn did not select this close action.', '$.viewId');
        const source: InvocationSource = Object.freeze({ ...origin, kind: 'closeView', viewType: view.type,
            receiver: Object.freeze({ viewId: view.id, viewInstanceId: view.viewInstanceId }) });
        return Object.freeze({ status: 'found' as const, source });
    }

    const tool = app.toolIds.has(request.toolId) && tools[request.toolId];
    if (!tool) return rejectOperation('TOOL_UNAVAILABLE', 'The adopted turn did not select this Tool.');
    const single = tool.multiplicity === 'single';
    if (single ? request.viewId !== undefined : !isInstanceName(request.viewId))
        return rejectOperation('TOOL_INVALID_ARGS',
            single ? 'Omit the receiving View ID for a single-instance ViewType.' : 'Supply the receiving View ID.',
            '$.viewId');
    const view = views.find(candidate => candidate.type === tool.viewType && (single || candidate.id === request.viewId));
    const receiver = view && app.viewIds.has(view.id) ? viewToolReceiver(view, tool.id) : undefined;
    if (!receiver) return rejectOperation('TOOL_UNAVAILABLE', 'The selected View cannot receive this Tool in the adopted turn.', '$.viewId');
    const source: InvocationSource = Object.freeze({ ...origin, kind: 'tool', tool, receiver });
    return Object.freeze({ status: 'found' as const, source });
}

interface SampleOrigin {
    readonly authority: WeakRef<RequestSourceAuthority>;
    readonly isLive: () => boolean;
}
interface TurnApp extends SelectedApp {
    readonly owner: SnapshotOwner;
    readonly origin: SampleOrigin;
}
interface InstalledTurn extends BoundTurn {
    readonly apps: Map<string, TurnApp>;
}

const selectionFields = ['appId', 'instanceId', 'viewIds', 'toolIds', 'refs', 'closeViewIds'] as const;
const settledObservations = new WeakMap<Turn<never>, readonly AppObserveResult[]>();

export function getTurnObservations(turn: Turn<never>): readonly AppObserveResult[] | undefined {
    return settledObservations.get(turn);
}

function captureEntries(input: unknown, maxLength = LOCAL_JSON_LIMITS.maxNodes - 1): unknown[] | undefined {
    if (!Array.isArray(input)) return;
    const length: unknown = Object.getOwnPropertyDescriptor(input, 'length')?.value;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > maxLength ||
        Reflect.ownKeys(input).length !== length + 1) return;
    const entries: unknown[] = [];
    for (let index = 0; index < length; index++) {
        const element = Object.getOwnPropertyDescriptor(input, String(index));
        if (!element?.enumerable || !('value' in element)) return;
        entries.push(element.value);
    }
    return entries;
}

interface TurnCoordinator<App> {
    beginTurn(): Turn<App>;
    close(): readonly Issue[];
}

/** One owner for the complete set of Apps selected into a model request. */
export function createTurnCoordinator(): TurnCoordinator<InstanceInteraction>;
export function createTurnCoordinator<App extends object>(resolve: (app: App) => InstanceInteraction | undefined): TurnCoordinator<App>;
export function createTurnCoordinator<App extends object>(resolve?: (app: App) => InstanceInteraction | undefined): TurnCoordinator<App> {
    let preparing: Turn<App> | undefined;
    let current: InstalledTurn | undefined;
    let closed = false;

    function authorityFor(app: App): RequestSourceAuthority | undefined {
        const interaction = resolve ? resolve(app) : app as InstanceInteraction;
        return interaction && authorities.get(interaction);
    }

    function detachActive(binding: InstalledTurn | undefined): (() => readonly Issue[]) | undefined {
        if (!binding) return;
        const obsolete = [...binding.apps.values()].map(app => ({ authority: app.origin.authority, release: app.owner.detach() }));
        binding.apps.clear();
        return () => {
            const issues = obsolete.flatMap(({ authority, release }) => [
                ...collectCleanup([() => authority.deref()?.retireTurn(binding.identity)]),
                ...(release?.() ?? noCleanupIssues),
            ]);
            return issues.length ? Object.freeze(issues) : noCleanupIssues;
        };
    }

    function beginTurn(): Turn<App> {
        if (closed) throw Object.assign(new Error(inactive.message), { code: inactive.code });
        if (preparing) throw Object.assign(new Error('Release or adopt the original Preparing Turn first.'), { code: 'TURN_PREPARING_EXISTS' });
        const apps = new Map<string, TurnApp>();
        const binding: InstalledTurn = { identity: Symbol(), apps, isCurrent: () => current === binding };
        const samples = new Map<string, { owner: SnapshotOwner; observation: AppObservation; origin: SampleOrigin }>();
        const pending = new Set<AbortController>();
        let started = false;
        let capturing = false;
        let partial: AppObserveResult[] | undefined;

        function detachSamples() {
            const obsolete = [...samples.values()].map(({ owner }) => owner.detach());
            samples.clear();
            return obsolete;
        }

        async function observe(input: readonly App[]): Promise<ObserveResult> {
            if (preparing !== turn) return reject(inactive);
            if (started || capturing) return reject(observing);
            const origins = new Map<AppObservation['appId'], SampleOrigin & { instanceId: string }>();
            capturing = true;
            try {
                const entries = captureEntries(input);
                if (!entries) return reject(invalidObserve);
                for (const entry of entries) {
                    if (!entry || typeof entry !== 'object') return reject(invalidObserve);
                    const app = entry as App;
                    const authority = authorityFor(app);
                    if (!authority || origins.has(authority.appId)) return reject(invalidObserve);
                    const handle = new WeakRef(app);
                    const original = new WeakRef(authority);
                    origins.set(authority.appId, { authority: original, instanceId: authority.instanceId, isLive() {
                        const source = handle.deref(), registered = original.deref();
                        return source !== undefined && registered !== undefined && authorityFor(source) === registered && registered.isLive();
                    } });
                }
            } catch { return reject(invalidObserve); }
            finally { capturing = false; }

            if (preparing !== turn) return reject(inactive);
            started = true;
            partial = new Array<AppObserveResult>(origins.size);
            const lateCleanup: Issue[] = [];
            let lateFailure: Issue | undefined;
            await Promise.all([...origins].map(async ([appId, origin], index) => {
                const { instanceId } = origin;
                const controller = new AbortController();
                pending.add(controller);
                let result: SampleResult | undefined;
                let failure = unavailable;
                try {
                    const authority = origin.authority.deref();
                    if (authority && preparing === turn && origin.isLive() && preparing === turn) {
                        result = await authority.observe(controller.signal);
                        if (result.status === 'observed' && preparing === turn && origin.isLive() && result.owner.isAvailable() && preparing === turn) {
                            const { observation, owner } = result;
                            samples.set(appId, { owner, observation, origin });
                            partial![index] = Object.freeze({ status: 'observed', observation });
                            return;
                        }
                    }
                } catch { failure = sampleFailed; }
                finally { pending.delete(controller); }
                const cleanup = result?.status === 'observed' ? result.owner.release() : result?.cleanupIssues ?? noCleanupIssues;
                if (result?.status === 'rejected') failure = result.issue;
                if (preparing === turn) partial![index] = Object.freeze({ ...reject(failure, cleanup), appId, instanceId });
                else {
                    lateCleanup.push(...cleanup);
                    if (result?.status === 'rejected' && failure.code !== inactive.code) lateFailure ??= failure;
                }
            }));
            if (preparing !== turn) return reject(lateFailure ?? inactive, lateCleanup);
            const observations = Object.freeze(partial!);
            partial = undefined;
            settledObservations.set(turn, observations);
            return Object.freeze({ status: 'observed', apps: observations });
        }

        function adopt(input: TurnSelection): AdoptTurnResult {
            if (preparing !== turn) return reject(inactive);
            if (!settledObservations.has(turn)) return reject(incomplete);
            const previous = current;
            const selected = new Map<string, TurnApp>();
            try {
                const choice = plainConfigObject(input, ['apps', 'turn'], '$');
                const entries = captureEntries(choice.apps, samples.size);
                if (!entries || (Object.hasOwn(choice, 'turn') && choice.turn !== turn)) return reject(invalidTurn);
                for (const [index, entry] of entries.entries()) {
                    const { appId, instanceId, ...selection } = plainConfigObject(entry, selectionFields, '$.apps[' + index + ']');
                    if (!isAppId(appId) || selected.has(appId)) return reject(invalidTurn);
                    const sample = samples.get(appId);
                    if (!sample || sample.observation.instanceId !== instanceId) return reject(invalidTurn);
                    const { owner, observation, origin } = sample;
                    const source = owner.source();
                    if (!source) return reject(unavailable);
                    selected.set(appId, { ...selectSnapshot(observation, selection), owner, origin, snapshotId: owner.id, snapshot: source,
                        isExecutable: () => owner.isAvailable() && origin.isLive() && owner.isAvailable(),
                        execution: owner.execution, retainExecution: owner.retainExecution });
                }
                for (const app of selected.values()) if (!app.isExecutable()) return reject(unavailable);
            } catch (error) { return reject(error instanceof SnapshotRequestError ? error.issue : invalidTurn); }

            if (preparing !== turn || current !== previous) return reject(inactive);
            for (const app of selected.values()) if (!app.owner.isAvailable()) return reject(unavailable);
            if (preparing !== turn || current !== previous) return reject(inactive);
            for (const [appId, app] of selected) {
                apps.set(appId, app);
                samples.delete(appId);
            }
            preparing = undefined;
            current = binding;
            settledObservations.delete(turn);
            const obsolete = detachSamples();
            const cleanup = [...(detachActive(previous)?.() ?? []), ...obsolete.flatMap(release => release?.() ?? [])];
            return Object.freeze({ status: 'adopted', cleanupIssues: cleanup.length ? Object.freeze(cleanup) : noCleanupIssues });
        }

        const turn: Turn<App> = Object.freeze({
            get isCurrent() { return binding.isCurrent(); },
            observe, adopt,
            invoke(request: Invocation, options?: WaitOptions): Promise<InvokeResult> {
                if (!binding.isCurrent()) return Promise.resolve(refuse(inactive));
                try {
                    const appId = request && Object.getOwnPropertyDescriptor(request, 'appId');
                    if (!appId?.enumerable || !('value' in appId) || !isAppId(appId.value))
                        return Promise.resolve(refuse(invalidInvocation));
                    const app = apps.get(appId.value);
                    const authority = app?.origin.authority.deref();
                    if (!app || !authority) return Promise.resolve(refuse(binding.isCurrent() ? unknownTarget : inactive));
                    if (!binding.isCurrent()) return Promise.resolve(refuse(inactive));
                    return authority.invoke(request, options, binding, app);
                } catch { return Promise.resolve(refuse(invalidInvocation)); }
            },
            readPublicRefs(addresses?: readonly string[]) {
                if (!binding.isCurrent()) return reject(inactive);
                const result = readTurnPublicRefs(apps, addresses);
                return binding.isCurrent() ? result : reject(inactive);
            },
            inspectRef(address: string, mode: InspectRefMode) {
                return binding.isCurrent() ? inspectTurnRef(apps, address, mode) : reject(inactive);
            },
            release() {
                if (current === binding) {
                    current = undefined;
                    return detachActive(binding)?.() ?? noCleanupIssues;
                }
                if (preparing !== turn) return noCleanupIssues;
                preparing = undefined;
                settledObservations.delete(turn);
                partial = undefined;
                const obsolete = detachSamples();
                for (const controller of pending) controller.abort();
                const cleanup = obsolete.flatMap(release => release?.() ?? []);
                return cleanup.length ? Object.freeze(cleanup) : noCleanupIssues;
            },
        });
        preparing = turn;
        return turn;
    }

    return Object.freeze({
        beginTurn,
        close() {
            closed = true;
            const releaseActive = detachActive(current);
            current = undefined;
            const cleanup = [...(preparing?.release() ?? []), ...(releaseActive?.() ?? [])];
            return cleanup.length ? Object.freeze(cleanup) : noCleanupIssues;
        },
    });
}
