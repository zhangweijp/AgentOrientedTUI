/**
 * @aotui/agent-driver - AgentDriver Core
 * 
 * 多源消息聚合器，负责：
 * 1. 聚合来自多个 ContextDrivenSource 的消息和工具
 * 2. 组织请求的 Static、Projection 与 Active Tail
 * 3. 路由 ToolCall 到对应的 ContextDrivenSource
 * 4. 管理工作循环
 * 
 * 设计原则：
 * - **依赖反转**: 依赖 ContextDrivenSource 接口，不依赖具体实现
 * - **职责清晰**: AgentDriver 只负责聚合和路由，不负责业务逻辑
 * - **可扩展**: 易于添加新的 ContextDrivenSource
 */

import { randomUUID } from 'node:crypto';
import { asSchema, type ModelMessage, type ToolModelMessage, type Tool } from 'ai';
import type {
    ContextDrivenSource,
    DrivenSourceContext,
    MessageWithTimestamp,
    FittedModelRequest,
    ModelInputMeasurement,
    ToolResult,
    ToolOutcomeStatus,
    AgentDriverConfig,
    AgentState,
} from './interfaces.js';
import type { AcceptedToolIntent, DriverCleanupEvidence, DriverDrainOptions, DriverIssue, DriverQuiescence, DriverWorkState,
    ManagedToolExecution } from './managed-contracts.js';
import type { SourceSidecar, SourceContribution, RunPermit } from './managed-contracts.js';
import { committed, validateManagedConfig, ManagedRunExecution, ManagedRequest, ManagedFailure, fail, asIssue, rejectedTool, type CommittedResponse } from './managed-execution.js';
import { debounce } from '../utils/debounce.js';
import { Logger } from '../utils/logger.js';
import { LLMClient, inputBudgetExceeded, isConfirmedContextOverflowError, ModelInputError } from './llm-client.js';
import { ProviderToolSchemaError } from './provider-tool-schema.js';
import { assembleContextRegions, getClientToolCallIds, getToolResultIds, pairHistoryToolMessages, validateContextMessage } from './context-regions.js';
import {
    applyToolResultBudget,
    attachTrustedToolOutcomes,
    MAX_INSPECT_REF_GUARD_TOOL_RESULT_BYTES,
    MAX_MODEL_TOOL_RESULT_BYTES,
    measureSingleToolResultBytes,
} from './tool-result-budget.js';

const REQUEST_SKIPPED = Symbol('model request skipped');
const TOOL_TURN_CLOSED = Symbol('tool turn closed');

function modelRunIssue(error: unknown, fallback: string): DriverIssue {
    if (error instanceof ModelInputError && error.code === 'MODEL_INPUT_BUDGET_EXCEEDED') {
        return { code: error.code, message: 'The model input exceeds the available budget.' };
    }
    return asIssue(error, fallback);
}

interface CapturedSourceContext {
    source: ContextDrivenSource;
    context: DrivenSourceContext;
    release?: DrivenSourceContext['release'];
    version?: number;
    resourceRef?: string;
    waitForRelease?: DrivenSourceContext['waitForRelease'];
}

interface ToolExecutionRoute {
    source: ContextDrivenSource;
    executeTool?: DrivenSourceContext['executeTool'];
    settlesOnAbort: boolean;
    executeManagedTool?: DrivenSourceContext['executeManagedTool'];
    executor: DrivenSourceContext;
    driverArmed: boolean;
    version?: number;
}
type InputMeasure = NonNullable<Awaited<ReturnType<LLMClient['createInputMeasurement']>>>;
type ToolBatch = { assistant: ModelMessage; results: readonly ToolResult[]; feedbackSource?: ContextDrivenSource; routes: ReadonlyMap<string, ToolExecutionRoute> };

function createToolTurn() {
    let closing = false;
    let interrupt!: (value: typeof TOOL_TURN_CLOSED) => void;
    let delivered!: () => void;
    let failed!: (error: unknown) => void;
    const interrupted = new Promise<typeof TOOL_TURN_CLOSED>(resolve => { interrupt = resolve; });
    const completion = new Promise<void>((resolve, reject) => {
        delivered = resolve;
        failed = reject;
    });
    void completion.catch(() => {});
    return {
        interrupted, completion, delivered, failed,
        get closing() { return closing; },
        close() { closing = true; interrupt(TOOL_TURN_CLOSED); },
    };
}

type ToolTurn = ReturnType<typeof createToolTurn>;

function recoveryHistory(messages: readonly MessageWithTimestamp[], onPair?: (copy: MessageWithTimestamp, source: MessageWithTimestamp) => void): MessageWithTimestamp[] {
    const allowed = messages.filter(message =>
        message.region === undefined || message.region === 'session' ||
        (message.role === 'system' && message.region === 'static'));
    const systems = allowed.filter(message => message.role === 'system');
    const session = allowed
        .filter(message => message.region === undefined || message.region === 'session')
        .sort((a, b) => a.timestamp - b.timestamp);
    const paired = pairHistoryToolMessages(session, undefined, onPair);
    let latestUser: MessageWithTimestamp | undefined;
    for (let index = paired.length - 1; index >= 0; index -= 1) {
        if (paired[index]?.role === 'user') { latestUser = paired[index]; break; }
    }
    let latestBatch: MessageWithTimestamp[] = [];
    for (let index = paired.length - 1; index >= 0; index -= 1) {
        const message = paired[index]!;
        const clientIds = getClientToolCallIds(message);
        if (clientIds.length === 0) continue;
        const tools: MessageWithTimestamp[] = [];
        for (let cursor = index + 1; cursor < paired.length && paired[cursor]?.role === 'tool'; cursor += 1) {
            tools.push(paired[cursor]!);
        }
        const delivered = new Set(tools.flatMap(getToolResultIds));
        if (clientIds.every(id => delivered.has(id))) {
            latestBatch = [message, ...tools];
        }
        break;
    }
    const kept = new Set<MessageWithTimestamp>([...(latestUser ? [latestUser] : []), ...latestBatch]);
    return [...systems, ...paired.filter(message => message.role !== 'system' && kept.has(message))];
}

/**
 * AgentDriver - 核心类
 */
export class AgentDriver {
    private static nextId = 1;

    private readonly driverId: number;
    private sources: ContextDrivenSource[];
    private unsubscribers: (() => void)[] = [];
    private updateDebounced: ReturnType<typeof debounce<() => void>>;
    private logger: Logger;
    private config: AgentDriverConfig;
    private llmClient: LLMClient;
    private sourceEnabledMap = new Map<string, boolean>();
    private readonly sourceVersions = new Map<string, number>();
    private admission?: AbortController;
    private preparing = false;
    private parked = false;
    private acceptingUpdates = true;
    private activeManaged?: ManagedRunExecution;
    private settling = false;
    private held?: { owner: ManagedRunExecution; issue: DriverIssue; committed: boolean };
    private lastCleanup: DriverCleanupEvidence[] = [];
    private readonly reconciledCleanup: DriverCleanupEvidence[] = [];
    private readonly cleanupFailures: DriverCleanupEvidence[] = [];
    private readonly workListeners = new Set<() => void>();
    private readonly outstanding = new Set<Promise<unknown>>();

    // 状态机
    private state: AgentState = 'idle';
    private pending: false | 'update' | 'explicit' = false;
    private runInFlight: Promise<void> | null = null;
    private runController?: AbortController;
    private toolTurn?: ToolTurn;
    private runningTool?: { source: string; controller: AbortController };
    private lastInputSignature: string | null = null;
    private stableOrder: readonly string[] = [];
    private lastRunFailed = false;

    private running = false;
    private paused = false;
    private disposed = false;

    constructor(config: AgentDriverConfig) {
        if (config.managed) validateManagedConfig(config.managed);
        this.config = config;
        this.sources = config.sources;
        this.logger = new Logger('AgentDriver');
        this.llmClient = new LLMClient(config.llm);
        this.driverId = AgentDriver.nextId++;
        this.sources.forEach((source) => this.sourceEnabledMap.set(source.name, true));

        // 创建防抖的更新处理函数
        const debounceMs = config.workLoop?.debounceMs ?? 300;
        this.updateDebounced = debounce(() => {
            // handleUpdate 现在不阻塞，可以安全调用
            this.handleUpdate().catch((error) => {
                this.logger.error('Error in debounced handleUpdate:', error);
            });
        }, debounceMs, config.managed?.maxWaitMs);

        try {
            this.setupUpdateListeners();
            if (!config.managed) this.start();
        } catch (error) {
            this.running = false;
            try { this.dispose(); }
            catch (cleanupError) {
                throw new AggregateError([error, cleanupError], error instanceof Error ? error.message : String(error), { cause: error });
            }
            throw error;
        }
    }

