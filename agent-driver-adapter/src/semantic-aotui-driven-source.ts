import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { jsonSchema, ProviderToolSchemaError, type ProviderToolSchemaPolicy, type Tool } from '@aotui/agent-driver';
import { collapsedWindowText, escapeXmlText, DESKTOP_TOOL_NAMES as desktopToolNames, DEFAULT_AOTUI_SYSTEM_INSTRUCTION,
    inspectRefSchema as inspectSchema, projectDesktop, adoptPresentation, captureSystemInput, diagnosticXmlText, type StandardInvocationResult, type DesktopCapability, type ToolEntrance, type NativeTool, type PresentationAdoption,
    type ViewPresentation, type WindowPresentation } from '@aotui/runtime/adapters';
import { isInstanceName, type Issue, type JsonObject, type SnapshotEvidence, type SampledPreview } from '@aotui/core';
import { VersionedPresentation } from './versioned-presentation.js';
import type { AcceptedToolIntent, ManagedToolExecution, SourceContribution, ContextDrivenSource, DrivenSourceContext, MessageWithTimestamp, ToolResult } from '@aotui/agent-driver';
import type {
    AppID, AppDiscoveryInfo, AppExecutionIdentity, AppObservation, IDesktop, ManagedRuntimeExecution, InvokeResult, RunningApp, Turn, UpdateSignal, ViewSnapshot,
} from '@aotui/runtime';
import { BUDGET_TOOL, budgetHint, budgetPage, fitModelWindows, type BudgetNotice, type RenderedWindows,
    type WindowBudgetContent, type WindowBudgetReport, type WindowCost } from './window-budget.js';
import { createConsoleTool, consoleInputSchema, RUN_CODE, type ConsoleRoutedCall } from './console/console-tool.js';
import { createNodeScopedConsoleExecutor, type ScopedConsoleExecutor } from './console/node-process.js';

export interface AotuiSourceBinding {
    readonly sourceRef: string;
    readonly authorizationProof: object;
}
export interface ManagedAotuiSource {
    resolveSourceBinding(app: AppDiscoveryInfo): AotuiSourceBinding | undefined;
    readonly localExecution: Pick<ManagedRuntimeExecution, 'armDispatch' | 'recordExecutionFact'>;
}
export interface AttentionTargetPreparation {
    readonly target: AppExecutionIdentity;
    readonly source: AotuiSourceBinding;
    readonly permitId: string;
}
export type AttentionTargetResult = Readonly<{status:'ready'; changed:boolean}> | Readonly<{status:'blocked'; issue:Issue}>;
export interface RenderedViewEvidence {
    readonly viewId: string;
    readonly viewInstanceId: string;
    readonly viewType: string;
    readonly presentation: 'body' | 'hint' | 'collapsed' | 'omitted';
    readonly hasBusinessBody: boolean;
    readonly toolNames: readonly string[];
    readonly refIds: readonly string[];
}
export interface AotuiSampleEvidence {
    readonly target: AppExecutionIdentity;
    readonly source: AotuiSourceBinding;
    readonly status: 'observed' | 'preview';
    readonly sample: SnapshotEvidence;
    readonly views: readonly RenderedViewEvidence[];
}
export interface SemanticAOTUIDrivenSourceOptions {
    readonly managed?: ManagedAotuiSource;
    includeInstruction?: boolean;
    instruction?: string;
    instructionPath?: string;
    /** Trusted Host override. The standard executor uses macOS Seatbelt. */
    consoleExecutor?: ScopedConsoleExecutor;
    /** Trusted Host selection of business tool entrances. Defaults to both.
     * Standard Desktop management tools remain Native.
     */
    toolEntrances?: readonly ToolEntrance[];
    maxApps?: number;
    /** Reports resource cleanup problems discovered during presentation or retirement. */
    onCleanupIssues?: (issues: readonly Issue[]) => void;
}

