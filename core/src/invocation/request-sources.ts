import { plainConfigObject } from '../snapshot/projection-limits.js';
import { LOCAL_JSON_LIMITS } from '../snapshot/snapshot-support.js';
import { isAppId, isInstanceName, type ViewToolReceiver } from '../snapshot/types.js';
import type { RefArgumentSource } from '../tool/snapshot-value-arguments.js';
import type {
    AdoptTurnResult, AppObservation, AppObserveResult, CancellationSignal, ExecutionResolver, InspectRefMode, InspectRefResult, InstanceInteraction,
    Invocation, InvocationSource, InvokeResult, Issue, ObserveResult, Turn, TurnSelection, InvocationOptions,
} from './app-interaction-types.js';
import { selectSnapshot, SnapshotRequestError } from './snapshot-selection.js';
import { collectCleanup, noCleanupIssues, type SampleResult, type SnapshotOwner } from './snapshot-sampling.js';
import { inspectTurnRef, readTurnRefs, type RefReadGate } from './read-refs.js';

export interface SelectedApp extends RefArgumentSource {
    readonly receivers: ReadonlyMap<string, ReadonlyMap<string, ViewToolReceiver>>;
    readonly closeViewIds: ReadonlySet<string>;
    isExecutable(): boolean;
    isRetained(): boolean;
    execution(): ExecutionResolver | undefined;
    retainExecution(): (() => void) | { issue: Issue } | undefined;
}

export interface BoundTurn {
    readonly id: string;
    readonly apps: ReadonlyMap<string, SelectedApp>;
    isCurrent(): boolean;
}

interface RequestSourceAuthority {
    readonly appId: AppObservation['appId'];
    readonly instanceId: string;
    observe(signal: CancellationSignal): Promise<SampleResult>;
    isLive(): boolean;
    invoke(request: unknown, options: InvocationOptions | undefined, turn: BoundTurn, app: SelectedApp): Promise<InvokeResult>;
    retireTurn(turnId: string): void;
}

const authorities = new WeakMap<InstanceInteraction, RequestSourceAuthority>();

export function registerRequestSource(interaction: InstanceInteraction, authority: RequestSourceAuthority): void {
    authorities.set(interaction, authority);
}

