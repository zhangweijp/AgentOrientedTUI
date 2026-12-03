import type { Issue } from '../errors.js';
import { isInstanceName, isRefId, isToolName, isViewTypeName, SNAPSHOT_SCHEMA_VERSION } from './types.js';
import { canonicalJson, sameJson, copyJson, createJsonCopier, JsonCopyLimitError, measureWireJson, SnapshotDataError, type JsonCopyLimits } from './json.js';
import { SNAPSHOT_RECEIVE_LIMITS, refKey } from './snapshot-support.js';
import { MAX_REF_ADDRESS_BYTES } from '../tool/ref-path.js';
import { compileCapturedToolParameters, compileValueSchema, getCapturedToolParameters, sealWireToolParameters } from '../tool/tool-parameters.js';
import type { SnapshotDraftEnvelope, MinimalViewType } from './types.js';
import type {
    JsonValue, PreparedAppSnapshotDraft, ToolDescriptor,
} from './types.js';

type Plain = Readonly<Record<string, JsonValue>>;
type SnapshotValidationFailure = Readonly<{ ok: false; issue: Issue; envelope?: SnapshotDraftEnvelope }>;
type PreparedContent = Readonly<{
    draft: PreparedAppSnapshotDraft;
    canonicalContent: string;
    canonicalBytes: number;
    bytes: number;
}>;
type SnapshotValidation<T> = Readonly<{ ok: true; value: T }> | SnapshotValidationFailure;
type CapturedDraft = Readonly<{ ok: true; draft: PreparedAppSnapshotDraft }> | SnapshotValidationFailure;

function fail(path: string, message: string): never {
    throw new SnapshotDataError('SNAPSHOT_INVALID', path, message);
}
function obj(value: JsonValue, path: string): Plain {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'Expected object');
    return value as Plain;
}
function list(value: JsonValue | undefined, path: string): readonly JsonValue[] {
    if (!Array.isArray(value)) fail(path, 'Expected array');
    return value as readonly JsonValue[];
}
function str(value: JsonValue | undefined, path: string): string {
    if (typeof value !== 'string' || !value.trim()) fail(path, 'Expected non-empty string');
    return value;
}
function int(value: JsonValue | undefined, path: string, min = 0): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
        fail(path, 'Expected safe integer >= ' + min);
    }
    return value;
}
function exact(value: Plain, fields: readonly string[], path: string, optional: readonly string[] = []): void {
    for (const field of fields) {
        if (!Object.hasOwn(value, field)) fail(path + '.' + field, 'Required field missing');
    }
    for (const field of Object.keys(value)) {
        if (!fields.includes(field) && !optional.includes(field)) fail(path + '.' + field, 'Unknown Snapshot field');
    }
}
function openingNumber(value: string, path: string): number {
    const suffix = value.slice(2);
    const n = Number(suffix);
    if (!value.startsWith('m:') || !Number.isSafeInteger(n) || n <= 0 || String(n) !== suffix)
        fail(path, 'Expected a monotonic m: positive integer');
    return n;
}
export function captureSnapshotDraftEnvelope(input: unknown): SnapshotDraftEnvelope | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
    try {
        const val = (key: string): unknown => {
            const prop = Object.getOwnPropertyDescriptor(input, key);
            return prop?.enumerable && 'value' in prop ? prop.value : undefined;
        };
        const appId = val('appId');
        const instanceId = val('instanceId');
        const sourceEpoch = val('sourceEpoch');
        if (typeof appId !== 'string' || !appId.trim() ||
            typeof instanceId !== 'string' || !instanceId.trim() ||
            typeof sourceEpoch !== 'number' || !Number.isSafeInteger(sourceEpoch) || sourceEpoch < 0) {
            return undefined;
        }
        return Object.freeze({ appId, instanceId, sourceEpoch });
    } catch {
        return undefined;
    }
}
function publicDraftPath(path: string, input: unknown): string {
    const root = '$["viewContexts"]';
    if (path !== root && !path.startsWith(root + '[')) return path;
    const viewId = /^\["([A-Za-z0-9_]+)"\]/.exec(path.slice(root.length))?.[1];
    if (viewId && input && typeof input === 'object') {
        try {
            const views: unknown = Object.getOwnPropertyDescriptor(input, 'views')?.value;
            if (Array.isArray(views) && views.length <= SNAPSHOT_RECEIVE_LIMITS.maxNodes) {
                for (let index = 0; index < views.length; index++) {
                    const view: unknown = Object.getOwnPropertyDescriptor(views, String(index))?.value;
                    if (view && typeof view === 'object' && Object.getOwnPropertyDescriptor(view, 'id')?.value === viewId)
                        return '$.views[' + index + '].context';
                }
            }
        } catch { /* The original draft may be malformed. Use the public field root. */ }
    }
    return '$.viewContexts';
}

