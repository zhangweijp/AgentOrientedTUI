import { copyJson, isInstanceName, SnapshotDataError } from '@aotui/core';
import { getTurnObservations, INVOCATION_INPUT_LIMITS, parseRefAddress } from '@aotui/core/host';
import type { AppID, Invocation, Issue, JsonObject, JsonValue, Turn, TurnSelection } from '@aotui/core';
import type { AppDiscoveryInfo } from '../spi/runtime/kernel.interface.js';
import { DESKTOP_TOOL_NAMES, projectNativeToolNames } from './public-tool-name.js';
import { DEFAULT_AOTUI_SYSTEM_INSTRUCTION } from './system-instruction.js';
import { ModelToolSchemaError, projectNativeToolSchema, type PresentedRef } from './tool-projection.js';
import { buildViewMessageMarkup, collapsedWindowText, diagnosticXmlText, escapeXmlText } from './view-message.js';

export type ViewPresentation = { kind: 'body' } | { kind: 'omitted' } | { kind: 'hint'; text?: string } |
    { kind: 'collapsed'; note?: string };
export type DesktopCapability = keyof typeof DESKTOP_TOOL_NAMES;

interface CatalogEntry {
    readonly app: AppDiscoveryInfo;
    readonly expanded?: boolean;
    readonly note?: string;
    readonly issue?: Issue;
}

export interface CloseViewRoute {
    readonly appId: AppID;
    readonly viewId: string;
}

export interface NativeTool {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: JsonObject;
    readonly route?: {
        readonly appId: AppID;
        readonly toolId: string;
        readonly multiplicity: 'single' | 'multiple';
        readonly businessSchema: JsonObject;
    };
}

export const inspectRefSchema = {
    type: 'object', additionalProperties: false, required: ['address', 'mode'],
    properties: {
        address: { type: 'string', description: 'Complete $ref.app_id.view_id.ref_id address, with an optional path.' },
        mode: { type: 'string', enum: ['schema', 'value'], description: 'Read the declared structure or a public value from this turn.' },
    },
} as const satisfies NativeTool['inputSchema'];

const instanceKey = (appId: AppID, instanceId: string) => JSON.stringify([appId, instanceId]);

