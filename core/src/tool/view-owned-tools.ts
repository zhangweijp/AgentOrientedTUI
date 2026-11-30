import type { ToolResult } from './tool-result.js';
import { mapExecutionFact, unknownOutcome } from '../invocation/invocation-outcome.js';
import { canonicalJson, checkWireJson, copyWireJson, createWireJsonCopier, SnapshotDataError, utf8Size } from '../snapshot/json.js';
import { DEFAULT_SNAPSHOT_LIMITS, deliveryMetadataBytes } from '../snapshot/snapshot-support.js';
import type { JsonObject, JsonValue, MinimalViewType, PreparedAppSnapshotDraft, ToolDescriptor, ToolRoute, ViewToolReceiver } from '../snapshot/types.js';
import { isInstanceName, isViewTypeName } from '../snapshot/types.js';
import { compileToolParameters, type ToolParameterContract } from './tool-parameters.js';
import type { ViewToolInvocationTerminal } from './invocation-terminal.js';

/** One shared business contract for an operation on a ViewType. */
interface AppTypeToolDefinition {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Readonly<Record<string, unknown>>;
}
export type AppViewTypeDefinition =
    | Readonly<{ name: string; multiplicity: 'single'; id?: string; tools: readonly AppTypeToolDefinition[] }>
    | Readonly<{ name: string; multiplicity: 'multiple'; tools: readonly AppTypeToolDefinition[] }>
    | Readonly<{ name: string; id?: string; staticText: string }>;

export interface AppFrameBinding {
    readonly name: string;
    readonly enabled?: (context?: JsonObject) => boolean;
    readonly execute: (args: JsonObject, context?: JsonObject) => ToolResult | Promise<ToolResult>;
}

type CloseBinding = {
    readonly enabled?: AppFrameBinding['enabled'];
    readonly execute: (context?: JsonObject) => ToolResult | Promise<ToolResult>;
};

export interface ViewInstance {
    readonly viewId: string;
    readonly viewType: string;
    readonly viewInstanceId: string;
}

interface ViewOwnedToolLimits {
    readonly maxRetainedBytes: number;
}
export interface ViewOwnedToolsStats {
    readonly state: 'active' | 'disposed';
    readonly views: number;
    readonly bindings: number;
    readonly retainedBytes: number;
}

type Tool = { readonly descriptor: ToolDescriptor; readonly contract: ToolParameterContract };
type Mounted = {
    readonly owner: object;
    readonly view: ViewInstance;
    readonly bindings: ReadonlyMap<string, (args: JsonObject) => ToolResult | Promise<ToolResult>>;
    readonly naming: string;
    readonly onClose?: () => ToolResult | Promise<ToolResult>;
};
type ViewCandidate = {
    readonly type: string;
    readonly owner: object;
    readonly idPrefix?: string;
    readonly context?: JsonObject;
    readonly bindings?: readonly AppFrameBinding[];
    readonly onClose?: CloseBinding;
};

interface MountPlan {
    readonly instances: readonly (ViewInstance & {
        readonly toolIds: readonly string[];
        readonly canClose: boolean;
        readonly staticText: string | undefined;
    })[];
    readonly tools: readonly ToolDescriptor[];
    checkLocalData(draft: PreparedAppSnapshotDraft, declarations?: readonly MinimalViewType[]): void;
    accept(): void;
}

const mountPreparers = new WeakMap<object, (views: readonly ViewCandidate[]) => MountPlan>();

export function prepareMountedFrame(registry: ReturnType<typeof createViewOwnedTools>, views: readonly ViewCandidate[]): MountPlan {
    const prepare = mountPreparers.get(registry);
    if (!prepare) fail('VIEW_INVALID', 'Expected an original View registry');
    return prepare(views);
}

type DeclaredType = { declaration: MinimalViewType; tools: ReadonlyMap<string, Tool> };

export class ViewToolContractError extends Error {
    constructor(readonly code: string, message: string, readonly path?: string) {
        super(code + ': ' + message);
        this.name = 'ViewToolContractError';
    }
}

function fail(code: string, message: string): never {
    throw new ViewToolContractError(code, message);
}

