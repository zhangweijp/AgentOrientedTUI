import { createHash } from 'node:crypto';
import { canonicalJson, copyJson, copyWireJson, isSnapshotDataError, SnapshotDataError, type AppID, type AppObservation, type ExecutionOperationRef, type InvocationOptions, type JsonObject, type InspectRefResult,
    type InvokeResult, type Issue, type Turn, type TurnSelection, type WaitOptions } from '@aotui/core';
import { inspectRefAtEntry, parseRefAddress, type ExecutionFact } from '@aotui/core/host';
import { desktopJournals, lifecycleOptions, managedUnavailable, type ManagedCall } from '../engine/managed-execution.js';
import type { AppExecutionIdentity, NativeDispatchTarget, NativeLocalKind, RuntimeFactCommit } from '../spi/runtime/managed-execution.js';
import type { AppDiscoveryInfo, CloseWaitResult, IDesktop, RunningApp } from '../index.js';
import { captureSystemInput, PRESENTATION_WIRE_LIMITS, SYSTEM_TOOLS, toolReceivers, type AppTarget,
    type PresentationAdoption, type PresentationPlan, type SystemRoute, type ToolEntrance, type ViewTarget } from './desktop-presentation.js';
import { routeBusinessInvocation, type BusinessReceivers } from './native-invocation.js';
import { guardModelInspectRef } from './inspect-ref-guard.js';
import { DESKTOP_TOOL_NAMES, projectToolNames } from './public-tool-name.js';

export type WindowState = Readonly<{ appCollapsed: boolean; viewCollapsed?: boolean }>;
export type WindowTransition = Readonly<{ kind: 'windowTransition' }> & (
    | Readonly<{ action: 'collapseApp'; target: AppTarget; note: string }>
    | Readonly<{ action: 'expandApp'; target: AppTarget }>
    | Readonly<{ action: 'collapseView'; target: ViewTarget; note: string }>
    | Readonly<{ action: 'expandView'; target: ViewTarget }>
);
export type NativeInvocationOptions = WaitOptions & Readonly<{
    windowState?: WindowState;
    /** Program readers (e.g. PTC `tools["system-inspect_ref"]`) bypass the 32 KiB model direct-read cap. */
    inspectRefAudience?: 'model' | 'program';
    /** Whether `run_code` is actually delivered in the current turn (controls overflow guidance wording). */
    consoleAvailable?: boolean;
}>;

type Rejected = Readonly<{ kind: 'rejected'; issue: Issue; outcomeStatus?: 'failed' | 'unknown' }>;
type BusinessResult = Readonly<{ kind: 'invocation'; result: InvokeResult; removal?: 'unconfirmed' }> | Rejected;
export type StandardInvocationResult = BusinessResult | WindowTransition |
    Readonly<{ kind: 'inspectRef'; result: InspectRefResult }> |
    Readonly<{ kind: 'openApp'; result: RunningApp }> |
    Readonly<{ kind: 'closeApp'; result: CloseWaitResult }>;

export type ManagedNativeInvocationOptions = NativeInvocationOptions & Readonly<{ operation: ExecutionOperationRef }>;
export type ManagedNativeInvocationResult =
    | Readonly<{ status: 'recorded'; result: StandardInvocationResult; executionRecordRef: string }>
    | Readonly<{ status: 'needs-local-apply'; transition: WindowTransition }>
    | Readonly<{ status: 'unconfirmed'; issue: Issue }>;
export type ManagedLocalResult<T> =
    | Readonly<{ status: 'recorded'; value: T; executionRecordRef: string }>
    | Readonly<{ status: 'rejected'; issue: Issue; outcomeStatus?: 'unknown'; executionRecordRef: string }>
    | Readonly<{ status: 'unconfirmed'; issue: Issue }>;
export type LocalExecutionOptions = ManagedNativeInvocationOptions & Readonly<{ isCurrent?: () => boolean }>;
export type LocalExecutionAction = WindowTransition | Readonly<{ kind: 'read_window_budget'; effectiveArgs: JsonObject }>;

export interface BoundPresentation {
    readonly status: 'adopted';
    readonly cleanupIssues: readonly Issue[];
    readonly turnId: string;
    deriveInvocationId(callId: string, consoleSlot?: number): string;
    rejectManagedNative(callId: string, operation: ExecutionOperationRef, issue: Issue): RuntimeFactCommit;
    executeManagedLocal<T>(callId: string, options: LocalExecutionOptions, action: LocalExecutionAction,
        execute: () => Readonly<{ value: T; result: ExecutionFact }>): ManagedLocalResult<T>;
    invokeNative(name: string, args: unknown, callId: string, options: ManagedNativeInvocationOptions): Promise<ManagedNativeInvocationResult>;
    invokeNative(name: string, args: unknown, callId: string, options?: NativeInvocationOptions): Promise<StandardInvocationResult>;
    invokePtc(name: string, args: unknown, callId: string, consoleSlot: number,
        options?: WaitOptions): Promise<BusinessResult>;
}

