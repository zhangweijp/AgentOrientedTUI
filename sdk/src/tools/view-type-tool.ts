import { compileToolParameters, isInstanceName, isViewTypeName, type JsonObject, type JsonValue, type ToolResult, type ViewMultiplicity } from '@aotui/core';
import { VIEW_TYPE_TOOL_PROTOCOL, type AppFrameBinding, type AppFrameView, type AppViewTypeDefinition } from '@aotui/core/producer';
import { exportSchema, schemaDeclarationError } from './schema-export.js';
import type { AuthorSchema, JsonSchemaObject, SchemaInput, StandardJSONSchemaV1 } from './schema-types.js';

export type { JsonSchemaObject } from './schema-types.js';

const emptyInputSchema = { type: 'object', properties: {} } as const;
type ToolSchema = StandardJSONSchemaV1 | {
    readonly type: 'object';
    readonly properties: Readonly<Record<string, unknown>> & { readonly view_id?: never };
};
type InputSchema<Schema> = [Extract<Schema, ToolSchema>] extends [never]
    ? typeof emptyInputSchema : Extract<Schema, ToolSchema>;
// An omitted schema leaves an unknown entry without widening the other tools.
type ToolSchemas = Readonly<Record<string, unknown>>;
type ToolCall<Input, Context> = { readonly input: Input } &
    ([Context] extends [undefined] ? {} : { readonly context: Context });
type Enabled<Context> = [Context] extends [undefined] ? () => boolean : (context: Context) => boolean;
type ToolReturn = ToolResult | Promise<ToolResult>;

type AuthorTools<Context, Schemas extends ToolSchemas> = {
    readonly [Key in keyof Schemas]: {
        readonly description: string;
        readonly inputSchema?: Schemas[Key] & ToolSchema;
        readonly execute: (call: ToolCall<DeepReadonly<SchemaInput<InputSchema<NoInfer<Schemas[Key]>>>>, Context>) => ToolReturn;
        readonly enabled?: Enabled<Context>;
    };
};

declare const schemaType: unique symbol;
declare const contextType: unique symbol;
type ToolDefinition<Schema extends ToolSchema> = {
    readonly description: string;
    readonly inputSchema: JsonSchemaObject;
    readonly [schemaType]: Schema;
};

/** Immutable shared metadata for a ViewType. */
export interface ViewType<Schemas extends ToolSchemas = Readonly<Record<string, ToolSchema>>, M extends ViewMultiplicity = ViewMultiplicity,
    Context = unknown, StaticText extends string | undefined = string | undefined> {
    readonly [contextType]: unknown extends Context ? (context: never) => unknown : (context: Context) => Context;
    readonly name: string;
    readonly multiplicity: M;
    readonly id?: string;
    readonly staticText: StaticText;
    readonly tools: { readonly [Key in keyof Schemas]: ToolDefinition<InputSchema<Schemas[Key]>> };
}

export type DeepReadonly<Value> = [JsonValue] extends [Value] ? Value : Value extends readonly unknown[]
    ? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> }
    : Value extends object ? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> } : Value;

export type ArgsOf<Definition> = Definition extends ToolDefinition<infer Schema>
    ? DeepReadonly<SchemaInput<Schema>> : never;

type ContextOf<D extends ViewType> = ReturnType<D[typeof contextType]>;
export type ViewContextProps<D extends ViewType> = unknown extends ContextOf<D> ? never :
    [ContextOf<D>] extends [undefined] ? { readonly context?: never } :
    undefined extends ContextOf<D> ? never : { readonly context: ContextOf<D> };

export interface RefParameter<Schema extends AuthorSchema> {
    readonly 'x-aotui-ref-kind': string;
    readonly 'x-aotui-ref-value': Schema;
    readonly '~unsafe': SchemaInput<Schema>;
}

/** Declare an explicit Ref parameter. The handler receives its resolved read-only business value. */
export function refParam<const Schema extends AuthorSchema>(refType: string, valueSchema: Schema): RefParameter<Schema> {
    const declaration = {
        'x-aotui-ref-kind': refType,
        'x-aotui-ref-value': valueSchema,
    };
    // Retain the structural type witness when composing with TypeBox 1.4.
    return Object.defineProperty(declaration, '~unsafe', { value: null, configurable: true, writable: true }) as RefParameter<Schema>;
}

