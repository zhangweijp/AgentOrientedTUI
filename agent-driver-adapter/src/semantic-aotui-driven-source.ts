import { createHash, randomUUID } from 'node:crypto';
import { jsonSchema, ProviderToolSchemaError, type ProviderToolSchemaPolicy, type Tool } from '@aotui/agent-driver-v2';
import { collapsedWindowText, escapeXmlText, DESKTOP_TOOL_NAMES as desktopToolNames, DEFAULT_AOTUI_SYSTEM_INSTRUCTION,
    inspectRefSchema as inspectSchema, projectDesktop, routeNativeInvocation, captureSystemInput, diagnosticXmlText, type DesktopCapability, type NativeTool, type CloseViewRoute,
    type ViewPresentation, type WindowPresentation } from '@aotui/runtime/adapters';
import { isInstanceName, type Issue } from '@aotui/core';
import { loadAOTUIInstruction } from './load-aotui-instruction.js';
import { formatTimestamp } from './presentation.js';
import type { ContextDrivenSource, DrivenSourceContext, MessageWithTimestamp, ToolExecutionBudget, ToolResult } from '@aotui/agent-driver-v2';
import type {
    AppID, AppDiscoveryInfo, AppObservation, IDesktop, InvokeResult, ReceiptLocator, RunningApp, Turn, UpdateSignal, ViewSnapshot,
} from '@aotui/runtime';
import { BUDGET_TOOL, budgetHint, budgetPage, fitModelWindows, type BudgetNotice, type RenderedWindows,
    type WindowBudgetContent, type WindowBudgetReport, type WindowCost } from './window-budget.js';
import { createConsoleTool, RUN_CODE, type ConsoleRoutedCall } from './console/console-tool.js';
import { programToolInput, type ProgramToolInput } from './console/declarations.js';
import { createNodeScopedConsoleExecutor, type ConsoleExecutor } from './console/node-process.js';

export interface PendingAppReceipt extends ReceiptLocator {
    readonly desktopId: IDesktop['id'];
}

export interface SemanticAOTUIDrivenSourceOptions {
    includeInstruction?: boolean;
    instruction?: string;
    instructionPath?: string;
    /** Delivers the original locator and the execution result it belongs to. */
    onReceiptPending?: (locator: PendingAppReceipt, result: Readonly<ToolResult>, subcallId?: string) => void;
    /** Trusted Host override. The standard executor uses macOS Seatbelt. */
    consoleExecutor?: ConsoleExecutor;
    maxApps?: number;
    /** Reports resource cleanup problems discovered during presentation or retirement. */
    onCleanupIssues?: (issues: readonly Issue[]) => void;
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const INSPECT_REF = desktopToolNames.inspectRef;
const unavailable = (toolName: string, toolCallId: string, code: string, message: string, outcomeStatus: 'rejected' | 'unknown' = 'rejected'): ToolResult =>
    ({ toolName, toolCallId, outcomeStatus, error: { code, message } });

/** Keep Core receipts internal while returning Tool result data and actionable errors to the Driver. */
function semanticToolResult(toolName: string, toolCallId: string, result: InvokeResult): ToolResult {
    if (result.status === 'pending') {
        return { toolName, toolCallId, outcomeStatus: 'accepted',
            error: { code: 'INVOCATION_PENDING', message: 'The operation was accepted and may still be running. Check its original result before retrying.' } };
    }
    if (result.status !== 'completed') return unavailable(toolName, toolCallId, result.issue.code,
        result.issue.message + (result.issue.path ? ' At ' + result.issue.path + '.' : ''),
        result.status === 'rejected' ? 'rejected' : 'unknown');
    const business = result.result;
    if (business.success)
        return { toolName, toolCallId, outcomeStatus: 'succeeded', result: business.data ?? { success: true } };
    return { toolName, toolCallId, outcomeStatus: 'failed',
        ...(business.data === undefined ? {} : { result: business.data }),
        error: { code: business.error.code, message: business.error.message } };
}

function inspect(turn: Turn<never>, input: unknown, toolCallId: string): ToolResult {
    const captured = captureSystemInput({ inputSchema: inspectSchema }, input);
    if (captured.status === 'rejected') return unavailable(INSPECT_REF, toolCallId,
        'REF_INSPECTION_INVALID', 'Supply a complete $ref. address and schema or value mode.');
    const { address, mode } = captured.value;
    const result = turn.inspectRef(address as string, mode as 'schema' | 'value');
    return result.status === 'ready' ? { toolName: INSPECT_REF, toolCallId, outcomeStatus: 'succeeded',
        result: 'schema' in result ? { schema: result.schema } : { value: result.value } }
        : unavailable(INSPECT_REF, toolCallId, result.issue.code, result.issue.message);
}

interface ToolRoute { app: AppDiscoveryInfo; programInput: ProgramToolInput }
type DisplayedApp = Omit<AppDiscoveryInfo, 'status'> & { status: AppDiscoveryInfo['status'] | 'collapsed' };
interface AppIssue { code: string; message: string; path?: string }
type ViewOpening = Pick<ViewSnapshot, 'id' | 'viewInstanceId'>;
interface ContextOwner { release(): readonly Issue[] }
type PresentationEntry = { displayed?: { digest: string; timestamp: number }; bodyBytes?: number; restoreBody?: true };
type Expansion = { appId: AppID; instanceId: string; view?: ViewOpening };
type BudgetReportScope = readonly { installationId: string; appId: AppID; instanceId: string;
    views: readonly ViewOpening[] }[];
type StoredReport = { report: WindowBudgetReport; scope: BudgetReportScope; key: string; until: number };
type Control = (input: unknown, callId: string, current: () => Turn<never> | undefined, budget?: ToolExecutionBudget, signal?: AbortSignal) => Promise<ToolResult>;
const windowKey = (appId: string, viewInstanceId: string) => JSON.stringify([appId, viewInstanceId]);

class AppProjectionError extends Error {
    constructor(readonly code: string, message: string, readonly path?: string) { super(message); }
}

function boundedText(text: string, limit: number): string {
    let safe = '';
    for (const character of text) {
        const escaped = /[\r\n\t\u007f]/.test(character) ? ' ' : diagnosticXmlText(character);
        if (safe.length + escaped.length > limit) break;
        safe += escaped;
    }
    return safe;
}

function boundedIssue(code: string, message: string, path?: string): AppIssue {
    const safeCode = /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'AOTUI_APP_PROJECTION_FAILED';
    return { code: safeCode, message: boundedText(message, 220),
        ...(path === undefined ? {} : { path: boundedText(path, 512) }) };
}

function formatAppIssue(issue: AppIssue): string {
    return `${issue.code}: ${escapeXmlText(issue.message)}${issue.path ? ` (at ${escapeXmlText(issue.path)})` : ''}`;
}

function appIssueFrom(error: unknown): AppIssue {
    if (error instanceof AppProjectionError) return boundedIssue(error.code, error.message, error.path);
    return boundedIssue('AOTUI_APP_PROJECTION_FAILED',
        'This App projection is invalid; repair its View or Tool declarations, then refresh the context.');
}

function cleanupFailure(issues: readonly Issue[], primary?: unknown): Error {
    return Object.assign(new AggregateError(primary === undefined ? issues : [primary, ...issues],
        'The prepared Desktop context reported cleanup problems.', { cause: primary ?? issues[0] }),
        { code: issues[0]!.code, issues });
}

function releaseAfterFailure(owner: ContextOwner, primary: unknown): never {
    const issues = owner.release();
    if (issues.length) throw cleanupFailure(issues, primary);
    throw primary;
}

/**
 * Generic Runtime → Agent adapter. No App-specific View names, tool allowlists,
 * direct Worker execution, or automatic rebinding of old calls.
 * A context presents one Turn and owns its Host bookkeeping. The Turn owns
 * observations, and each admitted invocation keeps its actual execution holds.
 */
export class SemanticAOTUIDrivenSource implements ContextDrivenSource {
    readonly name = 'AOTUI';
    private enabled = true;
    private appsEnabled = true;
    private disposed = false;
    private closing?: Promise<void>;
    private generation = 0;
    private readonly disabledApps = new Set<string>();
    private readonly windowNotes = new Map<string, Map<string, string>>();
    private windowRevision = Symbol();
    private staticRevision = Symbol();
    private staticMessages = new Map<string, { installationId: string; message: MessageWithTimestamp }>();
    private readonly contexts = new Set<ContextOwner>();
    private readonly listeners = new Set<() => void>();
    private readonly pendingAttention = new Map<string, UpdateSignal>();
    private readonly update = () => { for (const listener of this.listeners) listener(); };
    private readonly requestAttention: Parameters<IDesktop['output']['subscribe']>[0] = signal => {
        if (this.disposed || !this.enabled || !this.appsEnabled) return;
        // Runtime notices are re-read hints for the Host preview, not model triggers.
        if (signal.reason !== 'attention_requested') return;
        const app = this.desktop.listApps().find(item => item.appId === signal.appId && item.instanceId === signal.instanceId);
        if (app?.status !== 'running' || !this.isAppEnabled(app.installationId)) return;
        this.pendingAttention.set(app.installationId, signal);
        this.update();
    };
    private subscribed = false;
    private readonly maxApps: number;
    private readonly consoleExecutor: ConsoleExecutor;
    private readonly instruction: string;
    private presentations = new Map<string, PresentationEntry>();
    private presentationTime = 1;
    private readonly reports = new Map<string, StoredReport>();

