import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { jsonSchema, ProviderToolSchemaError, type ProviderToolSchemaPolicy, type Tool } from '@aotui/agent-driver-v2';
import { collapsedWindowText, escapeXmlText, DESKTOP_TOOL_NAMES as desktopToolNames, DEFAULT_AOTUI_SYSTEM_INSTRUCTION,
    inspectRefSchema as inspectSchema, projectDesktop, adoptPresentation, captureSystemInput, diagnosticXmlText, type DesktopCapability, type NativeTool, type PresentationAdoption,
    type ViewPresentation, type WindowPresentation } from '@aotui/runtime/adapters';
import { isInstanceName, type Issue } from '@aotui/core';
import type { ContextDrivenSource, DrivenSourceContext, MessageWithTimestamp, ToolExecutionBudget, ToolResult } from '@aotui/agent-driver-v2';
import type {
    AppID, AppDiscoveryInfo, AppObservation, IDesktop, InvokeResult, ReceiptLocator, RunningApp, Turn, UpdateSignal, ViewSnapshot,
} from '@aotui/runtime';
import { BUDGET_TOOL, budgetHint, budgetPage, fitModelWindows, type BudgetNotice, type RenderedWindows,
    type WindowBudgetContent, type WindowBudgetReport, type WindowCost } from './window-budget.js';
import { createConsoleTool, consoleInputSchema, RUN_CODE, type ConsoleRoutedCall } from './console/console-tool.js';
import { createNodeScopedConsoleExecutor, type ScopedConsoleExecutor } from './console/node-process.js';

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
    consoleExecutor?: ScopedConsoleExecutor;
    maxApps?: number;
    /** Reports resource cleanup problems discovered during presentation or retirement. */
    onCleanupIssues?: (issues: readonly Issue[]) => void;
}