type ViewTypeDeclaration<M extends ViewMultiplicity> = {
    readonly name: string;
    readonly multiplicity: M;
    readonly id?: [M] extends ['single'] ? string : never;
    readonly staticText?: never;
};

type StaticViewTypeDeclaration = {
    readonly name: string;
    readonly id?: string;
    readonly staticText: string;
    readonly multiplicity?: never;
    readonly tools?: never;
    readonly onClose?: never;
};
type CloseDeclaration<Context> = [Context] extends [undefined]
    ? { readonly enabled?: () => boolean; readonly execute: () => ToolReturn }
    : { readonly enabled?: (context: Context) => boolean; readonly execute: (call: { readonly context: Context }) => ToolReturn };
type ContextBusinessDeclaration<C, S extends ToolSchemas> =
    | ({ readonly tools: AuthorTools<C, S>; readonly onClose?: CloseDeclaration<C> }
        & (keyof S extends never ? { readonly onClose: CloseDeclaration<C> } : unknown))
    | { readonly tools?: AuthorTools<C, S>; readonly onClose: CloseDeclaration<C> };
interface DefineContextualViewType<C extends object> {
    <const M extends ViewMultiplicity, const S extends ToolSchemas = {}>(
        declaration: ViewTypeDeclaration<M> & ContextBusinessDeclaration<DeepReadonly<C>, S>,
    ): ViewType<S, M, DeepReadonly<C>, undefined>;
}
export function defineViewType<C extends object>(): DefineContextualViewType<C>;
export function defineViewType<const M extends ViewMultiplicity, const S extends ToolSchemas = {}>(
    declaration: ViewTypeDeclaration<M> & { readonly tools?: AuthorTools<undefined, S>; readonly onClose?: CloseDeclaration<undefined> },
): ViewType<S, M, undefined, undefined>;
export function defineViewType(declaration: StaticViewTypeDeclaration): ViewType<{}, 'single', undefined, string>;
export function defineViewType(declaration?: unknown): unknown {
    return arguments.length === 0
        ? (input: unknown) => captureType(input, true).descriptor
        : captureType(declaration, false).descriptor;
}

type CloseBinding = NonNullable<AppFrameView['onClose']>;
type CapturedViewType = Readonly<{
    descriptor: ViewType;
    definition: AppViewTypeDefinition;
    contextual: boolean;
    bindings: readonly AppFrameBinding[];
    onClose?: CloseBinding;
}>;

const viewTypeWitness = Symbol.for('@aotui/sdk/view-type');
const definedTypes = new WeakMap<object, CapturedViewType>();
const descriptorFields = ['name', 'multiplicity', 'id', 'staticText', 'tools'];
const typeFields = new Set([...descriptorFields, 'onClose']);
const metadataFields = new Set(descriptorFields);
const toolFields = new Set(['description', 'inputSchema']);
const bindingFields = new Set(['execute', 'enabled']);
const authorToolFields = new Set([...toolFields, ...bindingFields]);
const behaviorFields = new Set(['protocol', 'contextual', 'tools', 'onClose']);

function fail(code: string, reason: string, path?: string): never {
    throw Object.assign(new TypeError(code + ': ' + reason), { code, reason, path });
}