    constructor(private readonly desktop: IDesktop, private readonly options: SemanticAOTUIDrivenSourceOptions = {}) {
        this.maxApps = options.maxApps ?? 128;
        this.consoleExecutor = options.consoleExecutor ?? createNodeScopedConsoleExecutor();
        this.instruction = loadAOTUIInstruction(options, DEFAULT_AOTUI_SYSTEM_INSTRUCTION);
        if (!Number.isSafeInteger(this.maxApps) || this.maxApps < 1) throw new Error('SEMANTIC_SOURCE_LIMIT_INVALID');
    }

    listApps(): readonly AppDiscoveryInfo[] {
        if (this.disposed) return [];
        const apps = this.desktop.listApps();
        if (apps.length > this.maxApps) throw new Error('SEMANTIC_APP_CAPACITY');
        return apps;
    }

    private currentApp(installationId: string): AppDiscoveryInfo | undefined {
        const app = this.desktop.listApps().find(entry => entry.installationId === installationId);
        if (!app) return;
        try {
            const fields = Object.getOwnPropertyDescriptors(app);
            if (!fields.status || !('value' in fields.status)) return;
            if (fields.status.value === 'registered') return app;
            if (fields.status.value !== undefined && ['starting', 'running', 'closing'].includes(fields.status.value) &&
                typeof fields.appId?.value === 'string' && typeof fields.instanceId?.value === 'string') return app;
        } catch { /* A malformed directory entry cannot select an owner. */ }
    }

    private displayed(app: AppDiscoveryInfo): DisplayedApp {
        const collapsed = app.status === 'running' && this.windowNotes.get(app.instanceId)?.has('');
        return { ...app, status: collapsed ? 'collapsed' : app.status };
    }

    private allowed(app: Pick<AppDiscoveryInfo, 'installationId'>): boolean {
        return this.isAppEnabled(app.installationId);
    }

    isAppEnabled(installationId: string): boolean {
        return this.enabled && this.appsEnabled && !this.disposed && !this.disabledApps.has(installationId);
    }

    private async invokeApp(turn: Turn<never>, route: ToolRoute, nativeTools: readonly NativeTool[], name: string, input: unknown,
        callId: string, invocationId: string, signal?: AbortSignal): Promise<ConsoleRoutedCall> {
        if (!this.allowed(route.app)) return { result: unavailable(name, callId, 'APP_DISABLED', 'This application is disabled.'), admitted: false };
        const resolved = routeNativeInvocation(nativeTools, name, input, invocationId);
        if (resolved.status === 'rejected')
            return { result: unavailable(name, callId, resolved.issue.code,
                resolved.issue.message + (resolved.issue.path ? ' At ' + resolved.issue.path + '.' : '')), admitted: false };
        try {
            return this.routedResult(name, callId, await turn.invoke(resolved.invocation, { signal }));
        } catch {
            return { result: unavailable(name, callId, 'INVOCATION_RESULT_UNKNOWN', 'Execution could not be confirmed. Check the original operation before retrying.', 'unknown') };
        }
    }

