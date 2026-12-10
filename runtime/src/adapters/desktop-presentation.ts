import { copyJson, copyWireJson, isInstanceName, SnapshotDataError } from '@aotui/core';
import { INVOCATION_INPUT_LIMITS, parseRefAddress } from '@aotui/core/host';
import type { AppID, Issue, JsonObject, JsonValue, RefGrant, ToolDescriptor, Turn, ViewGrant, ViewSnapshot } from '@aotui/core';
import type { AppDiscoveryInfo } from '../index.js';
import type { BusinessToolRoute } from './native-invocation.js';
import { DESKTOP_TOOL_NAMES, projectToolNames } from './public-tool-name.js';
import { DEFAULT_AOTUI_SYSTEM_INSTRUCTION } from './system-instruction.js';
import { ModelToolSchemaError, projectNativeToolSchema, type PresentedRef } from './tool-projection.js';
import { buildViewMessageMarkup, collapsedWindowText, diagnosticXmlText, escapeXmlAttribute, escapeXmlText } from './view-message.js';

export type ViewPresentation = { kind: 'body' } | { kind: 'omitted' } | { kind: 'hint'; text?: string } |
    { kind: 'collapsed'; note?: string };
export type DesktopCapability = keyof typeof DESKTOP_TOOL_NAMES;

interface CatalogEntry {
    readonly app: AppDiscoveryInfo;
    readonly expanded?: boolean;
    readonly note?: string;
    readonly issue?: Issue;
}

export type ToolEntrance = 'native' | 'ptc';

export interface DeliveredView {
    readonly viewId: string;
    readonly toolIds: readonly string[];
}

export interface DeliveredApp {
    readonly appId: AppID;
    readonly instanceId: string;
    readonly views: readonly DeliveredView[];
    readonly refs: readonly RefGrant[];
    readonly closeViewIds: readonly string[];
}

export type AppTarget = Readonly<{ installationId: string; appId: AppID; instanceId: string }>;
export type ViewTarget = AppTarget & Readonly<{ viewId: string; viewInstanceId: string }>;
export type SystemRoute =
    | Readonly<{ name: 'system-open_app'; targets: readonly Readonly<Pick<AppDiscoveryInfo, 'installationId' | 'registrationId'>>[] }>
    | Readonly<{ name: 'system-close_app' | 'system-collapse_app' | 'system-expand_app'; targets: readonly AppTarget[] }>
    | Readonly<{ name: 'system-collapse_view' | 'system-expand_view'; targets: readonly ViewTarget[] }>
    | Readonly<{ name: 'system-close_view' | 'system-inspect_ref' }>;

export interface PresentationAdoption {
    readonly entrances: readonly ToolEntrance[];
    readonly apps: readonly DeliveredApp[];
    readonly systemRoutes: readonly SystemRoute[];
}

export interface PresentationPlan {
    readonly status: 'ready' | 'rejected';
    readonly turn: Turn<never>;
    readonly adoption: PresentationAdoption;
}

export interface NativeTool {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: JsonObject;
    readonly route?: BusinessToolRoute;
}

export interface PtcTool extends BusinessToolRoute {
    readonly name: string;
    readonly description: string;
    readonly businessSchema: JsonObject;
}

interface ExcludedTool { readonly name: string; readonly issue?: Issue }
interface AppPresentationSelection {
    readonly appId: AppID;
    readonly instanceId: string;
    readonly layout?: ReadonlyMap<string, ViewPresentation>;
    readonly viewGrants?: readonly ViewGrant[];
}

export const inspectRefSchema = copyJson({
    type: 'object', additionalProperties: false, required: ['address', 'mode'],
    properties: {
        address: { type: 'string', description: 'Bare app_id.view_id.ref_id address with an optional field or index path (without any :Type link suffix).' },
        mode: { type: 'string', enum: ['schema', 'value'], description: 'Use "schema" for the root schema and requested path, or "value" for the frozen JSON value at that address.' },
    },
}, INVOCATION_INPUT_LIMITS) as JsonObject;

const instanceKey = (appId: AppID, instanceId: string) => JSON.stringify([appId, instanceId]);
export const PRESENTATION_WIRE_LIMITS = { ...INVOCATION_INPUT_LIMITS, maxCanonicalBytes: 1024 * 1024 };