function dataProperties(value: unknown, label: string, code: string, allowed?: ReadonlySet<string>, ignoredSymbol?: symbol) {
    if (value === null || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(code, label + ' must be a plain object', label);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const result = new Map<string, unknown>();
    for (const key of Reflect.ownKeys(descriptors)) {
        if (key === ignoredSymbol) continue;
        if (typeof key !== 'string' || (allowed && !allowed.has(key))) fail(code, label + ' has an unsupported field', label);
        const field = descriptors[key]!;
        if (!field.enumerable || !('value' in field)) fail(code, label + '.' + key + ' must be an enumerable data property', label + '.' + key);
        result.set(key, field.value);
    }
    return result;
}

function captureCallbacks(fields: ReadonlyMap<string, unknown>, label: string) {
    const execute = fields.get('execute'), enabled = fields.get('enabled');
    if (typeof execute !== 'function' || (fields.has('enabled') && typeof enabled !== 'function'))
        fail('TOOL_DEFINITION_INVALID', label + ' requires execute and optional enabled functions', label);
    return { execute, ...(enabled === undefined ? {} : { enabled: enabled as NonNullable<AppFrameBinding['enabled']> }) };
}

function captureType(declaration: unknown, contextual: boolean, imported?: ReadonlyMap<string, unknown>): CapturedViewType {
    const code = 'TOOL_DEFINITION_INVALID';
    const fields = dataProperties(declaration, 'ViewType', code, imported ? metadataFields : typeFields, imported ? viewTypeWitness : undefined);
    const name = fields.get('name');
    if (!isViewTypeName(name)) fail(code, 'ViewType.name must use ASCII letters, digits or underscores and contain an ASCII letter', 'ViewType.name');
    const isStatic = fields.has('staticText');
    const staticText = fields.get('staticText');
    const multiplicity = isStatic && !imported ? 'single' : fields.get('multiplicity');
    if (multiplicity !== 'single' && multiplicity !== 'multiple')
        fail(code, 'ViewType.multiplicity must be single or multiple', name + '.multiplicity');
    if (isStatic && (typeof staticText !== 'string' || contextual || multiplicity !== 'single' ||
        (!imported && (fields.has('multiplicity') || fields.has('tools') || fields.has('onClose')))))
        fail(code, 'A static ViewType declares only name, optional id and staticText', name);
    const id = fields.get('id');
    if (fields.has('id') && (multiplicity !== 'single' || !isInstanceName(id)))
        fail(code, 'Only a single ViewType accepts a valid fixed id', name + '.id');

    const declared = fields.has('tools') ? dataProperties(fields.get('tools'), name + '.tools', code) : new Map<string, unknown>();
    const importedTools = imported && dataProperties(imported.get('tools'), name + '.tools', code);
    if ((importedTools && importedTools.size !== declared.size) || (isStatic && declared.size))
        fail(code, name + ' has mismatched tool bindings', name + '.tools');
    const tools: Record<string, { description: string; inputSchema: JsonSchemaObject }> = Object.create(null);
    const behavior: Record<string, Omit<AppFrameBinding, 'name'>> = Object.create(null);
    const bindings: AppFrameBinding[] = [];
    const definitions: { name: string; description: string; inputSchema: JsonSchemaObject }[] = [];
    for (const [key, input] of declared) {
        const label = name + '.' + key;
        const tool = dataProperties(input, label, code, imported ? toolFields : authorToolFields);
        const description = tool.get('description');
        if (!key.trim() || typeof description !== 'string' || !description.trim())
            fail(code, 'Tool name and description are required', label);
        const callbacks = importedTools ? dataProperties(importedTools.get(key), label, code, bindingFields) : tool;
        const { execute, ...optional } = captureCallbacks(callbacks, label);
        const authorExecute = execute as (call: { input: JsonObject; context?: JsonObject }) => ToolReturn;
        const run: AppFrameBinding['execute'] = imported
            ? execute as AppFrameBinding['execute']
            : (input, context) => context === undefined ? authorExecute({ input }) : authorExecute({ input, context });
        const binding = Object.freeze({ execute: run, ...optional });
        behavior[key] = binding;
        bindings.push(Object.freeze({ name: key, ...binding }));

        const schema = !imported && !tool.has('inputSchema') ? emptyInputSchema : tool.get('inputSchema');
        const compiled = compileToolParameters(imported ? schema : exportSchema(schema));
        if (!compiled.ok) throw schemaDeclarationError(compiled.issue);
        const inputSchema = compiled.contract.schema;
        tools[key] = Object.freeze({ description, inputSchema });
        definitions.push({ name: key, description, inputSchema });
    }
    const source = imported ?? fields;
    let onClose: CloseBinding | undefined;
    if (source.has('onClose')) {
        if (isStatic) fail(code, 'A static ViewType does not declare onClose', name + '.onClose');
        const label = name + '.onClose';
        const { execute, ...optional } = captureCallbacks(dataProperties(source.get('onClose'), label, code, bindingFields), label);
        const authorExecute = execute as (call?: { context: JsonObject }) => ToolReturn;
        const run: CloseBinding['execute'] = imported
            ? execute as CloseBinding['execute']
            : context => context === undefined ? authorExecute() : authorExecute({ context });
        onClose = Object.freeze({ execute: run, ...optional });
    }
    if (contextual && declared.size === 0 && !onClose)
        fail(code, 'A typed ViewType requires a Tool or onClose', name);
    const fixedId = typeof id === 'string' ? { id } : {};
    const definition: AppViewTypeDefinition = typeof staticText === 'string'
        ? { name, ...fixedId, staticText }
        : multiplicity === 'single'
            ? { name, multiplicity, ...fixedId, tools: definitions }
            : { name, multiplicity, tools: definitions };
    const descriptor = { name, multiplicity, ...fixedId, ...(typeof staticText === 'string' ? { staticText } : {}), tools: Object.freeze(tools) } as ViewType;
    const close = onClose === undefined ? {} : { onClose };
    // Same-version SDK copies can re-capture the frozen local behavior alongside public metadata.
    Object.defineProperty(descriptor, viewTypeWitness, { value: Object.freeze({
        protocol: VIEW_TYPE_TOOL_PROTOCOL, contextual, tools: Object.freeze(behavior), ...close,
    }) });
    const captured = { descriptor: Object.freeze(descriptor), definition, contextual, bindings: Object.freeze(bindings), ...close };
    definedTypes.set(descriptor, captured);
    return captured;
}

export function readViewType(input: unknown): CapturedViewType {
    const code = 'VIEW_TYPE_INVALID';
    if (!input || typeof input !== 'object') fail(code, 'Use defineViewType to declare each ViewType');
    const own = definedTypes.get(input);
    if (own) return own;
    const stamp = Object.getOwnPropertyDescriptor(input, viewTypeWitness);
    if (!stamp || stamp.enumerable || !('value' in stamp))
        fail(code, 'Use defineViewType to declare each ViewType');
    const imported = dataProperties(stamp.value, 'ViewType', code, behaviorFields);
    const contextual = imported.get('contextual');
    if (imported.get('protocol') !== VIEW_TYPE_TOOL_PROTOCOL || typeof contextual !== 'boolean')
        fail(code, 'Use a ViewType from the same SDK authoring protocol');
    const captured = captureType(input, contextual, imported);
    definedTypes.set(input, captured);
    return captured;
}

export function captureViewTypes(viewTypes: unknown): ReadonlyMap<string, CapturedViewType> {
    if (!Array.isArray(viewTypes) || Object.getPrototypeOf(viewTypes) !== Array.prototype)
        fail('VIEW_TYPE_INVALID', 'App requires a plain viewTypes array', 'viewTypes');
    const descriptors = Object.getOwnPropertyDescriptors(viewTypes);
    const length = Object.getOwnPropertyDescriptor(viewTypes, 'length')?.value;
    if (!Number.isSafeInteger(length) || length < 0 || Reflect.ownKeys(descriptors).length !== length + 1)
        fail('VIEW_TYPE_INVALID', 'Expected only dense viewTypes array elements', 'viewTypes');
    const types = new Map<string, CapturedViewType>();
    for (let i = 0; i < length; i++) {
        const field = descriptors[String(i)];
        const path = 'viewTypes[' + i + ']';
        if (!field || !field.enumerable || !('value' in field))
            fail('VIEW_TYPE_INVALID', 'Expected a ViewType data element', path);
        const type = readViewType(field.value);
        const { name } = type.descriptor;
        if (types.has(name)) fail('VIEW_TYPE_DUPLICATE', 'Duplicate ViewType ' + name, path);
        types.set(name, type);
    }
    return types;
}