type GuardedRefReader = (address: string, mode: InspectRefMode, gate: RefReadGate) => InspectRefResult;
const refReaders = new WeakMap<Turn<never>, GuardedRefReader>();
export function inspectRefAtEntry(turn: Turn<never>, address: string, mode: InspectRefMode, gate: RefReadGate): InspectRefResult {
    return refReaders.get(turn)?.(address, mode, gate) ?? reject(inactive);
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

export function captureOperation(app: SelectedApp, request: Extract<Invocation, { kind: 'closeView' }> | Omit<Extract<Invocation, { kind: 'tool' }>, 'refSlots'>) {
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

    const receivers = app.receivers.get(request.toolId);
    const tool = tools[request.toolId];
    if (!receivers || !tool) return rejectOperation('TOOL_UNAVAILABLE', 'The adopted turn did not select this Tool.');
    const { viewId } = request;
    if (!isInstanceName(viewId))
        return rejectOperation('TOOL_INVALID_ARGS', 'Supply the receiving View ID.', '$.viewId');
    const receiver = receivers.get(viewId);
    if (!receiver) return rejectOperation('TOOL_UNAVAILABLE', 'The selected View cannot receive this Tool in the adopted turn.', '$.viewId');
    const source: InvocationSource = Object.freeze({ ...origin, kind: 'tool', tool, receiver });
    return Object.freeze({ status: 'found' as const, source });
}

interface SampleOrigin {
    authority(): RequestSourceAuthority | undefined;
    isLive(): boolean;
    clear(): void;
}
interface TurnApp extends SelectedApp {
    readonly owner: SnapshotOwner;
    readonly origin: SampleOrigin;
}
interface InstalledTurn extends BoundTurn {
    readonly apps: Map<string, TurnApp>;
}

const selectionFields = ['appId', 'instanceId', 'views', 'refs', 'closeViewIds'] as const;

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

    function resolveOrigin(app: App): Readonly<{ interaction: InstanceInteraction; authority: RequestSourceAuthority }> | undefined {
        const interaction = resolve ? resolve(app) : app as InstanceInteraction;
        const authority = interaction && authorities.get(interaction);
        return interaction && authority ? { interaction, authority } : undefined;
    }

    function createOrigin(
        retainedApp: App | undefined,
        retainedInteraction: InstanceInteraction | undefined,
        retainedAuthority: RequestSourceAuthority | undefined,
    ): SampleOrigin {
        return {
            authority: () => retainedAuthority,
            isLive() {
                const currentApp = retainedApp;
                const currentInteraction = retainedInteraction;
                const currentAuthority = retainedAuthority;
                if (!currentApp || !currentInteraction || !currentAuthority) return false;
                const resolved = resolve ? resolve(currentApp) : currentApp as InstanceInteraction;
                return retainedAuthority === currentAuthority && resolved === currentInteraction &&
                    authorities.get(resolved) === currentAuthority && currentAuthority.isLive() &&
                    retainedAuthority === currentAuthority;
            },
            clear() {
                retainedApp = undefined;
                retainedInteraction = undefined;
                retainedAuthority = undefined;
            },
        };
    }

    function detachActive(binding: InstalledTurn | undefined): (() => readonly Issue[]) | undefined {
        if (!binding) return;
        const obsolete = [...binding.apps.values()].map(app => {
            const authority = app.origin.authority();
            app.origin.clear();
            return { authority, release: app.owner.detach() };
        });
        binding.apps.clear();
        return () => {
            const issues = obsolete.flatMap(({ authority, release }) => [
                ...collectCleanup([() => authority?.retireTurn(binding.id)]),
                ...(release?.() ?? noCleanupIssues),
            ]);
            obsolete.length = 0;
            return issues.length ? Object.freeze(issues) : noCleanupIssues;
        };
    }

    function beginTurn(): Turn<App> {
        if (closed) throw Object.assign(new Error(inactive.message), { code: inactive.code });
        if (preparing) throw Object.assign(new Error('Release the current Preparing Turn first.'), { code: 'TURN_PREPARING_EXISTS' });
        if (current) throw Object.assign(new Error('Release the current Active Turn first.'), { code: 'TURN_ACTIVE_EXISTS' });
        const apps = new Map<string, TurnApp>();
        const binding: InstalledTurn = { id: globalThis.crypto.randomUUID(), apps, isCurrent: () => current === binding };
        const samples = new Map<string, { owner: SnapshotOwner; observation: AppObservation; origin: SampleOrigin }>();
        const turnOrigins = new Set<SampleOrigin>();
        const pending = new Set<AbortController>();
        let started = false;
        let capturing = false;
        let partial: AppObserveResult[] | undefined;
        let observations: readonly AppObserveResult[] | undefined;

        function detachSamples() {
            const obsolete = [...samples.values()].map(({ owner, origin }) => {
                origin.clear();
                turnOrigins.delete(origin);
                return owner.detach();
            });
            samples.clear();
            return obsolete;
        }

        function releaseOrigins() {
            for (const origin of turnOrigins) origin.clear();
            turnOrigins.clear();
        }

        async function runObserve(tasks: readonly Readonly<{ appId: AppObservation['appId']; instanceId: string; origin: SampleOrigin }>[]): Promise<ObserveResult> {
            const lateCleanup: Issue[] = [];
            let lateFailure: Issue | undefined;
            await Promise.all(tasks.map(async ({ appId, instanceId, origin }, index) => {
                const controller = new AbortController();
                pending.add(controller);
                let result: SampleResult | undefined;
                let failure = unavailable;
                try {
                    let authority = origin.authority();
                    if (authority && preparing === turn && origin.isLive() && preparing === turn) {
                        const sampling = authority.observe(controller.signal);
                        authority = undefined;
                        result = await sampling;
                        if (result.status === 'observed' && preparing === turn && origin.isLive() && result.owner.isAvailable() && preparing === turn) {
                            const { observation, owner } = result;
                            samples.set(appId, { owner, observation, origin });
                            partial![index] = Object.freeze({ status: 'observed', observation });
                            return;
                        }
                    }
                } catch { failure = sampleFailed; }
                finally { pending.delete(controller); }
                origin.clear();
                turnOrigins.delete(origin);
                const cleanup = result?.status === 'observed' ? result.owner.release() : result?.cleanupIssues ?? noCleanupIssues;
                if (result?.status === 'rejected') failure = result.issue;
                if (preparing === turn) partial![index] = Object.freeze({ ...reject(failure, cleanup), appId, instanceId });
                else {
                    lateCleanup.push(...cleanup);
                    if (result?.status === 'rejected' && failure.code !== inactive.code) lateFailure ??= failure;
                }
            }));
            if (preparing !== turn) return reject(lateFailure ?? inactive, lateCleanup);
            observations = Object.freeze(partial!);
            partial = undefined;
            return Object.freeze({ status: 'observed', apps: observations });
        }

        function observe(input: readonly App[]): Promise<ObserveResult> {
            if (preparing !== turn) return Promise.resolve(reject(inactive));
            if (started || capturing) return Promise.resolve(reject(observing));
            const seen = new Set<AppObservation['appId']>();
            const tasks: { appId: AppObservation['appId']; instanceId: string; origin: SampleOrigin }[] = [];
            capturing = true;
            try {
                const entries = captureEntries(input);
                if (!entries) return Promise.resolve(reject(invalidObserve));
                for (const entry of entries) {
                    if (!entry || typeof entry !== 'object') return Promise.resolve(reject(invalidObserve));
                    const app = entry as App;
                    const resolved = resolveOrigin(app);
                    if (!resolved || seen.has(resolved.authority.appId)) return Promise.resolve(reject(invalidObserve));
                    seen.add(resolved.authority.appId);
                    tasks.push({
                        appId: resolved.authority.appId,
                        instanceId: resolved.authority.instanceId,
                        origin: createOrigin(app, resolved.interaction, resolved.authority),
                    });
                }
            } catch {
                for (const task of tasks) task.origin.clear();
                return Promise.resolve(reject(invalidObserve));
            }
            finally { capturing = false; }

            if (preparing !== turn) {
                for (const task of tasks) task.origin.clear();
                return Promise.resolve(reject(inactive));
            }
            started = true;
            for (const task of tasks) turnOrigins.add(task.origin);
            partial = new Array<AppObserveResult>(tasks.length);
            return runObserve(tasks);
        }

        function adopt(input: TurnSelection): AdoptTurnResult {
            if (preparing !== turn) return reject(inactive);
            if (!observations) return reject(incomplete);
            const selected = new Map<string, TurnApp>();
            try {
                const choice = plainConfigObject(input, ['apps', 'turn'], '$');
                if (!Object.hasOwn(choice, 'turn') || choice.turn !== turn) return reject(invalidTurn);
                const entries = captureEntries(choice.apps, samples.size);
                if (!entries) return reject(invalidTurn);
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
                        isRetained: owner.isRetained, execution: owner.execution, retainExecution: owner.retainExecution });
                }
                for (const app of selected.values()) if (!app.isExecutable()) return reject(preparing === turn ? unavailable : inactive);
            } catch (error) { return reject(error instanceof SnapshotRequestError ? error.issue : invalidTurn); }

            if (preparing !== turn) return reject(inactive);
            for (const app of selected.values()) if (!app.owner.isAvailable()) return reject(unavailable);
            if (preparing !== turn) return reject(inactive);
            for (const [appId, app] of selected) {
                apps.set(appId, app);
                samples.delete(appId);
                turnOrigins.delete(app.origin);
            }
            preparing = undefined;
            current = binding;
            observations = undefined;
            const obsolete = detachSamples();
            releaseOrigins();
            const cleanup = obsolete.flatMap(release => release?.() ?? []);
            return Object.freeze({ status: 'adopted', cleanupIssues: cleanup.length ? Object.freeze(cleanup) : noCleanupIssues });
        }

        const turn: Turn<App> = Object.freeze({
            id: binding.id,
            get isCurrent() { return binding.isCurrent(); },
            observe, adopt,
            readObservations() {
                return this === turn ? observations : undefined;
            },
            invoke(request: Invocation, options?: InvocationOptions): Promise<InvokeResult> {
                if (!binding.isCurrent()) return Promise.resolve(refuse(inactive));
                try {
                    const appId = request && Object.getOwnPropertyDescriptor(request, 'appId');
                    if (!appId?.enumerable || !('value' in appId) || !isAppId(appId.value))
                        return Promise.resolve(refuse(invalidInvocation));
                    const app = apps.get(appId.value);
                    const authority = app?.origin.authority();
                    if (!app || !authority) return Promise.resolve(refuse(binding.isCurrent() ? unknownTarget : inactive));
                    if (!binding.isCurrent()) return Promise.resolve(refuse(inactive));
                    return authority.invoke(request, options, binding, app);
                } catch { return Promise.resolve(refuse(invalidInvocation)); }
            },
            readRefs(addresses?: readonly string[]) {
                if (!binding.isCurrent()) return reject(inactive);
                const result = readTurnRefs(apps, addresses);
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
                observations = undefined;
                partial = undefined;
                const obsolete = detachSamples();
                releaseOrigins();
                const controllers = [...pending];
                pending.clear();
                for (const controller of controllers) controller.abort();
                const cleanup = obsolete.flatMap(release => release?.() ?? []);
                return cleanup.length ? Object.freeze(cleanup) : noCleanupIssues;
            },
        });
        refReaders.set(turn, (address, mode, gate) => binding.isCurrent()
            ? inspectTurnRef(apps, address, mode, (receiver, context) => {
                const issue = gate(receiver, context);
                return binding.isCurrent() ? issue : inactive;
            }) : reject(inactive));
        preparing = turn;
        return turn;
    }

    return Object.freeze({
        beginTurn,
        close() {
            closed = true;
            const active = current;
            current = undefined;
            return preparing?.release() ?? detachActive(active)?.() ?? noCleanupIssues;
        },
    });
}