type AllowApp = (entry: AppDiscoveryInfo) => boolean;
const inactive: Issue = Object.freeze({ code: 'TURN_NOT_ACTIVE', message: 'Use the currently adopted Desktop turn.' });
const reject = (code: string, message: string, path?: string): Rejected =>
    ({ kind: 'rejected', issue: { code, message, ...(path === undefined ? {} : { path }) } });
const inactiveCall = (): Rejected => ({ kind: 'rejected', issue: inactive });
const invalid = (path: string, message: string): never => { throw new SnapshotDataError('TURN_SELECTION_INVALID', path, message); };
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function ownData(entry: object, key: string): unknown {
    const field = Object.getOwnPropertyDescriptor(entry, key);
    return field?.enumerable && 'value' in field ? field.value : undefined;
}

function exactFields(input: unknown, keys: readonly string[]): boolean {
    return input !== null && typeof input === 'object' && !Array.isArray(input) &&
        Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key));
}

function appTarget(entry: Exclude<AppDiscoveryInfo, { status: 'registered' }>): AppTarget {
    return { installationId: entry.installationId, appId: entry.appId, instanceId: entry.instanceId };
}

function sameInstance(entry: Pick<AppDiscoveryInfo, 'appId' | 'instanceId'>, target: AppTarget): boolean {
    return entry.appId === target.appId && entry.instanceId === target.instanceId;
}

function isViewTarget(target: AppTarget): target is ViewTarget {
    return 'viewInstanceId' in target;
}