export function projectDesktop(input: {
    turn: Turn<never>;
    apps: readonly { appId: AppID; instanceId: string; layout?: ReadonlyMap<string, ViewPresentation> }[];
    catalog: readonly CatalogEntry[];
    capabilities: readonly DesktopCapability[];
    includeInstruction?: boolean;
    compact?: boolean;
    requiredCapabilities?: readonly DesktopCapability[];
    checkTool?: (name: string, schema: NativeTool['inputSchema'], source?: PresentedRef['source']) => Issue | undefined;
    desktopSuffix?: string;
    emptyCatalogText?: string;
}) {
    const turn = input.turn;
    const outcomes = getTurnObservations(turn);
    if (!outcomes) throw new SnapshotDataError('TURN_NOT_ACTIVE', '$.turn', 'Use a Preparing turn with a settled observation.');
    const original = new Map(outcomes.map(outcome => {
        const source = outcome.status === 'observed' ? outcome.observation : outcome;
        return [instanceKey(source.appId, source.instanceId), outcome] as const;
    }));
    const running = new Map(input.catalog.flatMap(entry => entry.app.status === 'running'
        ? [[instanceKey(entry.app.appId, entry.app.instanceId), entry] as const] : []));
    const samples = input.apps.flatMap(({ appId, instanceId, layout }, index) => {
        const key = instanceKey(appId, instanceId);
        const outcome = original.get(key);
        if (!outcome) throw new SnapshotDataError('TURN_SELECTION_INVALID', `$.apps[${index}]`,
            'Choose each original observed App identity at most once.');
        original.delete(key);
        if (layout?.size && outcome.status === 'observed') {
            const openings = new Set(outcome.observation.views.map(view => view.viewInstanceId));
            for (const id of layout.keys()) {
                if (!openings.has(id)) throw new SnapshotDataError('TURN_SELECTION_INVALID', `$.apps[${index}].layout`,
                    'Choose an opening from the original App observation.');
            }
        }
        const entry = running.get(key);
        return entry && outcome.status === 'observed' ? [{ observation: outcome.observation, layout, entry }] : [];
    });
    const names = projectNativeToolNames(samples.map(({ observation }) => observation));
    const issues: { appId: AppID; instanceId: string; issue: Issue & { readonly toolId?: string } }[] = [];
    const business: NativeTool[] = [];
    let hasCollision = false;
    const plans = samples.flatMap(({ observation, layout, entry }, index) => {
        const { appId, instanceId } = observation;
        const named = names[index]!;
        if (named.status === 'rejected') {
            issues.push({ appId, instanceId, issue: named.issue });
            hasCollision = true;
            return [];
        }
        if (entry.expanded === false) return [];
        const pages = observation.views.map(view => ({
            view, presentation: layout?.get(view.viewInstanceId) ?? { kind: 'body' } as const,
        }));
        const bodies = input.compact ? [] : pages.filter(({ presentation }) => presentation.kind === 'body').map(({ view }) => view);
        const bodyIds = new Set(bodies.map(view => view.id));
        const enabledTools = new Set(bodies.flatMap(view => view.toolIds));
        const refs = observation.refs.filter(ref => bodyIds.has(ref.viewId));
        const toolIds: string[] = [];
        const source = { appId, instanceId };
        for (const issue of named.excluded) {
            if (enabledTools.has(issue.toolId)) issues.push({ appId, instanceId, issue });
        }
        for (const [name, tool] of named.tools) {
            if (!enabledTools.has(tool.id)) continue;
            let issue: Issue | undefined;
            try {
                const inputSchema = projectNativeToolSchema(tool);
                issue = input.checkTool?.(name, inputSchema, source);
                if (!issue) {
                    business.push({ name, description: tool.description + '\nApp ID ' + appId +
                        ', view_type ' + tool.viewType + ' (' + tool.multiplicity + ').', inputSchema,
                        route: { appId, toolId: tool.id, multiplicity: tool.multiplicity, businessSchema: tool.inputSchema } });
                    toolIds.push(tool.id);
                }
            } catch (error) {
                if (!(error instanceof ModelToolSchemaError)) throw error;
                issue = { code: error.code, message: name + ': ' + error.message, path: error.path };
            }
            if (issue) issues.push({ appId, instanceId, issue: { ...issue, toolId: tool.id } });
        }
        return [{ source, appName: entry.app.name, pages, bodyIds, refs, toolIds }];
    });

    const refs: PresentedRef[] = plans.flatMap(plan => plan.refs.map(ref => ({ source: plan.source, ref })));
    const closeCandidates = plans.flatMap(({ source, pages }) => pages.filter(({ view }) => view.canClose)
        .map(({ view }): CloseViewRoute => ({ appId: source.appId, viewId: view.id })));
    const pageActions = plans.flatMap(({ pages }) => pages.filter(({ view }) => !view.static));
    const controls = {
        hasRefs: refs.length > 0,
        hasCloses: closeCandidates.length > 0,
        hasExpandedView: pageActions.some(({ presentation }) => presentation.kind !== 'collapsed'),
        hasCollapsedView: pageActions.some(({ presentation }) => presentation.kind === 'collapsed'),
    };
    const systemIssues: { name: string; issue: Issue; required: boolean }[] = [];
    const tools = [...business];
    const capabilities = new Set(input.capabilities);
    if (capabilities.size || input.catalog.length || samples.length) { capabilities.add('open'); capabilities.add('close'); }
    const required = new Set<DesktopCapability>(['open', 'close', ...input.requiredCapabilities ?? []]);
    const requiredNames = new Set<string>([...required].map(key => DESKTOP_TOOL_NAMES[key]));
    for (const tool of systemTools(input.catalog, capabilities, controls)) {
        const issue = input.checkTool?.(tool.name, tool.inputSchema);
        if (issue) systemIssues.push({ name: tool.name, issue, required: requiredNames.has(tool.name) });
        else tools.push(tool);
    }
    const offered = new Set(tools.map(({ name }) => name));
    const action = (key: DesktopCapability) => offered.has(DESKTOP_TOOL_NAMES[key]);
    const closeRoutes = action('closeView') ? closeCandidates : [];
    const selection = Object.freeze({ turn, apps: plans.flatMap(({ source, bodyIds, refs, toolIds, pages }) => {
        const closeViewIds = action('closeView') ? pages.filter(({ view }) => view.canClose).map(({ view }) => view.id) : [];
        if (!bodyIds.size && !closeViewIds.length) return [];
        return [{
            ...source, viewIds: [...bodyIds], toolIds, closeViewIds,
            refs: refs.map(({ viewId, refId, consumers }) => ({
                viewId, refId, ...(consumers === undefined ? {} : { consumers }),
            })),
        }];
    }) }) satisfies TurnSelection;

    const views = input.compact ? [] : plans.flatMap(({ source, appName, pages }) =>
        pages.flatMap(({ view, presentation }) => {
            if (presentation.kind === 'omitted') return [];
            const { id: viewId, viewInstanceId } = view;
            const markup = presentation.kind === 'body' ? view.body
                : presentation.kind === 'collapsed' ? collapsedWindowText(presentation.note ?? '')
                : presentation.text ?? 'This View is open. Its body is omitted this turn for the model context budget.';
            const content = buildViewMessageMarkup({ appId: source.appId, appName, viewId, viewType: view.type, markup });
            return [{
                ...source, viewId, viewInstanceId, content, kind: presentation.kind,
                ...(view.static && presentation.kind === 'body' ? { static: true as const } : {}),
            }];
        }));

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
                return `    - view_id: ${view.id} [${folded ? 'collapsed' : 'open'}${viewActions.length ? '; ' + viewActions.join(', ') : ''}]`;
            }),
        ].join('\n');
    });
    const desktop = '<desktop>\n\n## Installed TUI Applications\n' +
        (directory.length ? directory.join('\n') : escapeXmlText(input.emptyCatalogText ?? '- No applications installed.')) +
        (input.desktopSuffix === undefined ? '' : escapeXmlText(input.desktopSuffix)) + '\n\n</desktop>';
    if (!getTurnObservations(turn)) throw new SnapshotDataError('TURN_NOT_ACTIVE', '$.turn', 'The Preparing turn is no longer available.');
    return { views, desktop, instruction: input.compact || input.includeInstruction === false ? undefined : DEFAULT_AOTUI_SYSTEM_INSTRUCTION,
        selection, closeRoutes, tools, issues, systemIssues, refs,
        status: hasCollision || systemIssues.some(issue => issue.required) ? 'rejected' as const : 'ready' as const };
}