function rejected(error: unknown, envelope?: SnapshotDraftEnvelope, input?: unknown): SnapshotValidationFailure {
    const issue: Issue = error instanceof SnapshotDataError
        ? Object.freeze({ code: error instanceof JsonCopyLimitError && error.limit === 'bytes' ? 'SNAPSHOT_CAPACITY' : error.code,
            path: publicDraftPath(error.path, input), message: error.message })
        : Object.freeze({
            code: 'SNAPSHOT_SERIALIZATION_ERROR',
            path: '$',
            message: error instanceof Error ? error.message : 'Invalid Snapshot',
        });
    return Object.freeze({ ok: false, issue, ...(envelope ? { envelope } : {}) });
}

/** One bounded minimal declaration table, independent of active Tool visibility. */
export function captureViewTypes(input: unknown, limits: JsonCopyLimits): readonly MinimalViewType[] {
    if (!Array.isArray(input)) fail('$.viewTypes', 'The first complete publication requires viewTypes');
    let captured: JsonValue;
    try {
        captured = copyJson(input, limits);
    } catch (error) {
        if (error instanceof JsonCopyLimitError)
            throw new SnapshotDataError('SNAPSHOT_CAPACITY', '$.viewTypes', 'ViewType declaration exceeds the frame data boundary: ' + error.message +
                ' (maxDepth=' + limits.maxDepth + ', maxNodes=' + limits.maxNodes + ', maxApproxBytes=' + limits.maxApproxBytes + ')');
        if (error instanceof SnapshotDataError) throw new SnapshotDataError('SNAPSHOT_INVALID', '$.viewTypes' + error.path.slice(1), error.message);
        throw error;
    }
    const names = new Set<string>();
    const fixedIds = new Set<string>();
    const sealedTypes: MinimalViewType[] = [];
    for (const [i, raw] of list(captured, '$.viewTypes').entries()) {
        const path = '$.viewTypes[' + i + ']';
        const type = obj(raw, path);
        if (!isViewTypeName(type.name) || names.has(type.name)) fail(path + '.name', 'Invalid or duplicate ViewType name');
        names.add(type.name);
        if (Object.hasOwn(type, 'staticText')) {
            exact(type, ['name', 'id', 'staticText'], path);
            if (typeof type.staticText !== 'string') fail(path + '.staticText', 'Expected static text');
            if (!isInstanceName(type.id) || fixedIds.has(type.id)) fail(path + '.id', 'Invalid or duplicate fixed View ID');
            fixedIds.add(type.id);
            sealedTypes.push(Object.freeze({ name: type.name, id: type.id, staticText: type.staticText }));
        } else {
            if (type.multiplicity !== 'single' && type.multiplicity !== 'multiple') fail(path + '.multiplicity', 'Invalid ViewType multiplicity');
            exact(type, ['name', 'multiplicity', 'contextual', 'hasClose', 'tools', ...(type.multiplicity === 'single' ? ['id'] : [])], path);
            if (typeof type.contextual !== 'boolean' || typeof type.hasClose !== 'boolean')
                fail(path, 'Expected fixed contextual and hasClose declarations');
            const toolNames = new Set<string>();
            const sealedTools: { readonly name: string; readonly description: string; readonly inputSchema: Plain }[] = [];
            for (const [j, rawTool] of list(type.tools, path + '.tools').entries()) {
                const toolPath = path + '.tools[' + j + ']';
                const tool = obj(rawTool, toolPath);
                exact(tool, ['name', 'description', 'inputSchema'], toolPath);
                const { name } = tool;
                if (!isToolName(name)) fail(toolPath + '.name', 'Tool name must match [A-Za-z0-9_]+.');
                if (toolNames.has(name)) fail(toolPath + '.name', 'Duplicate Tool name');
                toolNames.add(name);
                const description = str(tool.description, toolPath + '.description');
                const schema = obj(tool.inputSchema, toolPath + '.inputSchema');
                if (schema.type !== 'object')
                    fail(toolPath + '.inputSchema.type', 'Wire Tool inputSchema root must declare type "object"');
                if (!Object.hasOwn(schema, 'properties') || !schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties))
                    fail(toolPath + '.inputSchema.properties', 'Wire Tool inputSchema root must declare a properties object');
                if (!Object.hasOwn(schema, 'additionalProperties') || typeof schema.additionalProperties !== 'boolean')
                    fail(toolPath + '.inputSchema.additionalProperties', 'Wire Tool inputSchema root must declare boolean additionalProperties');
                const sealed = sealWireToolParameters(schema);
                if (!sealed) fail(toolPath + '.inputSchema', 'Expected supported Tool parameter schema');
                sealedTools.push(Object.freeze({ name, description, inputSchema: sealed.schema }));
            }
            if (type.multiplicity === 'single') {
                if (!isInstanceName(type.id) || fixedIds.has(type.id)) fail(path + '.id', 'Invalid or duplicate fixed View ID');
                fixedIds.add(type.id);
                sealedTypes.push(Object.freeze({
                    name: type.name, multiplicity: 'single' as const, id: type.id,
                    contextual: type.contextual, hasClose: type.hasClose, tools: Object.freeze(sealedTools),
                }));
            } else {
                sealedTypes.push(Object.freeze({
                    name: type.name, multiplicity: 'multiple' as const,
                    contextual: type.contextual, hasClose: type.hasClose, tools: Object.freeze(sealedTools),
                }));
            }
        }
    }
    return Object.freeze(sealedTypes);
}