function stageAdoption(desktop: IDesktop, turn: Turn<never>, input: PresentationAdoption, allowApp: AllowApp | undefined) {
    const outcomes = turn.readObservations();
    if (!outcomes) throw new SnapshotDataError(inactive.code, '$.turn', inactive.message);
    const adoption = copyWireJson(input, PRESENTATION_WIRE_LIMITS) as unknown as PresentationAdoption;
    if (!exactFields(adoption, ['entrances', 'apps', 'systemRoutes']) || !Array.isArray(adoption.entrances) ||
        !Array.isArray(adoption.apps) || !Array.isArray(adoption.systemRoutes))
        invalid('$.adoption', 'Provide the original candidate’s entrances, apps and systemRoutes arrays.');
    const entrances = new Set<ToolEntrance>();
    for (const [index, entrance] of adoption.entrances.entries()) {
        if ((entrance !== 'native' && entrance !== 'ptc') || entrances.has(entrance))
            invalid(`$.adoption.entrances[${index}]`, 'Choose each enabled entrance ("native" or "ptc") at most once.');
        entrances.add(entrance);
    }

    const observed = new Map(outcomes.flatMap(outcome => outcome.status === 'observed' ?
        [[outcome.observation.appId, outcome.observation] as const] : []));
    const installed = desktop.listApps();
    const directory = new Map(installed.map(entry => [entry.installationId, entry]));
    const running = new Map(installed.flatMap(entry => entry.status === 'running' ? [[entry.appId, entry] as const] : []));
    const checked = new Map<string, AppDiscoveryInfo>();
    const instanceChecks = new Set<string>();
    const verifyAllowed = (entry: AppDiscoveryInfo | undefined, path: string, registrationOnly = false) => {
        if (!entry) return invalid(path, 'The selected App target is unavailable.');
        if (!checked.has(entry.installationId) && allowApp && allowApp(entry) !== true)
            return invalid(path, 'The Host no longer allows this App target.');
        if (!registrationOnly) instanceChecks.add(entry.installationId);
        checked.set(entry.installationId, entry);
        return entry;
    };

    const appRoutes = new Map<AppID, AppTarget>();
    const closes = new Map<AppID, ReadonlySet<string>>();
    const business = new Map<string, BusinessReceivers>();
    const selection: TurnSelection = { turn, apps: adoption.apps.map((app: PresentationAdoption['apps'][number], index: number) => {
        const path = `$.adoption.apps[${index}]`;
        if (!exactFields(app, ['appId', 'instanceId', 'views', 'refs', 'closeViewIds']) ||
            !Array.isArray(app.views) || !Array.isArray(app.refs) || !Array.isArray(app.closeViewIds) || appRoutes.has(app.appId))
            invalid(path, 'Choose each original App once with views, refs and closeViewIds.');
        const { appId, instanceId } = app;
        const original = observed.get(appId);
        const current = running.get(appId);
        if (!original || original.instanceId !== instanceId || !current || current.instanceId !== instanceId)
            return invalid(path, 'Choose an observed App whose original instance is still running.');
        verifyAllowed(current, path);
        appRoutes.set(appId, appTarget(current));
        closes.set(appId, new Set(app.closeViewIds));

        const originalViews = new Map(original.views.map(view => [view.id, new Set(view.toolIds)]));
        const views = app.views.map((view: PresentationAdoption['apps'][number]['views'][number], viewIndex: number) => {
            const viewPath = `${path}.views[${viewIndex}]`;
            if (!exactFields(view, ['viewId', 'toolIds']) ||
                typeof view.viewId !== 'string' || !Array.isArray(view.toolIds))
                return invalid(viewPath, 'Provide the original viewId and its shared toolIds array.');
            const eligible = originalViews.get(view.viewId);
            if (!eligible) return invalid(viewPath, 'Choose each original authorized View once.');
            originalViews.delete(view.viewId);
            if (!entrances.size && view.toolIds.length)
                return invalid(viewPath, 'Enable at least one entrance to adopt business Tools.');
            if (new Set(view.toolIds).size !== view.toolIds.length || view.toolIds.some(id => !eligible.has(id)))
                return invalid(viewPath, 'Choose each original eligible Tool at most once.');
            return { viewId: view.viewId, toolIds: [...view.toolIds] };
        });
        if (entrances.size) {
            const receivers = toolReceivers(views);
            const entrance = entrances.has('native') ? 'native' : 'ptc';
            const named = projectToolNames([{ appId, tools: original.tools.filter(tool => receivers.has(tool.id)) }], entrance)[0]!;
            if (named.status === 'rejected' || named.excluded.length)
                return invalid(path, 'The original Tool identities cannot be routed through the selected entrance.');
            for (const [name, tool] of named.tools) {
                if (business.has(name)) return invalid(path, 'More than one Tool claims the same public name.');
                business.set(name, { appId, instanceId, toolId: tool.id, multiplicity: tool.multiplicity, views: receivers.get(tool.id)! });
            }
        }
        return { appId, instanceId, views, refs: app.refs, closeViewIds: app.closeViewIds };
    }) };

    const systems = new Map<SystemRoute['name'], SystemRoute>();
    const originalViews = new Map<AppID, ReadonlyMap<string, Pick<AppObservation['views'][number], 'viewInstanceId' | 'static'>>>();
    for (const [index, route] of adoption.systemRoutes.entries()) {
        const path = `$.adoption.systemRoutes[${index}]`;
        if (!route || !Object.hasOwn(SYSTEM_TOOLS, route.name) || (route.name as string) === DESKTOP_TOOL_NAMES.readWindowBudget || systems.has(route.name))
            return invalid(path, 'Choose each original standard system Tool once.');
        systems.set(route.name, route);
        if (route.name === 'system-close_view' || route.name === 'system-inspect_ref') {
            if (!exactFields(route, ['name'])) return invalid(path, 'This Tool uses the original adopted App selection.');
            continue;
        }
        if (!exactFields(route, ['name', 'targets']) || !('targets' in route) || !Array.isArray(route.targets))
            return invalid(path, 'Provide the original system Tool targets.');

        const targets = new Set<string>();
        for (const [position, target] of route.targets.entries()) {
            const targetPath = `${path}.targets[${position}]`;
            const isOpen = route.name === 'system-open_app';
            const isView = route.name === 'system-collapse_view' || route.name === 'system-expand_view';
            const fields = isOpen ? ['installationId', 'registrationId'] : isView ? ['installationId', 'appId', 'instanceId', 'viewId', 'viewInstanceId'] :
                ['installationId', 'appId', 'instanceId'];
            if (!exactFields(target, fields) || !nonEmpty(target.installationId))
                return invalid(targetPath, 'Provide the original target identity.');
            const current = directory.get(target.installationId);
            if (isOpen) {
                if (!current || current.status === 'closing' || !('registrationId' in target) || !nonEmpty(target.registrationId) ||
                    current.registrationId !== target.registrationId || targets.has(target.installationId))
                    return invalid(targetPath, 'Choose each original currently registered installation once.');
                verifyAllowed(current, targetPath, true);
                targets.add(target.installationId);
                continue;
            }
            const entry = verifyAllowed(current, targetPath);
            if (!('appId' in target) || !sameInstance(entry, target) ||
                (route.name === 'system-close_app' ? entry.status === 'registered' : entry.status !== 'running'))
                return invalid(targetPath, 'The original App instance no longer supports this system operation.');

            if (isView) {
                if (!('viewId' in target) || !nonEmpty(target.viewId) || !nonEmpty(target.viewInstanceId))
                    return invalid(targetPath, 'Supply the original View opening identity.');
                const original = observed.get(target.appId);
                if (!original || original.instanceId !== target.instanceId)
                    return invalid(targetPath, 'Choose a View from this App’s original authorized observation.');
                let pages = originalViews.get(original.appId);
                if (!pages) {
                    pages = new Map(original.views.map(view => [view.id, view]));
                    originalViews.set(original.appId, pages);
                }
                const view = pages.get(target.viewId);
                if (!view || view.static || view.viewInstanceId !== target.viewInstanceId)
                    return invalid(targetPath, 'Choose an ordinary View opening from the original authorized observation.');
            }
            const key = canonicalJson([target.appId, 'viewId' in target ? target.viewId : null]);
            if (targets.has(key)) return invalid(targetPath, 'Choose each published target once.');
            targets.add(key);
        }
    }
    if ((selection.apps.length || systems.size) && (!systems.has(DESKTOP_TOOL_NAMES.open) || !systems.has(DESKTOP_TOOL_NAMES.close)))
        invalid('$.adoption.systemRoutes', 'The standard Desktop requires both open and close App tools.');
    if ([...closes.values()].some(views => views.size) && !systems.has(DESKTOP_TOOL_NAMES.closeView))
        invalid('$.adoption.apps', 'Close grants require publishing system-close_view.');

    // The Host's synchronous scope check may change Desktop state before adoption.
    if (checked.size) {
        const latest = new Map(desktop.listApps().map(entry => [entry.installationId, entry]));
        for (const entry of checked.values()) {
            const current = latest.get(entry.installationId);
            if (!current || current.registrationId !== entry.registrationId ||
                (instanceChecks.has(entry.installationId) ?
                    current.status !== entry.status || current.appId !== entry.appId || current.instanceId !== entry.instanceId :
                    current.status === 'closing'))
                invalid('$.adoption', 'An original App target changed while preparing adoption.');
        }
    }
    const registrations = new Map([...checked].map(([id, entry]) => [id, entry.registrationId]));
    return { selection, appRoutes, closes, entrances, business, systems, registrations };
}