    /**
     * 获取 Driver 实例 ID (用于排查多实例并发)
     */
    getId(): number {
        return this.driverId;
    }

    /**
     * 获取当前状态 (用于测试)
     */
    getState(): AgentState {
        return this.state;
    }

    /**
     * 是否有待处理的更新 (用于测试)
     */
    hasPendingUpdate(): boolean {
        return this.pending !== false;
    }

    setSourceEnabled(sourceName: string, enabled: boolean): void {
        if (this.sourceEnabledMap.get(sourceName) !== enabled) this.sourceVersions.set(sourceName, (this.sourceVersions.get(sourceName) ?? 0) + 1);
        this.sourceEnabledMap.set(sourceName, enabled);
        if (!enabled && this.runningTool?.source === sourceName) this.runningTool.controller.abort();
        if (this.running || this.config.managed && this.acceptingUpdates) this.signalUpdate();
    }

    private getActiveSources(): ContextDrivenSource[] {
        return this.sources.filter((source) => this.sourceEnabledMap.get(source.name) !== false);
    }

    /**
     * 设置更新监听器
     * 
     * 订阅所有 ContextDrivenSource 的更新事件
     */
    private setupUpdateListeners(): void {
        // A Source may announce its initial context synchronously during subscription.
        let subscribing = true;
        this.sources.forEach((source) => {
            const unsubscribe = source.onUpdate(() => {
                this.logger.debug(`Update signal from source: ${source.name}`);
                if (!this.disposed && (subscribing || this.running || this.config.managed && this.acceptingUpdates)) this.signalUpdate();
            });
            this.unsubscribers.push(unsubscribe);
        });
        subscribing = false;

        this.logger.info(`Listening to ${this.sources.length} driven sources`);
    }

    private async collectMessages(captured: readonly CapturedSourceContext[], management: CapturedSourceContext | undefined,
        batch?: ToolBatch, feedback?: object, notices: readonly string[] = []) {
        const origins = new Map<MessageWithTimestamp, { sidecar: SourceSidecar; index: number }>();
        const read = ({ context }: CapturedSourceContext) => context.messages.map((message, index) => {
            if (!this.config.managed || !context.sidecar) return message;
            const metadata = context.sidecar.messages.filter(entry => entry.index === index);
            const copy = { ...message, ...(message.role === 'user' && (message.region ?? 'session') === 'session' &&
                metadata.length > 0 && metadata.every(entry => entry.retention === 'settled') && { settledPrefix: true as const }) };
            origins.set(copy, { sidecar: context.sidecar, index });
            return copy;
        });
        const history = captured.flatMap(item => item === management ? [] : read(item));
        if (batch) {
            const { assistant, results, feedbackSource, routes } = batch;
            const identical = JSON.stringify(assistant.content);
            for (let index = this.config.managed ? -1 : history.length - 1; index >= 0; index--) {
                const message = history[index]!;
                if (message.role === 'assistant' && JSON.stringify(message.content) === identical) { history.splice(index, 1); break; }
            }
            const time = history.reduce((latest, message) => Math.max(latest, message.timestamp), Date.now()) + 1;
            const toolMessage = this.createToolMessage(results, feedback, result => routes.get(result.toolName)?.source === feedbackSource);
            history.push({ ...assistant, timestamp: time },
                { ...attachTrustedToolOutcomes(toolMessage, results), timestamp: time + 1 });
        }
        const allMessages = management ? [...read(management), ...recoveryHistory(history, (copy, original) => {
            const origin = origins.get(original);
            if (origin) origins.set(copy, origin);
        })] : [...history];
        if (notices.length) allMessages.unshift({ role: 'user', region: 'projection', timestamp: 0,
            content: 'Optional tools unavailable for this request.\n' + notices.join('\n') });
        for (const message of allMessages) validateContextMessage(message);

        const normalizedTimedMessages = allMessages.filter(message => message.role !== 'assistant' ||
            (typeof message.content === 'string' ? message.content.trim().length > 0 : message.content.length > 0));

        const result = assembleContextRegions(normalizedTimedMessages, management ? [] : this.stableOrder,
            warning => this.logger.warn(warning), Boolean(this.config.managed));
        const contributions: SourceContribution[] = [];
        const settled = new Set<number>();
        const protectedIndices = new Set<number>();
        for (const { original, messageIndex, textRange } of result.positions) {
            const origin = origins.get(original);
            if (!origin) continue;
            for (const entry of origin.sidecar.messages) {
                if (entry.index !== origin.index) continue;
                contributions.push({ captureRef: origin.sidecar.captureRef, proof: entry.proof, messageIndex, ...(textRange && { textRange }) });
                if (entry.retention === 'settled' && messageIndex < result.activeTailStart) settled.add(messageIndex);
                else protectedIndices.add(messageIndex);
            }
        }
        for (const index of protectedIndices) settled.delete(index);
        return { ...result, contributions, settled };
    }

    /** Capture once per source; never silently replace a failed atomic capture. */
    private async captureContexts(retained: CapturedSourceContext[], signal?: AbortSignal, business = true): Promise<void> {
        for (const source of this.getActiveSources()) {
            signal?.throwIfAborted();
            try {
                const version = this.sourceVersions.get(source.name);
                const context = await this.captureSource(source, signal);
                if (business && this.activeManaged) for (const entry of context.sidecar?.messages ?? []) this.activeManaged.candidates.add(entry.proof);
                retained.push({ source, context, version, resourceRef: this.config.managed ? randomUUID() : undefined,
                    release: context.release?.bind(context), waitForRelease: context.waitForRelease?.bind(context) });
            } catch (error) {
                this.logger.error(`Failed to capture context from ${source.name}:`, error);
                // An atomic source is part of the current working state. A failed
                // capture must fail the turn, not silently omit that state.
                throw error;
            }
            // A late capture must first be retained for its one release.
            signal?.throwIfAborted();
        }
    }

    private async captureSource(source: ContextDrivenSource, signal?: AbortSignal): Promise<DrivenSourceContext> {
        const policy = await this.llmClient.toolSchemaPolicy();
        signal?.throwIfAborted();
        return source.getContext(policy, signal);
    }

    private async prepareRequest(
        captured: readonly CapturedSourceContext[],
        batch?: ToolBatch,
        feedback?: object,
        budgetOptions?: { omitAllToolPayloads?: boolean; singleResultLimitBytes?: number },
    ) {
        const management = captured.find(({ context }) => context.managementOnly);
        const selected = management ? [management] : captured;
        const { tools, routes, owners, preserveTools } = this.collectTools(selected);
        const policy = await this.llmClient.toolSchemaPolicy();
        const notices: string[] = [];
        // Check only the final tool winners, never a context borrowed solely for history.
        if (policy.check) for (const [name, tool] of Object.entries(tools)) {
            if (tool.type === 'provider') continue;
            const issue = policy.check(await asSchema(tool.inputSchema).jsonSchema);
            if (!issue) continue;
            const error = new ProviderToolSchemaError(policy.label, name, issue.path, issue.reason);
            const owner = owners.get(name);
            // Fixed tool sets and adoptable contexts must be sent with their selected tools.
            if (owner?.context.preserveTools || owner?.context.adopt) throw error;
            notices.push(error.message);
            delete tools[name];
            routes.delete(name);
            owners.delete(name);
        }
        const assembled = await this.collectMessages(captured, management, batch, feedback, notices);
        const limit = budgetOptions?.singleResultLimitBytes ?? MAX_MODEL_TOOL_RESULT_BYTES;
        const messages = this.config.managed && budgetOptions?.omitAllToolPayloads
            ? assembled.messages.map((message, index) => applyToolResultBudget([message], limit,
                { omitAllPayloads: assembled.settled.has(index) })[0]!)
            : applyToolResultBudget(
            assembled.messages,
            budgetOptions?.singleResultLimitBytes ?? MAX_MODEL_TOOL_RESULT_BYTES,
            { omitAllPayloads: budgetOptions?.omitAllToolPayloads },
        );
        return { selected, tools, routes, owners, preserveTools, managementOnly: Boolean(management),
            order: assembled.order, messages, projection: assembled.projection,
            sources: assembled.contributions.filter(entry => messages[entry.messageIndex] === assembled.messages[entry.messageIndex]) };
    }