function loadInstruction(options: SemanticAOTUIDrivenSourceOptions): string {
    if (options.instruction?.trim()) return options.instruction.trim();
    const path = options.instructionPath ?? process.env.AOTUI_SYSTEM_INSTRUCTION_PATH;
    if (path) {
        try { return readFileSync(path, 'utf8'); }
        catch (error) { console.error(`[AOTUIDrivenSource] Failed to load system instruction from path: ${path}`, error); }
    }
    return DEFAULT_AOTUI_SYSTEM_INSTRUCTION;
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const INSPECT_REF = desktopToolNames.inspectRef;
const unavailable = (toolName: string, toolCallId: string, code: string, message: string, outcomeStatus: 'rejected' | 'unknown' = 'rejected'): ToolResult =>
    ({ toolName, toolCallId, outcomeStatus, error: { code, message } });

function dispatchFailure(name: string, callId: string, error: unknown): ToolResult {
    const code = object(error) && typeof error.code === 'string' ? error.code : undefined;
    if (code && ['APP_INSTANCE_CHANGED', 'APP_INSTANCE_MISMATCH', 'APP_INTERACTION_UNAVAILABLE',
        'VIEW_INSTANCE_REVOKED', 'TURN_NOT_ACTIVE', 'APP_DISABLED'].includes(code))
        return unavailable(name, callId, code, 'The original target is no longer available.');
    if (name === desktopToolNames.open && code === 'INSTALL_FAILED')
        return { toolName: name, toolCallId: callId, outcomeStatus: 'failed', error: { code,
            message: error instanceof Error ? error.message : 'The App failed to start.' } };
    const lifecycle = name === desktopToolNames.open || name === desktopToolNames.close;
    return unavailable(name, callId, lifecycle ? 'APP_LIFECYCLE_UNKNOWN' : 'INVOCATION_RESULT_UNKNOWN',
        'The operation outcome could not be confirmed. Check the original operation before retrying.', 'unknown');
}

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

type StandardBinding = Extract<ReturnType<typeof adoptPresentation>, { status: 'adopted' }>;
type DisplayedApp = Omit<AppDiscoveryInfo, 'status'> & { status: AppDiscoveryInfo['status'] | 'collapsed' };
interface AppIssue { code: string; message: string; path?: string }
type ViewOpening = Pick<ViewSnapshot, 'id' | 'viewInstanceId'>;
interface ContextOwner { release(): readonly Issue[] }
type PresentationEntry = { displayed?: { digest: string; timestamp: number }; bodyBytes?: number; restoreBody?: true };
type Expansion = { appId: AppID; instanceId: string; view?: ViewOpening; bodies?: ReadonlySet<string> };
type BudgetReportScope = readonly { installationId: string; appId: AppID; instanceId: string;
    views: readonly ViewOpening[] }[];
type StoredReport = { report: WindowBudgetReport; scope: BudgetReportScope; key: string; until: number };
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
        if (this.disposed || !this.appsEnabled) return;
        // Runtime notices are re-read hints for the Host preview, not model triggers.
        if (signal.reason !== 'attention_requested') return;
        const app = this.desktop.listApps().find(item => item.appId === signal.appId && item.instanceId === signal.instanceId);
        if (app?.status !== 'running' || !this.isAppEnabled(app.installationId)) return;
        this.pendingAttention.set(app.installationId, signal);
        this.update();
    };
    private subscribed = false;
    private readonly maxApps: number;
    private readonly consoleExecutor: ScopedConsoleExecutor;
    private readonly instruction: string;
    private presentations = new Map<string, PresentationEntry>();
    private presentationTime = 1;
    private readonly reports = new Map<string, StoredReport>();

    constructor(private readonly desktop: IDesktop, private readonly options: SemanticAOTUIDrivenSourceOptions = {}) {
        this.maxApps = options.maxApps ?? 128;
        const executor = options.consoleExecutor;
        if (executor !== undefined && (typeof executor !== 'function' || executor.mode !== 'scoped' || typeof executor.dispose !== 'function'))
            throw new TypeError('Provide a scoped Console executor with mode "scoped" and dispose().');
        this.consoleExecutor = executor ?? createNodeScopedConsoleExecutor();
        this.instruction = loadInstruction(options);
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
        return this.appsEnabled && !this.disposed && !this.disabledApps.has(installationId);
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
        if (this.disposed) return { messages: [], tools: {} };
        const generation = this.generation;
        const windowRevision = this.windowRevision;
        const attention = new Map(expansion ? [] : this.pendingAttention);
        const staticRevision = this.staticRevision;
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
            // Observing may have changed the accepted projection health of these instances.
            const currentApps = observed.apps.length ? new Map(this.desktop.listApps().map(app => [app.installationId, app])) : undefined;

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
                expansion.bodies = requiredBodies;
            }
            const toolCheck = (name: string, schema: NativeTool['inputSchema']) => {
                const rejected = toolSchema?.check?.(schema);
                if (!rejected) return;
                const error = new ProviderToolSchemaError(toolSchema!.label, name, rejected.path, rejected.reason);
                return boundedIssue(error.code, error.message, error.path);
            };
            const consoleIssue = toolCheck(RUN_CODE, consoleInputSchema());
            const projectionFor = ({ hints, managementOnly }: WindowPresentation, capabilities: readonly DesktopCapability[],
                notice?: BudgetNotice, desktopSuffix?: string, requiredCapabilities: readonly DesktopCapability[] = [],
                excludedTools?: Parameters<typeof projectDesktop>[0]['excludedTools']) => projectDesktop({
                turn,
                entrances: managementOnly ? [] : consoleIssue ? ['native'] : ['native', 'ptc'],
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
                catalog: apps.map(original => {
                    const current = currentApps?.get(original.installationId);
                    const app = original.status === 'running' && current?.status === 'running' &&
                        current.appId === original.appId && current.instanceId === original.instanceId ? current : original;
                    const expanding = !expansion?.view && expansion?.appId === app.appId && expansion?.instanceId === app.instanceId;
                    const note = !expanding && app.instanceId ? this.windowNotes.get(app.instanceId)?.get('') : undefined;
                    return { app, expanded: note === undefined, note, issue: issues.get(app.installationId) ?? app.issue };
                }),
                capabilities, requiredCapabilities, includeInstruction: false, compact: managementOnly,
                desktopSuffix, emptyCatalogText: installedApps.length ? '- No applications enabled for this context.' : '- No applications installed.',
                checkTool: toolCheck,
                ...(excludedTools?.length ? { excludedTools } : {}),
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
                let binding: StandardBinding | undefined;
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
                const budgetText = notice ? `\n\nContext budget: ${notice.full.estimated} estimated; ${notice.full.inputLimit} available. ` +
                    `Use the window controls or ${BUDGET_TOOL} with report_id ${notice.reportId}.\n` : '';
                const requiredCapabilities: DesktopCapability[] = [];
                if (notice || includeReportTool || hasReports) requiredCapabilities.push('readWindowBudget');
                if (notice) requiredCapabilities.push('collapse', 'expand', 'collapseView', 'expandView');
                const present = (excludedTools?: Parameters<typeof projectDesktop>[0]['excludedTools']) =>
                    projectionFor({ hints, managementOnly }, capabilities, notice, budgetText, requiredCapabilities, excludedTools);
                let projected = present();
                assertPlan(projected);
                const inspectTool = projected.tools.find(tool => tool.name === INSPECT_REF);
                const consoleTool = managementOnly || consoleIssue ? undefined : createConsoleTool([
                    ...projected.ptcTools,
                    ...(inspectTool ? [{ name: INSPECT_REF, businessSchema: inspectSchema, multiplicity: 'single' as const, system: true as const }] : []),
                ], projected.refs, this.consoleExecutor, (id, slot) => binding!.deriveInvocationId(id, slot));
                const consoleOmitted = consoleTool ? projected.ptcTools.filter(tool => !consoleTool.names.has(tool.name)) : [];
                if (consoleTool && consoleOmitted.length) {
                    const consoleIssues = new Map(consoleTool.issues.map(item => [item.tool, item]));
                    projected = present(consoleOmitted.map(tool => {
                        const detail = consoleIssues.get(tool.name);
                        return {
                            name: tool.name,
                            issue: {
                                code: 'CONSOLE_TOOL_SCHEMA_UNSUPPORTED',
                                message: detail
                                    ? `Console could not generate a program binding for ${tool.name} at ${detail.path}.`
                                    : `Console could not generate a program binding for ${tool.name}.`,
                                ...(detail ? { path: detail.path } : {}),
                            },
                        };
                    }));
                    assertPlan(projected);
                }
                const projectionViews: Array<{ content: string; timestamp: number; index: number }> = [];
                const metadataBlocks: string[] = [];
                for (const tool of projected.tools) {
                    tools[tool.name] = { description: tool.description, inputSchema: jsonSchema(tool.inputSchema) };
                }
                for (const view of projected.views) {
                    const isStaticBody = view.static === true && view.kind === 'body';
                    if (isStaticBody && staticMessages.has(view.content)) continue;
                    const key = windowKey(view.appId, view.viewInstanceId);
                    const bytes = Buffer.byteLength(view.content, 'utf8');
                    windows.push({ key, app_id: view.appId, view_id: view.viewId,
                        presentation: view.kind === 'collapsed' ? 'note' : view.kind, bytes });
                    if (isStaticBody) {
                        const message: MessageWithTimestamp = { role: 'user', region: 'static',
                            timestamp: timestamp(key, 'static\0' + view.content, bytes),
                            content: view.content };
                        const installationId = catalogApps.get(view.appId)?.installationId;
                        if (installationId !== undefined) staticMessages.set(view.content, { installationId, message });
                        messages.push(message);
                    } else {
                        const ts = timestamp(key, 'projection\0' + view.content, view.kind === 'body' ? bytes : undefined);
                        projectionViews.push({ content: view.content, timestamp: ts, index: projectionViews.length });
                    }
                }
                if (appsEnabled) {
                    if (!managementOnly) for (const app of displayed) {
                        if (app.status !== 'collapsed' || !app.appId || !app.instanceId) continue;
                        const note = collapsedWindowText(this.windowNotes.get(app.instanceId)?.get('') ?? '');
                        windows.push({ key: 'app:' + app.instanceId, app_id: app.appId, presentation: 'note',
                            bytes: Buffer.byteLength(escapeXmlText(note), 'utf8') });
                    }
                    metadataBlocks.push(projected.desktop);
                }
                if (consoleTool) {
                    tools[RUN_CODE] = consoleTool.tool;
                    metadataBlocks.push('<console_bindings>\n' + escapeXmlText(consoleTool.bindingsMessage) + '\n</console_bindings>');
                }
                for (const { issue } of projected.systemIssues) {
                    metadataBlocks.push('<aotui_diagnostic>\n' + formatAppIssue(issue) + '\n</aotui_diagnostic>');
                }
                if (!consoleTool && !managementOnly && consoleIssue) {
                    metadataBlocks.push('<aotui_diagnostic>\n' + formatAppIssue(consoleIssue) + '\n</aotui_diagnostic>');
                }
                const budgetTool = projected.tools.find(tool => tool.name === BUDGET_TOOL);
                const toolsSettlingOnAbort = new Set(projected.tools.filter(tool => tool.route || tool.name === desktopToolNames.closeView)
                    .map(tool => tool.name));
                if (consoleTool && this.consoleExecutor.settlesOnAbort) toolsSettlingOnAbort.add(RUN_CODE);
                const orderedAttention = [...attention.values()].sort((left, right) =>
                    left.timestamp - right.timestamp || left.appId.localeCompare(right.appId) || left.instanceId.localeCompare(right.instanceId));
                for (const { appId } of orderedAttention) {
                    const id = escapeXmlText(appId).replace(/"/g, '&quot;');
                    const noticeText = managementOnly
                        ? 'This App requests your attention now. View bodies are unavailable in this management-only request; use the available management actions to free context budget.'
                        : 'This App requests your attention now. Read its latest View.';
                    metadataBlocks.push(`<aotui_attention app_id="${id}" source="host">\n${noticeText}\n</aotui_attention>`);
                }
                projectionViews.sort((left, right) => left.timestamp - right.timestamp || left.index - right.index);
                const projectionBlocks = [...metadataBlocks, ...projectionViews.map(view => view.content)];
                if (projectionBlocks.length) {
                    const projectionTimestamp = projectionViews.reduce((latest, view) => Math.max(latest, view.timestamp), 0);
                    messages.push({
                        role: 'user',
                        region: 'projection',
                        timestamp: projectionTimestamp,
                        content: '<aotui_projection>\n' + projectionBlocks.join('\n\n') + '\n</aotui_projection>',
                    });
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
                        if (released || this.disposed || this.generation !== generation || expansion)
                            releaseAfterFailure(owner, new AppProjectionError('SEMANTIC_CONTEXT_RELEASED', 'This prepared context is no longer available.'));
                        if (adopted === context && turn.isCurrent) return;
                        if (adopted) throw Object.assign(new Error('Sample again to change the presentation.'), { code: 'SEMANTIC_CONTEXT_ADOPTED' });
                        if (this.windowRevision !== windowRevision)
                            releaseAfterFailure(owner, new AppProjectionError('SEMANTIC_WINDOW_CHANGED', 'A Window changed while preparing the model request.'));
                        if (this.staticRevision !== staticRevision)
                            releaseAfterFailure(owner, new AppProjectionError('SEMANTIC_CONTEXT_RELEASED', 'Static presentation changed; capture the current context.'));
                        const previousOwners = [...this.contexts].filter(prior => prior !== owner);
                        const result = adoptPresentation(this.desktop, turn, projected, { allowApp: app => this.allowed(app) });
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
                        if (!managementOnly) {
                            this.presentations = presentations;
                            this.staticMessages = staticMessages;
                            this.presentationTime = nextTimestamp;
                        }
                        for (const [installationId, signal] of attention) {
                            if (this.pendingAttention.get(installationId) === signal) this.pendingAttention.delete(installationId);
                        }
                        binding = result;
                        adopted = context;
                        this.reportCleanupIssues(cleanup);
                    },
                    executeTool: async (name, args, callId, budget, signal) => {
                        if (released || this.disposed) return name in tools ? unavailable(name, callId, 'SEMANTIC_CONTEXT_RELEASED', 'This context was released. Obtain a new context.') : undefined;
                        if (adopted !== context) return name in tools ? unavailable(name, callId, 'SEMANTIC_CONTEXT_NOT_ADOPTED', 'Adopt this prepared context before invoking its tools.') : undefined;
                        const active = turn;
                        if (!active.isCurrent) return name in tools ? unavailable(name, callId, 'TURN_NOT_ACTIVE', 'Use the currently adopted Desktop turn.') : undefined;
                        const bound = binding!;
                        if (name === RUN_CODE && consoleTool) {
                            const cancellation = signal ? AbortSignal.any([signal, consoleLifetime.signal]) : consoleLifetime.signal;
                            return consoleTool.execute(args, callId, active, cancellation, async (child, input, slot, childSignal, refSlots) => {
                                const id = bound.deriveInvocationId(callId, slot);
                                if (child === INSPECT_REF && inspectTool) {
                                    if (refSlots?.length) return { result: unavailable(child, id, 'REF_INSPECTION_INVALID', 'Supply a literal bare address.') };
                                    return { result: await this.nativeResult(bound, projected.adoption, active, inspectTool,
                                        input, id, undefined, toolSchema, childSignal) };
                                }
                                let invoked;
                                try { invoked = await bound.invokePtc(child, input, refSlots, callId, slot, { signal: childSignal }); }
                                catch (error) { return { result: dispatchFailure(child, id, error) }; }
                                return invoked.kind === 'invocation' ? this.routedResult(child, id, invoked.result) :
                                    { result: unavailable(child, id, invoked.issue.code, invoked.issue.message), admitted: false };
                            }, (locator, result) => this.reportPendingReceipt(locator, result, locator.invocationId));
                        }
                        if (!Object.hasOwn(tools, name)) return;
                        if (name === BUDGET_TOOL && budgetTool) return this.readBudget(budgetTool, args, callId);
                        try { return await this.nativeResult(bound, projected.adoption, active, projected.tools.find(tool => tool.name === name)!,
                            args, callId, budget, toolSchema, signal); }
                        catch (error) { return dispatchFailure(name, callId, error); }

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
        if (this.disposed || !this.appsEnabled) return false;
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

    private readBudget(budgetTool: NativeTool, args: unknown, callId: string): ToolResult {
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
    }

    private async nativeResult(bound: StandardBinding, adoption: PresentationAdoption, turn: Turn<never>, tool: NativeTool, input: unknown,
        callId: string, budget?: ToolExecutionBudget, toolSchema?: ProviderToolSchemaPolicy, signal?: AbortSignal): Promise<ToolResult> {
        const name = tool.name;
        const route = adoption.systemRoutes.find(route => route.name === name);
        const changesLayout = route && (route.name === desktopToolNames.expand || route.name === desktopToolNames.collapse ||
            route.name === desktopToolNames.expandView || route.name === desktopToolNames.collapseView);
        const captured = (changesLayout || route?.name === desktopToolNames.closeView) ? captureSystemInput(tool, input) : undefined;
        if (captured?.status === 'rejected') return unavailable(name, callId, captured.issue.code, captured.issue.message);
        const args = captured?.value ?? input;
        const target = changesLayout && object(args)
            ? route.targets.find(entry => entry.appId === Object.getOwnPropertyDescriptor(args, 'app_id')?.value &&
                (!('viewId' in entry) || entry.viewId === Object.getOwnPropertyDescriptor(args, 'view_id')?.value)) : undefined;
        const invoke = () => {
            const notes = target && this.windowNotes.get(target.instanceId);
            const windowState = target ? { appCollapsed: notes?.has('') ?? false,
                ...('viewInstanceId' in target ? { viewCollapsed: notes?.has(target.viewInstanceId as string) ?? false } : {}) } : undefined;
            return bound.invokeNative(name, args, callId, { signal, windowState });
        };
        const revision = this.windowRevision;
        const answer = await invoke();
        const success = (result: unknown): ToolResult => ({ toolName: name, toolCallId: callId, outcomeStatus: 'succeeded', result });
        switch (answer.kind) {
            case 'rejected': return unavailable(name, callId, answer.issue.code, answer.issue.message);
            case 'invocation': {
                const called = this.routedResult(name, callId, answer.result);
                if (answer.removal && called.result.outcomeStatus === 'succeeded') {
                    called.result.result = { success: true, view_id: object(args) ? args.view_id : undefined,
                        removal: answer.removal, data: called.result.result };
                    this.update();
                }
                if (called.pending) this.reportPendingReceipt(called.pending, called.result);
                return called.result;
            }
            case 'inspectRef': {
                const result = answer.result;
                return result.status === 'ready' ? success('schema' in result ? { schema: result.schema, path: result.path } : { value: result.value })
                    : unavailable(name, callId, result.issue.code, result.issue.message);
            }
            case 'openApp':
                this.update();
                return success({ success: true, app_id: answer.result.appId });
            case 'closeApp': {
                this.update();
                const result = answer.result;
                if (result.status !== 'settled') return { toolName: name, toolCallId: callId, outcomeStatus: 'accepted',
                    error: { code: 'APP_CLOSE_PENDING', message: 'App shutdown is still pending.' } };
                const report = result.report;
                return report.ok && report.resourcesReleased ? success({ success: true, app_id: (report.scope === 'app' ? report.appId : undefined) }) :
                    { toolName: name, toolCallId: callId, outcomeStatus: 'failed',
                        result: { success: false, app_id: (report.scope === 'app' ? report.appId : undefined), resources_released: report.resourcesReleased },
                        error: { code: 'APP_CLOSE_FAILED', message: report.failures[0]?.message ?? 'App resources have not been released.' } };
            }
            case 'windowTransition': {
                const target = answer.target;
                const view = 'viewId' in target ? { id: target.viewId, viewInstanceId: target.viewInstanceId } : undefined;
                const expanding = answer.action === 'expandApp' || answer.action === 'expandView';
                const expanded: Expansion = { appId: target.appId, instanceId: target.instanceId, view };
                const result = success({ success: true, app_id: target.appId, ...(view ? { view_id: view.id } : {}) });
                if (expanding && budget) {
                    try {
                        const issue = await this.checkExpansion(expanded, budget, result, toolSchema, signal);
                        if (issue) return issue;
                        const checked = await invoke();
                        if (checked.kind === 'rejected') return unavailable(name, callId, checked.issue.code, checked.issue.message);
                        if (checked.kind !== 'windowTransition') throw new Error('Invalid window transition');
                    } catch (error) {
                        return unavailable(name, callId, object(error) && typeof error.code === 'string' ? error.code : 'WINDOW_EXPANSION_UNAVAILABLE',
                            'The expanded request could not be prepared. The window remains collapsed.');
                    }
                }
                if (this.windowRevision !== revision || !turn.isCurrent || !this.isAppEnabled(target.installationId) || signal?.aborted)
                    return unavailable(name, callId, 'VIEW_STATE_CHANGED', 'The window layout or authorization changed during preparation.');
                this.setVisibility(target.instanceId, expanding, view, 'note' in answer ? answer.note : undefined);
                for (const key of expanded.bodies ?? []) this.presentations.set(key, { ...this.presentations.get(key), restoreBody: true });
                this.update();
                return result;
            }
        }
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
        this.closing = Promise.resolve().then(() => this.consoleExecutor.dispose());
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