function systemTools(
    catalog: readonly CatalogEntry[],
    available: ReadonlySet<DesktopCapability>,
    { hasRefs, hasCloses, hasExpandedView, hasCollapsedView }: {
        hasRefs: boolean; hasCloses: boolean; hasExpandedView: boolean; hasCollapsedView: boolean;
    },
): NativeTool[] {
    const tools: NativeTool[] = [];
    const add = (action: DesktopCapability, description: string, properties: NativeTool['inputSchema'], required = Object.keys(properties)) => {
        if (available.has(action)) tools.push({ name: DESKTOP_TOOL_NAMES[action], description,
            inputSchema: { type: 'object', properties, required, additionalProperties: false } });
    };
    const app = { app_id: { type: 'string' } };
    const view = { ...app, view_id: { type: 'string' } };
    const note = { type: 'string', description: 'Note to show in place of the content. Use an empty string for no note.' };
    add('open', 'Start an application using its installation_id from the Desktop.', { installation_id: { type: 'string' } });
    add('close', 'Close the current application selected by app_id.', app);
    if (catalog.some(entry => entry.app.status === 'running' && entry.expanded !== false))
        add('collapse', 'Collapse an application. Keep an optional note in its place.', { ...app, note }, ['app_id']);
    if (catalog.some(entry => entry.app.status === 'running' && entry.expanded === false))
        add('expand', 'Expand a collapsed application when the model budget allows it.', app);
    if (hasExpandedView) add('collapseView', 'Collapse an open ordinary View and optionally leave a note.', { ...view, note }, ['app_id', 'view_id']);
    if (hasCollapsedView) add('expandView', 'Expand a collapsed ordinary View when the model budget allows it.', view);
    if (hasCloses) add('closeView', 'Ask an independently closable View to close, including when collapsed.', view);
    if (hasRefs && available.has('inspectRef')) tools.push({ name: DESKTOP_TOOL_NAMES.inspectRef,
        description: 'Read a visible Ref’s declared schema or the original value of a public Ref.', inputSchema: inspectRefSchema });
    add('readWindowBudget', 'Read one page of the window budget report for this conversation.',
        { report_id: { type: 'string' }, page: { type: 'integer', minimum: 1 } });
    return tools;
}