function invalidSelection(path: string, message: string): never {
    throw new SnapshotDataError('TURN_SELECTION_INVALID', path, message);
}

function appSelection(item: AppPresentationSelection, path: string) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) invalidSelection(path, 'Provide an App selection object.');
    let fields: PropertyDescriptorMap;
    try { fields = Object.getOwnPropertyDescriptors(item); }
    catch { return invalidSelection(path, 'Read the App selection as data properties.'); }
    for (const key of Reflect.ownKeys(fields)) {
        if (typeof key !== 'string') invalidSelection(path, 'App selection fields must have string names.');
        if (!['appId', 'instanceId', 'layout', 'viewGrants'].includes(key)) invalidSelection(path + '.' + key, 'Unexpected App selection field.');
        const field = fields[key]!;
        if (!field.enumerable || !('value' in field)) invalidSelection(path + '.' + key, 'Provide an enumerable data property.');
    }
    const appId: unknown = fields.appId?.value, instanceId: unknown = fields.instanceId?.value;
    if (typeof appId !== 'string' || !appId) invalidSelection(path + '.appId', 'Choose an observed App.');
    if (typeof instanceId !== 'string' || !instanceId) invalidSelection(path + '.instanceId', 'Choose the original observed instance.');
    const layout: unknown = fields.layout?.value;
    return { appId: appId as AppID, instanceId, layout,
        viewGrants: fields.viewGrants?.value as AppPresentationSelection['viewGrants'] };
}

function viewPresentation(value: unknown, path: string): ViewPresentation {
    if (value === null || typeof value !== 'object') invalidSelection(path, 'Provide a View presentation object.');
    let fields: PropertyDescriptorMap;
    try { fields = Object.getOwnPropertyDescriptors(value); }
    catch { return invalidSelection(path, 'Read the View presentation as data properties.'); }
    const kind: unknown = fields.kind?.value;
    if (kind !== 'body' && kind !== 'omitted' && kind !== 'hint' && kind !== 'collapsed')
        invalidSelection(path, 'Choose body, hint, collapsed or omitted.');
    const detail = kind === 'hint' ? 'text' : kind === 'collapsed' ? 'note' : undefined;
    for (const key of Reflect.ownKeys(fields)) {
        if (key !== 'kind' && key !== detail) invalidSelection(path, 'Provide only the fields for the selected View presentation.');
        const field = fields[key]!;
        if (!field.enumerable || !('value' in field)) invalidSelection(path, 'Provide enumerable View presentation data properties.');
    }
    const text: unknown = detail === undefined ? undefined : fields[detail]?.value;
    if (text !== undefined && typeof text !== 'string') invalidSelection(path, `Provide ${detail} as a string.`);
    if (kind === 'hint') return { kind, text };
    if (kind === 'collapsed') return { kind, note: text };
    return { kind };
}

function viewLayout(request: unknown, views: readonly ViewSnapshot[], path: string) {
    if (request === undefined) return undefined;
    let entries: IterableIterator<[unknown, unknown]>;
    // Read actual Map entries without calling methods supplied by the caller.
    try { entries = Map.prototype.entries.call(request); }
    catch { return invalidSelection(path, 'Provide a Map of View openings to presentations.'); }
    const openings = new Set(views.map(view => view.viewInstanceId));
    const layout = new Map<string, ViewPresentation>();
    for (const [id, value] of entries) {
        if (typeof id !== 'string' || !openings.has(id) || layout.has(id))
            invalidSelection(path, 'Choose each opening from the original App observation at most once.');
        layout.set(id, viewPresentation(value, path));
    }
    return layout;
}