    private collectTools(selected: readonly CapturedSourceContext[]) {
        const tools: Record<string, Tool> = Object.create(null);
        const routes = new Map<string, ToolExecutionRoute>();
        const owners = new Map<string, CapturedSourceContext>();
        for (const owner of selected) {
            const { source, context } = owner;
            const executeTool = context.executeTool?.bind(context);
            for (const [name, tool] of Object.entries(context.tools)) {
                const previous = owners.get(name);
                if (previous?.context.preserveTools) {
                    if (context.preserveTools || context.adopt)
                        throw new ProviderToolSchemaError('Driver', name, '$.tools', 'Selected contexts have conflicting tool routes.');
                    continue;
                }
                if (previous?.context.adopt)
                    throw new ProviderToolSchemaError('Driver', name, '$.tools', 'Selected contexts have conflicting tool routes.');
                if (previous && context.preserveTools)
                    this.logger.warn('The selected tool replaces a conflicting route', { name, source: previous.source.name });
                tools[name] = tool;
                owners.set(name, owner);
                // Provider-executed capabilities and history registrations are never Source executors.
                if (tool.type === 'provider') routes.delete(name);
                else routes.set(name, { source, executeTool, executor: context, executeManagedTool: context.executeManagedTool?.bind(context),
                    version: owner.version, driverArmed: context.driverArmedTools?.has(name) === true, settlesOnAbort: context.toolsSettlingOnAbort?.has(name) === true });
            }
        }
        return { tools, routes, owners, preserveTools: selected.some(({ context }) => context.preserveTools) };
    }

    private async measureContexts(
        measure: InputMeasure,
        captured: readonly CapturedSourceContext[],
        batch?: ToolBatch,
        feedback?: object,
        budgetOptions?: { omitAllToolPayloads?: boolean },
    ) {
        const { messages, tools, preserveTools } = await this.prepareRequest(captured, batch, feedback, budgetOptions);
        return measure(messages, tools, preserveTools);
    }

    private async fitContexts(
        measure: InputMeasure,
        captured: CapturedSourceContext[],
        batch?: ToolBatch,
        sealedFeedback?: object,
        budgetOptions?: { omitAllToolPayloads?: boolean },
    ): Promise<(FittedModelRequest & { normalMeasurement?: ModelInputMeasurement }) | undefined> {
        const owner = captured.find(item => item.context.fitModelBudget && (!batch?.feedbackSource || batch.feedbackSource === item.source));
        if (!owner) return;
        let normalMeasurement: ModelInputMeasurement | undefined;
        const fit = await owner.context.fitModelBudget!(async (candidate, feedback) => {
            const measured = await this.measureContexts(measure, captured.map(item => item === owner ? { source: owner.source, context: candidate } : item),
                batch, sealedFeedback ?? feedback, budgetOptions);
            if (!candidate.managementOnly && measured.estimated > measured.inputLimit &&
                (!normalMeasurement || measured.estimated < normalMeasurement.estimated)) normalMeasurement = measured;
            return measured;
        }, !!batch && !sealedFeedback);
        if (fit.context) {
            owner.release ??= owner.context.release?.bind(owner.context);
            owner.context = fit.context;
        }
        return { ...fit, normalMeasurement };
    }

    private async releaseContexts(retained: CapturedSourceContext[]): Promise<boolean> {
        let failed = false;
        const owner = this.activeManaged;
        for (const entry of retained.reverse()) {
            const { source, context, release } = entry;
            const ref = entry.resourceRef ?? source.name;
            let released = true;
            try { await (release ?? context.release?.bind(context))?.(); }
            catch (error) {
                released = false;
                const issue = asIssue(error, 'E_CONTEXT_RELEASE');
                if (owner) owner.observeCleanup({ stage: 'context', state: 'failed', issue }, ref);
                else this.cleanupFailures.push({ stage: 'context', state: 'failed', resourceRef: ref, issue });
                this.logger.error(`Failed to release context from ${source.name}:`, error);
            }
            if (owner && entry.waitForRelease) {
                const observeRelease = async () => {
                    const facts = await entry.waitForRelease!();
                    const latest = new Map<string, DriverCleanupEvidence>();
                    for (const fact of facts) {
                        const key = fact.resourceRef ?? ref;
                        owner.observeCleanup(fact, key);
                        latest.set(key, fact);
                    }
                    if (latest.size && [...latest.values()].every(fact => fact.state === 'released')) {
                        owner.observeCleanup({ stage: 'context', state: 'released' }, ref);
                        owner.releaseObservers.delete(ref);
                        return true;
                    }
                    return latest.size ? false : released;
                };
                try { released = await observeRelease(); }
                catch (error) {
                    owner.observeCleanup({ stage: 'context', state: 'unconfirmed', issue: asIssue(error, 'E_RELEASE_UNCONFIRMED') }, ref);
                    released = false;
                }
                if (!released) owner.releaseObservers.set(ref, observeRelease);
            }
            if (released) owner?.observeCleanup({ stage: 'context', state: 'released' }, ref);
            else if (owner && !owner.unconfirmedResources.has(ref))
                owner.observeCleanup({ stage: 'context', state: 'unconfirmed', issue: { code: 'E_RELEASE_UNCONFIRMED', message: 'Source resources remain held.' } }, ref);
            failed ||= !released;
        }
        return failed;
    }

    private checkCaptured(contexts: readonly CapturedSourceContext[]): void {
        if (contexts.some(item => this.sourceEnabledMap.get(item.source.name) === false ||
            this.sourceVersions.get(item.source.name) !== item.version || item.context.sidecar?.isCurrent?.() === false)) {
            fail('E_SOURCE_REVOKED', 'An input source changed eligibility after capture.');
        }
    }

    private async executeCommittedTools(owner: ManagedRunExecution, accepted: CommittedResponse,
        calls: readonly {args: unknown}[], routes: ReadonlyMap<string, ToolExecutionRoute>, turn: ToolTurn, signal: AbortSignal,
        invalidToolCalls?: ReadonlyMap<string, DriverIssue>) {
        const results: ToolResult[] = [], records: string[] = [];
        for (const [index, intent] of accepted.intents.entries()) {
            const sdkRejection = invalidToolCalls?.get(intent.toolCallId);
            const route = sdkRejection ? undefined : routes.get(intent.publicToolName);
            const issue = (): DriverIssue | undefined => {
                if (sdkRejection) return sdkRejection;
                if (turn.closing || signal.aborted || !this.running || !owner.permit.isCurrent())
                    return { code: 'E_TOOL_NOT_DISPATCHED', message: 'The original Run no longer permits this call.' };
                if (!route)
                    return { code: 'E_TOOL_NOT_FOUND', message: `Tool "${intent.publicToolName}" is not available on this turn.` };
                if (!route.executeManagedTool || this.sourceEnabledMap.get(route.source.name) === false || this.sourceVersions.get(route.source.name) !== route.version)
                    return { code: 'E_SOURCE_UNAVAILABLE', message: 'No current managed executor is available for this call.' };
            };
            let rejection = issue();
            let execution: ManagedToolExecution | undefined;
            if (!rejection && route?.executeManagedTool) {
                const controller = new AbortController();
                this.runningTool = { source: route.source.name, controller };
                const toolSignal = AbortSignal.any([signal, controller.signal]);
                try {
                    if (route.driverArmed) {
                        try {
                            const arm = owner.config.execution.armToolDispatch({ intent, executor: route.executor });
                            if (arm.status !== 'armed') rejection = arm.issue;
                            else if (!arm.authorizationRef) rejection = { code: 'E_ARM_UNCONFIRMED', message: 'The tool authorization is unconfirmed.' };
                        } catch (error) { rejection = asIssue(error, 'E_ARM_UNCONFIRMED'); }
                    }
                    rejection ??= issue();
                    if (!rejection && !toolSignal.aborted) {
                        try {
                            execution = await route.executeManagedTool(intent, calls[index]!.args, toolSignal);
                            if (!execution) throw new Error('The executor returned no original result.');
                        }
                        catch (error) {
                            const problem = asIssue(error, 'E_EXECUTION_UNCONFIRMED');
                            execution = { status: 'needs-recording', result: { toolCallId: intent.toolCallId, toolName: intent.publicToolName,
                                outcomeStatus: 'unknown', error: problem }, fact: { kind: 'source-result', dispatch: 'uncertain',
                                proof: { kind: 'executor-threw', issue: problem } } };
                        }
                    }
                } finally { this.runningTool = undefined; }
            }
            if (!execution) {
                const problem = rejection ?? { code: 'E_TOOL_NOT_DISPATCHED', message: 'The call lost admission before dispatch.' };
                execution = { status: 'needs-recording', result: rejectedTool(intent, problem), fact: { kind: 'not-dispatched', issue: problem } };
            }
            if (execution.status === 'unconfirmed') throw new ManagedFailure(execution.issue);
            const result = execution.result;
            if (result.toolCallId !== intent.toolCallId || result.toolName !== intent.publicToolName)
                fail('E_TOOL_RESULT_MISMATCH', 'The returned result does not belong to its committed operation.');
            const recordRef = execution.status === 'recorded' ? execution.executionRecordRef :
                committed(await owner.config.execution.recordToolOutcome({ phase: 'execution', intent, result, fact: execution.fact }));
            if (!recordRef) fail('E_TOOL_RECORD_UNCONFIRMED', 'The actual execution has no durable record reference.');
            if (result.outcomeStatus !== 'accepted' && result.outcomeStatus !== 'unknown') owner.unresolved.delete(intent.operationId);
            results.push(result);
            records.push(recordRef);
        }
        return { results, records };
    }

