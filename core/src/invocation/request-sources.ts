import { plainConfigObject } from '../snapshot/projection-limits.js';
import { isAppId, isInstanceName } from '../snapshot/types.js';
import { viewToolReceiver } from '../tool/source-binding.js';
import type { RefArgumentSource } from '../tool/snapshot-value-arguments.js';
import type {
    AdoptTurnResult, AppSnapshot, ExecutionResolver, InspectRefMode, InstanceInteraction, Invocation, InvocationSource, InvokeResult,
    Issue, ObserveResult, Turn, TurnSelection, WaitOptions,
} from './app-interaction-types.js';
import { selectSnapshot, SnapshotRequestError } from './snapshot-selection.js';
import { collectCleanup, getSnapshotOwner, noCleanupIssues, transferSnapshotOwner, type SnapshotOwner } from './snapshot-sampling.js';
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
    observe(): Promise<ObserveResult>;
    isLive(): boolean;
    invoke(request: unknown, options: WaitOptions | undefined, turn: BoundTurn, app: SelectedApp): Promise<InvokeResult>;
    retireTurn(identity: symbol): void;
}

const authorities = new WeakMap<InstanceInteraction, RequestSourceAuthority>();

export function registerRequestSource(interaction: InstanceInteraction, authority: RequestSourceAuthority): void {
    authorities.set(interaction, authority);
}

const inactive: Issue = Object.freeze({ code: 'TURN_NOT_ACTIVE', message: 'Use the current adopted Desktop turn.' });
const invalidTurn: Issue = Object.freeze({ code: 'TURN_SELECTION_INVALID', message: 'Select one unused sample per App from this Desktop.' });
const unavailable: Issue = Object.freeze({ code: 'SNAPSHOT_UNAVAILABLE', message: 'The original App sample is unavailable.' });
const invalidInvocation: Issue = Object.freeze({ code: 'INVOCATION_INVALID', message: 'Supply the target App ID in the invocation.' });
const unknownTarget: Issue = Object.freeze({ code: 'TOOL_UNAVAILABLE', message: 'The App is absent from the adopted turn.' });
const sampleFailed: Issue = Object.freeze({ code: 'SNAPSHOT_SAMPLE_FAILED', message: 'The App sample could not be captured.' });
const reject = (issue: Issue) => Object.freeze({ status: 'rejected' as const, issue });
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

const selectionFields = ['snapshot', 'viewIds', 'toolIds', 'refs', 'closeViewIds'] as const;
const alwaysLive = () => true;

/** One owner for the complete set of Apps selected into a model request. */
export function createTurnCoordinator() {
    const samples = new WeakMap<SnapshotOwner, SampleOrigin>();
    let current: InstalledTurn | undefined;
    let revision = Symbol();
    let closed = false;

    function retire(binding: InstalledTurn | undefined): readonly Issue[] {
        if (!binding) return noCleanupIssues;
        const obsolete = [...binding.apps.values()].map(app => ({ authority: app.origin.authority, release: app.owner.detach() }));
        binding.apps.clear();
        const issues = obsolete.flatMap(({ authority, release }) => [
            ...collectCleanup([() => authority.deref()?.retireTurn(binding.identity)]),
            ...(release?.() ?? noCleanupIssues),
        ]);
        return issues.length ? Object.freeze(issues) : noCleanupIssues;
    }

    function release(binding: InstalledTurn): readonly Issue[] {
        if (current !== binding) return noCleanupIssues;
        current = undefined;
        revision = Symbol();
        return retire(binding);
    }

    async function observe(client: InstanceInteraction, isLive = alwaysLive): Promise<ObserveResult> {
        if (arguments.length > 2 || typeof isLive !== 'function') return reject(invalidTurn);
        let returned: AppSnapshot | undefined;
        let failure = unavailable;
        try {
            const authority = authorities.get(client);
            if (!authority || closed || !isLive() || !authority.isLive() || closed) return reject(unavailable);
            const result = await authority.observe();
            if (result.status === 'rejected') return result;
            returned = result.snapshot;
            const owner = getSnapshotOwner(returned);
            if (owner && !closed && isLive() && authority.isLive() && !closed && owner.isAvailable()) {
                samples.set(owner, { authority: new WeakRef(authority), isLive });
                return result;
            }
        } catch { failure = sampleFailed; }
        const cleanup = returned?.release();
        return reject(cleanup?.length ? Object.freeze({ ...failure, message: failure.message + ' Releasing the late sample also failed.' }) : failure);
    }

    function adoptTurn(input: TurnSelection): AdoptTurnResult {
        if (closed) return reject(inactive);
        const start = revision;
        const apps = new Map<string, TurnApp>();
        const transfers: { snapshot: AppSnapshot; owner: SnapshotOwner }[] = [];
        try {
            const entries = plainConfigObject(input, ['apps'], '$').apps;
            if (!Array.isArray(entries)) return reject(invalidTurn);
            const length: unknown = Object.getOwnPropertyDescriptor(entries, 'length')?.value;
            if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 ||
                Reflect.ownKeys(entries).length !== length + 1) return reject(invalidTurn);
            for (let index = 0; index < length; index++) {
                const element = Object.getOwnPropertyDescriptor(entries, String(index));
                const { snapshot: candidate, ...selection } = plainConfigObject(
                    element?.enumerable && 'value' in element ? element.value : undefined,
                    selectionFields,
                    '$.apps[' + index + ']',
                );
                const snapshot = candidate as AppSnapshot;
                const owner = getSnapshotOwner(snapshot);
                const origin = owner && samples.get(owner);
                const source = owner?.source();
                if (!owner || !origin || !source || apps.has(source.appId)) return reject(invalidTurn);
                const selected = selectSnapshot(snapshot, selection);
                transfers.push({ snapshot, owner });
                apps.set(source.appId, { ...selected, owner, origin, snapshotId: snapshot.id, snapshot: source,
                    isExecutable: () => owner.isAvailable() && origin.isLive() && origin.authority.deref()?.isLive() === true && owner.isAvailable(),
                    execution: owner.execution, retainExecution: owner.retainExecution });
            }
            for (const app of apps.values()) {
                if (!app.isExecutable()) return reject(unavailable);
            }
        } catch (error) { return reject(error instanceof SnapshotRequestError ? error.issue : invalidTurn); }

        // Adapter and input callbacks can reenter. Only current Core-owned state
        // is checked and transferred from this point until the new turn is installed.
        if (closed || revision !== start) return reject(inactive);
        for (const { snapshot, owner } of transfers) {
            if (getSnapshotOwner(snapshot) !== owner || !owner.isAvailable()) return reject(unavailable);
        }
        const binding: InstalledTurn = { identity: Symbol(), apps, isCurrent: () => current === binding };
        const previous = current;
        for (const { snapshot } of transfers) transferSnapshotOwner(snapshot);
        current = binding;
        revision = Symbol();

        const turn: Turn = Object.freeze({
            get isCurrent() { return binding.isCurrent(); },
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
            release: () => release(binding),
        });
        return Object.freeze({ status: 'adopted', turn, cleanupIssues: retire(previous) });
    }

    return Object.freeze({
        observe, adoptTurn,
        close() {
            closed = true;
            revision = Symbol();
            return current ? release(current) : noCleanupIssues;
        },
    });
}