/** Semantics over JSON already owned by this local capture or the Receiver. */
export function validateCapturedSnapshot(
    copied: JsonValue, types?: readonly MinimalViewType[],
    previousTools?: (appId: string, instanceId: string) => Readonly<Record<string, ToolDescriptor>> | undefined,
): CapturedDraft {
    try {
        const root = obj(copied, '$');
        exact(root, ['schemaVersion', 'appId', 'instanceId', 'sourceEpoch', 'views', 'refs', 'tools'], '$', ['viewContexts']);
        const contexts = Object.hasOwn(root, 'viewContexts') ? obj(root.viewContexts!, '$.viewContexts') : undefined;
        if (root.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) fail('$.schemaVersion', 'Unsupported Snapshot schema version');
        const appId = str(root.appId, '$.appId');
        if (!isInstanceName(appId)) fail('$.appId', 'Invalid App ID');
        const instanceId = str(root.instanceId, '$.instanceId');
        const previous = previousTools?.(appId, instanceId);
        int(root.sourceEpoch, '$.sourceEpoch', 1);

        const views = list(root.views, '$.views');
        const mounted = new Map<string, { instanceId: string; type: string; static: boolean }>();
        const countsByType = new Map<string, number>();
        const declaredTypes = types && new Map(types.map(type => [type.name, type]));
        type DeclaredTool = Extract<MinimalViewType, { tools: unknown }>['tools'][number];
        const declaredTools = new Map<string, ReadonlyMap<string, DeclaredTool>>();
        const fixedIds = new Set(types?.flatMap(type => 'id' in type ? [type.id] : []));
        const ids = new Set<string>();
        for (const [index, value] of views.entries()) {
            const path = '$.views[' + index + ']';
            const view = obj(value, path);
            exact(view, ['id', 'viewInstanceId', 'type', 'name', 'body', 'toolIds', 'canClose'], path, ['static']);
            const id = str(view.id, path + '.id');
            if (!isInstanceName(id)) fail(path + '.id', 'Invalid View ID');
            const instanceId = str(view.viewInstanceId, path + '.viewInstanceId');
            const mount = openingNumber(instanceId, path + '.viewInstanceId');
            const type = str(view.type, path + '.type');
            if (!isViewTypeName(type)) fail(path + '.type', 'Invalid ViewType name');
            const declaration = declaredTypes?.get(type);
            if (declaredTypes && !declaration) fail(path + '.type', 'ViewType is not declared');
            if (declaration && 'id' in declaration) {
                if (id !== declaration.id || countsByType.has(type)) fail(path + '.id', 'Single ViewType must use its fixed ID once');
            } else if (declaration) {
                const suffix = '_' + mount;
                if (fixedIds.has(id) || !id.endsWith(suffix) || !isInstanceName(id.slice(0, -suffix.length)))
                    fail(path + '.id', 'Multiple View ID must use its mount sequence and an unreserved prefix');
            }
            if (mounted.has(id) || ids.has(instanceId)) fail(path + '.id', 'Duplicate View instance or viewId');
            str(view.name, path + '.name');
            const isStatic = declaration !== undefined && 'staticText' in declaration;
            if (typeof view.body !== 'string') fail(path + '.body', 'Expected string body');
            if (typeof view.canClose !== 'boolean') fail(path + '.canClose', 'Expected boolean close capability');
            const toolIds = list(view.toolIds, path + '.toolIds');
            if (isStatic) {
                if (view.static !== true || view.name !== id || view.body !== declaration.staticText || toolIds.length || view.canClose)
                    fail(path, 'Static View must derive solely from its sealed declaration');
            } else if (Object.hasOwn(view, 'static')) fail(path + '.static', 'Only a sealed static View may be static');
            const hasContext = !!contexts && Object.hasOwn(contexts, id);
            if (declaration && hasContext !== ('contextual' in declaration && declaration.contextual))
                fail(path + '.context', 'Context presence must match the sealed ViewType');
            if (hasContext) obj(contexts![id]!, path + '.context');
            if (view.canClose && declaration && (!('hasClose' in declaration) || !declaration.hasClose))
                fail(path + '.canClose', 'Close requires a fixed ViewType close action');
            mounted.set(id, { instanceId, type, static: isStatic });
            countsByType.set(type, (countsByType.get(type) ?? 0) + 1);
            ids.add(instanceId);
        }

        if (contexts && Object.keys(contexts).some(id => !mounted.has(id) || mounted.get(id)!.static))
            fail('$.viewContexts', 'Context requires an ordinary current View');
        const refs = obj(root.refs, '$.refs');
        const refEntries = Object.entries(refs);
        let previousRef: { schema: Plain; validate: Extract<ReturnType<typeof compileValueSchema>, { ok: true }>['validate'] } | undefined;
        for (const [key, value] of refEntries) {
            const path = '$.refs[' + JSON.stringify(key) + ']';
            const ref = obj(value, path);
            exact(ref, ['id', 'ownerViewId', 'ownerViewInstanceId', 'scope', 'value', 'valueSchema'], path, ['refType', 'itemType']);
            const id = ref.id;
            if (!isRefId(id)) fail(path + '.id', 'Ref ID must match [A-Za-z_][A-Za-z0-9_]*.');
            const owner = str(ref.ownerViewId, path + '.ownerViewId');
            const instanceId = str(ref.ownerViewInstanceId, path + '.ownerViewInstanceId');
            if (Object.hasOwn(ref, 'refType')) str(ref.refType, path + '.refType');
            if (Object.hasOwn(ref, 'itemType')) str(ref.itemType, path + '.itemType');
            if (ref.scope !== 'private' && ref.scope !== 'protected' && ref.scope !== 'public')
                fail(path + '.scope', 'Unknown Ref scope');
            if (key !== refKey(owner, instanceId, id)) fail(path, 'Ref key does not match its owning View mount');
            if (mounted.get(owner)?.instanceId !== instanceId || mounted.get(owner)?.static) fail(path, 'Ref requires an ordinary current View instance');
            // The validated IDs and the two separators are ASCII.
            const rootAddressBytes = appId.length + owner.length + id.length + 2;
            if (rootAddressBytes > MAX_REF_ADDRESS_BYTES) {
                const entry = refEntries.findIndex(([refEntryKey]) => refEntryKey === key) + 1;
                fail(path + '.id', 'Ref entry ' + entry + ' in $.refs needs shorter App, View, or Ref IDs to fit a complete address within ' +
                    MAX_REF_ADDRESS_BYTES + ' UTF-8 bytes.');
            }
            if (Object.hasOwn(ref, 'itemType') && !Array.isArray(ref.value))
                fail(path + '.itemType', 'An itemType requires an array value');
            const schema = obj(ref.valueSchema, path + '.valueSchema');
            if (!previousRef || !sameJson(previousRef.schema, schema)) {
                const compiled = compileValueSchema(schema);
                if (!compiled.ok) {
                    const issuePath = path + '.valueSchema' + compiled.issue.path.slice(1);
                    throw new SnapshotDataError('SNAPSHOT_INVALID', issuePath, compiled.issue.message);
                }
                previousRef = { schema, validate: compiled.validate };
            }
            const mismatch = previousRef.validate(ref.value);
            if (mismatch) {
                throw new SnapshotDataError('SNAPSHOT_INVALID', path + '.value' + mismatch.path.slice(1), mismatch.message);
            }
        }

        const tools = obj(root.tools, '$.tools');
        const activeTools = new Set<string>();
        for (const [index, value] of views.entries()) {
            const view = obj(value, '$.views[' + index + ']');
            const path = '$.views[' + index + '].toolIds';
            const names = new Set<string>();
            for (const [offset, entry] of list(view.toolIds, path).entries()) {
                const bindingPath = path + '[' + offset + ']';
                const id = str(entry, bindingPath);
                if (!Object.hasOwn(tools, id) || obj(tools[id]!, bindingPath).viewType !== view.type)
                    fail(bindingPath, 'Binding requires a Tool from the same ViewType');
                if (names.has(id)) fail(bindingPath, 'Duplicate Tool binding');
                names.add(id);
                activeTools.add(id);
            }
        }
        const multiplicities = new Map<string, JsonValue>();
        for (const [key, value] of Object.entries(tools)) {
            const path = '$.tools[' + JSON.stringify(key) + ']';
            const tool = obj(value, path);
            exact(tool, ['id', 'name', 'viewType', 'multiplicity', 'description', 'inputSchema'], path);
            const id = str(tool.id, path + '.id');
            const { name } = tool;
            if (!isToolName(name)) fail(path + '.name', 'Tool name must match [A-Za-z0-9_]+.');
            const viewType = str(tool.viewType, path + '.viewType');
            if (!isViewTypeName(viewType)) fail(path + '.viewType', 'Invalid ViewType name');
            const multiplicity = tool.multiplicity;
            if (declaredTypes && !declaredTypes.has(viewType)) fail(path + '.viewType', 'ViewType is not declared');
            const declaration = declaredTypes?.get(viewType);
            if (declaration && (!('tools' in declaration) || declaration.multiplicity !== multiplicity))
                fail(path + '.multiplicity', 'Tool multiplicity differs from sealed ViewType');
            if ((multiplicity !== 'single' && multiplicity !== 'multiple') ||
                (multiplicity === 'single' && countsByType.get(viewType) !== 1) ||
                (multiplicities.has(viewType) && multiplicities.get(viewType) !== multiplicity))
                fail(path + '.multiplicity', 'Inconsistent ViewType multiplicity');
            multiplicities.set(viewType, multiplicity);
            if (id !== key || id !== JSON.stringify([appId, viewType, name])) {
                fail(path + '.id', 'Tool ID must be the canonical App + ViewType + name');
            }
            str(tool.description, path + '.description');
            const schema = obj(tool.inputSchema, path + '.inputSchema');
            if (schema.type !== 'object') fail(path + '.inputSchema.type', 'Tool inputs must have an object JSON schema');
            if (declaration && 'tools' in declaration) {
                let byName = declaredTools.get(viewType);
                if (!byName) {
                    byName = new Map(declaration.tools.map(tool => [tool.name, tool]));
                    declaredTools.set(viewType, byName);
                }
                const definition = byName.get(name);
                if (!definition || definition.description !== tool.description)
                    fail(path, 'Tool differs from sealed business declaration');
                if (definition.inputSchema !== schema && canonicalJson(definition.inputSchema) !== canonicalJson(schema))
                    fail(path + '.inputSchema', 'Tool differs from sealed business declaration');
                if (!getCapturedToolParameters(schema) &&
                    !compileCapturedToolParameters(schema, canonicalJson(schema), definition.inputSchema))
                    fail(path + '.inputSchema', 'Expected a supported normalized Tool parameter schema');
            } else if (!getCapturedToolParameters(schema) &&
                !compileCapturedToolParameters(schema, canonicalJson(schema), previous?.[id]?.inputSchema)) {
                fail(path + '.inputSchema', 'Expected a supported normalized Tool parameter schema');
            }
            if (!activeTools.has(id)) fail(path, 'Tool requires at least one enabled View binding');
        }
        return Object.freeze({ ok: true, draft: copied as unknown as PreparedAppSnapshotDraft });
    } catch (error) {
        return rejected(error, captureSnapshotDraftEnvelope(copied));
    }
}

