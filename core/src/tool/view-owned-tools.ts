import type { ToolResult } from './tool-result.js';
import { mapExecutionResult, unknownOutcome } from '../invocation/invocation-outcome.js';
import { checkJsonLimits, checkWireJson, copyJson, createJsonMeasurer, JsonCopyLimitError, sanitizeDiagnosticText, SnapshotDataError } from '../snapshot/json.js';
import { LOCAL_JSON_LIMITS } from '../snapshot/snapshot-support.js';
import type { JsonObject, MinimalViewType, ToolDescriptor, ToolRoute, ViewToolReceiver } from '../snapshot/types.js';
import { isInstanceName, isToolName, isViewTypeName } from '../snapshot/types.js';
import { compileToolParameters, type ToolParameterContract } from './tool-parameters.js';
import type { ViewToolInvocationTerminal } from './invocation-terminal.js';

type Enabled = (this: void, context?: JsonObject) => boolean;
type Close = Readonly<{
    enabled?: Enabled;
    execute: (this: void, context?: JsonObject) => ToolResult | Promise<ToolResult>;
}>;
interface AppTypeToolDefinition {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Readonly<Record<string, unknown>>;
    readonly enabled?: Enabled;
    readonly execute: (this: void, args: JsonObject, context?: JsonObject) => ToolResult | Promise<ToolResult>;
}
type Ordinary = Readonly<{ name: string; contextual: boolean; tools: readonly AppTypeToolDefinition[]; onClose?: Close }>;
export type AppViewTypeDefinition = Readonly<{ name: string; id?: string; staticText: string }> |
    (Ordinary & (Readonly<{ multiplicity: 'single'; id?: string }> | Readonly<{ multiplicity: 'multiple'; idPrefix?: string }>));

interface ViewInstance {
    readonly viewId: string;
    readonly viewType: string;
    readonly viewInstanceId: string;
}

export type ExecutionDiagnostic = Readonly<{
    phase: 'tool' | 'closeView' | 'close';
    code: string;
    message: string;
    viewType?: string;
    viewId?: string;
    tool?: string;
    path?: string;
    cause?: unknown;
}>;

export interface ViewOwnedToolsOptions {
    readonly signal?: Readonly<{ aborted: boolean }>;
    readonly onDiagnostic?: (this: void, diagnostic: ExecutionDiagnostic) => void;
}

type Tool = Readonly<{
    descriptor: ToolDescriptor;
    contract: ToolParameterContract;
    execute: AppTypeToolDefinition['execute'];
    enabled?: Enabled;
}>;
type DeclaredType = Readonly<{ declaration: MinimalViewType; naming: string; tools: ReadonlyMap<string, Tool>; alwaysEnabled: number; onClose?: Close }>;
type Mounted = Readonly<{ key: string | undefined; view: ViewInstance }>;
type ViewCandidate = Readonly<{ type: string; key?: string; context?: JsonObject }>;
interface MountPlan {
    readonly instances: readonly (ViewInstance & {
        readonly toolIds: readonly string[];
        readonly canClose: boolean;
        readonly staticText?: string;
        readonly context?: JsonObject;
    })[];
    readonly tools: readonly ToolDescriptor[];
    accept(): void;
}

type ReserveNodes = (count: number, path: string) => void;
const mountPreparers = new WeakMap<object, (views: readonly ViewCandidate[], reserve: ReserveNodes) => MountPlan>();

export function prepareMountedFrame(registry: ReturnType<typeof createViewOwnedTools>, views: readonly ViewCandidate[],
    reserveNodes = createJsonMeasurer(LOCAL_JSON_LIMITS).reserveNodes): MountPlan {
    const prepare = mountPreparers.get(registry);
    if (!prepare) fail('VIEW_INVALID', 'Expected an original View registry');
    return prepare(views, reserveNodes);
}

export class ViewToolContractError extends Error {
    constructor(readonly code: string, message: string, readonly path?: string) {
        super(code + ': ' + message);
        this.name = 'ViewToolContractError';
    }
}