function readWindowState(input: unknown, isView: boolean): WindowState | undefined {
    try {
        const state = copyJson(input, { maxDepth: 1, maxNodes: 3 }) as unknown as WindowState;
        if (!exactFields(state, isView ? ['appCollapsed', 'viewCollapsed'] : ['appCollapsed']) ||
            typeof state.appCollapsed !== 'boolean' || (isView && typeof state.viewCollapsed !== 'boolean')) return;
        return state;
    } catch { return undefined; }
}

/** Bind the chosen presentation's route and the Core selection to the same currently adopted turn. */
export function adoptPresentation(desktop: IDesktop, turn: Turn<never>, plan: PresentationPlan,
    options?: Readonly<{ allowApp?: AllowApp }>): BoundPresentation | Readonly<{ status: 'rejected'; issue: Issue }> {
    let owned = false;
    try { owned = desktop.ownsTurn(turn); }
    catch { /* This receiver cannot establish ownership of the Turn. */ }
    if (!owned || plan?.turn !== turn || plan.status !== 'ready')
        return { status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID', path: '$.adoption',
            message: 'Choose a ready candidate from this Desktop’s original Preparing Turn.' } };
    let prepared: ReturnType<typeof stageAdoption>;
    const allowApp = options?.allowApp;
    try { prepared = stageAdoption(desktop, turn, plan.adoption, allowApp); }
    catch (error) {
        return { status: 'rejected', issue: isSnapshotDataError(error) ? {
            code: error.code === 'TURN_NOT_ACTIVE' ? error.code : 'TURN_SELECTION_INVALID', message: error.message, path: error.path,
        } : { code: 'TURN_SELECTION_INVALID', message: 'The chosen presentation could not be validated.' } };
    }

    const { business, entrances, systems, appRoutes, closes, registrations } = prepared;
    type OpenCall = { installationId: string; result: Promise<StandardInvocationResult> };
    const openCalls = new Map<string, OpenCall>();
    const desktopId = desktop.id;
    const turnId = turn.id;
    function deriveInvocationId(callId: string, consoleSlot?: number) {
        if (!nonEmpty(callId) || (consoleSlot !== undefined && (!Number.isSafeInteger(consoleSlot) || consoleSlot < 1)))
            throw new TypeError('Provide a non-empty callId and, for Console children, a positive safe integer slot.');
        return createHash('sha256').update(canonicalJson([desktopId, turnId, callId, consoleSlot ?? null]), 'utf8').digest('base64url');
    }

    function allowedEntry(installationId: string) {
        const changed = () => reject('APP_STATE_CHANGED', 'The selected application state changed. Refresh the Desktop.');
        const registrationId = registrations.get(installationId);
        if (registrationId === undefined) return changed();
        const readOriginal = () => {
            const entry = desktop.listApps().find(app => {
                try { return ownData(app, 'installationId') === installationId; }
                catch { return false; }
            });
            return entry && ownData(entry, 'registrationId') === registrationId ? entry : undefined;
        };
        try {
            let entry = readOriginal();
            if (!entry) return changed();
            if (allowApp) {
                const allowed = allowApp(entry) === true;
                entry = readOriginal();
                if (!entry) return changed();
                if (!allowed) return reject('APP_DISABLED', 'The Host no longer allows this application.');
            }
            const status = ownData(entry, 'status');
            if (status !== 'registered' && status !== 'starting' && status !== 'running' && status !== 'closing') return changed();
            const appId = status === 'registered' ? undefined : ownData(entry, 'appId');
            const instanceId = status === 'registered' ? undefined : ownData(entry, 'instanceId');
            if (status !== 'registered' && (!nonEmpty(appId) || !nonEmpty(instanceId))) return changed();
            return { status, appId: appId as AppID | undefined, instanceId: instanceId as string | undefined } as const;
        } catch { return changed(); }
    }

    const appStateChanged = () => reject('APP_STATE_CHANGED', 'The selected application state changed. Refresh the Desktop.');
    async function originalOpen(call: OpenCall, installationId: string): Promise<StandardInvocationResult> {
        if (call.installationId !== installationId)
            return reject('INVOCATION_ID_CONFLICT', 'This call ID already selected another installation in this turn.');
        const opened = await call.result;
        if (!turn.isCurrent) return inactiveCall();
        if (opened.kind !== 'openApp') return opened;
        const entry = allowedEntry(installationId);
        if (!turn.isCurrent) return inactiveCall();
        if ('kind' in entry) return entry;
        return entry.status === 'running' && entry.appId === opened.result.appId && entry.instanceId === opened.result.instanceId ?
            opened : appStateChanged();
    }

    async function ensureOpen(installationId: string, registrationId: string, operation?: ExecutionOperationRef): Promise<StandardInvocationResult> {
        try { return { kind: 'openApp', result: await desktop.openApp(installationId, lifecycleOptions({ registrationId }, operation)) }; }
        catch (cause) {
            const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
            if (code === 'APP_STATE_CHANGED' || code === 'APP_ALREADY_EXISTS' || code === 'LIFECYCLE_CONFLICT' ||
                code === 'APP_INTERACTION_UNAVAILABLE' || code === 'APP_INSTANCE_MISMATCH')
                return appStateChanged();
            throw cause;
        }
    }

    async function invokeBusiness(route: BusinessReceivers | undefined, input: unknown, invocationId: string,
        encoding: Parameters<typeof routeBusinessInvocation>[3], wait?: InvocationOptions): Promise<BusinessResult> {
        const resolution = routeBusinessInvocation(route, input, invocationId, encoding);
        if (resolution.status === 'rejected') return { kind: 'rejected', issue: resolution.issue };
        const target = appRoutes.get(resolution.invocation.appId)!;
        const entry = allowedEntry(target.installationId);
        if ('kind' in entry) return entry;
        if (!sameInstance(entry, target)) return reject('APP_INSTANCE_CHANGED', 'The selected application instance changed.');
        if (!turn.isCurrent) return inactiveCall();
        const result = await turn.invoke(resolution.invocation, wait);
        // Only pre-admission argument errors get entrance-specific guidance. Never rewrite a receipt.
        if (result.status === 'rejected' && !result.admitted && result.issue.code === 'TOOL_INVALID_ARGS' &&
            result.issue.path?.startsWith('$.args')) {
            const hint = encoding.kind === 'native'
                ? ' To pass a Ref, put its bare address in args and list that position in refSlots.'
                : ' Import the selected Ref in run_code and pass its JSON value from refs directly.';
            return { kind: 'invocation', result: Object.freeze({ ...result, issue: Object.freeze({
                ...result.issue, message: result.issue.message + hint,
            }) }) };
        }
        return { kind: 'invocation', result };
    }

    const journal = desktopJournals.get(desktop);
    const transitions = new WeakMap<WindowTransition, { owner: ManagedCall; kind: NativeLocalKind; target: NativeDispatchTarget; input: JsonObject }>();

    function appIdentity(target: AppTarget): AppExecutionIdentity {
        return Object.freeze({ desktopId, installationId: target.installationId, registrationId: registrations.get(target.installationId)!,
            appId: target.appId, instanceId: target.instanceId });
    }

    function current(owner: ManagedCall, signal?: WaitOptions['signal']) {
        return owner.call.desktopId === desktopId && owner.call.turnId === turnId && turn.isCurrent && !desktop.isClosing && !signal?.aborted;
    }

    function arm(owner: ManagedCall, evidence: Parameters<ManagedCall['arm']>[0], check: () => boolean): Issue | undefined {
        if (!check()) return inactive;
        const issue = owner.arm(evidence);
        if (issue) return issue;
        if (!check()) return inactive;
        owner.attempted = true;
    }

    async function invokeStandard(name: string, input: unknown, callId: string, options?: NativeInvocationOptions,
        owner?: ManagedCall): Promise<StandardInvocationResult> {
        if (!turn.isCurrent) return inactiveCall();
        if (!nonEmpty(callId)) return reject('INVOCATION_INVALID', 'Supply the model’s original non-empty callId.', '$.callId');
        const wait = options && { timeoutMs: options.timeoutMs, signal: options.signal, ...(owner ? { operation: owner.call.operation } : {}) };
        const route = systems.get(name as SystemRoute['name']);
        const isWindow = route?.name === 'system-collapse_app' || route?.name === 'system-expand_app' ||
            route?.name === 'system-collapse_view' || route?.name === 'system-expand_view';
        if (options?.windowState !== undefined && !isWindow)
            return reject('INVALID_SYSTEM_INPUT', 'Only a window operation accepts windowState.', '$.windowState');
        if (!route) return invokeBusiness(entrances.has('native') ? business.get(name) : undefined, input,
            deriveInvocationId(callId), { kind: 'native' }, wait);

        const capture = captureSystemInput(SYSTEM_TOOLS[route.name], input);
        if (capture.status === 'rejected') return { kind: 'rejected', issue: capture.issue };
        const { app_id: appId, view_id: viewId, installation_id: installationId, note } = capture.value;
        if (!turn.isCurrent) return inactiveCall();
        if (route.name === 'system-inspect_ref') {
            const address = capture.value.address as string;
            const mode = capture.value.mode as 'schema' | 'value';
            const parsed = parseRefAddress(address);
            const source = parsed ? appRoutes.get(parsed.appId as AppID) : undefined;
            if (source) {
                const entry = allowedEntry(source.installationId);
                if ('kind' in entry) return entry;
            }
            const raw = owner ? inspectRefAtEntry(turn, address, mode, (receiver, context) => {
                if (!source || receiver.appId !== source.appId || receiver.instanceId !== source.instanceId) return managedUnavailable;
                const check = () => {
                    const entry = allowedEntry(source.installationId);
                    return !('kind' in entry) && sameInstance(entry, source) && current(owner, options?.signal);
                };
                return arm(owner, { ...owner.call, entry: 'native-local', kind: 'inspect_ref',
                    target: { scope: 'ref', app: appIdentity(source), viewId: receiver.viewId, viewInstanceId: receiver.viewInstanceId,
                        refId: receiver.refId, path: receiver.path }, effectiveArgs: capture.value,
                    ...(context ? { originalViewContext: context } : {}) }, check);
            }) : turn.inspectRef(address, mode);
            const result = options?.inspectRefAudience === 'program'
                ? raw
                : guardModelInspectRef(turn, address, mode, raw, { consoleAvailable: options?.consoleAvailable === true });
            return { kind: 'inspectRef', result };
        }
        if (route.name === 'system-open_app') {
            const target = route.targets.find(item => item.installationId === installationId);
            if (!target) return reject('INVALID_APP_TARGET', 'Choose an installation_id published as registered in the original request.', '$.installation_id');
            const earlier = openCalls.get(callId);
            if (earlier) return owner ? reject('INVOCATION_ALREADY_ADMITTED', 'The original open call has already been processed.') : originalOpen(earlier, target.installationId);
            const entry = allowedEntry(target.installationId);
            if (!turn.isCurrent) return inactiveCall();
            const reentered = openCalls.get(callId);
            if (reentered) return owner ? reject('INVOCATION_ALREADY_ADMITTED', 'The original open call has already been processed.') : originalOpen(reentered, target.installationId);
            if ('kind' in entry) return entry;
            if (entry.status === 'closing') return appStateChanged();
            if (openCalls.size >= Math.max(128, route.targets.length))
                return reject('APP_LIFECYCLE_CAPACITY', 'Prepare a new Turn to start another application.');
            if (owner) {
                const issue = arm(owner, { ...owner.call, entry: 'app-lifecycle-tool', kind: 'open_app', ...target, effectiveArgs: capture.value }, () => {
                    const entry = allowedEntry(target.installationId);
                    return !('kind' in entry) && entry.status !== 'closing' && !openCalls.has(callId) && current(owner, options?.signal);
                });
                if (issue) return { kind: 'rejected', issue };
            }
            let complete!: (outcome: StandardInvocationResult) => void;
            let failed!: (cause: unknown) => void;
            const result = new Promise<StandardInvocationResult>((resolve, reject) => { complete = resolve; failed = reject; });
            const call = { installationId: target.installationId, result };
            openCalls.set(callId, call);
            void ensureOpen(target.installationId, target.registrationId, owner?.call.operation).then(complete, failed);
            return owner ? result : originalOpen(call, target.installationId);
        }
        if (route.name === 'system-close_view') {
            const target = typeof appId === 'string' ? appRoutes.get(appId as AppID) : undefined;
            if (!target || typeof viewId !== 'string' || !closes.get(target.appId)?.has(viewId))
                return reject('VIEW_CLOSE_NOT_GRANTED', 'Choose a View published with an independent close grant.');
            const entry = allowedEntry(target.installationId);
            if ('kind' in entry) return entry;
            if (!sameInstance(entry, target)) return reject('APP_INSTANCE_CHANGED', 'The selected application instance changed.');
            if (!turn.isCurrent) return inactiveCall();
            if (owner) owner.nativeCloseViewInput = capture.value;
            const result = await turn.invoke({ kind: 'closeView', appId: target.appId, viewId, invocationId: deriveInvocationId(callId) }, wait);
            return { kind: 'invocation', result, ...(result.status === 'completed' && result.result.success ? { removal: 'unconfirmed' } : {}) };
        }
        if (route.name === 'system-close_app') {
            const target = route.targets.find(item => item.appId === appId);
            if (!target) return reject('INVALID_APP_TARGET', 'Choose an app_id published with a close control.', '$.app_id');
            const entry = allowedEntry(target.installationId);
            if ('kind' in entry) return entry;
            if (!sameInstance(entry, target)) return reject('APP_INSTANCE_CHANGED', 'The selected application instance changed.');
            if (!turn.isCurrent) return inactiveCall();
            if (owner) {
                const issue = arm(owner, { ...owner.call, entry: 'app-lifecycle-tool', kind: 'close_app', target: appIdentity(target),
                    effectiveArgs: capture.value }, () => {
                    const entry = allowedEntry(target.installationId);
                    return !('kind' in entry) && sameInstance(entry, target) && current(owner, options?.signal);
                });
                if (issue) return { kind: 'rejected', issue };
            }
            const handle = desktop.beginCloseApp(target.appId, target.instanceId, owner ? lifecycleOptions({}, owner.call.operation) : undefined);
            const result = await handle.wait(options && { timeoutMs: options.timeoutMs });
            if (owner && result.status === 'deadline') {
                owner.delivery = owner.record({ kind: 'pending', dispatch: 'attempted', admitted: true });
                void handle.completion.then(report => owner.terminal(closeFact({ status: 'settled', report })), () =>
                    owner.record({ kind: 'result-unavailable', admitted: true, dispatch: 'uncertain', issue: managedUnavailable }));
            }
            return { kind: 'closeApp', result };
        }

        const isView = route.name === 'system-collapse_view' || route.name === 'system-expand_view';
        const expand = route.name === 'system-expand_app' || route.name === 'system-expand_view';
        if (!('targets' in route)) return reject('TOOL_UNAVAILABLE', 'This standard Tool has no route.');
        const target = route.targets.find(item => item.appId === appId && (!isView || 'viewId' in item && item.viewId === viewId));
        if (!target) return isView
            ? reject('INVALID_VIEW_TARGET', 'Choose an app_id and view_id published for this window operation.', '$.view_id')
            : reject('INVALID_APP_TARGET', 'Choose an app_id published for this window operation.', '$.app_id');
        const state = readWindowState(options?.windowState, isView);
        if (!state) return reject('INVALID_SYSTEM_INPUT', 'Supply the current target windowState.', '$.windowState');
        if (isView ? state.appCollapsed || state.viewCollapsed !== expand : state.appCollapsed !== expand)
            return reject('VIEW_STATE_CHANGED', 'The selected window layout changed. Refresh the Desktop.');

        const checkTarget = () => {
            const entry = allowedEntry(target.installationId);
            if (!turn.isCurrent) return inactiveCall();
            if ('kind' in entry) return entry;
            if (entry.status !== 'running' || !sameInstance(entry, target))
                return reject('APP_INSTANCE_CHANGED', 'The original application instance is no longer running.');
        };
        const problem = checkTarget();
        if (problem) return problem;
        const collapseNote = typeof note === 'string' ? note : '';
        const transition: WindowTransition = isViewTarget(target)
            ? expand ? { kind: 'windowTransition', action: 'expandView', target } : { kind: 'windowTransition', action: 'collapseView', target, note: collapseNote }
            : expand ? { kind: 'windowTransition', action: 'expandApp', target } : { kind: 'windowTransition', action: 'collapseApp', target, note: collapseNote };
        if (owner) transitions.set(transition, { owner, kind: isViewTarget(target) ? expand ? 'expand_view' : 'collapse_view' : expand ? 'expand_app' : 'collapse_app',
            target: isViewTarget(target) ? { scope: 'view', app: appIdentity(target), viewId: target.viewId, viewInstanceId: target.viewInstanceId }
                : { scope: 'app', app: appIdentity(target) }, input: capture.value });
        return transition;
    }

    function beginOperation(operation: ExecutionOperationRef, callId: string, publicToolName?: string) {
        if (!journal || !operation || typeof operation !== 'object' || !nonEmpty(callId)) return;
        return journal.begin({ desktopId, turnId, invocationId: deriveInvocationId(callId), operation },
            publicToolName ? { callId, publicToolName } : undefined);
    }

    function closeFact(outcome: CloseWaitResult): ExecutionFact {
        const { report } = outcome;
        const data = { ...(report.scope === 'app' ? { app_id: report.appId } : {}), resources_released: report.resourcesReleased };
        return report.ok && report.resourcesReleased ? { status: 'completed', result: { success: true, data } } :
            { status: 'completed', result: { success: false, data, error: {
                code: 'APP_CLOSE_FAILED', message: report.failures[0]?.message ?? 'App resources have not been released.',
            } } };
    }

    function rejectManagedNative(callId: string, operation: ExecutionOperationRef, issue: Issue): RuntimeFactCommit {
        const owner = journal?.find(operation) ?? beginOperation(operation, callId);
        if (!owner || owner.call.turnId !== turnId || owner.call.invocationId !== deriveInvocationId(callId) || owner.attempted)
            return { status: 'unconfirmed', issue: managedUnavailable };
        return owner.rejected(issue).commit;
    }

    function executeManagedLocal<T>(callId: string, options: LocalExecutionOptions, action: LocalExecutionAction,
        execute: () => Readonly<{ value: T; result: ExecutionFact }>): ManagedLocalResult<T> {
        const budget = action.kind === 'read_window_budget';
        const owner = budget ? beginOperation(options.operation, callId, 'system-read_window_budget') : journal?.find(options.operation);
        if (!owner || owner.call.desktopId !== desktopId || owner.call.turnId !== turnId || owner.call.invocationId !== deriveInvocationId(callId))
            return { status: 'unconfirmed', issue: managedUnavailable };
        const rejected = (issue: Issue): ManagedLocalResult<T> => {
            const proof = owner.rejected(issue).commit;
            return proof.status === 'committed' ? { status: 'rejected', executionRecordRef: proof.recordRef, issue } : proof;
        };
        const transition = budget ? undefined : transitions.get(action);
        if (!budget && transition?.owner !== owner) return { status: 'unconfirmed', issue: managedUnavailable };
        if (!budget) transitions.delete(action);
        const check = () => {
            if (transition && transition.target.scope !== 'desktop') {
                const target = transition.target.app;
                const entry = allowedEntry(target.installationId);
                if ('kind' in entry || entry.status !== 'running' || !sameInstance(entry, target)) return false;
            }
            return (!options.isCurrent || options.isCurrent()) && current(owner, options.signal);
        };
        const issue = arm(owner, { ...owner.call, entry: 'native-local', kind: budget ? 'read_window_budget' : transition!.kind,
            target: transition?.target ?? { scope: 'desktop', desktopId }, effectiveArgs: budget ? action.effectiveArgs : transition!.input }, check);
        if (issue) return rejected(issue);
        try {
            const actual = execute();
            const proof = owner.terminal(actual.result).commit;
            return proof.status === 'committed' ? { status: 'recorded', value: actual.value, executionRecordRef: proof.recordRef } : proof;
        } catch {
            const issue = { code: 'LOCAL_EXECUTION_UNKNOWN', message: 'The local action did not return a confirmed result.' };
            const proof = owner.terminal({ status: 'unknown', issue }).commit;
            return proof.status === 'committed' ? { status: 'rejected', issue, outcomeStatus: 'unknown', executionRecordRef: proof.recordRef } : proof;
        }
    }

    function invokeNative(name: string, input: unknown, callId: string, options: ManagedNativeInvocationOptions): Promise<ManagedNativeInvocationResult>;
    function invokeNative(name: string, input: unknown, callId: string, options?: NativeInvocationOptions): Promise<StandardInvocationResult>;
    async function invokeNative(name: string, input: unknown, callId: string, options?: NativeInvocationOptions | ManagedNativeInvocationOptions):
        Promise<StandardInvocationResult | ManagedNativeInvocationResult> {
        if (!options || !('operation' in options))
            return journal ? { kind: 'rejected', issue: managedUnavailable } : invokeStandard(name, input, callId, options);
        const owner = beginOperation(options.operation, callId, name);
        if (!owner) return { status: 'unconfirmed', issue: managedUnavailable };
        let result: StandardInvocationResult;
        try { result = await invokeStandard(name, input, callId, options, owner); }
        catch (error) {
            const failed = error instanceof Error && 'code' in error && error.code === 'INSTALL_FAILED';
            const issue: Issue = { code: failed ? 'INSTALL_FAILED' : 'EXECUTION_FAILED',
                message: error instanceof Error ? error.message : 'The executor did not return a result.' };
            result = { kind: 'rejected', issue, ...(owner.attempted ? { outcomeStatus: failed ? 'failed' : 'unknown' } : {}) };
            if (owner.attempted) owner.delivery = owner.terminal(failed ? { status: 'completed',
                result: { success: false, error: { code: issue.code, message: issue.message } } } : { status: 'unknown', issue });
        }
        if (result.kind === 'windowTransition') return { status: 'needs-local-apply', transition: result };
        let record = owner.delivery;
        if (result.kind === 'invocation') record = owner.firstDelivery(result.result);
        else if (!record && result.kind === 'rejected') record = owner.attempted
            ? owner.terminal({ status: 'rejected', issue: result.issue }) : owner.rejected(result.issue);
        else if (result.kind === 'inspectRef') {
            const actual = result.result;
            if (actual.status === 'rejected') record = owner.attempted ? owner.terminal(actual) : owner.rejected(actual.issue);
            else record = owner.terminal({ status: 'completed', result: { success: true, data:
                'schema' in actual ? { schema: actual.schema, path: actual.path } : { value: actual.value } } });
        } else if (result.kind === 'openApp') record = owner.terminal({ status: 'completed', result: {
            success: true, data: { app_id: result.result.appId, instance_id: result.result.instanceId },
        } });
        else if (!record && result.kind === 'closeApp') record = owner.terminal(closeFact(result.result));
        const proof = record?.commit;
        return proof?.status === 'committed' ? { status: 'recorded', result, executionRecordRef: proof.recordRef }
            : { status: 'unconfirmed', issue: proof?.issue ?? managedUnavailable };
    }

    async function invokePtc(name: string, args: unknown, callId: string, consoleSlot: number,
        wait?: WaitOptions): Promise<BusinessResult> {
        if (journal) return { kind: 'rejected', issue: managedUnavailable };
        if (!turn.isCurrent) return inactiveCall();
        if (!nonEmpty(callId) || !Number.isSafeInteger(consoleSlot) || consoleSlot < 1)
            return reject('INVOCATION_INVALID', 'Supply the parent callId and a positive Console child slot.');
        return invokeBusiness(entrances.has('ptc') ? business.get(name) : undefined, args,
            deriveInvocationId(callId, consoleSlot), { kind: 'ptc' }, wait);
    }

    const adopted = turn.adopt(prepared.selection);
    if (adopted.status === 'rejected') return adopted;
    return Object.freeze({ ...adopted, turnId, deriveInvocationId, invokeNative, invokePtc, executeManagedLocal, rejectManagedNative });
}