function loadInstruction(options: SemanticAOTUIDrivenSourceOptions): string | undefined {
    if (options.includeInstruction === false) return undefined;
    if (options.instruction !== undefined && options.instruction.trim().length > 0) return options.instruction;
    const explicitPath = options.instructionPath;
    const envPath = explicitPath === undefined ? process.env.AOTUI_SYSTEM_INSTRUCTION_PATH : undefined;
    const path = explicitPath !== undefined ? explicitPath : (envPath || undefined);
    if (path !== undefined) {
        try {
            return readFileSync(path, 'utf8');
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw Object.assign(
                new Error(`Failed to load AOTUI system instruction from "${path}": ${reason}`, { cause: error }),
                { code: 'AOTUI_INSTRUCTION_LOAD_FAILED', path },
            );
        }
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
        'The operation outcome could not be confirmed.', 'unknown');
}

/** Keep Core receipts internal while returning Tool result data and actionable errors to the Driver. */
function semanticToolResult(toolName: string, toolCallId: string, result: InvokeResult): ToolResult {
    if (result.status === 'pending') {
        return { toolName, toolCallId, outcomeStatus: 'accepted',
            error: { code: 'INVOCATION_PENDING', message: 'The operation was accepted and may still be running.' } };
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
type PresentationEntry = { displayed?: { digest: string; timestamp: number }; bodyBytes?: number };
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
    private readonly versionedPresentation = new VersionedPresentation();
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
    private readonly sourceProofs = new WeakMap<object, { captureRef: object; inspect: () => Readonly<{
        region: string; samples: readonly AotuiSampleEvidence[]; toolBindings: ReadonlyMap<string,AotuiSourceBinding>;
        staticEntry?: { sourceRef: string; installationId: string; key: string; namespace: string; digest: string; kind: string;
            version?: number; observedRevision?: number; origin: { registrationId: string; appId: string; instanceId: string; sample: SnapshotEvidence } };
        reducibleStaticBytes: number
    }> | undefined }>();
    private readonly maxApps: number;
    private readonly consoleExecutor: ScopedConsoleExecutor;
    private readonly toolEntrances: readonly ToolEntrance[];
    private readonly instruction: string | undefined;
    private presentations = new Map<string, PresentationEntry>();
    private presentationTime = 1;
    private readonly reports = new Map<string, StoredReport>();

    constructor(private readonly desktop: IDesktop, private readonly options: SemanticAOTUIDrivenSourceOptions = {}) {
        this.maxApps = options.maxApps ?? 128;
        const entrances = options.toolEntrances ?? (options.managed ? ['native'] : ['native', 'ptc']);
        if (!Array.isArray(entrances) || !entrances.length || new Set(entrances).size !== entrances.length ||
            entrances.some(entrance => entrance !== 'native' && entrance !== 'ptc'))
            throw new TypeError('Choose native, ptc, or both tool entrances once.');
        if (options.managed && (entrances.length !== 1 || entrances[0] !== 'native'))
            throw new TypeError('Managed AOTUI requires the Native tool entrance.');
        this.toolEntrances = Object.freeze([...entrances]);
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
        if (!this.isAppEnabled(app.installationId)) return false;
        if (!this.options.managed) return true;
        const current = this.currentApp(app.installationId);
        return current !== undefined && this.bindingFor(current) !== undefined;
    }

    isAppEnabled(installationId: string): boolean {
        return this.appsEnabled && !this.disposed && !this.disabledApps.has(installationId);
    }

    private bindingFor(app: AppDiscoveryInfo) { return this.options.managed?.resolveSourceBinding(app); }

    inspectContribution(input: SourceContribution) {
        const proof = this.sourceProofs.get(input.proof);
        return proof?.captureRef === input.captureRef ? proof.inspect() : undefined;
    }

    prepareAttentionTarget(input: AttentionTargetPreparation, signal: AbortSignal): Promise<AttentionTargetResult> {
        const target = input.target;
        const app = this.currentApp(target.installationId);
        const binding = app && this.bindingFor(app);
        if (signal.aborted || !input.permitId || this.desktop.id !== target.desktopId || app?.status !== 'running' ||
            app.registrationId !== target.registrationId || app.appId !== target.appId || app.instanceId !== target.instanceId ||
            !this.isAppEnabled(target.installationId) || !binding || input.source.sourceRef !== binding.sourceRef ||
            input.source.authorizationProof !== binding.authorizationProof) {
            return Promise.resolve({ status: 'blocked', issue: { code: 'ATTENTION_TARGET_CHANGED', message: 'The original authorized target is unavailable.' } });
        }
        const changed = this.windowNotes.delete(target.instanceId);
        if (changed) this.windowRevision = Symbol();
        return Promise.resolve({ status: 'ready', changed });
    }

    private routedResult(name: string, id: string, invoked: InvokeResult): ConsoleRoutedCall {
        const result = semanticToolResult(name, id, invoked);
        if (invoked.status === 'pending') return { result, admitted: true, pending: true };
        if (invoked.status !== 'unavailable' && invoked.admitted) return { result, admitted: true, receipt: invoked };
        return invoked.admitted === undefined ? { result } : { result, admitted: invoked.admitted };
    }

    private runningApp(app: AppDiscoveryInfo) {
        const { appId, instanceId } = app;
        if (!appId || !instanceId) throw new AppProjectionError('APP_INTERACTION_UNAVAILABLE', 'No running App instance to observe.');
        const access = this.desktop.getRunningApp(appId, instanceId);
        if (access.status === 'rejected') throw new AppProjectionError(access.issue.code, access.issue.message, access.issue.path);
        return access.app;
    }

    async getContext(toolSchema?: ProviderToolSchemaPolicy, signal?: AbortSignal): Promise<DrivenSourceContext> {
        signal?.throwIfAborted();
        if (this.disposed) return { messages: [], tools: {} };
        const generation = this.generation;
        const windowRevision = this.windowRevision;
        const attention = new Map(this.pendingAttention);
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
                const installedInstances = new Set(installedApps.flatMap(app => app.instanceId ? [app.instanceId] : []));
                for (const id of this.windowNotes.keys()) if (!installedInstances.has(id)) this.windowNotes.delete(id);
            }
            const previous = this.presentations;
            const presentationTime = Math.max(Date.now(), this.presentationTime);
            const issues = new Map<string, AppIssue>();
            const requests: RunningApp[] = [];
            const observing = new Map<AppID, AppDiscoveryInfo>();
            const collapsedPreviews = new Map<string, SampledPreview>();
            for (const app of apps) {
                if (released || this.generation !== generation) break;
                if (app.status !== 'running') continue;
                if (this.windowNotes.get(app.instanceId)?.has('')) {
                    if (this.options.managed) {
                        const result = await this.runningApp(app).preview({ signal });
                        if (result.status === 'previewed' && result.instanceId === app.instanceId && result.appId === app.appId) collapsedPreviews.set(app.installationId, result);
                        else if (result.status === 'rejected') issues.set(app.installationId, boundedIssue(result.issue.code, result.issue.message));
                    }
                    continue;
                }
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
                if (!notes.size) this.windowNotes.delete(snapshot.instanceId);
            }
            for (const [installationId, signal] of attention) {
                if (apps.some(app => app.status === 'running' && app.installationId === installationId &&
                    app.appId === signal.appId && app.instanceId === signal.instanceId)) continue;
                attention.delete(installationId);
                if (this.pendingAttention.get(installationId) === signal) this.pendingAttention.delete(installationId);
            }
            const toolCheck = (name: string, schema: NativeTool['inputSchema']) => {
                const rejected = toolSchema?.check?.(schema);
                if (!rejected) return;
                const error = new ProviderToolSchemaError(toolSchema!.label, name, rejected.path, rejected.reason);
                return boundedIssue(error.code, error.message, error.path);
            };
            const wantsConsole = this.toolEntrances.includes('ptc');
            const consoleIssue = wantsConsole ? toolCheck(RUN_CODE, consoleInputSchema()) : undefined;
            if (consoleIssue && !this.toolEntrances.includes('native'))
                throw new AppProjectionError(consoleIssue.code, consoleIssue.message, consoleIssue.path);
            const entrances = consoleIssue ? this.toolEntrances.filter(entrance => entrance !== 'ptc') : this.toolEntrances;
            const projectionFor = ({ hints, managementOnly }: WindowPresentation, capabilities: readonly DesktopCapability[],
                notice?: BudgetNotice, desktopSuffix?: string, requiredCapabilities: readonly DesktopCapability[] = [],
                excludedTools?: Parameters<typeof projectDesktop>[0]['excludedTools']) => projectDesktop({
                turn,
                entrances: managementOnly ? [] : entrances,
                apps: [...catalog.values()].map(snapshot => ({
                    appId: snapshot.appId, instanceId: snapshot.instanceId,
                    layout: new Map(snapshot.views.map(view => {
                        const key = windowKey(snapshot.appId, view.viewInstanceId);
                        const note = view.static ? undefined : this.windowNotes.get(snapshot.instanceId)?.get(view.viewInstanceId);
                        const choice: ViewPresentation = note !== undefined ? { kind: 'collapsed', note }
                            : hints.has(key) ? { kind: 'hint', text: budgetHint(notice!.full) } : { kind: 'body' };
                        return [view.viewInstanceId, choice];
                    })),
                })),
                catalog: apps.map(original => {
                    const current = currentApps?.get(original.installationId);
                    const app = original.status === 'running' && current?.status === 'running' &&
                        current.appId === original.appId && current.instanceId === original.instanceId ? current : original;
                    const note = app.instanceId ? this.windowNotes.get(app.instanceId)?.get('') : undefined;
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
            const versionedCapture = this.options.managed && this.versionedPresentation.capture(this.desktop.id, apps.map(original => {
                const current = this.currentApp(original.installationId);
                const source = current && this.bindingFor(current);
                if (!source || !current || original.registrationId !== current.registrationId || original.status !== current.status ||
                    original.instanceId !== current.instanceId)
                    throw new AppProjectionError('STATIC_SOURCE_UNAVAILABLE', 'The original authorized App changed during sampling.');
                return { app: current, ...source, observation: original.appId ? catalog.get(original.appId) ?? collapsedPreviews.get(original.installationId) : undefined };
            }));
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
                    return displayed;
                };
                if (appsEnabled && this.instruction !== undefined && !managementOnly)
                    messages.push({ role: 'user', content: this.instruction, timestamp: 1, region: 'static' });
                if (appsEnabled && !managementOnly && !versionedCapture)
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
                const consoleTool = managementOnly || !wantsConsole || consoleIssue ? undefined : createConsoleTool([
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
                const projectionViews: Array<{ appId: string; instanceId: string; viewInstanceId: string; mode: 'body' | 'hint' | 'collapsed';
                    content: string; digest: string; timestamp: number; index: number }> = [];
                const metadataBlocks: string[] = [];
                for (const tool of projected.tools) {
                    tools[tool.name] = { description: tool.description, inputSchema: jsonSchema(tool.inputSchema) };
                }
                for (const view of projected.views) {
                    const isStaticBody = view.static === true && view.kind === 'body';
                    if (versionedCapture && catalog.get(view.appId)?.views.some(raw => raw.viewInstanceId === view.viewInstanceId && raw.static)) continue;
                    if (isStaticBody && staticMessages.has(view.content)) continue;
                    const key = windowKey(view.appId, view.viewInstanceId);
                    const bytes = Buffer.byteLength(view.content, 'utf8');
                    windows.push({ key, app_id: view.appId, view_id: view.viewId,
                        presentation: view.kind === 'collapsed' ? 'note' : view.kind, bytes });
                    if (isStaticBody) {
                        const message: MessageWithTimestamp = { role: 'user', region: 'static',
                            timestamp: timestamp(key, 'static\0' + view.content, bytes).timestamp,
                            content: view.content };
                        const installationId = catalogApps.get(view.appId)?.installationId;
                        if (installationId !== undefined) staticMessages.set(view.content, { installationId, message });
                        messages.push(message);
                    } else {
                        const entry = timestamp(key, 'projection\0' + view.content, view.kind === 'body' ? bytes : undefined);
                        projectionViews.push({ appId: view.appId, instanceId: catalog.get(view.appId)!.instanceId, viewInstanceId: view.viewInstanceId,
                            mode: view.kind, content: view.content, digest: entry.digest, timestamp: entry.timestamp, index: projectionViews.length });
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
                const versionedCandidate = versionedCapture?.(projectionViews, () => ++nextTimestamp, managementOnly);
                if (versionedCandidate) messages.push(...versionedCandidate.staticBlocks.map(block => block.message));
                const projectionBlocks = [...metadataBlocks, ...(versionedCandidate?.dynamic ?? projectionViews.map(view => view.content))];
                if (projectionBlocks.length) {
                    const projectionTimestamp = projectionViews.reduce((latest, view) => Math.max(latest, view.timestamp), 0);
                    messages.push({
                        role: 'user',
                        region: 'projection',
                        timestamp: projectionTimestamp,
                        content: '<aotui_projection>\n' + projectionBlocks.join('\n\n') + '\n</aotui_projection>',
                    });
                }
                const captureRef = Object.freeze({});
                const originals = apps.map(app => ({ app, binding: this.bindingFor(app) }));
                const isAuthorized = () => !released && !this.disposed && this.generation === generation && originals.every(({app,binding}) => {
                    const current = this.currentApp(app.installationId);
                    const live = current && this.bindingFor(current);
                    return !!binding && !!live && current?.registrationId === app.registrationId && current?.instanceId === app.instanceId &&
                        live.sourceRef === binding.sourceRef && live.authorizationProof === binding.authorizationProof;
                });
                const samples: AotuiSampleEvidence[] = [];
                const toolBindings = new Map<string,AotuiSourceBinding>();
                for (const {app,binding: source} of originals) {
                    if (!source || app.status !== 'running') continue;
                    const observed = catalog.get(app.appId);
                    const preview = collapsedPreviews.get(app.installationId);
                    const sample = observed?.sample ?? preview?.sample;
                    if (!sample) continue;
                    const target = {desktopId:this.desktop.id, installationId:app.installationId, registrationId:app.registrationId, appId:app.appId, instanceId:app.instanceId};
                    const selected = projected.adoption.apps.find(a => a.appId === app.appId && a.instanceId === app.instanceId);
                    const views = (observed?.views ?? []).map((view): RenderedViewEvidence => {
                        const rendered = projected.views.find(v => v.appId === app.appId && v.viewInstanceId === view.viewInstanceId);
                        const actualTools = selected?.views.find(v => v.viewId === view.id)?.toolIds ?? [];
                        const toolNames = projected.tools.filter(t => t.route?.appId === app.appId && actualTools.includes(t.route.toolId)).map(t => t.name);
                        for (const tool of toolNames) toolBindings.set(tool, source);
                        return {viewId:view.id, viewInstanceId:view.viewInstanceId, viewType:view.type, presentation:rendered?.kind ?? 'omitted',
                            hasBusinessBody: !managementOnly && rendered?.kind === 'body' && !view.static && Boolean(view.body?.trim()),
                            toolNames, refIds:selected?.refs.filter(r=>r.viewId===view.id).map(r=>r.refId) ?? []};
                    });
                    samples.push({target,source,status:observed ? 'observed' : 'preview',sample,views});
                }
                const sampleCurrent = () => isAuthorized() && samples.every(s => {
                    const access = this.desktop.getRunningApp(s.target.appId,s.target.instanceId);
                    return access.status === 'ready' && access.app.isSampleCurrent?.(s.sample) === true;
                });
                const sendable = () => sampleCurrent() && (versionedCandidate?.canSend() ?? true);
                const sidecar = this.options.managed ? {captureRef, isCurrent:sendable, messages:messages.map((message,index) => {
                    const proof = Object.freeze({});
                    const region = message.region ?? 'session';
                    const block = region === 'static' ? versionedCandidate?.staticBlocks.find(entry => entry.message === message) : undefined;
                    const staticEntry = block && { sourceRef:block.sourceRef, installationId:block.installationId, key:block.key, namespace:block.namespace,
                        digest:block.digest, kind:block.kind, version:block.version, observedRevision:block.observedRevision, origin:block.origin };
                    this.sourceProofs.set(proof, {captureRef, inspect: () => sampleCurrent() && (versionedCandidate?.isCurrent() ?? true) ?
                        {region,samples:region === 'projection' && !managementOnly ? samples : [],toolBindings,staticEntry,
                            reducibleStaticBytes:versionedCandidate?.staticHighWaterBytes ?? 0} : undefined});
                    return {index,proof,retention:'protected' as const};
                })} : undefined;
                const context: DrivenSourceContext = {
                    ...(sidecar && { sidecar, requiresPresentationRebuild:versionedCandidate?.requiresRebuild === true, confirmAcceptedPresentation: confirmed => {
                        if (confirmed.captureRef === captureRef && confirmed.batchRef && confirmed.finalWireProof &&
                            confirmed.attempt.purpose === 'business' && confirmed.attempt.mode === 'normal' && isAuthorized()) versionedCandidate?.confirm();
                    }}),
                    messages, tools, preserveTools: true, toolsSettlingOnAbort,
                    release: () => {
                        const issues = owner.release();
                        if (issues.length) throw cleanupFailure(issues);
                    },
                    ...(managementOnly ? { managementOnly: true } : {}),
                    ...(appsEnabled ? { fitModelBudget: (measure, withFeedback) =>
                        fitModelWindows(full, render, previous, measure, withFeedback, locate) } : {}),
                    adopt: () => {
                        if (released || this.disposed || this.generation !== generation)
                            releaseAfterFailure(owner, new AppProjectionError('SEMANTIC_CONTEXT_RELEASED', 'This prepared context is no longer available.'));
                        if (adopted === context && turn.isCurrent) return;
                        if (adopted) throw Object.assign(new Error('Sample again to change the presentation.'), { code: 'SEMANTIC_CONTEXT_ADOPTED' });
                        if (this.windowRevision !== windowRevision)
                            releaseAfterFailure(owner, new AppProjectionError('SEMANTIC_WINDOW_CHANGED', 'A Window changed while preparing the model request.'));
                        if (this.staticRevision !== staticRevision)
                            releaseAfterFailure(owner, new AppProjectionError('SEMANTIC_CONTEXT_RELEASED', 'Static presentation changed; capture the current context.'));
                        const result = adoptPresentation(this.desktop, turn, projected, { allowApp: app => this.allowed(app) });
                        if (result.status === 'rejected') {
                            const error = Object.assign(new Error('The prepared context could not be adopted.'), {
                                code: 'SEMANTIC_ADOPTION_FAILED', cause: result.issue,
                            });
                            releaseAfterFailure(owner, error);
                        }
                        signal?.removeEventListener('abort', abortPreparation);
                        const cleanup = result.cleanupIssues;
                        if (!turn.isCurrent || released || this.generation !== generation || this.staticRevision !== staticRevision) {
                            this.reportCleanupIssues(cleanup);
                            releaseAfterFailure(owner, new AppProjectionError('SEMANTIC_CONTEXT_RELEASED', 'The App selection changed during adoption.'));
                        }
                        if (!managementOnly) {
                            this.presentations = presentations;
                            if (!versionedCapture) this.staticMessages = staticMessages;
                            this.presentationTime = nextTimestamp;
                        }
                        for (const [installationId, signal] of attention) {
                            if (this.pendingAttention.get(installationId) === signal) this.pendingAttention.delete(installationId);
                        }
                        binding = result;
                        adopted = context;
                        this.reportCleanupIssues(cleanup);
                    },
                    ...(this.options.managed && {executeManagedTool: async (intent, args, signal) => {
                        const name = intent.publicToolName;
                        if (!binding || adopted !== context || !turn.isCurrent || !isAuthorized() || !Object.hasOwn(tools,name))
                            return this.rejectManaged(binding, intent, {code:'TURN_NOT_ACTIVE',message:'The original authorized Turn or Tool is unavailable.'});
                        const tool = projected.tools.find(t => t.name === name);
                        if (!tool) return this.rejectManaged(binding, intent, { code:'TOOL_NOT_AVAILABLE',message:'The original Tool was unavailable.' });
                        return this.managedNative(binding, projected.adoption, turn, tool, args, intent, signal);
                    }}),
                    executeTool: async (name, args, callId, signal) => {
                        if (this.options.managed) return unavailable(name,callId,'MANAGED_EXECUTION_REQUIRED','Use the original committed Tool intent.');
                        if (released || this.disposed) return name in tools ? unavailable(name, callId, 'SEMANTIC_CONTEXT_RELEASED', 'This context was released. Obtain a new context.') : undefined;
                        if (adopted !== context) return name in tools ? unavailable(name, callId, 'SEMANTIC_CONTEXT_NOT_ADOPTED', 'Adopt this prepared context before invoking its tools.') : undefined;
                        const active = turn;
                        if (!active.isCurrent) return name in tools ? unavailable(name, callId, 'TURN_NOT_ACTIVE', 'Use the currently adopted Desktop turn.') : undefined;
                        const bound = binding!;
                        if (name === RUN_CODE && consoleTool) {
                            const cancellation = signal ? AbortSignal.any([signal, consoleLifetime.signal]) : consoleLifetime.signal;
                            return consoleTool.execute(args, callId, active, cancellation, async (child, input, slot, childSignal) => {
                                const id = bound.deriveInvocationId(callId, slot);
                                if (child === INSPECT_REF && inspectTool) {
                                    return { result: await this.nativeResult(bound, projected.adoption, active, inspectTool,
                                        input, id, childSignal, { inspectRefAudience: 'program', consoleAvailable: true }) };
                                }
                                let invoked;
                                try { invoked = await bound.invokePtc(child, input, callId, slot, { signal: childSignal }); }
                                catch (error) { return { result: dispatchFailure(child, id, error) }; }
                                return invoked.kind === 'invocation' ? this.routedResult(child, id, invoked.result) :
                                    { result: unavailable(child, id, invoked.issue.code,
                                        invoked.issue.message + (invoked.issue.path ? ' At ' + invoked.issue.path + '.' : '')), admitted: false };
                            });
                        }
                        if (!Object.hasOwn(tools, name)) return;
                        if (name === BUDGET_TOOL && budgetTool) return this.readBudget(budgetTool, args, callId);
                        try { return await this.nativeResult(bound, projected.adoption, active, projected.tools.find(tool => tool.name === name)!,
                            args, callId, signal, { inspectRefAudience: 'model', consoleAvailable: Boolean(consoleTool) }); }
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

    private rejectManaged(bound: StandardBinding | undefined, intent: AcceptedToolIntent, issue: Issue): ManagedToolExecution {
        if (!bound) return {status:'needs-recording', result:unavailable(intent.publicToolName,intent.toolCallId,issue.code,issue.message),
            fact:{kind:'not-dispatched',issue}};
        const record = bound.rejectManagedNative(intent.toolCallId,intent,issue);
        return record.status === 'committed' ? {status:'recorded',executionRecordRef:record.recordRef,
            result:unavailable(intent.publicToolName,intent.toolCallId,issue.code,issue.message)} : record;
    }

    private async managedNative(bound: StandardBinding, adoption: PresentationAdoption, turn: Turn<never>, tool: NativeTool,
        input: unknown, intent: AcceptedToolIntent, signal: AbortSignal): Promise<ManagedToolExecution> {
        const name = tool.name, id = intent.toolCallId;
        const revision = this.windowRevision;
        const current = () => this.windowRevision === revision && turn.isCurrent && !signal.aborted && !this.disposed;
        const route = adoption.systemRoutes.find(r => r.name === name);
        const captured = route ? captureSystemInput(tool,input) : undefined;
        if (captured?.status === 'rejected') return this.rejectManaged(bound,intent,captured.issue);
        const args = captured?.value ?? input;
        const guarded = {operation:intent, signal, isCurrent:current};
        const recordLocal = (action: Parameters<StandardBinding['executeManagedLocal']>[2], execute:()=>ToolResult, isCurrent = current): ManagedToolExecution => {
            const local = bound.executeManagedLocal(id,{...guarded,isCurrent},action,() => {
                const value = execute();
                return {value,result: value.error ? {status:'rejected' as const,issue:value.error} :
                    {status:'completed' as const,result:{success:true as const,data:value.result as JsonObject}}};
            });
            if (local.status === 'unconfirmed') return local;
            if (local.status === 'rejected') return {status:'recorded', executionRecordRef:local.executionRecordRef,
                result:{...unavailable(name,id,local.issue.code,local.issue.message),outcomeStatus:local.outcomeStatus ?? 'rejected'}};
            return {status:'recorded',executionRecordRef:local.executionRecordRef,result:local.value};
        };
        if (name === BUDGET_TOOL) {
            const parsed = captureSystemInput(tool,input);
            if (parsed.status === 'rejected') return this.rejectManaged(bound,intent,parsed.issue);
            const key = parsed.value.report_id;
            const report = typeof key === 'string' ? this.reports.get(key) : undefined;
            if (!report || !this.budgetReportReadable(report)) return this.rejectManaged(bound,intent,{code:'WINDOW_BUDGET_REPORT_UNAVAILABLE',message:'Use the current report.'});
            return recordLocal({kind:'read_window_budget',effectiveArgs:parsed.value},()=>this.readBudget(tool,args,id),
                () => current() && this.budgetReportReadable(report));
        }
        const target = route && 'targets' in route && object(args) ? route.targets.find(candidate =>
            'appId' in candidate && candidate.appId === args.app_id && (!('viewId' in candidate) || candidate.viewId === args.view_id)) : undefined;
        const notes = target && 'instanceId' in target ? this.windowNotes.get(target.instanceId) : undefined;
        const windowState = target ? {appCollapsed:notes?.has('') ?? false,...('viewInstanceId' in target ?
            {viewCollapsed:notes?.has(String(target.viewInstanceId)) ?? false} : {})} : undefined;
        const answer = await bound.invokeNative(name,args,id,{operation:intent,signal,windowState,inspectRefAudience:'model',consoleAvailable:false});
        if (answer.status === 'unconfirmed') return answer;
        if (answer.status === 'needs-local-apply') return recordLocal(answer.transition,
            ()=>this.presentNativeResult(answer.transition,name,id,args,revision,turn,signal));
        return {status:'recorded',executionRecordRef:answer.executionRecordRef,
            result:this.presentNativeResult(answer.result,name,id,args,revision,turn,signal)};
    }

    private async nativeResult(bound: StandardBinding, adoption: PresentationAdoption, turn: Turn<never>, tool: NativeTool, input: unknown,
        callId: string, signal?: AbortSignal, inspectOptions?: { inspectRefAudience?: 'model' | 'program'; consoleAvailable?: boolean }): Promise<ToolResult> {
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
            return bound.invokeNative(name, args, callId, {
                signal, windowState,
                ...(inspectOptions?.inspectRefAudience ? { inspectRefAudience: inspectOptions.inspectRefAudience } : {}),
                ...(inspectOptions?.consoleAvailable !== undefined ? { consoleAvailable: inspectOptions.consoleAvailable } : {}),
            });
        };
        const revision = this.windowRevision;
        return this.presentNativeResult(await invoke(),name,callId,args,revision,turn,signal);
    }

    private presentNativeResult(answer: StandardInvocationResult, name: string, callId: string, args: unknown,
        revision: symbol, turn: Turn<never>, signal?: AbortSignal): ToolResult {
        const success = (result: unknown): ToolResult => ({ toolName: name, toolCallId: callId, outcomeStatus: 'succeeded', result });
        switch (answer.kind) {
            case 'rejected':
                return {toolName:name,toolCallId:callId,outcomeStatus: 'outcomeStatus' in answer && answer.outcomeStatus === 'failed' ? 'failed' :
                    'outcomeStatus' in answer && answer.outcomeStatus === 'unknown' ? 'unknown' : 'rejected',
                    error:{code:answer.issue.code,message:answer.issue.message}};
            case 'invocation': {
                const called = this.routedResult(name, callId, answer.result);
                if (answer.removal && called.result.outcomeStatus === 'succeeded') {
                    called.result.result = { success: true, view_id: object(args) ? args.view_id : undefined,
                        removal: answer.removal, data: called.result.result };
                    this.update();
                }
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
                const result = success({ success: true, app_id: target.appId, ...(view ? { view_id: view.id } : {}) });
                if (this.windowRevision !== revision || !turn.isCurrent || !this.isAppEnabled(target.installationId) || signal?.aborted)
                    return unavailable(name, callId, 'VIEW_STATE_CHANGED', 'The window layout or authorization changed during preparation.');
                this.setVisibility(target.instanceId, expanding, view, 'note' in answer ? answer.note : undefined);
                this.update();
                return result;
            }
        }
    }

    /** Enable App presentation and routing while keeping the system Console available. */
    setAppsEnabled(enabled: boolean): void {
        if (this.disposed || this.appsEnabled === enabled) return;
        this.appsEnabled = enabled;
        if (!enabled) { this.pendingAttention.clear(); this.versionedPresentation.clear(); this.resetStaticPresentation(); }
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
        this.versionedPresentation.reset();
        this.staticRevision = Symbol();
    }
    setAppEnabled(installationId: string, enabled: boolean): void {
        if (this.disposed || !installationId || enabled === !this.disabledApps.has(installationId)) return;
        if (enabled) this.disabledApps.delete(installationId);
        else {
            this.disabledApps.add(installationId);
            this.versionedPresentation.purge(installationId);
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
        this.disposed = true; this.generation++; this.presentations.clear(); this.versionedPresentation.clear();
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