    private async publishCommittedTools(owner: ManagedRunExecution, accepted: CommittedResponse, attempt: ManagedRequest,
        rawMessage: ModelMessage, results: readonly ToolResult[], records: readonly string[]): Promise<ToolModelMessage> {
        const message = applyToolResultBudget([attachTrustedToolOutcomes(rawMessage, results)])[0]!;
        if (message.role !== 'tool' || message.content.length !== accepted.intents.length)
            fail('E_TOOL_DELIVERY_MISMATCH', 'The normalized delivery is incomplete.');
        const deliveryRecordRefs: string[] = [];
        for (const [index, intent] of accepted.intents.entries()) {
            const part = message.content[index]!;
            if (part.type !== 'tool-result' || part.toolCallId !== intent.toolCallId || part.toolName !== intent.publicToolName)
                fail('E_TOOL_DELIVERY_MISMATCH', 'A delivery part does not match its original operation.');
            deliveryRecordRefs.push(committed(await owner.config.execution.recordToolOutcome({
                phase: 'delivery', intent, executionRecordRef: records[index]!, part })));
        }
        committed(await owner.config.execution.publishToolBatch({ attempt: attempt.attempt,
            batchRef: accepted.batchRef, toolMessage: message, deliveryRecordRefs }));
        return message;
    }

    private outcomeStatus(result: ToolResult): ToolOutcomeStatus {
        return result.outcomeStatus ?? (result.error ? 'failed' : 'succeeded');
    }

    /**
     * 执行工具调用
     * 
     * ✅ 优化: 使用 Tool → Source 映射，避免遍历
     */
    private async executeToolCalls(
        toolCalls: Array<{
            toolCallId: string;
            toolName: string;
            args: unknown;
        }>,
        routes: ReadonlyMap<string, ToolExecutionRoute>,
        turn: ToolTurn,
        signal: AbortSignal,
    ): Promise<ToolResult[]> {
        const results: ToolResult[] = [];

        for (const toolCall of toolCalls) {
            // 使用本轮路由查找对应的 source
            const route = routes.get(toolCall.toolName);
            const source = route?.source;

            if (turn.closing) {
                results.push({ toolCallId: toolCall.toolCallId, toolName: toolCall.toolName, outcomeStatus: 'rejected',
                    error: { code: 'E_TOOL_NOT_DISPATCHED', message: 'The session closed before this Tool call was dispatched.' } });
                continue;
            }
            if (signal.aborted || !this.running || (source && this.sourceEnabledMap.get(source.name) === false)) {
                results.push({
                    toolCallId: toolCall.toolCallId,
                    toolName: toolCall.toolName,
                    outcomeStatus: 'rejected',
                    error: { code: 'E_SOURCE_UNAVAILABLE', message: 'The driver or tool source is no longer active' },
                });
                continue;
            }

            if (source) {
                const execute = route.executeTool;
                if (!execute) {
                    results.push({
                        toolCallId: toolCall.toolCallId,
                        toolName: toolCall.toolName,
                        outcomeStatus: 'rejected',
                        error: { code: 'E_SOURCE_UNAVAILABLE', message: 'The captured context has no executor for this tool.' },
                    });
                    continue;
                }
                const controller = new AbortController();
                this.runningTool = { source: source.name, controller };
                try {
                    const execution = this.trackLocal(execute(toolCall.toolName, toolCall.args, toolCall.toolCallId, controller.signal));
                    const result = await (route.settlesOnAbort ? execution : Promise.race([execution, turn.interrupted]));

                    if (result === TOOL_TURN_CLOSED) {
                        results.push({ toolCallId: toolCall.toolCallId, toolName: toolCall.toolName, outcomeStatus: 'unknown',
                            error: { code: 'E_TOOL_OUTCOME_UNKNOWN', message: 'The session closed while this Tool call was running.' } });
                    } else if (result) {
                        results.push(result);
                        this.logger.debug(
                            `Tool ${toolCall.toolName} executed by ${source.name}`
                        );
                    } else {
                        // Source 返回 undefined，Tool 不属于它
                        this.logger.warn(
                            `Tool ${toolCall.toolName} not found in ${source.name}`
                        );
                        results.push({
                            toolCallId: toolCall.toolCallId,
                            toolName: toolCall.toolName,
                            outcomeStatus: 'rejected',
                            error: {
                                code: 'E_TOOL_NOT_FOUND',
                                message: `Tool ${toolCall.toolName} not found`,
                            },
                        });
                    }
                } catch (error) {
                    this.logger.error(
                        `Error executing tool ${toolCall.toolName}:`,
                        error
                    );
                    results.push({
                        toolCallId: toolCall.toolCallId,
                        toolName: toolCall.toolName,
                        outcomeStatus: 'unknown',
                        error: {
                            code: 'E_EXECUTION_ERROR',
                            message:
                                error instanceof Error
                                    ? error.message
                                    : String(error),
                        },
                    });
                } finally {
                    this.runningTool = undefined;
                }
            } else {
                // 没有找到对应的 source
                this.logger.warn(
                    `No DrivenSource found for tool: ${toolCall.toolName}`
                );
                results.push({
                    toolCallId: toolCall.toolCallId,
                    toolName: toolCall.toolName,
                    outcomeStatus: 'rejected',
                    error: {
                        code: 'E_TOOL_NOT_FOUND',
                        message: `No DrivenSource can execute tool: ${toolCall.toolName}`,
                    },
                });
            }
        }

        return results;
    }

    /**
     * 设置状态
     */
    private async setState(newState: AgentState): Promise<void> {
        const oldState = this.state;
        if (oldState === newState) return;

        this.logger.info(`State transition: ${oldState} → ${newState}`);
        this.state = newState;

        // 触发状态变化回调
        try {
            void Promise.resolve(this.config.onStateChange?.(oldState, newState))
                .catch(error => this.logger.error('State observer failed:', error));
        } catch (error) {
            this.logger.error('State observer failed:', error);
        }
    }

    /**
     * 处理更新信号
     * 
     * ✅ 修复后：非阻塞模式，只负责设置标志位和唤醒
     * 
     * 核心改进：
     * - 不再阻塞等待 idle 状态
     * - 只设置 pendingUpdate 标志位
     * - 尝试唤醒主循环（即使丢失信号也无妨，Loop 会检查标志位）
     */
    private async handleUpdate(): Promise<void> {
        this.requestRun();
    }

    /**
     * 请求调度一次 run
     * 
     * 语义：多次更新信号合并为一次 run
     */
    private signalUpdate(): void {
        if (this.config.managed) {
            this.pending ||= 'update';
            this.parked = false;
            if (!this.admission && this.pending !== 'explicit') this.updateDebounced();
            this.workChanged();
            if (this.pending === 'explicit') this.drainPendingRuns();
        } else this.updateDebounced();
    }

    private requestRun(explicit = false): void {
        if (this.disposed || (!this.running && !(this.config.managed && this.acceptingUpdates))) return;
        if (explicit || !this.pending) this.pending = explicit ? 'explicit' : 'update';
        if (explicit) {
            this.parked = false;
            if (this.config.managed) this.updateDebounced.cancel();
        }
        this.workChanged();
        this.drainPendingRuns();
    }

    private canDrain(): boolean {
        return Boolean(this.pending && this.running && !this.paused && !this.disposed && !this.held && !this.parked &&
            (!this.config.managed || !this.updateDebounced.armed()));
    }

    private drainPendingRuns(): void {
        if (this.runInFlight || !this.canDrain()) return;
        this.runInFlight = Promise.resolve().then(async () => {
            while (this.canDrain()) {
                if (this.config.managed) await this.admitRun(this.config.managed);
                else {
                    const explicit = this.pending === 'explicit';
                    this.pending = false;
                    await this.run(explicit);
                }
            }
        }).catch(error => {
            this.lastRunFailed = true;
            this.logger.error('Driver drain failed:', error);
        }).finally(() => {
            this.runInFlight = null;
            this.workChanged();
            if (this.canDrain()) this.drainPendingRuns();
        });
        this.workChanged();
    }