function rejected(code: string, message: string): Extract<ToolResult, { success: false }> {
    return { success: false, error: { code, message } };
}

async function executeHandler(call: () => ToolResult | Promise<ToolResult>): Promise<ViewToolInvocationTerminal> {
    try { return mapExecutionFact({ status: 'completed', result: await call() }); }
    catch { return unknownOutcome; }
}

// A live binding must not capture preparation's previous mount table.
function bindTool(execute: AppFrameBinding['execute'], context: JsonObject | undefined) {
    return (args: JsonObject) => context === undefined ? execute(args) : execute(args, context);
}

function bindClose(execute: CloseBinding['execute'], context: JsonObject | undefined) {
    return () => context === undefined ? execute() : execute(context);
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

function nonEmpty(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

export function ignoreNativePromiseRejection(value: unknown): boolean {
    if (value === null || typeof value !== 'object') return false;
    const ignore = () => {};
    try {
        // The native brand check works across realms without reading a thenable's .then.
        void Promise.prototype.then.call(value, ignore, ignore);
        return true;
    } catch {
        return false;
    }
}

function isEnabled(test: AppFrameBinding['enabled'], context: JsonObject | undefined, path: string): boolean {
    if (test === undefined) return true;
    if (typeof test !== 'function') throw new SnapshotDataError('TOOL_BINDING_INVALID', path, 'Expected an enabled callback');
    const result: unknown = context === undefined ? test() : test(context);
    if (typeof result === 'boolean') return result;
    ignoreNativePromiseRejection(result);
    throw new SnapshotDataError('TOOL_BINDING_INVALID', path, 'enabled must return a boolean');
}

/** Owns the committed View identities and their enabled operations for one App instance. */
export function createViewOwnedTools(appId: string, appInstanceId: string, limits: Partial<ViewOwnedToolLimits> = {}) {
    const ceilings: ViewOwnedToolLimits = {
        maxRetainedBytes: 32 * 1024 * 1024,
    };
    for (const key of Reflect.ownKeys(limits)) {
        if (typeof key !== 'string' || !Object.hasOwn(ceilings, key)) throw new RangeError('Unknown View-owned limit');
    }
    const { maxRetainedBytes = ceilings.maxRetainedBytes } = limits;
    for (const [key, value] of Object.entries({ maxRetainedBytes })) {
        if (!Number.isSafeInteger(value) || value < 0 || value > ceilings[key as keyof ViewOwnedToolLimits])
            throw new RangeError(key + ' must be a safe integer within its hard limit');
    }
    if (!nonEmpty(appId) || !nonEmpty(appInstanceId)) fail('VIEW_INVALID', 'App and instance IDs are required');
    if (appId.length + appInstanceId.length > maxRetainedBytes) fail('VIEW_CAPACITY', 'App identity exceeds retention limit');
    let staticBytes = utf8Size(canonicalJson({ appId, appInstanceId }));
    if (staticBytes > maxRetainedBytes) fail('VIEW_CAPACITY', 'App identity exceeds retention limit');

    let disposed = false;
    let defined = false;
    let mounted = new Map<string, Mounted>();
    let declared = new Map<string, DeclaredType>();
    let fixedIds = new Set<string>();
    let mountSequence = 0;
    let bindingCount = 0;
    let liveBytes = 0;
    let liveBindingBytes = 0;
    type HeldTable = { table: ReadonlyMap<string, Mounted> | undefined; users: number; bytes: number };
    const held = new Map<ReadonlyMap<string, Mounted>, HeldTable>();
    // Account for each independent handle as well as each distinct retained table.
    const holdBytes = 64;
    let handles = 0;

    function retainedBytes(exclude: ReadonlyMap<string, Mounted> | undefined): number {
        let bytes = handles * holdBytes;
        for (const [table, hold] of held) if (table !== exclude) bytes += hold.bytes;
        return bytes;
    }

    function retainTable(record: HeldTable): () => void {
        assertActive();
        if (!record.table) fail('VIEW_REGISTRY_CLOSED', 'View Tool bindings have been released');
        if (staticBytes + liveBytes + retainedBytes(mounted) + holdBytes > maxRetainedBytes)
            fail('TOOL_CAPACITY', 'No capacity to retain the current View Tool bindings');
        if (record.users++ === 0) held.set(record.table, record);
        handles++;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            if (!record.table) return;
            if (--record.users === 0) {
                held.delete(record.table);
                record.table = undefined;
            }
            handles--;
        };
    }

    function assertActive(): void {
        if (disposed) fail('VIEW_REGISTRY_CLOSED', 'View registry is closed');
    }

    function identity(id: string, type: string, sequence: number): ViewInstance {
        if (!isInstanceName(id)) fail('VIEW_INVALID', 'Expected a View ID using ASCII letters, digits or underscores, with at least one nondigit');
        if (id.length + type.length > maxRetainedBytes) fail('VIEW_CAPACITY', 'View identity exceeds retention limit');
        if (!Number.isSafeInteger(sequence)) fail('VIEW_CAPACITY', 'View mount sequence exhausted');
        return Object.freeze({ viewId: id, viewType: type, viewInstanceId: 'm:' + sequence });
    }

    function opening(viewId: string, viewInstanceId: string) {
        if (mounted.get(viewId)?.view.viewInstanceId !== viewInstanceId)
            return rejected('VIEW_INSTANCE_REVOKED', 'The receiving View was closed or replaced.');
    }

    async function closeFrom(table: ReadonlyMap<string, Mounted> | undefined,
        viewId: string, viewInstanceId: string): Promise<ViewToolInvocationTerminal> {
        const original = table?.get(viewId);
        const error = opening(viewId, viewInstanceId);
        if (error) return { status: 'rejected', issue: error.error };
        if (original?.view.viewInstanceId !== viewInstanceId || !original.onClose)
            return { status: 'rejected', issue: { code: 'VIEW_CLOSE_NOT_GRANTED', message: 'The sampled View has no close action.' } };
        return executeHandler(original.onClose);
    }

    async function invokeFrom(readTable: () => ReadonlyMap<string, Mounted> | undefined, tool: ToolRoute,
        receiver: ViewToolReceiver, args: unknown): Promise<ViewToolInvocationTerminal> {
        const definition = declared.get(tool.viewType)?.tools.get(tool.name);
        if (!definition || definition.descriptor.id !== tool.id)
            return { status: 'rejected', issue: { code: 'TOOL_SOURCE_CONFLICT', message: 'Unknown ViewType operation' } };
        const validated = definition.contract.validateResolvedInput(args);
        if (!validated.ok || Object.hasOwn(validated.value, 'view_id'))
            return { status: 'rejected', issue: { code: 'E_INVALID_ARGS', message: 'Expected only valid business arguments' } };
        const original = readTable()?.get(receiver.viewId);
        const error = opening(receiver.viewId, receiver.viewInstanceId);
        if (error) return { status: 'rejected', issue: error.error };
        const execute = original?.bindings.get(tool.id);
        if (!original || !execute || original.view.viewInstanceId !== receiver.viewInstanceId || original.view.viewType !== tool.viewType)
            return { status: 'rejected', issue: { code: 'TOOL_UNAVAILABLE', message: 'The sampled View did not enable this operation.' } };
        return executeHandler(() => execute(validated.value));
    }

    const { prepareFrame, ...registry } = {
        defineViewTypes(definitions: readonly AppViewTypeDefinition[]): void {
            assertActive();
            if (defined) fail('TOOL_DUPLICATE', 'App Tool definitions were already supplied');
            if (!Array.isArray(definitions)) fail('VIEW_INVALID', 'Expected ViewType declarations');
            const captured = copyWireJson(definitions, { ...DEFAULT_SNAPSHOT_LIMITS, maxCanonicalBytes: DEFAULT_SNAPSHOT_LIMITS.maxSnapshotBytes }) as unknown as readonly AppViewTypeDefinition[];
            const types = new Map<string, DeclaredType>();
            const reserved = new Set<string>();
            let bytes = staticBytes;
            for (const definition of captured) {
                if (!definition || typeof definition !== 'object' || Array.isArray(definition) || !isViewTypeName(definition.name))
                    fail('VIEW_INVALID', 'Expected a valid ViewType declaration');
                const viewType = definition.name;
                if (types.has(viewType)) fail('VIEW_DUPLICATE', 'Duplicate ViewType ' + viewType);
                const isStatic = 'staticText' in definition;
                const multiplicity = isStatic ? 'single' : definition.multiplicity;
                if (multiplicity !== 'single' && multiplicity !== 'multiple') fail('VIEW_INVALID', 'Invalid ViewType multiplicity');
                const fields = isStatic ? ['name', 'staticText', 'id'] : ['name', 'multiplicity', 'tools', ...(multiplicity === 'single' ? ['id'] : [])];
                if (Object.keys(definition).some(key => !fields.includes(key)) ||
                    (isStatic ? typeof definition.staticText !== 'string' : !Array.isArray(definition.tools)))
                    fail('VIEW_INVALID', 'Unexpected fields on ViewType ' + viewType);
                const id = 'id' in definition ? definition.id : viewType;
                if (!isInstanceName(id)) fail('VIEW_INVALID', 'Invalid fixed View ID');
                if (multiplicity === 'single') {
                    if (reserved.has(id)) fail('VIEW_DUPLICATE', 'Duplicate fixed View ID ' + id);
                    reserved.add(id);
                }
                const tools = new Map<string, Tool>();
                for (const tool of isStatic ? [] : definition.tools) {
                    if (!tool || typeof tool !== 'object' || Array.isArray(tool) || Object.keys(tool).length !== 3 ||
                        !nonEmpty(tool.name) || !nonEmpty(tool.description) || !Object.hasOwn(tool, 'inputSchema'))
                        fail('TOOL_INVALID', 'Expected a Tool name, description and input schema');
                    const { name, description } = tool;
                    if (tools.has(name)) fail('TOOL_DUPLICATE', 'Duplicate Tool ' + viewType + '.' + name);
                    const compiled = compileToolParameters(tool.inputSchema);
                    if (!compiled.ok) {
                        const { code, message, path } = compiled.issue;
                        throw new ViewToolContractError(code === 'PARAMETER_DECLARATION_CAPACITY' ? 'TOOL_SCHEMA_CAPACITY' : code, message, path);
                    }
                    const inputSchema = compiled.contract.schema;
                    const descriptor = { id: JSON.stringify([appId, viewType, name]), viewType, multiplicity, name, description, inputSchema };
                    bytes += utf8Size(canonicalJson(descriptor));
                    if (bytes > maxRetainedBytes) fail('TOOL_CAPACITY', 'App Tool definitions exceed retention limit');
                    tools.set(name, { descriptor, contract: compiled.contract });
                }
                const declarations = Object.freeze([...tools.values()].map(({ descriptor: { name, description, inputSchema } }) =>
                    Object.freeze({ name, description, inputSchema })));
                const declaration: MinimalViewType = isStatic
                    ? Object.freeze({ name: viewType, id, staticText: definition.staticText })
                    : multiplicity === 'single'
                        ? Object.freeze({ name: viewType, multiplicity, id, tools: declarations })
                        : Object.freeze({ name: viewType, multiplicity, tools: declarations });
                bytes += utf8Size(canonicalJson(declaration));
                if (bytes > maxRetainedBytes) fail('TOOL_CAPACITY', 'App Tool definitions exceed retention limit');
                types.set(viewType, { declaration, tools });
            }
            checkWireJson([...types.values()].map(type => type.declaration), {
                ...DEFAULT_SNAPSHOT_LIMITS, maxCanonicalBytes: DEFAULT_SNAPSHOT_LIMITS.maxSnapshotBytes,
            });
            assertActive();
            if (defined || mounted.size) fail('TOOL_DUPLICATE', 'App Tool definitions must precede View publication');
            for (const type of types.values()) for (const { descriptor } of type.tools.values()) Object.freeze(descriptor);
            declared = types;
            fixedIds = reserved;
            staticBytes = bytes;
            defined = true;
        },

        /** Build the entire next inventory without changing any currently executable handler. */
        prepareFrame(views: readonly ViewCandidate[]): MountPlan {
            assertActive();
            if (!defined) fail('VIEW_INVALID', 'Supply ViewType declarations before the first Frame');
            if (!Array.isArray(views) || views.length > DEFAULT_SNAPSHOT_LIMITS.maxNodes) fail('VIEW_CAPACITY', 'App frame exceeds the JSON node boundary');
            const previous = mounted;
            const next = new Map<string, Mounted>();
            const previousByOwner = new Map([...previous.values()].map(entry => [entry.owner, entry]));
            const jsonLimits = { ...DEFAULT_SNAPSHOT_LIMITS, maxCanonicalBytes: DEFAULT_SNAPSHOT_LIMITS.maxSnapshotBytes };
            const copyContext = createWireJsonCopier(jsonLimits);
            const contexts: JsonObject[] = [];
            let nextMountSequence = mountSequence;
            const owners = new Set<object>();
            const tools = new Map<string, ToolDescriptor>();
            let bytes = 0, count = 0, entries = 0;
            const remaining = maxRetainedBytes - staticBytes - retainedBytes(undefined);
            if (Reflect.ownKeys(views).length !== views.length + 1)
                throw new SnapshotDataError('SNAPSHOT_INVALID', '$.views', 'Expected a dense View array');
            // Capture every page before a predicate can change author-owned records for another page.
            const capturedViews = Array.from({ length: views.length }, (_, index) => {
                const entry = Object.getOwnPropertyDescriptor(views, String(index));
                if (!entry?.enumerable || !('value' in entry))
                    throw new SnapshotDataError('SNAPSHOT_INVALID', '$.views', 'Expected own View data');
                const candidate: ViewCandidate = entry.value;
                const path = '$.views[' + index + ']';
                ownDataRecord(candidate, ['owner','type','body','name','bindings','context','refs','onClose','idPrefix'], path);
                const { owner, type } = candidate;
                if (!owner || typeof owner !== 'object') fail('VIEW_INVALID', 'View requires a stable owner');
                if (owners.has(owner)) fail('VIEW_DUPLICATE', 'Duplicate View owner for ' + type);
                owners.add(owner);
                const declaredType = declared.get(type);
                if (!declaredType) fail('VIEW_INVALID', 'Register ViewType ' + type + ' before opening it');
                const { declaration, tools: definitions } = declaredType;
                const isStatic = 'staticText' in declaration;
                const single = 'id' in declaration;
                const allowed = isStatic ? ['owner','type'] : ['owner','type','body','name','bindings','context','refs','onClose',
                    ...(single ? [] : ['idPrefix'])];
                if (Reflect.ownKeys(candidate).some(key => typeof key !== 'string' || !allowed.includes(key)))
                    throw new SnapshotDataError('SNAPSHOT_INVALID', path, 'Unexpected instance field for ' + type);
                const naming = single ? declaration.id : candidate.idPrefix ?? type;
                if (!isInstanceName(naming)) fail('VIEW_INVALID', 'Invalid View ID or prefix');
                const continuous = previousByOwner.get(owner);
                if (continuous && (continuous.view.viewType !== type || naming !== continuous.naming))
                    fail('VIEW_INVALID', 'Use a new handle to change ViewType or prefix');
                let context: JsonObject | undefined;
                if (Object.hasOwn(candidate, 'context')) {
                    try {
                        const captured = copyContext(candidate.context);
                        if (!captured || typeof captured !== 'object' || Array.isArray(captured))
                            throw new SnapshotDataError('SNAPSHOT_INVALID', '$', 'Expected a JSON context object');
                        context = captured as JsonObject;
                    } catch (error) {
                        if (error instanceof SnapshotDataError)
                            throw new SnapshotDataError(error.code, path + '.context' + error.path.slice(1), error.message);
                        throw error;
                    }
                    contexts.push(context);
                    bytes += utf8Size(canonicalJson(context));
                    if (bytes > remaining) fail('TOOL_CAPACITY', 'View Tool retention limit exceeded');
                }
                const bindings = candidate.bindings ?? [];
                if (!Array.isArray(bindings) || bindings.length !== definitions.size)
                    throw new SnapshotDataError('TOOL_BINDING_INVALID', path + '.bindings', 'Expected one binding per ViewType Tool');
                entries += bindings.length;
                if (entries > DEFAULT_SNAPSHOT_LIMITS.maxNodes) fail('TOOL_CAPACITY', 'App frame exceeds the JSON node boundary');
                if (Reflect.ownKeys(bindings).length !== bindings.length + 1)
                    throw new SnapshotDataError('TOOL_BINDING_INVALID', path + '.bindings', 'Expected a dense binding array');
                const seen = new Set<string>();
                const capturedBindings: { tool: ToolDescriptor; execute: AppFrameBinding['execute']; predicate: AppFrameBinding['enabled'] }[] = [];
                for (let index = 0; index < bindings.length; index++) {
                    const entry = Object.getOwnPropertyDescriptor(bindings, String(index));
                    if (!entry?.enumerable || !('value' in entry))
                        throw new SnapshotDataError('TOOL_BINDING_INVALID', path + '.bindings', 'Expected own binding data');
                    ownDataRecord(entry.value, ['name', 'execute', 'enabled'], path + '.bindings[' + index + ']');
                    const { name, execute, enabled: predicate } = entry.value as AppFrameBinding;
                    const tool = definitions.get(name);
                    if (!tool || seen.has(name) || typeof execute !== 'function')
                        throw new SnapshotDataError('TOOL_BINDING_INVALID', path, 'Invalid or duplicate Tool binding');
                    seen.add(name);
                    capturedBindings.push({ tool: tool.descriptor, execute, predicate });
                }
                const close = candidate.onClose;
                if (Object.hasOwn(candidate, 'onClose')) {
                    ownDataRecord(close, ['execute', 'enabled'], path + '.onClose');
                    if (typeof close?.execute !== 'function')
                        throw new SnapshotDataError('TOOL_BINDING_INVALID', path + '.onClose', 'Expected a close action');
                }
                return { owner, type, naming, single, continuous, context, bindings: capturedBindings,
                    close: close && { execute: close.execute, enabled: close.enabled }, staticText: isStatic ? declaration.staticText : undefined };
            });
            const instances = capturedViews.map(({ owner, type, naming, single, continuous, context, bindings, close, staticText }, index) => {
                let view = continuous?.view;
                if (!view) {
                    do {
                        if (nextMountSequence === Number.MAX_SAFE_INTEGER) fail('VIEW_CAPACITY', 'View sequence exhausted');
                        nextMountSequence++;
                    } while (!single && fixedIds.has(naming + '_' + nextMountSequence));
                    view = identity(single ? naming : naming + '_' + nextMountSequence, type, nextMountSequence);
                }
                const id = view.viewId;
                if (next.has(id)) fail('VIEW_DUPLICATE', 'Duplicate View ID ' + id);
                const path = '$.views[' + index + ']';
                const active = new Map<string, (input: JsonObject) => ToolResult | Promise<ToolResult>>();
                for (const [offset, { tool, execute, predicate }] of bindings.entries()) {
                    if (!isEnabled(predicate, context, path + '.bindings[' + offset + '].enabled')) continue;
                    active.set(tool.id, bindTool(execute, context));
                    tools.set(tool.id, tool);
                }
                const closeFn = close && isEnabled(close.enabled, context, path + '.onClose.enabled') ? close.execute : undefined;
                const onClose = closeFn && bindClose(closeFn, context);
                entries += onClose ? 1 : 0;
                if (entries > DEFAULT_SNAPSHOT_LIMITS.maxNodes) fail('TOOL_CAPACITY', 'App frame exceeds the JSON node boundary');
                count += active.size + (onClose ? 1 : 0);
                const toolIds = Object.freeze([...active.keys()]);
                bytes += utf8Size(canonicalJson({ ...view, toolIds, canClose: !!onClose }));
                if (bytes > remaining) fail('TOOL_CAPACITY', 'View Tool retention limit exceeded');
                next.set(id, { owner, view, naming, bindings: active, onClose });
                return { ...view, toolIds, canClose: !!onClose, staticText };
            });
            function checkRetention() {
                if (staticBytes + bytes + retainedBytes(undefined) > maxRetainedBytes)
                    fail('TOOL_CAPACITY', 'View Tool retention limit exceeded');
            }
            checkRetention();
            return {
                instances,
                tools: [...tools.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
                // Context stays in the producer. Its real JSON cost shares the
                // local frame budget, never appears in the receiver payload.
                checkLocalData(draft: PreparedAppSnapshotDraft, declarations?: readonly MinimalViewType[]) {
                    if (contexts.length) checkWireJson({ ...draft, ...(declarations ? { viewTypes: declarations } : {}), contexts }, {
                        ...jsonLimits, maxCanonicalBytes: jsonLimits.maxCanonicalBytes + deliveryMetadataBytes(draft),
                    });
                    assertActive();
                    if (mounted !== previous) fail('VIEW_INVALID', 'Prepared View inventory was superseded');
                    checkRetention();
                },
                accept() {
                    assertActive();
                    if (mounted !== previous) fail('VIEW_INVALID', 'Prepared View inventory was superseded');
                    checkRetention();
                    mounted = next;
                    mountSequence = nextMountSequence;
                    liveBytes = bytes;
                    liveBindingBytes = bytes;
                    bindingCount = count;
                },
            };
        },

        viewTypes() {
            return Object.freeze([...declared.values()].map(type => type.declaration));
        },
        getView(id: string): ViewInstance | undefined { return mounted.get(id)?.view; },
        readViewId(owner: object): string | undefined {
            for (const entry of mounted.values()) if (entry.owner === owner) return entry.view.viewId;
        },
        closeView(viewId: string, viewInstanceId: string): Promise<ViewToolInvocationTerminal> {
            return closeFrom(mounted, viewId, viewInstanceId);
        },
        inspect(): ViewOwnedToolsStats {
            return { state: disposed ? 'disposed' : 'active', views: mounted.size, bindings: bindingCount,
                retainedBytes: staticBytes + liveBytes + retainedBytes(mounted) };
        },
        validateTypeToolBinding(tool: ToolRoute, receiver: ViewToolReceiver): ToolResult {
            return opening(receiver.viewId, receiver.viewInstanceId) ??
                (mounted.get(receiver.viewId)?.view.viewType === tool.viewType && declared.get(tool.viewType)?.tools.get(tool.name)?.descriptor.id === tool.id
                    ? { success: true } : rejected('TOOL_SOURCE_CONFLICT', 'Unknown ViewType operation'));
        },
        invokeTypeTool(tool: ToolRoute, receiver: ViewToolReceiver,
            args: Readonly<Record<string, unknown>>): Promise<ViewToolInvocationTerminal> {
            return invokeFrom(() => mounted, tool, receiver, args);
        },
        retainExecution() {
            assertActive();
            const record = held.get(mounted) ?? { table: mounted, users: 0, bytes: liveBindingBytes };
            const release = retainTable(record);
            let released = false;
            let inFlight = 0;
            const originalTable = () => !released || inFlight > 0 ? record.table : undefined;
            return Object.freeze({
                getView: (viewId: string): ViewInstance | undefined => originalTable()?.get(viewId)?.view,
                invokeTypeTool: (tool: ToolRoute, receiver: ViewToolReceiver, args: Readonly<Record<string, unknown>>) =>
                    invokeFrom(originalTable, tool, receiver, args),
                closeView: (viewId: string, viewInstanceId: string) =>
                    closeFrom(originalTable(), viewId, viewInstanceId),
                retainExecution() {
                    if (released) fail('VIEW_REGISTRY_CLOSED', 'View Tool bindings have been released');
                    const end = retainTable(record);
                    inFlight++;
                    let ended = false;
                    return () => {
                        if (ended) return;
                        ended = true;
                        inFlight--;
                        end();
                    };
                },
                release() {
                    released = true;
                    release();
                },
            });
        },
        dispose(): void {
            if (disposed) return;
            disposed = true;
            mounted = new Map();
            declared.clear();
            fixedIds.clear();
            for (const record of held.values()) record.table = undefined;
            held.clear();
            staticBytes = liveBytes = liveBindingBytes = bindingCount = handles = 0;
            appId = appInstanceId = '';
        },
    };
    mountPreparers.set(registry, prepareFrame);
    return Object.freeze(registry);
}