/** Validate a choice against the complete authorized observation before applying the layout. */
function viewGrants(request: readonly ViewGrant[] | undefined, views: readonly ViewSnapshot[], path: string) {
    if (request === undefined) return undefined;
    const copied = copyWireJson(request, PRESENTATION_WIRE_LIMITS) as unknown as readonly ViewGrant[];
    if (!Array.isArray(copied)) invalidSelection(path, 'Provide an array of View grants.');
    const original = new Map(views.map(view => [view.id, new Set(view.toolIds)]));
    const grants = new Map<string, readonly string[]>();
    for (const [index, choice] of copied.entries()) {
        const itemPath = path + '[' + index + ']';
        if (!choice || Object.keys(choice).length !== 2 || typeof choice.viewId !== 'string' || !Array.isArray(choice.toolIds))
            invalidSelection(itemPath, 'Provide a viewId and a toolIds array.');
        const tools = original.get(choice.viewId);
        if (!tools || grants.has(choice.viewId) || new Set(choice.toolIds).size !== choice.toolIds.length ||
            choice.toolIds.some((id: string) => !tools.has(id)))
            invalidSelection(itemPath, 'Choose each authorized View and its eligible Tools at most once.');
        grants.set(choice.viewId, choice.toolIds);
    }
    return grants;
}

function parseEntrances(request: readonly ToolEntrance[] | undefined): readonly ToolEntrance[] {
    if (request === undefined) return ['native'];
    const copied = copyWireJson(request, PRESENTATION_WIRE_LIMITS);
    if (!Array.isArray(copied)) invalidSelection('$.entrances', 'Provide an array of enabled entrances.');
    const seen = new Set<ToolEntrance>();
    for (const [index, entry] of copied.entries()) {
        if ((entry !== 'native' && entry !== 'ptc') || seen.has(entry))
            invalidSelection(`$.entrances[${index}]`, 'Choose each entrance ("native" or "ptc") at most once.');
        seen.add(entry);
    }
    return (['native', 'ptc'] as const).filter(item => seen.has(item));
}

function excludedIssues(request: readonly ExcludedTool[] | undefined) {
    const exclusions = new Map<string, Issue>();
    if (request === undefined) return exclusions;
    const copied = copyWireJson(request, PRESENTATION_WIRE_LIMITS) as unknown as readonly ExcludedTool[];
    if (!Array.isArray(copied)) invalidSelection('$.excludedTools', 'Provide an array of excluded Tools.');
    for (const [index, entry] of copied.entries()) {
        const path = '$.excludedTools[' + index + ']';
        if (!entry || typeof entry.name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(entry.name) || entry.name.length > 256 ||
            Object.keys(entry).some(key => key !== 'name' && key !== 'issue') || exclusions.has(entry.name))
            invalidSelection(path, 'Choose each excluded business or standard system Tool by its name once.');
        const issue = entry.issue;
        if (issue !== undefined && (!issue || typeof issue.code !== 'string' || !issue.code || typeof issue.message !== 'string' ||
            (issue.path !== undefined && typeof issue.path !== 'string') ||
            Object.keys(issue).some(key => key !== 'code' && key !== 'message' && key !== 'path')))
            invalidSelection(path + '.issue', 'Provide an Issue with code, message and optional path.');
        exclusions.set(entry.name, issue ?? { code: 'MODEL_TOOL_EXCLUDED', message: 'The Host excluded this Tool.' });
    }
    return exclusions;
}

export function toolReceivers(views: readonly DeliveredView[]) {
    const tools = new Map<string, Set<string>>();
    for (const view of views) {
        for (const toolId of view.toolIds) {
            const receivers = tools.get(toolId);
            if (receivers) receivers.add(view.viewId);
            else tools.set(toolId, new Set([view.viewId]));
        }
    }
    return tools;
}

function routeOf(source: { appId: AppID; instanceId: string }, tool: ToolDescriptor): BusinessToolRoute {
    return { ...source, toolId: tool.id, multiplicity: tool.multiplicity };
}

function describeTool(appId: AppID, tool: ToolDescriptor) {
    return tool.description + '\nApp ID ' + appId + ', view_type ' + tool.viewType + ' (' + tool.multiplicity + ').';
}