    private async admitRun(config: NonNullable<AgentDriverConfig['managed']>): Promise<void> {
        const controller = this.admission = new AbortController();
        const { signal } = controller;
        let unused: RunPermit | undefined;
        try {
            this.workChanged();
            if (signal.aborted) return;
            const admission = await config.acquireRunPermit(signal);
            if (admission.status === 'parked') { if (!signal.aborted) this.parked = true; return; }
            unused = admission.permit;
            if (!this.canUsePermit(signal, unused)) { if (!signal.aborted) this.parked = true; return; }
            this.preparing = true;
            const owner = new ManagedRunExecution(config, unused);
            this.workChanged();
            if (!this.canUsePermit(signal, unused)) { if (!signal.aborted) this.parked = true; return; }
            const preparation = await config.prepareRun(owner.run, signal);
            if (preparation.status !== 'ready' || !this.canUsePermit(signal, unused)) {
                if (!signal.aborted) this.parked = true;
                return;
            }
            const explicit = this.pending === 'explicit';
            this.pending = false;
            this.updateDebounced.cancel();
            this.admission = undefined;
            this.preparing = false;
            this.activeManaged = owner;
            unused = undefined;
            try { await this.run(explicit, owner); }
            finally {
                this.activeManaged = undefined;
                await this.settleManaged(owner);
            }
        } catch (error) {
            if (!signal.aborted) this.parked = true;
            this.logger.warn('Run admission or preparation failed', { error });
        } finally {
            if (this.admission === controller) this.admission = undefined;
            this.preparing = false;
            if (unused) {
                controller.abort();
                try { unused.release(); } catch (error) {
                    this.parked = true;
                    this.cleanupFailures.push({ stage: 'runtime', resourceRef: unused.permitId, state: 'failed', issue: asIssue(error, 'E_PERMIT_RELEASE') });
                }
            }
            this.workChanged();
        }
    }

    private canUsePermit(signal: AbortSignal, permit: RunPermit): boolean {
        return !signal.aborted && !this.paused && !this.disposed && this.running && !!this.pending && permit.isCurrent();
    }

    private async settleManaged(owner: ManagedRunExecution): Promise<void> {
        this.settling = true;
        this.workChanged();
        let saved = this.held?.owner === owner && this.held.committed;
        try {
            if (saved && owner.unconfirmedResources.size && owner.releaseObservers.size) {
                const previous = owner.cleanup.length;
                for (const observe of [...owner.releaseObservers.values()]) await observe();
                if (owner.cleanup.length !== previous) saved = false;
            }
            if (!saved) {
                committed(await owner.config.execution.settleRun(owner.settlement()));
                saved = true;
            }
            if (owner.unconfirmedResources.size) fail('E_CLEANUP_UNCONFIRMED', 'Release of resources belonging to this Run remains unconfirmed.');
            owner.permit.release();
            const incidents = new Set(owner.cleanup.filter(fact => fact.state !== 'released').map(fact => fact.resourceRef));
            this.reconciledCleanup.push(...owner.cleanup.filter(fact => incidents.has(fact.resourceRef)));
            this.held = undefined;
        } catch (error) {
            this.held = { owner, committed: saved, issue: asIssue(error, 'E_SETTLEMENT_UNCONFIRMED') };
        } finally {
            this.lastCleanup = [...owner.cleanup];
            this.settling = false;
            this.workChanged();
        }
    }

    getWorkState(): DriverWorkState {
        return Object.freeze({ running: this.running, paused: this.paused, sealed: this.disposed, debounceArmed: this.updateDebounced.armed(),
            pending: Boolean(this.pending), demand: this.pending || null, waitingAdmission: !!this.admission && !this.preparing,
            preparing: this.preparing, runInFlight: Boolean(this.runController || this.activeManaged), settling: this.settling || !!this.held });
    }

    private workChanged(): void {
        for (const wake of this.workListeners) wake();
        try { this.config.managed?.onWorkChanged?.(this.getWorkState()); }
        catch (error) { this.logger.warn('Work-state observer failed', { error }); }
    }

    private trackLocal<T>(work: Promise<T>): Promise<T> {
        this.outstanding.add(work);
        const finished = () => { this.outstanding.delete(work); this.workChanged(); };
        void work.then(finished, finished);
        return work;
    }

    async waitForQuiescence(options: DriverDrainOptions = {}): Promise<DriverQuiescence> {
        const evidence = () => [...new Set([...this.cleanupFailures, ...this.reconciledCleanup, ...(this.activeManaged?.cleanup ?? this.lastCleanup)])];
        const unconfirmed = (issue: DriverIssue): DriverQuiescence => ({ status: 'unconfirmed', sealed: this.disposed, issue, evidence: evidence() });
        const timeout = options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
        const signals = [options.signal, timeout].filter((s): s is AbortSignal => s !== undefined);
        const stop = AbortSignal.any(signals);
        let retried = false;
        while (true) {
            if (stop.aborted) return unconfirmed(asIssue(stop.reason, 'E_DRAIN_INTERRUPTED'));
            if (this.held && !this.settling && !this.runInFlight) {
                if (!retried && (!this.held.committed || !this.held.owner.unconfirmedResources.size || this.held.owner.releaseObservers.size)) {
                    retried = true;
                    void this.settleManaged(this.held.owner).then(() => this.drainPendingRuns());
                } else return unconfirmed(this.held.issue);
            }
            if (!this.outstanding.size && !this.runInFlight && !this.settling && !this.admission &&
                !(this.running && !this.paused && !this.disposed && (this.updateDebounced.armed() || this.canDrain()))) {
                const failure = this.cleanupFailures.at(-1)?.issue;
                if (failure) return unconfirmed(failure);
                return { status: 'quiescent', sealed: this.disposed, evidence: evidence() };
            }
            await new Promise<void>(resolve => {
                const wake = () => { this.workListeners.delete(wake); stop.removeEventListener('abort', wake); resolve(); };
                this.workListeners.add(wake);
                stop.addEventListener('abort', wake, { once: true });
            });
        }
    }

    closeAndDrain(options?: DriverDrainOptions): Promise<DriverQuiescence> {
        if (!this.disposed) {
            try { this.dispose(); } catch (error) { this.logger.error('Driver close failed:', error); }
        }
        return this.waitForQuiescence(options);
    }