function fail(code: string, message: string): never {
    throw new ViewToolContractError(code, message);
}

function rejected(code: string, message: string): ViewToolInvocationTerminal {
    return { status: 'rejected', issue: { code, message } };
}

type HandlerDiagnosticMeta = Readonly<{
    phase: 'tool' | 'closeView';
    viewType: string;
    viewId: string;
    tool?: string;
}>;

function reportExecutionDiagnostic(
    onDiagnostic: ((this: void, diagnostic: ExecutionDiagnostic) => void) | undefined,
    details: Omit<ExecutionDiagnostic, 'cause'>,
    cause?: { readonly error: unknown },
): void {
    if (!onDiagnostic) return;
    const record: ExecutionDiagnostic = {
        ...details,
        code: sanitizeDiagnosticText(details.code, 128) || 'ACTION_OUTCOME_UNKNOWN',
        message: sanitizeDiagnosticText(details.message, 2048),
        ...(details.path === undefined ? {} : { path: sanitizeDiagnosticText(details.path, 2048) }),
    };
    if (cause) Object.defineProperty(record, 'cause', { value: cause.error });
    try {
        ignoreNativePromiseRejection(onDiagnostic(Object.freeze(record)));
    } catch { /* Local diagnostic observer errors never alter business outcomes. */ }
}

async function executeHandler(
    call: () => ToolResult | Promise<ToolResult>,
    meta: HandlerDiagnosticMeta,
    onDiagnostic?: (this: void, diagnostic: ExecutionDiagnostic) => void,
): Promise<ViewToolInvocationTerminal> {
    let result: unknown;
    try {
        result = await call();
    } catch (error) {
        reportExecutionDiagnostic(onDiagnostic, {
            phase: meta.phase,
            code: meta.phase === 'tool' ? 'TOOL_EXECUTION_THREW' : 'VIEW_CLOSE_THREW',
            message: meta.phase === 'tool'
                ? 'Tool handler threw an error; final business outcome is unknown.'
                : 'View close handler threw an error; final business outcome is unknown.',
            viewType: meta.viewType,
            viewId: meta.viewId,
            ...(meta.tool === undefined ? {} : { tool: meta.tool }),
        }, { error });
        return unknownOutcome;
    }
    const mapped = mapExecutionResult(result);
    if (mapped.diagnostic) {
        reportExecutionDiagnostic(onDiagnostic, {
            phase: meta.phase,
            code: mapped.diagnostic.code,
            message: mapped.diagnostic.message,
            viewType: meta.viewType,
            viewId: meta.viewId,
            ...(meta.tool === undefined ? {} : { tool: meta.tool }),
            path: mapped.diagnostic.path,
        }, 'cause' in mapped.diagnostic ? { error: mapped.diagnostic.cause } : undefined);
    }
    return mapped.terminal;
}

function ownDataRecord(value: unknown, fields: readonly string[], path: string): void {
    if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
        throw new SnapshotDataError('TOOL_BINDING_INVALID', path, 'Expected a plain record');
    for (const key of Reflect.ownKeys(value)) {
        const prop = Object.getOwnPropertyDescriptor(value, key);
        if (typeof key !== 'string' || !fields.includes(key) || !prop?.enumerable || !('value' in prop))
            throw new SnapshotDataError('TOOL_BINDING_INVALID', path, 'Unexpected or non-data field');
    }
}

function dataArray<T>(value: readonly T[], path: string): T[] {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
        value.length > LOCAL_JSON_LIMITS.maxNodes || Reflect.ownKeys(value).length !== value.length + 1)
        throw new SnapshotDataError('TOOL_BINDING_INVALID', path, 'Expected a dense declaration array');
    return Array.from({ length: value.length }, (_, index) => {
        const entry = Object.getOwnPropertyDescriptor(value, String(index));
        if (!entry?.enumerable || !('value' in entry))
            throw new SnapshotDataError('TOOL_BINDING_INVALID', path, 'Expected own declaration data');
        return entry.value;
    });
}