export function routeNativeInvocation(tools: readonly NativeTool[], name: string, input: unknown, invocationId: string):
    { status: 'ready'; invocation: Extract<Invocation, { kind: 'tool' }> } | { status: 'rejected'; issue: Issue } {
    const reject = (code: string, message: string, path?: string) =>
        ({ status: 'rejected' as const, issue: { code, message, ...(path === undefined ? {} : { path }) } });
    const route = tools.find(tool => tool.name === name)?.route;
    if (!route) return reject('TOOL_UNAVAILABLE', 'This Tool was not published in the original request.');
    try {
        if (input === null || typeof input !== 'object' || Array.isArray(input) ||
            ![null, Object.prototype].includes(Object.getPrototypeOf(input)))
            return reject('INVOCATION_INVALID', 'Tool input must be a plain object.');
        const fields = Object.getOwnPropertyDescriptors(input);
        const receiver = Object.hasOwn(fields, 'view_id') ? fields.view_id : undefined;
        const viewId = receiver?.enumerable && Object.hasOwn(receiver, 'value') ? receiver.value : undefined;
        if (route.multiplicity === 'multiple' && (typeof viewId !== 'string' || !viewId) ||
            route.multiplicity === 'single' && receiver !== undefined)
            return reject('TOOL_INVALID_ARGS', route.multiplicity === 'multiple'
                ? 'Choose the receiving page with its string view_id ($.view_id).' : 'This single-instance tool takes no view_id ($.view_id).', '$.view_id');
        delete fields.view_id;
        const { appId, toolId } = route;
        const captured = copyJson(Object.defineProperties(Object.create(null), fields), INVOCATION_INPUT_LIMITS) as JsonObject;
        return { status: 'ready', invocation: { kind: 'tool', appId, toolId, invocationId,
            ...(typeof viewId === 'string' ? { viewId } : {}), input: captured } };
    } catch (error) {
        return error instanceof SnapshotDataError ? reject('INVOCATION_INVALID', error.message, error.path)
            : reject('INVOCATION_INVALID', 'Expected bounded JSON Tool input.');
    }
}

/** Capture exact system input from the selected fixed standard, before any Host action. */
export function captureSystemInput(tool: Pick<NativeTool, 'inputSchema'>, input: unknown):
    { status: 'ready'; value: JsonObject } | { status: 'rejected'; issue: Issue } {
    const invalid = (path: string): { status: 'rejected'; issue: Issue } =>
        ({ status: 'rejected', issue: { code: 'INVALID_SYSTEM_INPUT', path, message: 'Input does not match the original system Tool schema.' } });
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
    }
    return { status: 'ready', value: fields };
}