    /**
     * 运行主循环 (一次 run)
     * 
     * 完整的 LLM ReAct 循环：
     * 1. 收集 Messages 和 Tools
     * 2. 调用 LLM
     * 3. 如果有 ToolCalls:
     *    - 执行 ToolCalls
     *    - 等待 Source 发送新信号 (Tool 执行完成后)
     * 4. 回到 idle 状态
     */
    private async run(explicit = false, managed?: ManagedRunExecution): Promise<void> {
        if (!this.running || this.runController) return;
        const controller = new AbortController();
        this.runController = controller;
        const { signal } = controller;
        this.workChanged();
        const retained: CapturedSourceContext[] = [];
        let turn: ToolTurn | undefined;
        let feedbackWork: Promise<FittedModelRequest | undefined> | undefined;

        try {
            await this.setState('thinking');
            signal.throwIfAborted();
            const measure = this.config.llm.inputBudget ? await this.llmClient.createInputMeasurement(managed ? 'business' : undefined) : undefined;
            signal.throwIfAborted();

            let response!: Awaited<ReturnType<LLMClient['call']>>;
            let request: ManagedRequest | undefined;
            let accepted: CommittedResponse | undefined;
            let signatureToCommit: string | undefined;
            let stableOrderToCommit: readonly string[] | undefined;
            let recoveryUsed = false;

            const recover = async (reason: import('./managed-contracts.js').BudgetRecoveryInput['reason'], normalAttempt?: ModelInputMeasurement, allowManagement = false) => {
                if (!managed || recoveryUsed) return false;
                recoveryUsed = true;
                managed.check(signal);
                const candidateEvidence = retained.flatMap(({ context }) => context.sidecar?.messages.map(entry => entry.proof) ?? []);
                const recovery = managed.config.recovery;
                const decision = recovery.choose({ run: managed.run, reason, normalAttempt, candidateEvidence });
                if (decision.kind === 'no_progress') {
                    if (allowManagement) return false;
                    throw new ManagedFailure(decision.issue);
                }
                if (reason === 'source-presentation-rebuild' && decision.kind !== 'presentation_rebuild')
                    fail('E_PRESENTATION_REBUILD_REQUIRED', 'The original source requires a new presentation.');
                if (await this.releaseContexts(retained.splice(0))) fail('E_CLEANUP_UNCONFIRMED', 'Recovery requires the original contexts to be released.');
                managed.check(signal);
                if (decision.kind === 'presentation_rebuild') {
                    const result = await recovery.rebuildPresentation(managed.run, decision.hint, signal);
                    if (result.status !== 'rebuilt') throw new ManagedFailure(result.issue);
                } else {
                    let used = false, open = true;
                    let work: Promise<import('./managed-contracts.js').ManagedSummaryResult> | undefined;
                    try {
                        const result = await recovery.compactHistory({ run: managed.run, hint: decision.hint, signal,
                            runSummary: input => {
                                if (used || !open) return Promise.resolve({ status: 'rejected', issue: { code: 'E_SUMMARY_CLOSED', message: 'The summary opportunity has ended.' } });
                                used = true;
                                return work = this.runSummary(managed, input, signal);
                            } });
                        if (result.status !== 'checkpoint-committed') throw new ManagedFailure(result.issue);
                        if (!result.checkpointRef) fail('E_CHECKPOINT_UNCONFIRMED', 'History compaction has no committed checkpoint.');
                    } finally { open = false; await work; }
                }
                managed.check(signal);
                this.stableOrder = [];
                return true;
            };
            let selected!: readonly CapturedSourceContext[];
            let routes!: Map<string, ToolExecutionRoute>;
            let forceOmitToolPayloads = false;
            let previousSentBytes: number | undefined;
            let overflowRebuildUsed = false;

            const prepareConverged = async (allowCompaction: boolean): Promise<{
                prepared: Awaited<ReturnType<AgentDriver['prepareRequest']>>;
            }> => {
                let omitAllToolPayloads = forceOmitToolPayloads;
                let compacted = false;

                const rebuildIfRequired = async () => {
                    if (!managed || !retained.some(({ context }) => context.requiresPresentationRebuild)) return false;
                    if (!await recover('source-presentation-rebuild')) fail('E_PRESENTATION_REBUILD_REQUIRED', 'The fresh source still requires a presentation rebuild.');
                    await this.captureContexts(retained, signal);
                    return true;
                };
                while (true) {
                    if (await rebuildIfRequired()) continue;
                    const hasWindowPlanner = retained.some(({ context }) => context.fitModelBudget);
                    let prepared = await this.prepareRequest(retained, undefined, undefined, { omitAllToolPayloads });
                    signal.throwIfAborted();

                    const hasToolResults = prepared.messages.some(m =>
                        m.role === 'tool' ||
                        (m.role === 'assistant' && Array.isArray(m.content) && m.content.some(p => p.type === 'tool-result')),
                    );
                    const canConvergeBeforeSend = hasWindowPlanner || hasToolResults || (allowCompaction && !compacted && Boolean(managed || this.config.onCompactHistory));
                    if (!measure || !canConvergeBeforeSend) {
                        return { prepared };
                    }

                    let measurement: Awaited<ReturnType<InputMeasure>> | undefined;
                    let flippedOmit = false;

                    // Step 2: If tool results are present and full request exceeds budget, faithfully omit all tool result payloads first.
                    if (hasToolResults && !omitAllToolPayloads) {
                        measurement = await measure(prepared.messages, prepared.tools, prepared.preserveTools);
                        signal.throwIfAborted();
                        if (measurement.estimated > measurement.inputLimit) {
                            omitAllToolPayloads = true;
                            flippedOmit = true;
                            if (!hasWindowPlanner) {
                                prepared = await this.prepareRequest(retained, undefined, undefined, { omitAllToolPayloads: true });
                                signal.throwIfAborted();
                                measurement = await measure(prepared.messages, prepared.tools, prepared.preserveTools);
                                signal.throwIfAborted();
                            }
                        }
                    }

                    // Step 3: Window budget planner (fitModelWindows).
                    if (hasWindowPlanner) {
                        const fit = await this.fitContexts(measure, retained, undefined, undefined, { omitAllToolPayloads });
                        signal.throwIfAborted();
                        if (fit) {
                            measurement = fit.measurement;
                            if (await rebuildIfRequired()) continue;
                            if (managed && fit.context?.managementOnly && fit.normalMeasurement) {
                                managed.omitted.add({ kind: 'normal-budget', measurement: fit.normalMeasurement });
                                if (allowCompaction && !compacted && await recover('pre-send-budget', fit.normalMeasurement, true)) {
                                    compacted = true;
                                    await this.captureContexts(retained, signal);
                                    continue;
                                }
                            }
                            if (fit.context || flippedOmit) {
                                prepared = await this.prepareRequest(retained, undefined, undefined, { omitAllToolPayloads });
                                signal.throwIfAborted();
                            }
                        } else if (flippedOmit) {
                            prepared = await this.prepareRequest(retained, undefined, undefined, { omitAllToolPayloads });
                            signal.throwIfAborted();
                            measurement = await measure(prepared.messages, prepared.tools, prepared.preserveTools);
                            signal.throwIfAborted();
                        }
                    } else if (!measurement) {
                        measurement = await measure(prepared.messages, prepared.tools, prepared.preserveTools);
                        signal.throwIfAborted();
                    }

                    if (!measurement || measurement.estimated <= measurement.inputLimit) {
                        return { prepared };
                    }

                    // Step 4: Host history compaction + fresh Turn re-capture + re-budget.
                    if (managed && allowCompaction && !compacted) {
                        compacted = true;
                        if (await recover('pre-send-budget', measurement)) {
                            await this.captureContexts(retained, signal);
                            continue;
                        }
                    } else if (!managed && allowCompaction && !compacted && this.config.onCompactHistory) {
                        compacted = true;
                        const didCompact = await this.config.onCompactHistory('Model input budget exceeded');
                        signal.throwIfAborted();
                        if (didCompact) {
                            if (await this.releaseContexts(retained.splice(0))) this.lastRunFailed = true;
                            signal.throwIfAborted();
                            await this.captureContexts(retained, signal);
                            signal.throwIfAborted();
                            continue;
                        }
                    }

                    throw inputBudgetExceeded(measurement);
                }
            };

            for (let attempt = 0; attempt < 2; attempt++) {
                signal.throwIfAborted();
                await this.captureContexts(retained, signal);
                signal.throwIfAborted();

                const { prepared } = await prepareConverged(attempt === 0);
                const { messages, tools, owners, preserveTools, order, managementOnly } = prepared;
                if (managed) {
                    const captured = [...retained];
                    const visibleProofs = new Set(prepared.sources.map(entry => entry.proof));
                    for (const item of captured) for (const entry of item.context.sidecar?.messages ?? [])
                        if (!visibleProofs.has(entry.proof)) managed.omitted.add(entry.proof);
                    request = managed.request(managementOnly ? 'managementOnly' : 'normal', 'business',
                        prepared.sources, prepared.projection, () => this.checkCaptured(captured),
                        captured.flatMap(item => item.context.sidecar ? [item.context.sidecar.captureRef] : []));
                }
                selected = prepared.selected;
                routes = prepared.routes;
                signal.throwIfAborted();

                this.logger.info('Run iteration:', {
                    messagesCount: messages.length,
                    toolsCount: Object.keys(tools).length,
                    ...(attempt > 0 ? { overflowRebuildAttempt: attempt } : {}),
                });

                const { onTextDelta, onReasoningDelta } = this.config;
                let sentBytes: number | undefined;
                try {
                    response = await this.llmClient.call(messages, tools, {
                        preserveTools, signal, managed: request,
                        onRequestEncoded: bytes => { sentBytes = bytes; },
                        ...(attempt > 0 && previousSentBytes !== undefined ? { maxEncodedBytesExclusive: previousSentBytes } : {}),
                        beforeRequest: async (signature, offered) => {
                            signal.throwIfAborted();
                            // Sources that adopt a request must see its exact offered tools.
                            if (offered) for (const [name, owner] of owners) {
                                if (offered.has(name)) continue;
                                if (owner.context.adopt)
                                    throw new ProviderToolSchemaError('Driver', name, '$.tools', 'The selected context must include this tool before adoption.');
                                routes.delete(name);
                            }
                            // Retain successful-input deduplication; a new explicit intent or overflow rebuild may retry.
                            if (attempt === 0 && signature === this.lastInputSignature && (managed || !(explicit && this.lastRunFailed))) throw REQUEST_SKIPPED;
                            for (const { context } of selected) {
                                signal.throwIfAborted();
                                await context.adopt?.();
                            }
                            signal.throwIfAborted();
                            if (managed) {
                                signatureToCommit = signature;
                                stableOrderToCommit = managementOnly ? undefined : order;
                            } else {
                                if (!managementOnly) this.stableOrder = order;
                                this.lastInputSignature = signature;
                                this.lastRunFailed = false;
                            }
                            if (this.config.onModelRequest) {
                                try {
                                    this.config.onModelRequest({
                                        messages,
                                        toolNames: offered ? [...offered] : Object.keys(tools),
                                        sources: selected.map(({ source, context }) => ({ name: source.name, messages: context.messages })),
                                    });
                                } catch (error) {
                                    this.logger.warn('Model request observer failed', { error });
                                }
                            }
                        },
                        onTextDelta: onTextDelta && (delta => { if (!signal.aborted) onTextDelta(delta); }),
                        onReasoningDelta: onReasoningDelta && (delta => { if (!signal.aborted) onReasoningDelta(delta); }),
                    });
                    break;
                } catch (error) {
                    if (
                        attempt === 0 &&
                        !overflowRebuildUsed &&
                        sentBytes !== undefined &&
                        !signal.aborted &&
                        this.running &&
                        !this.disposed &&
                        isConfirmedContextOverflowError(error)
                    ) {
                        overflowRebuildUsed = true;
                        previousSentBytes = sentBytes;
                        forceOmitToolPayloads = true;
                        if (managed) {
                            if (!await recover('confirmed-provider-overflow')) throw error;
                        } else {
                            if (await this.releaseContexts(retained.splice(0))) this.lastRunFailed = true;
                            signal.throwIfAborted();
                            await this.config.onCompactHistory?.('Confirmed provider context overflow');
                        }
                        signal.throwIfAborted();
                        continue;
                    }
                    throw error;
                }
            }
            // The original signal stays aborted even if stop() was followed by start().
            signal.throwIfAborted();

            if (this.config.onModelFinish) {
                try { this.config.onModelFinish(response.finish); }
                catch (error) { this.logger.warn('Model finish observer failed', { error }); }
            }

            if (managed && request) {
                accepted = await request.accept(response, signal);
                this.lastInputSignature = signatureToCommit ?? null;
                this.lastRunFailed = false;
                if (stableOrderToCommit) this.stableOrder = stableOrderToCommit;
                try { request.confirm(accepted, retained.map(item => item.context)); }
                catch (error) { this.logger.warn('Accepted presentation observer failed', { error }); }
            }

            const assistant = response.assistantMessage ?? (response.toolCalls.length ? {
                role: 'assistant' as const, content: response.toolCalls.map(call => ({
                    type: 'tool-call' as const, toolName: call.toolName, toolCallId: call.toolCallId, input: call.args,
                })),
            } : undefined);
            const content = assistant?.content;
            const { usage } = response;
            this.logger.info('LLM response:', {
                textLength: typeof content === 'string' ? content.length
                    : content?.reduce((length, part) => length + (part.type === 'text' ? part.text.length : 0), 0) ?? 0,
                toolCallsCount: response.toolCalls.length,
                usage: usage && { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens },
            });
            if (response.toolCalls.length || response.toolMessages?.length) this.toolTurn = turn = createToolTurn();
            if (assistant && this.config.onAssistantMessage && (!managed || !response.toolCalls.length)) {
                this.logger.debug('Emitting onAssistantMessage event');
                if (managed) {
                    try { this.config.onAssistantMessage(assistant); } catch (error) { this.logger.warn('Published response observer failed', { error }); }
                } else this.config.onAssistantMessage(assistant);
            }

            if (usage && this.config.onLLMUsage) {
                void (async () => {
                    try { await this.config.onLLMUsage?.(usage); }
                    catch (error) { this.logger.warn('Model usage observer failed', { error }); }
                })();
            }

            // SDK-completed protocol operations have no Source execution receipt.
            for (const toolMessage of response.toolMessages ?? []) await this.config.onToolResult?.(toolMessage, []);
            if (turn && response.toolCalls.length === 0) {
                turn.delivered();
                this.toolTurn = undefined;
            }

            // 3. 如果有 ToolCalls
            if (turn && assistant && response.toolCalls.length > 0) {
                await this.setState('executing');

                this.logger.info(`Executing ${response.toolCalls.length} tool calls...`);

                const managedResults = managed && accepted ? await this.executeCommittedTools(managed, accepted, response.toolCalls, routes, turn, signal, response.invalidToolCalls) : undefined;
                const results = managedResults?.results ?? await this.executeToolCalls(response.toolCalls, routes, turn, signal);
                const feedbackSource = selected.find(({ source, context }) => context.fitModelBudget &&
                    results.some(result => routes.get(result.toolName)?.source === source))?.source;
                const counts = { succeeded: 0, rejected: 0, failed: 0, accepted: 0, unknown: 0 };
                for (const result of results) counts[this.outcomeStatus(result)] += 1;
                if (counts.unknown > 0) this.lastRunFailed = true;

                this.logger.info('Tool execution completed:', {
                    resultsCount: results.length,
                    successCount: counts.succeeded,
                    errorCount: counts.rejected + counts.failed,
                    rejectedCount: counts.rejected,
                    failedCount: counts.failed,
                    acceptedCount: counts.accepted,
                    unknownCount: counts.unknown,
                });

                // ✅ 新增: 发射 toolresult message 事件
                let budgetFailure: unknown;
                if (this.config.onToolResult || managed) {
                    let feedback: object | undefined;
                    if (measure && feedbackSource && !signal.aborted && !turn.closing) {
                        try {
                            const deliveredTurn = turn;
                            feedbackWork = (async () => {
                                if (await this.releaseContexts(retained.splice(0))) {
                                    this.lastRunFailed = true;
                                    if (managed) fail('E_CLEANUP_UNCONFIRMED', 'Feedback requires release of the original capture.');
                                }
                                if (deliveredTurn.closing || signal.aborted) return;
                                const next: CapturedSourceContext[] = [];
                                try {
                                    await this.captureContexts(next, signal, false);
                                    signal.throwIfAborted();
                                    let fit = await this.fitContexts(measure, next, { assistant, results, routes, feedbackSource });
                                    if (fit && fit.measurement.estimated > fit.measurement.inputLimit) {
                                        fit = await this.fitContexts(measure, next, { assistant, results, routes, feedbackSource }, undefined, { omitAllToolPayloads: true });
                                    }
                                    return fit;
                                } finally { await this.releaseContexts(next); }
                            })();
                            const plan = await Promise.race([feedbackWork, turn.interrupted]);
                            if (plan !== TOOL_TURN_CLOSED && !turn.closing && !signal.aborted) {
                                plan?.retainFeedback?.();
                                feedback = plan?.feedback;
                                if (plan && plan.measurement.estimated > plan.measurement.inputLimit && !this.config.onCompactHistory)
                                    budgetFailure = inputBudgetExceeded(plan.measurement);
                            }
                        } catch (error) {
                            // If a Host compaction hook exists, only surface irreducible single-result errors immediately;
                            // otherwise let the next turn run full convergence including history compaction.
                            if (!(error instanceof ModelInputError && error.code === 'MODEL_INPUT_BUDGET_EXCEEDED' && this.config.onCompactHistory && !error.details?.toolCallId)) {
                                budgetFailure = error;
                            }
                        }
                    }
                    const toolMessage = this.createToolMessage(results, feedback, result => routes.get(result.toolName)?.source === feedbackSource);
                    this.logger.debug('Emitting onToolResult event');
                    if (managed && accepted && request && managedResults) {
                        const delivered = await this.publishCommittedTools(managed, accepted, request, toolMessage, results, managedResults.records);
                        try {
                            this.config.onAssistantMessage?.(assistant);
                            await this.config.onToolResult?.(delivered, results);
                        } catch (error) { this.logger.warn('Published batch observer failed', { error }); }
                    } else await this.config.onToolResult?.(toolMessage, results);
                }
                turn.delivered();
                this.toolTurn = undefined;
                if (budgetFailure) throw budgetFailure;

                // Outcomes alone never schedule retries. In particular an unknown
                // result is not evidence that the Tool call had no side effects.
                // A new user message or source update may request a fresh turn.

                // ✅ 关键改进: 执行完 Tool 后，不立即进入下一循环
                // 而是回到 idle，等待 Source 发送新信号
                // 
                // 原因：
                // - Tool 执行完成后，Source 需要更新当前状态与投影
                // - Source 更新后会发送新信号，AgentDriver 再次进入循环
                // - 这样可以确保 LLM 看到最新的状态
                if (managed) managed.kind = 'tool-round';
                this.logger.info('Tool execution finished. Returning to idle, waiting for source signals...');
            } else {
                // 没有 ToolCalls，说明 LLM 完成了思考
                if (managed) managed.kind = 'normal-final';
                this.logger.info('No Source tool calls to dispatch. Model response returned.', response.finish);
            }

        } catch (error) {
            turn?.failed(error);
            if (error === REQUEST_SKIPPED) { if (managed) managed.kind = 'input-skipped'; return; }
            if (managed) {
                managed.issue = modelRunIssue(error, 'E_RUN_INCOMPLETE');
                managed.kind = signal.aborted || !managed.permit.isCurrent() || managed.attempts.at(-1)?.transport === 'not-dispatched'
                    ? 'denied-or-cancelled' : 'incomplete-or-failed';
            }
            this.lastRunFailed = true;
            // Cancellation of unpublished model work is not a failed business delivery.
            if (signal.aborted && !turn) return;
            const normalizedError = error instanceof Error ? error : new Error(String(error));
            this.logger.error('Error in run loop:', normalizedError.stack ?? normalizedError.message);
            try {
                void Promise.resolve(this.config.onRunError?.(normalizedError))
                    .catch(observerError => this.logger.error('Run error observer failed:', observerError));
            } catch (observerError) {
                this.logger.error('Run error observer failed:', observerError);
            }
        } finally {
            try {
                // Delivery can finish on close while a Source is still returning its context.
                // Keep the run occupied until all captured contexts are returned.
                await feedbackWork?.catch(() => {});
                if (await this.releaseContexts(retained.splice(0))) this.lastRunFailed = true;
            } finally {
                if (managed && this.toolTurn === turn) this.toolTurn = undefined;
                this.runController = undefined;
                await this.setState('idle');
                this.workChanged();
            }
        }
    }