export function projectDesktop(input: {
    turn: Turn<never>;
    apps: readonly AppPresentationSelection[];
    catalog: readonly CatalogEntry[];
    capabilities: readonly DesktopCapability[];
    entrances?: readonly ToolEntrance[];
    includeInstruction?: boolean;
    compact?: boolean;
    requiredCapabilities?: readonly DesktopCapability[];
    checkTool?: (name: string, schema: NativeTool['inputSchema'], source?: PresentedRef['source']) => Issue | undefined;
    excludedTools?: readonly ExcludedTool[];
    desktopSuffix?: string;
    emptyCatalogText?: string;
}) {
    const turn = input.turn;
    const outcomes = turn?.readObservations?.();
    if (!outcomes) throw new SnapshotDataError('TURN_NOT_ACTIVE', '$.turn', 'Use a Preparing turn with a settled observation.');
    const entrances = parseEntrances(input.entrances);
    const hasNative = entrances.includes('native');
    const hasPtc = entrances.includes('ptc');
    const original = new Map(outcomes.map(outcome => {
        const source = outcome.status === 'observed' ? outcome.observation : outcome;
        return [instanceKey(source.appId, source.instanceId), outcome] as const;
    }));
    const catalogIds = new Set<string>();
    for (const { app } of input.catalog) {
        if (catalogIds.has(app.installationId)) invalidSelection('$.catalog', 'Choose each installation once.');
        catalogIds.add(app.installationId);
    }
    const running = new Map(input.catalog.flatMap(entry => entry.app.status === 'running'
        ? [[instanceKey(entry.app.appId, entry.app.instanceId), entry] as const] : []));
    const samples = input.apps.flatMap((item, index) => {
        const path = `$.apps[${index}]`;
        const { appId, instanceId, layout: requestedLayout, viewGrants: requestedGrants } = appSelection(item, path);
        const key = instanceKey(appId, instanceId);
        const outcome = original.get(key);
        if (!outcome) invalidSelection(path, 'Choose each original observed App identity at most once.');
        original.delete(key);
        const observedViews = outcome.status === 'observed' ? outcome.observation.views : [];
        const layout = viewLayout(requestedLayout, observedViews, path + '.layout');
        const grants = viewGrants(requestedGrants, observedViews, path + '.viewGrants');
        if (!entrances.length && grants && [...grants.values()].some(toolIds => toolIds.length > 0))
            invalidSelection(path + '.viewGrants', 'Enable at least one entrance to grant business Tools.');
        const entry = running.get(key);
        return entry && outcome.status === 'observed' ? [{ observation: outcome.observation, layout, entry, grants }] : [];
    });
    const exclusions = excludedIssues(input.excludedTools);
    const remainingExclusions = new Set(exclusions.keys());
    for (const name of Object.values(DESKTOP_TOOL_NAMES)) remainingExclusions.delete(name);
    const issues: { appId: AppID; instanceId: string; issue: Issue & { readonly toolId?: string } }[] = [];
    const business: NativeTool[] = [];
    const ptcTools: PtcTool[] = [];
    let hasCollision = false;
    const plans = samples.flatMap(({ observation, layout, entry, grants }) => {
        const { appId, instanceId } = observation;
        for (const tool of observation.tools) remainingExclusions.delete(appId + '-' + tool.viewType + '-' + tool.name);
        if (entry.expanded === false) return [];
        const pages = observation.views.map(view => ({
            view, presentation: layout?.get(view.viewInstanceId) ?? { kind: 'body' } as const,
        }));
        const bodies = input.compact ? [] : pages.filter(({ presentation }) => presentation.kind === 'body').map(({ view }) => view);
        const bodyIds = new Set(bodies.map(view => view.id));
        const refs = observation.refs.filter(ref => bodyIds.has(ref.viewId));
        const source = { appId, instanceId };
        const requested: DeliveredView[] = bodies.map(view => ({ viewId: view.id,
            toolIds: !entrances.length ? [] : grants === undefined ? view.toolIds : grants.get(view.id) ?? [],
        }));
        const receivers = toolReceivers(requested);
        const candidateTools = observation.tools.filter(tool => receivers.has(tool.id));
        const pendingNative = new Map<string, { readonly name: string; readonly tool: ToolDescriptor; readonly inputSchema: JsonObject; readonly route: BusinessToolRoute }>();
        const pendingPtc = new Map<string, { readonly name: string; readonly tool: ToolDescriptor; readonly route: BusinessToolRoute }>();
        const reportedExcluded = new Set<string>();
        if (hasNative) {
            const named = projectToolNames([{ appId, tools: candidateTools }], 'native')[0]!;
            if (named.status === 'rejected') {
                issues.push({ appId, instanceId, issue: named.issue });
                hasCollision = true;
            } else {
                for (const issue of named.excluded) {
                    reportedExcluded.add(issue.toolId);
                    issues.push({ appId, instanceId, issue });
                }
                for (const [name, tool] of named.tools) {
                    const route = routeOf(source, tool);
                    const excluded = exclusions.get(name);
                    if (excluded) {
                        issues.push({ appId, instanceId, issue: { ...excluded, toolId: tool.id } });
                        continue;
                    }
                    let issue: Issue | undefined;
                    try {
                        const inputSchema = projectNativeToolSchema(tool);
                        issue = input.checkTool?.(name, inputSchema, source);
                        if (!issue) pendingNative.set(tool.id, { name, tool, inputSchema, route });
                    } catch (error) {
                        if (!(error instanceof ModelToolSchemaError)) throw error;
                        issue = { code: error.code, message: name + ': ' + error.message, path: error.path };
                    }
                    if (issue) issues.push({ appId, instanceId, issue: { ...issue, toolId: tool.id,
                        message: 'Native Tool Calling could not present this tool. ' + issue.message } });
                }
            }
        }
        if (hasPtc) {
            const named = projectToolNames([{ appId, tools: candidateTools }], 'ptc')[0]!;
            if (named.status === 'rejected') {
                issues.push({ appId, instanceId, issue: named.issue });
                hasCollision = true;
            } else {
                for (const issue of named.excluded) {
                    if (!reportedExcluded.has(issue.toolId)) issues.push({ appId, instanceId, issue });
                }
                for (const [name, tool] of named.tools) {
                    if (!hasNative) {
                        const excluded = exclusions.get(name);
                        if (excluded) {
                            issues.push({ appId, instanceId, issue: { ...excluded, toolId: tool.id } });
                            continue;
                        }
                    }
                    pendingPtc.set(tool.id, { name, tool, route: routeOf(source, tool) });
                }
            }
        }
        const delivered = new Set<string>();
        if (entrances.length) {
            for (const tool of candidateTools) {
                if ((!hasNative || pendingNative.has(tool.id)) && (!hasPtc || pendingPtc.has(tool.id))) {
                    delivered.add(tool.id);
                }
            }
        }
        for (const [toolId, { name, tool, inputSchema, route }] of pendingNative) {
            if (delivered.has(toolId)) business.push({ name, description: describeTool(appId, tool), inputSchema, route });
        }
        for (const [toolId, { name, tool, route }] of pendingPtc) {
            if (delivered.has(toolId)) ptcTools.push({ name, description: describeTool(appId, tool), ...route, businessSchema: tool.inputSchema });
        }
        const viewChoices = requested.map(view => ({ viewId: view.viewId,
            toolIds: view.toolIds.filter(id => delivered.has(id)),
        }));
        return [{ source, appName: entry.app.name, installationId: entry.app.installationId, pages, viewChoices, refs,
            namesById: new Map(observation.tools.map(tool => [tool.id, tool.name])) }];
    });
    if (remainingExclusions.size) invalidSelection('$.excludedTools',
        'Unknown business or standard system Tool ' + JSON.stringify(remainingExclusions.values().next().value) + '.');

    const refs: PresentedRef[] = plans.flatMap(plan => plan.refs.map(ref => ({ source: plan.source, ref })));
    const systemIssues: { name: string; issue: Issue; required: boolean }[] = [];
    const tools = [...business];
    const openTargets = input.catalog.flatMap(({ app }) => app.status === 'registered'
        ? [{ installationId: app.installationId, registrationId: app.registrationId }] : []);
    const appTargets = input.catalog.flatMap(({ app, expanded }) => app.status === 'registered' ? [] : [{
        status: app.status, expanded, target: { installationId: app.installationId, appId: app.appId, instanceId: app.instanceId },
    }]);
    const viewTargets = plans.flatMap(({ source, installationId, pages }) => pages.flatMap(({ view, presentation }) => view.static ? [] : [{
        collapsed: presentation.kind === 'collapsed', target: { ...source, installationId, viewId: view.id, viewInstanceId: view.viewInstanceId },
    }]));
    const systemCandidates: SystemRoute[] = [
        { name: 'system-open_app', targets: openTargets },
        { name: 'system-close_app', targets: appTargets.map(({ target }) => target) },
        { name: 'system-collapse_app', targets: appTargets.filter(item => item.status === 'running' && item.expanded !== false).map(item => item.target) },
        { name: 'system-expand_app', targets: appTargets.filter(item => item.status === 'running' && item.expanded === false).map(item => item.target) },
        { name: 'system-collapse_view', targets: viewTargets.filter(item => !item.collapsed).map(item => item.target) },
        { name: 'system-expand_view', targets: viewTargets.filter(item => item.collapsed).map(item => item.target) },
        ...(plans.some(({ pages }) => pages.some(({ view }) => view.canClose)) ? [{ name: 'system-close_view' as const }] : []),
        ...(refs.length ? [{ name: 'system-inspect_ref' as const }] : []),
    ];
    const systemRoutes: SystemRoute[] = [];
    const capabilities = new Set(input.capabilities);
    if (capabilities.size || input.catalog.length || samples.length) { capabilities.add('open'); capabilities.add('close'); }
    const required = new Set<DesktopCapability>(['open', 'close', ...input.requiredCapabilities ?? []]);
    const requiredNames = new Set<string>([...required].map(key => DESKTOP_TOOL_NAMES[key]));
    const consider = (tool: NativeTool) => {
        const issue = exclusions.get(tool.name) ?? input.checkTool?.(tool.name, tool.inputSchema);
        if (issue) systemIssues.push({ name: tool.name, issue, required: requiredNames.has(tool.name) });
        else tools.push(tool);
        return !issue;
    };
    const available = new Set<string>([...capabilities].map(key => DESKTOP_TOOL_NAMES[key]));
    for (const route of systemCandidates) {
        if (!available.has(route.name) || ('targets' in route && !route.targets.length &&
            route.name !== DESKTOP_TOOL_NAMES.open && route.name !== DESKTOP_TOOL_NAMES.close)) continue;
        if (consider(SYSTEM_TOOLS[route.name])) systemRoutes.push(route);
    }
    if (available.has(DESKTOP_TOOL_NAMES.readWindowBudget)) consider(SYSTEM_TOOLS[DESKTOP_TOOL_NAMES.readWindowBudget]);
    const offered = new Set(tools.map(({ name }) => name));
    const action = (key: DesktopCapability) => offered.has(DESKTOP_TOOL_NAMES[key]);
    const apps: DeliveredApp[] = plans.flatMap(({ source, viewChoices, refs, pages }) => {
        const closeViewIds = action('closeView') ? pages.filter(({ view }) => view.canClose).map(({ view }) => view.id) : [];
        if (!viewChoices.length && !closeViewIds.length) return [];
        return [{
            ...source, views: viewChoices, closeViewIds,
            refs: refs.map(({ viewId, refId }) => ({ viewId, refId })),
        }];
    });
    const adoption = copyWireJson({ entrances, apps, systemRoutes }, PRESENTATION_WIRE_LIMITS) as unknown as PresentationAdoption;

    const views = input.compact ? [] : plans.flatMap(({ source, appName, pages, namesById, viewChoices }) => {
        const choices = new Map(viewChoices.map(view => [view.viewId, view]));
        return pages.flatMap(({ view, presentation }) => {
            if (presentation.kind === 'omitted') return [];
            const { id: viewId, viewInstanceId } = view;
            const markup = presentation.kind === 'body' ? view.body
                : presentation.kind === 'collapsed' ? collapsedWindowText(presentation.note ?? '')
                : presentation.text ?? 'This View is open. Its body is omitted this turn for the model context budget.';
            const choice = choices.get(viewId);
            const granted = choice && new Set(choice.toolIds);
            const tools = !view.static && granted ? view.toolIds.filter(id => granted.has(id)).map(id => namesById.get(id)!) : undefined;
            const content = buildViewMessageMarkup({ appId: source.appId, appName, viewId, viewType: view.type, viewName: view.name, markup, tools });
            return [{
                ...source, viewId, viewInstanceId, content, kind: presentation.kind,
                ...(view.static && presentation.kind === 'body' ? { static: true as const } : {}),
            }];
        });
    });

    const plansByInstance = new Map(plans.map(plan => [instanceKey(plan.source.appId, plan.source.instanceId), plan]));
    const directory = input.catalog.map(({ app, expanded, note, issue }, index) => {
        const plan = app.status === 'running' ? plansByInstance.get(instanceKey(app.appId, app.instanceId)) : undefined;
        const appCollapsed = app.status === 'running' && expanded === false;
        const diagnostic = issue ?? app.issue;
        const diagnostics = [...(diagnostic ? [diagnostic] : []),
            ...issues.filter(item => app.status === 'running' && item.appId === app.appId && item.instanceId === app.instanceId)
                .map(item => item.issue)];
        const path = '$.catalog[' + index + ']';
        if (diagnosticXmlText(app.installationId) !== app.installationId)
            throw new SnapshotDataError('SNAPSHOT_INVALID', path + '.installationId', 'Installation ID cannot be represented in the Desktop.');
        if (app.appId !== undefined && !isInstanceName(app.appId))
            throw new SnapshotDataError('SNAPSHOT_INVALID', path + '.appId', 'Invalid App ID.');
        const appActions: readonly DesktopCapability[] = app.status === 'registered' ? ['open'] :
            app.status === 'running' ? [appCollapsed ? 'expand' : 'collapse', 'close'] : ['close'];
        const actions = appActions.filter(action).join(', ');
        return [
            `${index + 1}. ${escapeXmlText(app.name)}`, `    - installation_id: ${escapeXmlText(app.installationId)}`,
            ...(app.appId ? [`    - app_id: ${app.appId}`] : []),
            `    - Status: ${app.status}${appCollapsed ? ' (minimized)' : ''}`,
            ...(actions ? [`    - Actions: ${actions}`] : []),
            ...(appCollapsed && !input.compact ? ['    - ' + escapeXmlText(collapsedWindowText(note ?? ''))] : []),
            ...(!input.compact ? [`    - What it is: ${escapeXmlText(app.whatItIs || app.description || 'Not provided')}`,
                `    - When to use: ${escapeXmlText(app.whenToUse || 'Not provided')}`] : []),
            ...diagnostics.map(item => {
                const path = item.path ? ` (at ${escapeXmlText(item.path)})` : '';
                const tool = 'toolId' in item && typeof item.toolId === 'string' ? ` [Tool ${escapeXmlText(item.toolId)}]` : '';
                return `    - Semantic status: ${escapeXmlText(item.code)}: ${escapeXmlText(item.message)}${path}${tool}`;
            }),
            ...(plan?.pages ?? []).map(({ view, presentation }, viewIndex) => {
                const folded = presentation.kind === 'collapsed';
                const viewActions = [];
                if (!view.static && action(folded ? 'expandView' : 'collapseView')) viewActions.push(folded ? 'expand' : 'collapse');
                if (view.canClose && action('closeView')) viewActions.push('close');
                if (!isInstanceName(view.id))
                    throw new SnapshotDataError('SNAPSHOT_INVALID', `${path}.views[${viewIndex}].id`, 'Invalid View ID.');
                const name = escapeXmlAttribute(view.name).replace(/[\\`'*_[\]()~!|/\u007f-\u009f\u2028\u2029]/g, char =>
                    '&#' + char.charCodeAt(0) + ';');
                return `    - view_id: ${view.id} [${folded ? 'collapsed' : 'open'}${viewActions.length ? '; ' + viewActions.join(', ') : ''}] view_name: "${name}"`;
            }),
        ].join('\n');
    });
    const desktop = '<desktop>\n\n## Installed TUI Applications\n' +
        (directory.length ? directory.join('\n') : escapeXmlText(input.emptyCatalogText ?? '- No applications installed.')) +
        (input.desktopSuffix === undefined ? '' : escapeXmlText(input.desktopSuffix)) + '\n\n</desktop>';
    if (!turn.readObservations()) throw new SnapshotDataError('TURN_NOT_ACTIVE', '$.turn', 'The Preparing turn is no longer available.');
    return Object.freeze({ views, desktop, instruction: input.compact || input.includeInstruction === false ? undefined : DEFAULT_AOTUI_SYSTEM_INSTRUCTION,
        turn, adoption, tools, ptcTools, issues, systemIssues, refs,
        status: hasCollision || systemIssues.some(issue => issue.required) ? 'rejected' as const : 'ready' as const });
}

function systemTool(key: DesktopCapability, description: string, properties: JsonObject, required = Object.keys(properties)): NativeTool {
    return Object.freeze({ name: DESKTOP_TOOL_NAMES[key], description,
        inputSchema: copyJson({ type: 'object', properties, required, additionalProperties: false }, INVOCATION_INPUT_LIMITS) as JsonObject });
}

const appFields = { app_id: { type: 'string' } };
const viewFields = { ...appFields, view_id: { type: 'string' } };
const noteField = { type: 'string', description: 'Note to show in place of the content. Use an empty string for no note.' };
const retainedNoteField = {
    type: 'string',
    description: 'Required non-empty note extracting key facts, decisions, paths, IDs, or details from this View that remain useful for later work before closing removes it from context. If nothing needs to be kept, briefly state why (empty or whitespace-only strings are rejected).',
};

export const SYSTEM_TOOLS = Object.freeze({
    'system-open_app': systemTool('open', 'Start an application using its installation_id from the Desktop.', { installation_id: { type: 'string' } }),
    'system-close_app': systemTool('close', 'Close the current application selected by app_id.', appFields),
    'system-collapse_app': systemTool('collapse', 'Collapse an application. Keep an optional note in its place.', { ...appFields, note: noteField }, ['app_id']),
    'system-expand_app': systemTool('expand', 'Expand a collapsed application. The next request shows what fits its budget.', appFields),
    'system-collapse_view': systemTool('collapseView', 'Collapse an open ordinary View and optionally leave a note.', { ...viewFields, note: noteField }, ['app_id', 'view_id']),
    'system-expand_view': systemTool('expandView', 'Expand a collapsed ordinary View. The next request shows what fits its budget.', viewFields),
    'system-close_view': systemTool(
        'closeView',
        'Ask an independently closable View to close, including when collapsed. Because closing removes the View from context, extract any information needed for later work into retained_note first.',
        { ...viewFields, retained_note: retainedNoteField },
    ),
    'system-inspect_ref': Object.freeze({ name: DESKTOP_TOOL_NAMES.inspectRef,
        description: 'Inspect a selected Ref using its bare address (app_id.view_id.ref_id with an optional field or index path, without any :Type link suffix). Use mode "schema" to return the Ref’s root schema and requested path, or mode "value" to read the frozen JSON value at that address. Direct model reads over 32 KiB return a bounded hint instead of the full payload.',
        inputSchema: inspectRefSchema }),
    'system-read_window_budget': systemTool('readWindowBudget', 'Read one page of the window budget report for this conversation.',
        { report_id: { type: 'string' }, page: { type: 'integer', minimum: 1 } }),
});

/** Capture exact system input from the selected fixed standard, before any Host action. */
export function captureSystemInput(tool: Pick<NativeTool, 'inputSchema'>, input: unknown):
    { status: 'ready'; value: JsonObject } | { status: 'rejected'; issue: Issue } {
    const invalid = (path: string, message = 'Input does not match the original system Tool schema.'): { status: 'rejected'; issue: Issue } =>
        ({ status: 'rejected', issue: { code: 'INVALID_SYSTEM_INPUT', path, message } });
    let value: JsonValue;
    try { value = copyJson(input, INVOCATION_INPUT_LIMITS); } catch { return invalid('$'); }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return invalid('$');
    const fields = value as JsonObject;
    const properties = tool.inputSchema.properties as Readonly<Record<string, Record<string, JsonValue>>>;
    const required = tool.inputSchema.required as readonly string[];
    for (const name of required) if (!Object.hasOwn(fields, name)) return invalid('$.' + name);
    for (const [name, field] of Object.entries(fields)) {
        const rule = Object.hasOwn(properties, name) ? properties[name] : undefined;
        if (!rule || (rule.type === 'string' && typeof field !== 'string') ||
            (rule.type === 'integer' && (typeof field !== 'number' || !Number.isSafeInteger(field) || typeof rule.minimum === 'number' && field < rule.minimum)) ||
            (Array.isArray(rule.enum) && !rule.enum.includes(field))) return invalid('$.' + name);
        if (name === 'address' && (typeof field !== 'string' || !parseRefAddress(field))) return invalid('$.address');
        if (name === 'retained_note' && (typeof field !== 'string' || field.trim().length === 0))
            return invalid('$.retained_note', 'Provide a non-empty retained_note extracting useful information from this View before closing (or briefly state why nothing needs to be kept).');
    }
    return { status: 'ready', value: fields };
}