    private routedResult(name: string, id: string, invoked: InvokeResult): ConsoleRoutedCall {
        const result = semanticToolResult(name, id, invoked);
        if (invoked.status === 'pending') {
            const { appId, instanceId, invocationId } = invoked;
            return { result, admitted: true, pending: { desktopId: this.desktop.id, appId, instanceId, invocationId } };
        }
        if (invoked.status !== 'unavailable' && invoked.admitted) return { result, admitted: true, receipt: invoked };
        return invoked.admitted === undefined ? { result } : { result, admitted: invoked.admitted };
    }

    private reportPendingReceipt(locator: PendingAppReceipt, result: ToolResult, subcallId?: string): void {
        if (this.disposed) return;
        try { this.options.onReceiptPending?.(locator, result, subcallId); }
        catch { /* Host bookkeeping cannot change the operation outcome. */ }
    }

    private runningApp(app: AppDiscoveryInfo) {
        const { appId, instanceId } = app;
        if (!appId || !instanceId) throw new AppProjectionError('APP_INTERACTION_UNAVAILABLE', 'No running App instance to observe.');
        const access = this.desktop.getRunningApp(appId, instanceId);
        if (access.status === 'rejected') throw new AppProjectionError(access.issue.code, access.issue.message, access.issue.path);
        return access.app;
    }

    getContext(toolSchema?: ProviderToolSchemaPolicy, signal?: AbortSignal): Promise<DrivenSourceContext> {
        return this.prepareContext(toolSchema, undefined, signal);
    }