    private async runSummary(owner: ManagedRunExecution, input: import('./managed-contracts.js').ManagedSummaryInput, signal: AbortSignal):
        Promise<import('./managed-contracts.js').ManagedSummaryResult> {
        try {
            owner.check(signal);
            if (typeof input.excerpt !== 'string' || !input.excerpt.trim() || Buffer.byteLength(input.excerpt) > 256 * 1024)
                fail('E_SUMMARY_INPUT', 'The summary requires a nonempty, bounded plain-text excerpt.');
            const captureRef = Object.freeze({});
            const sources = input.sourceEvidence.map(proof => ({ captureRef, proof, messageIndex: 0 }));
            const request = owner.request('normal', 'compaction', sources, undefined, () => {});
            const messages: ModelMessage[] = [{ role: 'user', content: input.excerpt }];
            const measure = this.config.llm.inputBudget ? await this.llmClient.createInputMeasurement('compaction') : undefined;
            if (measure) {
                const measurement = await measure(messages, {}, true);
                if (measurement.estimated > measurement.inputLimit) throw inputBudgetExceeded(measurement);
            }
            const response = await this.llmClient.call(messages, {}, { managed: request, signal, preserveTools: true });
            const content = response.assistantMessage?.content;
            const text = typeof content === 'string' ? content : Array.isArray(content) && content.every(p => p.type === 'text')
                ? content.map(p => p.type === 'text' ? p.text : '').join('') : '';
            if (!text.trim() || Buffer.byteLength(text) > 32 * 1024)
                response.protocolIssue ??= { code: 'E_SUMMARY_OUTPUT', message: 'The response is not a bounded text summary.' };
            await request.accept(response, signal);
            owner.check(signal);
            return { status: 'ready', attempt: request.attempt, text };
        } catch (error) { return { status: 'rejected', issue: modelRunIssue(error, 'E_SUMMARY_FAILED') }; }
    }