function nonEmpty(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

export function ignoreNativePromiseRejection(value: unknown): boolean {
    if (value === null || typeof value !== 'object') return false;
    const ignore = () => {};
    try {
        // Native brand check without reading a thenable's .then.
        void Promise.prototype.then.call(value, ignore, ignore);
        return true;
    } catch {
        return false;
    }
}

function isEnabled(test: Enabled | undefined, context: JsonObject | undefined, path: string): boolean {
    if (test === undefined) return true;
    const result: unknown = context === undefined ? test() : test(context);
    if (typeof result === 'boolean') return result;
    ignoreNativePromiseRejection(result);
    throw new SnapshotDataError('TOOL_BINDING_INVALID', path, 'enabled must return a boolean');
}

function contextFor(declaration: MinimalViewType, supplied: unknown): JsonObject | undefined {
    if (!('contextual' in declaration) || !declaration.contextual) {
        if (supplied !== undefined) throw new TypeError('Unexpected View Context');
        return undefined;
    }
    const context = checkJsonLimits(supplied, LOCAL_JSON_LIMITS) ? supplied : copyJson(supplied, LOCAL_JSON_LIMITS);
    if (!context || typeof context !== 'object' || Array.isArray(context))
        throw new TypeError('Expected View Context object');
    return context as JsonObject;
}

/** Owns fixed ViewType behavior and only the currently open identities. */
export function createViewOwnedTools(appId: string, appInstanceId: string, options?: ViewOwnedToolsOptions) {
    if (!nonEmpty(appId) || !nonEmpty(appInstanceId)) fail('VIEW_INVALID', 'App and instance IDs are required');
    let onDiagnostic: ViewOwnedToolsOptions['onDiagnostic'];
    if (options !== undefined) {
        ownDataRecord(options, ['signal', 'onDiagnostic'], '$.options');
        if (options.onDiagnostic !== undefined && typeof options.onDiagnostic !== 'function')
            fail('VIEW_INVALID', 'Expected an onDiagnostic callback');
        onDiagnostic = options.onDiagnostic;
    }
    const signal = options?.signal;
    let disposed = false;
    let defining = false;
    let declared: ReadonlyMap<string, DeclaredType> | undefined;
    let declarations: readonly MinimalViewType[] = Object.freeze([]);
    let fixedIds = new Set<string>();
    let mounted = new Map<string, Mounted>();
    let mountSequence = 0;

    function assertActive(): void {
        if (disposed) fail('VIEW_REGISTRY_CLOSED', 'View registry is closed');
    }

    function isOpening(receiver: ViewToolReceiver, viewType: string): boolean {
        const view = mounted.get(receiver.viewId)?.view;
        return view?.viewInstanceId === receiver.viewInstanceId && view.viewType === viewType;
    }

    const { prepareFrame, ...registry } = {
        defineViewTypes(definitions: readonly AppViewTypeDefinition[]): void {
            assertActive();
            if (declared || defining) fail('TOOL_DUPLICATE', 'App Tool definitions were already supplied');
            defining = true;
            try {
                const allocation = createJsonMeasurer(LOCAL_JSON_LIMITS);
                const types = new Map<string, DeclaredType>();
                const reserved = new Set<string>();
                for (const definition of dataArray(definitions, '$.viewTypes')) {
                    ownDataRecord(definition, ['name', 'multiplicity', 'id', 'idPrefix', 'staticText', 'contextual', 'tools', 'onClose'], '$.viewTypes');
                    const { name: viewType } = definition;
                    if (!isViewTypeName(viewType)) fail('VIEW_INVALID', 'Expected a valid ViewType name');
                    if (types.has(viewType)) fail('VIEW_DUPLICATE', 'Duplicate ViewType ' + viewType);
                    const isStatic = Object.hasOwn(definition, 'staticText');
                    const multiplicity = isStatic ? 'single' : (definition as Ordinary & { multiplicity: unknown }).multiplicity;
                    if (multiplicity !== 'single' && multiplicity !== 'multiple') fail('VIEW_INVALID', 'Invalid ViewType multiplicity');
                    ownDataRecord(definition, isStatic ? ['name', 'id', 'staticText'] : [
                        'name', 'multiplicity', 'contextual', 'tools', 'onClose', multiplicity === 'single' ? 'id' : 'idPrefix',
                    ], viewType);
                    const naming = 'id' in definition ? definition.id : 'idPrefix' in definition ? definition.idPrefix : viewType;
                    if (!isInstanceName(naming)) fail('VIEW_INVALID', 'Invalid View ID or prefix');
                    if (multiplicity === 'single') {
                        if (reserved.has(naming)) fail('VIEW_DUPLICATE', 'Duplicate fixed View ID ' + naming);
                        reserved.add(naming);
                    }
                    const tools = new Map<string, Tool>();
                    if ('staticText' in definition) {
                        if (typeof definition.staticText !== 'string') fail('VIEW_INVALID', 'Expected static text');
                        const declaration = { name: viewType, id: naming, staticText: definition.staticText };
                        allocation(declaration);
                        types.set(viewType, { declaration: Object.freeze(declaration), naming, tools, alwaysEnabled: 0 });
                        continue;
                    }
                    const { contextual, onClose } = definition;
                    if (typeof contextual !== 'boolean') fail('VIEW_INVALID', 'Declare whether the ViewType expects Context');
                    if (Object.hasOwn(definition, 'onClose')) {
                        ownDataRecord(onClose, ['execute', 'enabled'], viewType + '.onClose');
                        if (typeof onClose?.execute !== 'function' || (Object.hasOwn(onClose, 'enabled') && typeof onClose.enabled !== 'function'))
                            fail('TOOL_BINDING_INVALID', 'Invalid fixed close behavior');
                    }
                    allocation({ name: viewType, naming, multiplicity, contextual, hasClose: onClose !== undefined, tools: [] });
                    let alwaysEnabled = 0;
                    for (const tool of dataArray(definition.tools, viewType + '.tools')) {
                        ownDataRecord(tool, ['name', 'description', 'inputSchema', 'execute', 'enabled'], viewType + '.tools');
                        const { name, description, execute, enabled } = tool;
                        if (!isToolName(name) || !nonEmpty(description) || typeof execute !== 'function' ||
                            (Object.hasOwn(tool, 'enabled') && typeof enabled !== 'function'))
                            fail('TOOL_INVALID', 'Expected Tool name, description and fixed behavior');
                        if (tools.has(name)) fail('TOOL_DUPLICATE', 'Duplicate Tool ' + viewType + '.' + name);
                        allocation({ name, description });
                        const compiled = compileToolParameters(tool.inputSchema);
                        if (!compiled.ok) {
                            const { code, message, path } = compiled.issue;
                            throw new ViewToolContractError(code === 'PARAMETER_DECLARATION_CAPACITY' ? 'TOOL_SCHEMA_CAPACITY' : code, message, path);
                        }
                        const inputSchema = compiled.contract.schema;
                        allocation(inputSchema);
                        const route = [appId, viewType, name];
                        // UTF-8 length bounds the storage needed for the escaped identifier.
                        checkWireJson(route, { ...LOCAL_JSON_LIMITS,
                            maxCanonicalBytes: Math.floor((LOCAL_JSON_LIMITS.maxApproxBytes - allocation.bytes() - LOCAL_JSON_LIMITS.nodeBytes) / 2) });
                        const id = JSON.stringify(route);
                        allocation(id);
                        const descriptor = Object.freeze({ id, viewType, multiplicity,
                            name, description, inputSchema });
                        tools.set(name, { descriptor, contract: compiled.contract, execute, ...(enabled === undefined ? {} : { enabled }) });
                        if (enabled === undefined) alwaysEnabled++;
                    }
                    const wireTools = Object.freeze([...tools.values()].map(({ descriptor: { name, description, inputSchema } }) =>
                        Object.freeze({ name, description, inputSchema })));
                    const wire = { name: viewType, contextual, hasClose: onClose !== undefined, tools: wireTools };
                    const declaration: MinimalViewType = Object.freeze(multiplicity === 'single'
                        ? { ...wire, multiplicity, id: naming } : { ...wire, multiplicity });
                    types.set(viewType, { declaration, naming, tools, alwaysEnabled, ...(onClose ? { onClose: Object.freeze({ ...onClose }) } : {}) });
                }
                assertActive();
                declarations = Object.freeze([...types.values()].map(type => type.declaration));
                declared = types;
                fixedIds = reserved;
            } catch (error) {
                if (error instanceof JsonCopyLimitError)
                    throw new ViewToolContractError('TOOL_CAPACITY', 'Fixed ViewType declarations exceed the allocation budget', '$.viewTypes');
                throw error;
            } finally { defining = false; }
        },

        prepareFrame(views: readonly ViewCandidate[], reserveNodes: ReserveNodes): MountPlan {
            assertActive();
            const types = declared;
            if (!types) fail('VIEW_INVALID', 'Supply ViewType declarations before the first Frame');
            const previous = mounted;
            const next = new Map<string, Mounted>();
            const previousByType = new Map<string, Map<string | undefined, ViewInstance>>();
            for (const { key, view } of previous.values()) {
                let entries = previousByType.get(view.viewType);
                if (!entries) previousByType.set(view.viewType, entries = new Map());
                entries.set(key, view);
            }
            const keysByType = new Map<string, Set<string | undefined>>();
            const tools = new Map<string, ToolDescriptor>();
            const reserve = (count: number, path: string) => {
                try { reserveNodes(count, path); }
                catch (error) {
                    if (error instanceof JsonCopyLimitError)
                        throw new SnapshotDataError('SNAPSHOT_CAPACITY', path, 'Enabled Tool relationships exceed the Frame allocation budget');
                    throw error;
                }
            };
            let nextMountSequence = mountSequence;
            const candidates = views.map((candidate, index) => {
                const { key, type, context } = candidate;
                const path = '$.views[' + index + ']';
                const definition = types.get(type);
                if (!definition) fail('VIEW_INVALID', 'Register ViewType ' + type + ' before opening it');
                const { declaration, naming } = definition;
                const isStatic = 'staticText' in declaration;
                const single = 'id' in declaration;
                const fields = isStatic ? ['type'] : ['type', 'key', 'body', 'name', 'context', 'refs'];
                if (Reflect.ownKeys(candidate).some(field => typeof field !== 'string' || !fields.includes(field)))
                    throw new SnapshotDataError('SNAPSHOT_INVALID', path, 'Unexpected instance field for ' + type);
                if (key === '' || (!single && key === undefined))
                    throw new SnapshotDataError('SNAPSHOT_INVALID', path + '.key', 'Expected a non-empty View key');
                let claimed = keysByType.get(type);
                if (!claimed) keysByType.set(type, claimed = new Set());
                if (claimed.has(key)) fail('VIEW_DUPLICATE', 'Duplicate View key for ' + type);
                claimed.add(key);
                if ((!isStatic && declaration.contextual) !== Object.hasOwn(candidate, 'context'))
                    throw new SnapshotDataError('TOOL_BINDING_INVALID', path + '.context', 'Context must match the fixed ViewType declaration');
                let view = previousByType.get(type)?.get(key);
                if (!view) {
                    do {
                        if (nextMountSequence === Number.MAX_SAFE_INTEGER) fail('VIEW_CAPACITY', 'View sequence exhausted');
                        nextMountSequence++;
                    } while (!single && fixedIds.has(naming + '_' + nextMountSequence));
                    view = Object.freeze({ viewId: single ? naming : naming + '_' + nextMountSequence,
                        viewType: type, viewInstanceId: 'm:' + nextMountSequence });
                }
                if (next.has(view.viewId)) fail('VIEW_DUPLICATE', 'Duplicate View ID ' + view.viewId);
                next.set(view.viewId, { key, view });
                const toolPath = path + '.toolIds';
                reserve(1 + definition.alwaysEnabled, toolPath);
                return { view, definition, context, path, toolPath };
            });
            const instances = candidates.map(({ view, definition, context, path, toolPath }) => {
                const toolIds: string[] = [];
                const enabledPath = path + '.enabled';
                for (const tool of definition.tools.values()) {
                    if (tool.enabled !== undefined) {
                        if (!isEnabled(tool.enabled, context, enabledPath)) continue;
                        reserve(1, toolPath);
                    }
                    const { id } = tool.descriptor;
                    if (!tools.has(id)) {
                        reserve(2, toolPath);
                        tools.set(id, tool.descriptor);
                    }
                    toolIds.push(id);
                }
                const canClose = !!definition.onClose && isEnabled(definition.onClose.enabled, context, path + '.onClose.enabled');
                const { declaration } = definition;
                return { ...view, toolIds: Object.freeze(toolIds), canClose,
                    ...('staticText' in declaration ? { staticText: declaration.staticText } : {}),
                    ...(context === undefined ? {} : { context }) };
            });
            return {
                instances,
                tools: [...tools.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
                accept() {
                    assertActive();
                    if (mounted !== previous) fail('VIEW_INVALID', 'Prepared View inventory was superseded');
                    mounted = next;
                    mountSequence = nextMountSequence;
                },
            };
        },

        viewTypes: () => declarations,
        inspect: () => Object.freeze({ state: disposed ? 'disposed' as const : 'active' as const, views: mounted.size }),
        readViewId(type: string, key?: string): string | undefined {
            for (const entry of mounted.values()) if (entry.view.viewType === type && entry.key === key) return entry.view.viewId;
        },
        async closeView(viewType: string, receiver: ViewToolReceiver, suppliedContext?: JsonObject): Promise<ViewToolInvocationTerminal> {
            const definition = declared?.get(viewType);
            if (!definition?.onClose) return rejected('VIEW_CLOSE_NOT_GRANTED', 'Unknown ViewType close operation.');
            let context: JsonObject | undefined;
            try { context = contextFor(definition.declaration, suppliedContext); }
            catch { return rejected('E_INVALID_ARGS', 'Invalid original View Context.'); }
            if (signal?.aborted) return rejected('APP_STOPPED', 'The App is stopping.');
            if (!isOpening(receiver, viewType)) return rejected('VIEW_INSTANCE_REVOKED', 'The receiving View was closed or replaced.');
            const { execute } = definition.onClose;
            return executeHandler(
                () => context === undefined ? execute() : execute(context),
                { phase: 'closeView', viewType, viewId: receiver.viewId },
                onDiagnostic,
            );
        },
        async invokeTypeTool(tool: ToolRoute, receiver: ViewToolReceiver, args: unknown,
            suppliedContext?: JsonObject): Promise<ViewToolInvocationTerminal> {
            const definition = declared?.get(tool.viewType);
            const operation = definition?.tools.get(tool.name);
            if (!definition || !operation || operation.descriptor.id !== tool.id)
                return rejected('TOOL_SOURCE_CONFLICT', 'Unknown ViewType operation.');
            let context: JsonObject | undefined;
            try { context = contextFor(definition.declaration, suppliedContext); }
            catch { return rejected('E_INVALID_ARGS', 'Invalid original View Context.'); }
            const validated = operation.contract.validateResolvedInput(args);
            if (!validated.ok)
                return rejected('E_INVALID_ARGS', 'Expected only valid business arguments.');
            if (signal?.aborted) return rejected('APP_STOPPED', 'The App is stopping.');
            if (!isOpening(receiver, tool.viewType)) return rejected('VIEW_INSTANCE_REVOKED', 'The receiving View was closed or replaced.');
            const { execute } = operation;
            return executeHandler(
                () => context === undefined ? execute(validated.value) : execute(validated.value, context),
                { phase: 'tool', viewType: tool.viewType, viewId: receiver.viewId, tool: tool.name },
                onDiagnostic,
            );
        },
        dispose(): void {
            if (disposed) return;
            disposed = true;
            onDiagnostic = undefined;
            mounted.clear();
            declared = undefined;
            declarations = Object.freeze([]);
            fixedIds.clear();
        },
    };
    mountPreparers.set(registry, prepareFrame);
    return Object.freeze(registry);
}