    private async prepareContext(toolSchema?: ProviderToolSchemaPolicy, expansion?: Expansion, signal?: AbortSignal): Promise<DrivenSourceContext> {
        signal?.throwIfAborted();
        if (this.disposed || !this.enabled) return { messages: [], tools: {} };
        const generation = this.generation;
        const windowRevision = this.windowRevision;
        const attention = new Map(expansion ? [] : this.pendingAttention);
        const staticRevision = this.staticRevision;
        // Provider IDs are local to a response. Each adopted context names its own
        // calls, with repeat waits and Console slots retaining their original IDs.
        const invocationScope = randomUUID();
        const identifyInvocation = (callId: string, consoleSlot?: number) =>
            createHash('sha256').update(JSON.stringify([invocationScope, callId, consoleSlot])).digest('base64url');
        const consoleLifetime = new AbortController();
        let released = false;
        let adopted: DrivenSourceContext | undefined;
        const turn = this.desktop.beginTurn();
        const owner: ContextOwner = { release: () => {
            if (released) return [];
            released = true;
            signal?.removeEventListener('abort', abortPreparation);
            this.contexts.delete(owner);
            const issues = turn.release();
            consoleLifetime.abort();
            return issues;
        } };
        const abortPreparation = () => this.reportCleanupIssues(owner.release());
        this.contexts.add(owner);
        signal?.addEventListener('abort', abortPreparation, { once: true });
        if (signal?.aborted) abortPreparation();
        try {
            const appsEnabled = this.appsEnabled;
            const installedApps = appsEnabled ? this.listApps() : [];
            const apps = installedApps.filter(app => this.allowed(app));
            if (appsEnabled) {
                const installedInstances = new Set(installedApps.map(app => app.instanceId));
                for (const id of this.windowNotes.keys()) if (!installedInstances.has(id)) this.windowNotes.delete(id);
            }
            const previous = this.presentations;
            const presentationTime = Math.max(Date.now(), this.presentationTime);
            const issues = new Map<string, AppIssue>();
            const requests: RunningApp[] = [];
            const observing = new Map<AppID, AppDiscoveryInfo>();
            for (const app of apps) {
                if (released || this.generation !== generation) break;
                if (app.status !== 'running') continue;
                const expanding = expansion?.appId === app.appId && expansion.instanceId === app.instanceId;
                if (!expanding && this.windowNotes.get(app.instanceId)?.has('')) continue;
                try {
                    if (!isInstanceName(app.name) || !isInstanceName(app.appId))
                        throw new AppProjectionError('AOTUI_APP_IDENTITY_INVALID',
                            'App names and IDs use ASCII letters, digits and underscores and must include a nondigit.');
                    requests.push(this.runningApp(app));
                    observing.set(app.appId, app);
                } catch (error) {
                    issues.set(app.installationId, appIssueFrom(error));
                }
            }
            if (released || this.generation !== generation) {
                this.reportCleanupIssues(owner.release());
                return { messages: [], tools: {} };
            }
            const observed = await turn.observe(requests);
            this.reportCleanupIssues(observed.status === 'rejected' ? observed.cleanupIssues ?? []
                : observed.apps.flatMap(result => result.status === 'rejected' ? result.cleanupIssues ?? [] : []));
            if (released || this.generation !== generation) {
                this.reportCleanupIssues(owner.release());
                return { messages: [], tools: {} };
            }
            if (observed.status === 'rejected') {
                const { code, message, path } = observed.issue;
                throw new AppProjectionError(code, message, path);
            }
            const catalog = new Map<AppID, AppObservation>();
            for (const result of observed.apps) {
                if (result.status === 'observed') {
                    const { observation } = result;
                    catalog.set(observation.appId, observation);
                } else {
                    const app = observing.get(result.appId);
                    if (app?.instanceId === result.instanceId) {
                        const { code, message, path } = result.issue;
                        issues.set(app.installationId, boundedIssue(code, message, path));
                    }
                }
            }

            for (const snapshot of catalog.values()) {
                const notes = this.windowNotes.get(snapshot.instanceId);
                if (!notes) continue;
                const openings = new Set(snapshot.views.map(view => view.viewInstanceId));
                for (const key of notes.keys()) if (key && !openings.has(key)) notes.delete(key);
            }
            for (const [installationId, signal] of attention) {
                if (apps.some(app => app.status === 'running' && app.installationId === installationId &&
                    app.appId === signal.appId && app.instanceId === signal.instanceId)) continue;
                attention.delete(installationId);
                if (this.pendingAttention.get(installationId) === signal) this.pendingAttention.delete(installationId);
            }
            let requiredBodies: ReadonlySet<string> | undefined;
            if (expansion) {
                const snapshot = catalog.get(expansion.appId);
                const required = snapshot?.views.filter(view => expansion.view
                    ? expansion.view.id === view.id && expansion.view.viewInstanceId === view.viewInstanceId
                    : !this.windowNotes.get(expansion.instanceId)?.has(view.viewInstanceId));
                if (snapshot?.instanceId !== expansion.instanceId || (expansion.view && !required?.length))
                    throw new AppProjectionError('WINDOW_EXPANSION_UNAVAILABLE', 'The expanded View could not be observed.');
                requiredBodies = new Set(required?.map(view => windowKey(expansion.appId, view.viewInstanceId)));
            }
            const toolCheck = (name: string, schema: NativeTool['inputSchema']) => {
                const rejected = toolSchema?.check?.(schema);
                if (!rejected) return;
                const error = new ProviderToolSchemaError(toolSchema!.label, name, rejected.path, rejected.reason);
                return boundedIssue(error.code, error.message, error.path);
            };
            const projectionFor = ({ hints, managementOnly }: WindowPresentation, capabilities: readonly DesktopCapability[],
                notice?: BudgetNotice, desktopSuffix?: string, requiredCapabilities: readonly DesktopCapability[] = []) => projectDesktop({
                turn,
                apps: [...catalog.values()].map(snapshot => ({
                    appId: snapshot.appId, instanceId: snapshot.instanceId,
                    layout: new Map(snapshot.views.map(view => {
                        const key = windowKey(snapshot.appId, view.viewInstanceId);
                        const expanding = expansion?.appId === snapshot.appId && expansion.instanceId === snapshot.instanceId &&
                            expansion.view?.viewInstanceId === view.viewInstanceId;
                        const note = view.static || expanding ? undefined : this.windowNotes.get(snapshot.instanceId)?.get(view.viewInstanceId);
                        const choice: ViewPresentation = note !== undefined ? { kind: 'collapsed', note }
                            : hints.has(key) ? { kind: 'hint', text: budgetHint(notice!.full) } : { kind: 'body' };
                        return [view.viewInstanceId, choice];
                    })),
                })),
                catalog: apps.map(app => {
                    const expanding = !expansion?.view && expansion?.appId === app.appId && expansion?.instanceId === app.instanceId;
                    const note = !expanding && app.instanceId ? this.windowNotes.get(app.instanceId)?.get('') : undefined;
                    return { app, expanded: note === undefined, note, issue: issues.get(app.installationId) ?? app.issue };
                }),
                capabilities, requiredCapabilities, includeInstruction: false, compact: managementOnly,
                desktopSuffix, emptyCatalogText: installedApps.length ? '- No applications enabled for this context.' : '- No applications installed.',
                checkTool: toolCheck,
            });
            const assertPlan = (plan: ReturnType<typeof projectDesktop>) => {
                const issue = plan.systemIssues.find(item => item.required)?.issue ??
                    (plan.status !== 'ready' ? plan.issues[0]?.issue : undefined);
                if (plan.status !== 'ready')
                    throw new AppProjectionError(issue?.code ?? 'MODEL_TOOL_SCHEMA_UNSUPPORTED',
                        issue?.message ?? 'The final presentation could not be prepared.', issue?.path);
            };
            const displayed = apps.map(app => this.displayed(app));
            const catalogApps = new Map(apps.flatMap(app => app.appId ? [[app.appId, app] as const] : []));
            let logs: readonly { timestamp: number; message: string }[] = [];
            if (appsEnabled && !this.disabledApps.size) {
                try { logs = this.desktop.getSystemLogs?.().slice(-5) ?? []; } catch { /* Optional diagnostic metadata. */ }
            }
            const scope: BudgetReportScope = displayed.flatMap(app => !app.appId || !app.instanceId ? [] : [{
                installationId: app.installationId, appId: app.appId, instanceId: app.instanceId,
                views: catalog.get(app.appId)?.views.map(({ id, viewInstanceId }) => ({ id, viewInstanceId })) ?? [],
            }]);
            for (const [id, stored] of this.reports) if (!this.budgetReportReadable(stored)) this.reports.delete(id);
            const hasReports = this.reports.size > 0;
            const locate = (report: WindowBudgetContent) => this.locateBudgetReport(report, scope, generation);
            const render = ({ hints, managementOnly }: WindowPresentation, notice?: BudgetNotice, includeReportTool = false): RenderedWindows => {
                const messages: MessageWithTimestamp[] = [];
                const tools: Record<string, Tool> = Object.create(null);
                const routes = new Map<string, ToolRoute>();
                const windows: WindowCost[] = [];
                const presentations = new Map<string, PresentationEntry>();
                const staticMessages = new Map(this.staticMessages);
                let nextTimestamp = presentationTime;
                const timestamp = (id: string, content: string, bodyBytes?: number) => {
                    const digest = createHash('sha256').update(content).digest('hex');
                    const prior = previous.get(id)?.displayed;
                    const displayed = { digest, timestamp: prior?.digest === digest ? prior.timestamp : ++nextTimestamp };
                    presentations.set(id, { displayed, ...(bodyBytes === undefined ? {} : { bodyBytes }) });
                    return displayed.timestamp;
                };
                if (appsEnabled && this.options.includeInstruction !== false && !managementOnly)
                    messages.push({ role: 'user', content: this.instruction, timestamp: 1, region: 'static' });
                if (appsEnabled && !managementOnly)
                    for (const { message } of staticMessages.values()) messages.push(message);
                const capabilities = appsEnabled
                    ? (Object.keys(desktopToolNames) as DesktopCapability[]).filter(key =>
                        key !== 'readWindowBudget' || hasReports || !!notice || includeReportTool)
                    : [];
                const activity = managementOnly ? '' : '\n\n## System Logs\n' + (logs.length
                    ? logs.map(log => `- [${formatTimestamp(log.timestamp)}] ${log.message}`).join('\n')
                    : this.disabledApps.size ? '- Desktop-wide logs are hidden while application filtering is active.' : '- No recent activity.');
                const budgetText = notice ? `\n\nContext budget: ${notice.full.estimated} estimated; ${notice.full.inputLimit} available. ` +
                    `Use the window controls or ${BUDGET_TOOL} with report_id ${notice.reportId}.\n` : '';
                const requiredCapabilities: DesktopCapability[] = [];
                if (notice || includeReportTool || hasReports) requiredCapabilities.push('readWindowBudget');
                if (notice) requiredCapabilities.push('collapse', 'expand', 'collapseView', 'expandView');
                const projected = projectionFor({ hints, managementOnly }, capabilities, notice, activity + budgetText, requiredCapabilities);
                assertPlan(projected);
                const visibleRefs = projected.refs;
                for (const { issue } of projected.systemIssues) {
                    const content = formatAppIssue(issue);
                    messages.push({ role: 'user', region: 'dynamic', content, timestamp: timestamp('ref-inspection-availability', content) });
                }
                for (const tool of projected.tools) {
                    tools[tool.name] = { description: tool.description, inputSchema: jsonSchema(tool.inputSchema) };
                    if (tool.route) routes.set(tool.name, { app: catalogApps.get(tool.route.appId)!,
                        programInput: programToolInput(tool.inputSchema, tool.route.businessSchema) });
                }
                for (const view of projected.views) {
                    if (view.static && staticMessages.has(view.content)) continue;
                    const key = windowKey(view.appId, view.viewInstanceId);
                    const bytes = Buffer.byteLength(view.content, 'utf8');
                    windows.push({ key, app_id: view.appId, view_id: view.viewId,
                        presentation: view.kind === 'collapsed' ? 'note' : view.kind, bytes });
                    const region = view.static ? 'static' : 'dynamic';
                    const message: MessageWithTimestamp = { role: 'user', region,
                        timestamp: timestamp(key, region + '\0' + view.content, view.kind === 'body' ? bytes : undefined),
                        content: view.content };
                    const installationId = catalogApps.get(view.appId)?.installationId;
                    if (view.static && installationId !== undefined) staticMessages.set(view.content, { installationId, message });
                    messages.push(message);
                }
                if (appsEnabled) {
                    if (!managementOnly) for (const app of displayed) {
                        if (app.status !== 'collapsed' || !app.appId || !app.instanceId) continue;
                        const note = collapsedWindowText(this.windowNotes.get(app.instanceId)?.get('') ?? '');
                        windows.push({ key: 'app:' + app.instanceId, app_id: app.appId, presentation: 'note',
                            bytes: Buffer.byteLength(escapeXmlText(note), 'utf8') });
                    }
                    const content = projected.desktop;
                    messages.push({ role: 'user', region: 'dynamic', content, timestamp: timestamp('desktop', content) });
                }
                const canInspect = Object.hasOwn(tools, INSPECT_REF);
                const control = appsEnabled
                    ? this.controls(displayed, catalog, projected.tools, projected.closeRoutes, identifyInvocation, toolSchema)
                    : undefined;
                let consoleTool = managementOnly ? undefined : createConsoleTool(
                    [...[...routes].map(([name, route]) => ({ name, input: route.programInput })),
                        ...(canInspect ? [{ name: INSPECT_REF, input: { schema: inspectSchema, refOnly: [] } }] : [])],
                    visibleRefs, this.consoleExecutor, identifyInvocation);
                if (consoleTool) {
                    const issue = toolSchema?.check?.(consoleTool.schema);
                    if (issue) {
                        const content = formatAppIssue(boundedIssue('MODEL_TOOL_SCHEMA_UNSUPPORTED',
                            `Optional tool ${RUN_CODE} is unavailable in ${toolSchema!.label}. ${issue.reason}`, issue.path));
                        messages.push({ role: 'user', region: 'dynamic', content, timestamp: timestamp('console-availability', content) });
                        consoleTool = undefined;
                    } else {
                        tools[RUN_CODE] = consoleTool.tool;
                        const content = consoleTool.bindingsMessage;
                        messages.push({ role: 'user', region: 'dynamic', content, timestamp: timestamp('console-bindings', content) });
                    }
                }
                const toolsSettlingOnAbort = new Set(routes.keys());
                if (control?.has(desktopToolNames.closeView)) toolsSettlingOnAbort.add(desktopToolNames.closeView);
                if (consoleTool && this.consoleExecutor.settlesOnAbort) toolsSettlingOnAbort.add(RUN_CODE);
                for (const { appId, timestamp } of attention.values()) {
                    const id = escapeXmlText(appId).replace(/"/g, '&quot;');
                    messages.push({ role: 'user', region: 'request', timestamp,
                        content: `<aotui_attention app_id="${id}" source="host">\n` +
                            'This App requests your attention now. Read its latest View messages.\n</aotui_attention>' });
                }
                const context: DrivenSourceContext = {
                    messages, tools, preserveTools: true, toolsSettlingOnAbort,
                    release: () => {
                        const issues = owner.release();
                        if (issues.length) throw cleanupFailure(issues);
                    },
                    ...(managementOnly ? { managementOnly: true } : {}),
                    ...(appsEnabled ? { fitModelBudget: (measure, withFeedback) =>
                        fitModelWindows(full, render, previous, measure, withFeedback, locate, requiredBodies) } : {}),
                    adopt: () => {
                        if (released || this.disposed || !this.enabled || this.generation !== generation || expansion)
                            releaseAfterFailure(owner, new AppProjectionError('SEMANTIC_CONTEXT_RELEASED', 'This prepared context is no longer available.'));
                        if (adopted === context && turn.isCurrent) return;
                        if (adopted) throw Object.assign(new Error('Sample again to change the presentation.'), { code: 'SEMANTIC_CONTEXT_ADOPTED' });
                        if (this.windowRevision !== windowRevision)
                            releaseAfterFailure(owner, new AppProjectionError('SEMANTIC_WINDOW_CHANGED', 'A Window changed while preparing the model request.'));
                        if (this.staticRevision !== staticRevision)
                            releaseAfterFailure(owner, new AppProjectionError('SEMANTIC_CONTEXT_RELEASED', 'Static presentation changed; capture the current context.'));
                        const previousOwners = [...this.contexts].filter(prior => prior !== owner);
                        const result = turn.adopt(projected.selection);
                        if (result.status === 'rejected') {
                            const error = Object.assign(new Error('The prepared context could not be adopted.'), {
                                code: 'SEMANTIC_ADOPTION_FAILED', cause: result.issue,
                            });
                            releaseAfterFailure(owner, error);
                        }
                        signal?.removeEventListener('abort', abortPreparation);
                        const cleanup = [...result.cleanupIssues, ...previousOwners.flatMap(prior => prior.release())];
                        if (!turn.isCurrent || released || this.generation !== generation || this.staticRevision !== staticRevision) {
                            this.reportCleanupIssues(cleanup);
                            releaseAfterFailure(owner, new AppProjectionError('SEMANTIC_CONTEXT_RELEASED', 'The App selection changed during adoption.'));
                        }
                        this.presentations = presentations;
                        this.staticMessages = staticMessages;
                        this.presentationTime = nextTimestamp;
                        for (const [installationId, signal] of attention) {
                            if (this.pendingAttention.get(installationId) === signal) this.pendingAttention.delete(installationId);
                        }
                        adopted = context;
                        this.reportCleanupIssues(cleanup);
                    },
                    executeTool: async (name, args, callId, budget, signal) => {
                        if (released || this.disposed || !this.enabled) return name in tools ? unavailable(name, callId, 'SEMANTIC_CONTEXT_RELEASED', 'This context was released. Obtain a new context.') : undefined;
                        if (adopted !== context) return name in tools ? unavailable(name, callId, 'SEMANTIC_CONTEXT_NOT_ADOPTED', 'Adopt this prepared context before invoking its tools.') : undefined;
                        const active = turn;
                        if (!active.isCurrent) return name in tools ? unavailable(name, callId, 'TURN_NOT_ACTIVE', 'Use the currently adopted Desktop turn.') : undefined;
                        if (name === RUN_CODE && consoleTool) {
                            const cancellation = signal ? AbortSignal.any([signal, consoleLifetime.signal]) : consoleLifetime.signal;
                            return consoleTool.execute(args, callId, active, cancellation, async (name, input, childId, childSignal) => {
                                if (name === INSPECT_REF && canInspect) return { result: await inspect(active, input, childId) };
                                const route = routes.get(name);
                                return route ? this.invokeApp(active, route, projected.tools, name, input, childId, childId, childSignal)
                                    : { result: unavailable(name, childId, 'TOOL_UNAVAILABLE', 'This Tool was not published in the original request.') };
                            }, (locator, result) => this.reportPendingReceipt(locator, result, locator.invocationId));
                        }
                        if (name === INSPECT_REF && canInspect) return inspect(active, args, callId);
                        const handler = control?.get(name);
                        if (handler) return handler(args, callId, () => !released && active.isCurrent ? active : undefined, budget, signal);
                        const route = routes.get(name);
                        if (!route) return undefined;
                        const called = await this.invokeApp(active, route, projected.tools, name, args, callId, identifyInvocation(callId), signal);
                        if (called.pending) this.reportPendingReceipt(called.pending, called.result);
                        return called.result;
                    },
                };
                return { context, windows };
            };
            if (released || this.generation !== generation) {
                this.reportCleanupIssues(owner.release());
                return { messages: [], tools: {} };
            }
            const full = render({ hints: new Set(), managementOnly: false });
            return full.context;
        } catch (error) { releaseAfterFailure(owner, error); }
    }

    private budgetScopeCurrent(scope: BudgetReportScope): boolean {
        if (this.disposed || !this.enabled || !this.appsEnabled) return false;
        try {
            return scope.every(app => {
                if (!this.isAppEnabled(app.installationId)) return false;
                const current = this.currentApp(app.installationId);
                return current?.status === 'running' && current.appId === app.appId && current.instanceId === app.instanceId;
            });
        } catch { return false; }
    }

    private budgetReportReadable(stored: StoredReport): boolean {
        return stored.until > Date.now() && this.budgetScopeCurrent(stored.scope);
    }

    private locateBudgetReport(content: WindowBudgetContent, scope: BudgetReportScope, generation: number) {
        const key = JSON.stringify([scope, content]);
        let stored = [...this.reports.values()].find(report => report.key === key && this.budgetReportReadable(report));
        const id = stored?.report.id ?? randomUUID();
        const check = () => {
            if (this.generation !== generation || (stored ? this.reports.get(id) !== stored || !this.budgetReportReadable(stored)
                : !this.budgetScopeCurrent(scope)))
                throw Object.assign(new Error('The window budget report scope changed while preparing the request.'),
                    { code: 'WINDOW_BUDGET_REPORT_UNAVAILABLE' });
        };
        const retain = () => {
            check();
            if (stored) return;
            stored = { report: { id, ...content }, scope, key, until: Date.now() + 5 * 60_000 };
            this.reports.set(id, stored);
            while (this.reports.size > 8) this.reports.delete(this.reports.keys().next().value!);
        };
        return { id, check, retain };
    }

    private async checkExpansion(expansion: Expansion, budget: ToolExecutionBudget, result: ToolResult,
        toolSchema?: ProviderToolSchemaPolicy, signal?: AbortSignal): Promise<ToolResult | undefined> {
        const trial = await this.prepareContext(toolSchema, expansion, signal);
        try {
            signal?.throwIfAborted();
            const cost = await budget.checkExpansion(trial, result);
            signal?.throwIfAborted();
            if (cost.estimated <= cost.inputLimit) return;
            return { ...unavailable(result.toolName, result.toolCallId, 'WINDOW_EXPANSION_BUDGET_EXCEEDED',
                `The expanded request needs about ${cost.estimated} tokens and ${cost.inputLimit} are available. The window remains collapsed.`),
                result: cost };
        } finally { await trial.release?.(); }
    }

    private setVisibility(instanceId: string, expanded: boolean, target?: ViewOpening, note = '') {
        const key = target?.viewInstanceId ?? '';
        let notes = this.windowNotes.get(instanceId);
        if (expanded) {
            notes?.delete(key);
            if (!notes?.size) this.windowNotes.delete(instanceId);
        } else {
            if (!notes) { notes = new Map(); this.windowNotes.set(instanceId, notes); }
            notes.set(key, note);
        }
        this.windowRevision = Symbol();
    }

    private reportCleanupIssues(issues: readonly Issue[]): void {
        if (!issues.length) return;
        try {
            if (this.options.onCleanupIssues) this.options.onCleanupIssues(issues);
            else console.warn('Desktop Turn cleanup failed', issues.map(issue => issue.code));
        } catch {
            console.warn('Desktop Turn cleanup failed', issues.map(issue => issue.code));
        }
    }

    private controls(apps: readonly DisplayedApp[], catalog: ReadonlyMap<AppID, AppObservation>,
        tools: readonly NativeTool[], closeRoutes: readonly CloseViewRoute[],
        identifyInvocation: (callId: string) => string, toolSchema?: ProviderToolSchemaPolicy): Map<string, Control> {
        const handlers = new Map<string, Control>();
        const operations = new Map<string, { target: string; result: Promise<ToolResult> }>();
        const actions = {
            open: ['registered'], close: ['starting', 'running', 'collapsed', 'closing'], collapse: ['running'], expand: ['collapsed'],
            collapseView: ['running'], expandView: ['running'], closeView: ['running'],
        } as const;
        for (const action of Object.keys(actions) as (keyof typeof actions)[]) {
            const name = desktopToolNames[action];
            const tool = tools.find(tool => tool.name === name);
            if (!tool) continue;
            const opening = action === 'open';
            const isView = action === 'collapseView' || action === 'expandView' || action === 'closeView';
            const expanding = action === 'expand' || action === 'expandView';
            const fieldName = opening ? 'installation_id' : 'app_id';
            const required = tool.inputSchema.required as readonly string[];
            const allowsTarget = (app: DisplayedApp) => (actions[action] as readonly DisplayedApp['status'][]).includes(app.status);
            const targets = new Map(apps.filter(allowsTarget).flatMap(app => {
                const id = opening ? app.installationId : app.appId;
                return id ? [[id, app] as const] : [];
            }));
            handlers.set(name, async (input, callId, current, budget, signal) => {
                const guarded = captureSystemInput(tool, input);
                if (guarded.status === 'rejected')
                    return unavailable(name, callId, 'INVALID_APP_TARGET', guarded.issue.message + ' At ' + guarded.issue.path);
                const value = (key: string): string | undefined => {
                    const field = guarded.value[key];
                    return typeof field === 'string' ? field : undefined;
                };
                const target = value(fieldName);
                const viewId = value('view_id');
                const note = value('note');
                const captured = target && targets.get(target);
                if (!captured)
                    return unavailable(name, callId, 'INVALID_APP_TARGET', 'Supply ' + required.join(', ') + ' using IDs from the current Desktop.');
                if (!this.allowed(captured)) return unavailable(name, callId, 'APP_DISABLED', 'This application is disabled.');
                // Use the original presented route, never the latest window inventory.
                // Core owns both dedup and original close eligibility.
                if (action === 'closeView') {
                    const turn = current();
                    if (!turn) return unavailable(name, callId, 'TURN_NOT_ACTIVE', 'Use the currently adopted Desktop turn.');
                    const view = closeRoutes.find(route => route.appId === captured.appId && route.viewId === viewId);
                    if (!view)
                        return unavailable(name, callId, 'VIEW_CLOSE_NOT_GRANTED', 'Choose a close action in the original request.');
                    try {
                        const invoked = await turn.invoke({ kind: 'closeView', appId: view.appId, viewId: view.viewId,
                            invocationId: identifyInvocation(callId) }, { signal });
                        const called = this.routedResult(name,callId,invoked);
                        if (called.result.outcomeStatus === 'succeeded') {
                            // No causal post-terminal sample was taken.
                            called.result.result = {success:true,view_id:view.viewId,removal:'unconfirmed',data:called.result.result};
                        }
                        if (called.pending) this.reportPendingReceipt(called.pending,called.result);
                        this.update();
                        return called.result;
                    } catch {
                        return unavailable(name,callId,'INVOCATION_RESULT_UNKNOWN','The original close outcome could not be confirmed. Do not blindly retry.','unknown');
                    }
                }
                const identity = JSON.stringify([name, target, viewId]);
                const earlier = operations.get(callId);
                if (earlier) return earlier.target === identity ? earlier.result
                    : unavailable(name, callId, 'INVOCATION_ID_CONFLICT', 'This call ID already belongs to another window operation.');
                const app = this.currentApp(captured.installationId);
                if (!app)
                    return unavailable(name, callId, 'APP_STATE_CHANGED', 'The application state changed; refresh the context.');
                if (!opening && (!app.appId || app.appId !== captured.appId || app.instanceId !== captured.instanceId))
                    return unavailable(name, callId, 'APP_INSTANCE_CHANGED', 'The application instance changed; refresh the context.');

                const window = isView && captured.appId ? catalog.get(captured.appId)?.views.find(view => view.id === viewId) : undefined;
                if (isView && (!window || window.static))
                    return unavailable(name, callId, 'INVALID_VIEW_TARGET', 'Choose an ordinary View from the original Desktop.');
                if (!allowsTarget(this.displayed(app)))
                    return unavailable(name, callId, 'APP_STATE_CHANGED', 'The application state changed; refresh the context.');
                const collapsed = window && app.instanceId
                    ? this.windowNotes.get(app.instanceId)?.has(window.viewInstanceId) ?? false : undefined;
                if (collapsed !== undefined && collapsed !== expanding)
                    return unavailable(name, callId, 'VIEW_STATE_CHANGED', 'The View layout changed; refresh the context.');

                const apply = async (): Promise<ToolResult> => {
                    try {
                        if (!current()) return unavailable(name, callId, 'TURN_NOT_ACTIVE', 'Use the currently adopted Desktop turn.');
                        const appId = opening ? (await this.desktop.openApp(app.installationId)).appId : app.appId!;
                        const instanceId = app.instanceId;
                        const success: ToolResult = { toolName: name, toolCallId: callId, outcomeStatus: 'succeeded',
                            result: { success: true, app_id: appId, ...(window ? { view_id: window.id } : {}) } };
                        const bodies = new Set<string>();
                        const layout = this.windowRevision;
                        if (window || expanding && budget) {
                            const preview = await this.runningApp(app).preview();
                            if (preview.status !== 'previewed') return unavailable(name, callId, preview.issue.code, preview.issue.message);
                            if (window && !preview.views.some(view => view.id === window.id && view.viewInstanceId === window.viewInstanceId))
                                return unavailable(name, callId, 'VIEW_INSTANCE_REVOKED', 'The selected View closed or was replaced.');
                            if (expanding && budget && instanceId) {
                                for (const view of window ? [window] : preview.views.filter(view =>
                                    !this.windowNotes.get(instanceId)?.has(view.viewInstanceId)))
                                    bodies.add(windowKey(appId, view.viewInstanceId));
                                const issue = await this.checkExpansion({ appId, instanceId, ...(window ? { view: window } : {}) },
                                    budget, success, toolSchema, signal);
                                if (issue) return issue;
                                if (window) {
                                    const next = await this.runningApp(app).preview();
                                    if (next.status !== 'previewed' || !next.views.some(view =>
                                        view.id === window.id && view.viewInstanceId === window.viewInstanceId))
                                        return unavailable(name, callId, 'VIEW_STATE_CHANGED', 'The selected View changed during budget preparation.');
                                }
                            }
                            const latest = this.currentApp(captured.installationId);
                            if (!current() || layout !== this.windowRevision || !this.allowed(captured) ||
                                latest?.status !== 'running' || latest.appId !== appId || latest.instanceId !== instanceId)
                                return unavailable(name, callId, 'VIEW_STATE_CHANGED', 'The layout changed during preparation. Refresh the Desktop.');
                        }
                        switch (action) {
                            case 'close': {
                                const report = await this.desktop.beginCloseApp(appId, app.instanceId!).completion;
                                if (!report.ok || !report.resourcesReleased) {
                                    this.update();
                                    return { ...success, outcomeStatus: 'failed', result: { success: false, app_id: appId,
                                        resources_released: report.resourcesReleased }, error: { code: 'APP_CLOSE_FAILED',
                                        message: report.resourcesReleased ? 'The App released its resources and reported a cleanup failure.'
                                            : 'The App stopped accepting work. The Host can retry release of its remaining resources.' } };
                                }
                                break;
                            }
                            case 'collapse': case 'expand': case 'collapseView': case 'expandView':
                                this.setVisibility(instanceId!, expanding, window, note); break;

                        }
                        if (bodies.size) {
                            const next = new Map(this.presentations);
                            for (const key of bodies) next.set(key, { ...next.get(key), restoreBody: true });
                            this.presentations = next;
                        }
                        this.update();
                        return success;
                    } catch (error) {
                        const code = object(error) && typeof error.code === 'string' ? error.code : '';
                        if (code === 'TURN_NOT_ACTIVE') return unavailable(name, callId, code, 'Use the currently adopted Desktop turn.');
                        if (code === 'APP_INSTANCE_CHANGED' || code === 'APP_INSTANCE_MISMATCH' || code === 'APP_INTERACTION_UNAVAILABLE' || code === 'VIEW_INSTANCE_REVOKED')
                            return unavailable(name, callId, code, 'The selected window was replaced. Refresh the Desktop.');
                        if (expanding && budget && error instanceof ProviderToolSchemaError)
                            return unavailable(name, callId, error.code, error.message + ' The window remains collapsed.');
                        if (expanding && budget)
                            return unavailable(name, callId, code || 'WINDOW_EXPANSION_UNAVAILABLE', 'The expanded request could not be prepared.');
                        return unavailable(name, callId, 'APP_LIFECYCLE_UNKNOWN', 'Window lifecycle completion could not be confirmed.', 'unknown');
                    }
                };
                if (opening && operations.size >= this.maxApps)
                    return unavailable(name, callId, 'APP_LIFECYCLE_CAPACITY', 'Prepare a new Turn to start another application.');
                const result = apply();
                if (opening) operations.set(callId, { target: identity, result });
                return result;
            });
        }
        const budgetTool = tools.find(tool => tool.name === BUDGET_TOOL);
        if (budgetTool) {
            handlers.set(BUDGET_TOOL, async (args, callId) => {
                const captured = captureSystemInput(budgetTool, args);
                if (captured.status === 'rejected')
                    return unavailable(BUDGET_TOOL, callId, 'WINDOW_BUDGET_REPORT_UNAVAILABLE', captured.issue.message);
                const report = typeof captured.value.report_id === 'string' ? this.reports.get(captured.value.report_id) : undefined;
                const page = captured.value.page;
                if (!report || !this.budgetReportReadable(report) || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1)
                    return unavailable(BUDGET_TOOL, callId, 'WINDOW_BUDGET_REPORT_UNAVAILABLE', 'Use the report and page from this conversation.');
                const result = budgetPage(report.report, page);
                if (page > 1 && !result.windows?.length)
                    return unavailable(BUDGET_TOOL, callId, 'WINDOW_BUDGET_REPORT_UNAVAILABLE', 'This report has no such page.');
                return { toolName: BUDGET_TOOL, toolCallId: callId, outcomeStatus: 'succeeded', result };
            });
        }
        return handlers;
    }

    setEnabled(enabled: boolean): void {
        if (this.disposed || this.enabled === enabled) return;
        this.enabled = enabled;
        if (!enabled) { this.pendingAttention.clear(); this.resetStaticPresentation(); }
        this.invalidateContexts();
    }
    /** Enable App presentation and routing while keeping the system Console available. */
    setAppsEnabled(enabled: boolean): void {
        if (this.disposed || this.appsEnabled === enabled) return;
        this.appsEnabled = enabled;
        if (!enabled) { this.pendingAttention.clear(); this.resetStaticPresentation(); }
        this.invalidateContexts();
    }
    private invalidateContexts(): void {
        this.generation++;
        this.presentations.clear();
        this.reports.clear();
        this.reportCleanupIssues([...this.contexts].flatMap(owner => owner.release()));
        this.update();
    }
    /** Rebuild the next request's Static prefix after the Host compacts its history. */
    resetStaticPresentation(): void {
        this.staticMessages.clear();
        this.staticRevision = Symbol();
    }
    setAppEnabled(installationId: string, enabled: boolean): void {
        if (this.disposed || !installationId || enabled === !this.disabledApps.has(installationId)) return;
        if (enabled) this.disabledApps.delete(installationId);
        else {
            this.disabledApps.add(installationId);
            this.pendingAttention.delete(installationId);
            for (const [content, entry] of this.staticMessages) {
                if (entry.installationId === installationId) this.staticMessages.delete(content);
            }
        }
        this.invalidateContexts();
    }
    onUpdate(callback: () => void): () => void {
        if (this.disposed) throw new Error('SEMANTIC_SOURCE_DISPOSED');
        this.listeners.add(callback);
        if (!this.subscribed) { this.desktop.output.subscribe(this.requestAttention); this.subscribed = true; }
        return () => {
            this.listeners.delete(callback);
            if (!this.listeners.size && this.subscribed) { this.desktop.output.unsubscribe(this.requestAttention); this.subscribed = false; }
        };
    }
    dispose(): Promise<void> {
        if (this.closing) return this.closing;
        this.closing = Promise.resolve().then(() => this.consoleExecutor.dispose?.());
        this.disposed = true; this.generation++; this.presentations.clear();
        this.resetStaticPresentation();
        const cleanup = [...this.contexts].flatMap(owner => owner.release());
        this.pendingAttention.clear();
        this.windowNotes.clear();
        this.reports.clear();
        if (this.subscribed) this.desktop.output.unsubscribe(this.requestAttention);
        this.subscribed = false; this.listeners.clear();
        this.reportCleanupIssues(cleanup);
        return this.closing;
    }
}