    /**
     * 创建 Tool Message
     * 
     * 将 ToolResult[] 转换为 Vercel AI SDK 的 CoreToolMessage
     * 
     * @param results - ToolResult 数组
     * @returns Tool Message
     */
    private createToolMessage(results: readonly ToolResult[], feedback?: object, isRelated = (_result: ToolResult) => false): ModelMessage {
        const hasReportId = feedback !== undefined && 'report_id' in feedback;
        const compactFeedback = hasReportId ? { report_id: (feedback as { report_id: unknown }).report_id } : undefined;
        const isInspectRefGuard = (result: ToolResult) =>
            result.toolName === 'system-inspect_ref' &&
            result.outcomeStatus === 'rejected' &&
            result.error?.code === 'REF_INSPECT_TOO_LARGE';
        // Prefer attaching the full window_budget report to a non-guard related result
        // so bounded direct-read guard replies stay strictly < 2 KiB while still carrying `report_id`.
        let fullCarrierIndex = -1;
        if (feedback) {
            fullCarrierIndex = results.findIndex(result => isRelated(result) && !isInspectRefGuard(result));
            if (fullCarrierIndex < 0) {
                fullCarrierIndex = results.findIndex(result => isRelated(result));
            }
        }
        return {
            role: 'tool',
            content: results.map((result, index) => {
                let report: object | undefined;
                if (feedback && isRelated(result)) {
                    report = index === fullCarrierIndex ? feedback : (compactFeedback ?? feedback);
                    if (isInspectRefGuard(result) && report === feedback && compactFeedback) {
                        const trial = {
                            type: 'tool-result' as const,
                            toolCallId: result.toolCallId,
                            toolName: result.toolName,
                            output: this.toolOutput(result, feedback),
                        };
                        if (measureSingleToolResultBytes(trial) > MAX_INSPECT_REF_GUARD_TOOL_RESULT_BYTES) {
                            report = compactFeedback;
                        }
                    }
                }
                return { type: 'tool-result', toolCallId: result.toolCallId, toolName: result.toolName,
                    output: this.toolOutput(result, report) };
            }) as any,
        };
    }

    private toolOutput(result: ToolResult, feedback?: object): unknown {
        const status = result.outcomeStatus;
        const uncertain = status === 'unknown' || status === 'accepted';
        const error = result.error ?? (status && status !== 'succeeded' ? {
            code: uncertain ? 'TOOL_RESULT_UNCONFIRMED' : 'TOOL_EXECUTION_FAILED',
            message: uncertain ? 'Tool completion could not be confirmed.' : 'Tool execution failed.',
        } : undefined);
        return error ? { type: 'error-json', value: {
            ...error, ...(result.result === undefined ? {} : { result: result.result }),
            ...(feedback ? { window_budget: feedback } : {}),
            ...(uncertain ? { retryable: false,
                message: error.message + ' The Tool call may have had effects. Inspect the current application state or business records; if you cannot confirm whether it took effect, do not retry blindly and ask the user if needed.' } : {}),
        } } : { type: 'json', value: feedback ? { result: result.result ?? { success: true }, window_budget: feedback }
            : result.result ?? { success: true } };
    }

    /**
     * 启动 AgentDriver
     */
    start(): void {
        if (this.disposed) return;
        if (this.running) {
            this.logger.warn('AgentDriver already running');
            return;
        }

        this.running = true;
        this.acceptingUpdates = true;
        this.parked = false;
        this.workChanged();
        if (this.config.managed) this.drainPendingRuns();
        this.logger.info('AgentDriver started');
    }

    /**
     * 停止 AgentDriver
     */
    stop(): void {
        this.acceptingUpdates = false;
        this.running = false;
        this.admission?.abort();
        this.pending = false;
        this.updateDebounced.cancel();
        if (this.runController) {
            this.lastRunFailed = true;
            this.runController.abort();
        }
        this.runningTool?.controller.abort();
        this.workChanged();
        this.logger.info('AgentDriver stopped');
    }

    /** Stop scheduling and wait for the published turn's results to be delivered to the Host. */
    closeToolTurn(): Promise<void> {
        const turn = this.toolTurn;
        if (this.running) this.stop();
        turn?.close();
        return turn?.completion ?? Promise.resolve();
    }

    /**
     * 手动触发工作循环
     * 
     * 用于测试或手动触发
     */
    async trigger(): Promise<void> {
        if (this.state !== 'idle') {
            this.logger.warn('AgentDriver is busy, marking update instead');
        }

        this.requestRun(true);
    }

    /**
     * 暂停 AgentDriver
     * 
     * 不停止运行，只阻止新的 LLM 调用触发。
     * 当前正在进行的 run() 会完成，之后进入 idle 并不再 drain。
     */
    pause(): void {
        if (this.paused) return;
        this.paused = true;
        this.admission?.abort();
        this.workChanged();
        this.logger.info('AgentDriver paused');
    }

    /**
     * 恢复 AgentDriver
     * 
     * 如果暂停期间有 pending 更新，立即触发一次 run。
     */
    resume(): void {
        if (!this.paused) return;
        this.paused = false;
        this.parked = false;
        this.workChanged();
        this.logger.info('AgentDriver resumed');
        if (this.pending && this.running) {
            void this.drainPendingRuns();
        }
    }

    /**
     * 是否处于暂停状态
     */
    isPaused(): boolean {
        return this.paused;
    }

    /**
     * 清理资源
     */
    dispose(): void {
        this.disposed = true;
        this.stop();
        this.toolTurn?.close();
        this.stableOrder = [];
        const errors: unknown[] = [];
        for (const unsubscribe of this.unsubscribers.splice(0)) {
            try { unsubscribe(); }
            catch (error) {
                errors.push(error);
                this.cleanupFailures.push({ stage: 'context', state: 'failed', issue: asIssue(error, 'E_SOURCE_UNSUBSCRIBE') });
            }
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, 'Failed to unsubscribe Driver sources');
        this.logger.info('AgentDriver disposed');
    }
    
}