/** Independently capture received data and derive identity from the validated draft. */
export function prepareSnapshotContent(
    input: unknown,
    limits: JsonCopyLimits = SNAPSHOT_RECEIVE_LIMITS,
    previousTools?: (appId: string, instanceId: string) => Readonly<Record<string, ToolDescriptor>> | undefined,
    types?: readonly MinimalViewType[],
    retainedBudget = Number.MAX_SAFE_INTEGER,
): SnapshotValidation<PreparedContent> {
    const envelope = captureSnapshotDraftEnvelope(input);
    let copied: JsonValue, bytesOwned: number;
    try {
        const copy = createJsonCopier(limits);
        copied = copy(input);
        bytesOwned = copy.bytes();
    } catch (error) {
        return rejected(error, envelope, input);
    }
    const captured = validateCapturedSnapshot(copied, types, previousTools);
    if (!captured.ok) return captured;
    const { draft } = captured;
    try {
        const { schemaVersion, views, refs, tools } = draft;
        const content = { schemaVersion, views, refs, tools };
        const canonicalBudget = Math.max(0, Math.floor((retainedBudget - bytesOwned) / 2));
        const wireLimits = { ...SNAPSHOT_RECEIVE_LIMITS,
            maxCanonicalBytes: Math.min(canonicalBudget, SNAPSHOT_RECEIVE_LIMITS.maxApproxBytes) };
        const publicBytes = measureWireJson(content, wireLimits);
        // Reserve the canonical string before materializing it. UTF-8 length is an
        // upper bound on the number of code units, charged at two bytes per unit.
        const canonicalBytes = publicBytes * 2;
        const canonicalContent = canonicalJson(content as unknown as JsonValue);
        return Object.freeze({ ok: true, value: Object.freeze({ draft, canonicalContent, canonicalBytes, bytes: bytesOwned }) });
    } catch (error) {
        return rejectPreparedContent(error, draft);
    }
}

function rejectPreparedContent(error: unknown, draft: PreparedAppSnapshotDraft): SnapshotValidationFailure {
    return rejected(error, captureSnapshotDraftEnvelope(draft), draft);
}
