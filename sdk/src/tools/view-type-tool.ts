import { compileToolParameters, isInstanceName, isToolName, isViewTypeName, SnapshotDataError,
    type JsonObject, type JsonValue, type ToolResult, type ViewMultiplicity } from '@aotui/core';
import type { AppViewTypeDefinition } from '@aotui/core/producer';
import { buildViewFrame, enterFrameCapture, frameCaptureKey, type BuildFrame, type MultipleFrame,
    type SingleFrame, type ViewFrame } from '../app-factory/frames.js';
import { exportSchema, schemaDeclarationError } from './schema-export.js';
import type { JsonSchemaObject, SchemaInput, StandardJSONSchemaV1 } from './schema-types.js';

export type { JsonSchemaObject } from './schema-types.js';

const emptyInputSchema = { type: 'object', properties: {}, additionalProperties: false } as const;
type ToolSchema = StandardJSONSchemaV1 | {
    readonly type: 'object';
    readonly properties: Readonly<Record<string, unknown>>;
};
type InputSchema<Schema> = [Extract<Schema, ToolSchema>] extends [never]
    ? typeof emptyInputSchema : Extract<Schema, ToolSchema>;
type ToolSchemas = Readonly<Record<string, unknown>>;
type ToolCall<Input, Context> = { readonly input: Input } &
    ([Context] extends [undefined] ? {} : { readonly context: Context });
type Enabled<Context> = [Context] extends [undefined] ? (this: void) => boolean : (this: void, call: { readonly context: Context }) => boolean;
type ToolReturn = ToolResult | Promise<ToolResult>;
type ToolRootSchema<Schema> = Schema extends { readonly type: 'object' }
    ? Schema extends { readonly additionalProperties: boolean } ? Schema : Schema & { readonly additionalProperties: false }
    : Schema;
type ToolInput<S> = DeepReadonly<SchemaInput<ToolRootSchema<InputSchema<S>>>>;

type AuthorTools<Context, Schemas extends ToolSchemas> = {
    readonly [Key in keyof Schemas]: {
        readonly description: string;
        readonly inputSchema?: Schemas[Key] & ToolSchema;
        readonly execute: (this: void, call: ToolCall<ToolInput<NoInfer<Schemas[Key]>>, Context>) => ToolReturn;
        /**
         * Declares whether this Tool is projected for a View in the current Frame's frozen Context.
         * It controls current-frame visibility only, not live business authorization: publishing a
         * later Frame with `enabled: false` does not revoke an already-adopted Turn's calls to the
         * same View opening (`viewInstanceId`). Re-check live permissions, versions, and conflicts
         * inside `execute` (returning `{ success: false, ... }` when denied). Closing or reopening
         * the View creates a new `viewInstanceId`, which Core rejects before handler entry
         * (`status: 'rejected', admitted: true`).
         */
        readonly enabled?: Enabled<Context>;
    };
};

type ToolFields = { readonly description: string; readonly inputSchema: JsonSchemaObject };
type CloseBinding = {
    readonly execute: (this: void, call: never) => ToolReturn;
    readonly enabled?: (this: void, call: never) => boolean;
};
type SharedViewFields = {
    readonly name: string;
    readonly contextual: boolean;
    readonly tools: Readonly<Record<string, ToolFields & CloseBinding>>;
    readonly onClose?: CloseBinding;
};
type StaticViewType = { readonly name: string; readonly id: string; readonly staticText: string; frame(): ViewFrame };
type OrdinaryViewType = SharedViewFields & (
    | { readonly multiplicity: 'single'; readonly id: string; readonly frame: (input: never) => ViewFrame }
    | { readonly multiplicity: 'multiple'; readonly idPrefix: string; readonly frame: (input: never) => ViewFrame }
);

/** Immutable local declaration. Each App registers the actual definition used by its Frames. */
export type ViewType<Schemas extends ToolSchemas | undefined = undefined, Mode extends ViewMultiplicity = ViewMultiplicity,
    Context = undefined> = Schemas extends ToolSchemas ? TypedViewType<Schemas, Mode, Context> : StaticViewType | OrdinaryViewType;

type TypedViewType<Schemas extends ToolSchemas, M extends ViewMultiplicity, Context> = {
    readonly name: string;
    readonly contextual: [Context] extends [undefined] ? false : true;
    readonly tools: {
        readonly [Key in keyof Schemas]: ToolFields & {
            readonly execute: (this: void, call: ToolCall<ToolInput<Schemas[Key]>, Context>) => ToolReturn;
            /**
             * Declares whether this Tool is projected for a View in the current Frame's frozen Context.
             * Re-check live business rules inside `execute`; closing/reopening the View is enforced by Core.
             */
            readonly enabled?: Enabled<Context>;
        };
    };
    readonly onClose?: CloseDeclaration<Context>;
} & (M extends 'multiple' ? {
    readonly multiplicity: 'multiple';
    readonly idPrefix: string;
    readonly frame: BuildFrame<MultipleFrame<Context>>;
} : {
    readonly multiplicity: 'single';
    readonly id: string;
    readonly frame: BuildFrame<SingleFrame<Context>>;
});

export type ViewIdQuery = <D extends ViewType>(type: D, ...key:
    [D] extends [StaticViewType] ? [] :
    [D] extends [OrdinaryViewType] ? 'multiple' extends D['multiplicity'] ? [key: string] : [key?: string | undefined] : never
) => string | undefined;

export type DeepReadonly<Value> = [JsonValue] extends [Value] ? Value : Value extends readonly unknown[]
    ? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> }
    : Value extends object ? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> } : Value;

type JsonContextShape<Value> = Value extends JsonValue ? Value : Value extends Function ? never :
    Value extends object ? { [Key in keyof Value]: JsonContextShape<Required<Value>[Key]> } : never;
type JsonContext<C> = C extends readonly unknown[] ? never : JsonContextShape<C>;

export type ArgsOf<Definition> = Definition extends { readonly execute: (call: infer Call) => ToolReturn }
    ? Call extends { readonly input: infer Input } ? Input : never : never;

type ViewTypeDeclaration<M extends ViewMultiplicity> = {
    readonly name: string;
    readonly multiplicity: M;
    readonly id?: [M] extends ['single'] ? string : never;
    readonly idPrefix?: [M] extends ['multiple'] ? string : never;
    readonly staticText?: never;
};

type StaticViewTypeDeclaration = {
    readonly name: string;
    readonly id?: string;
    readonly staticText: string;
    readonly multiplicity?: never;
    readonly idPrefix?: never;
    readonly tools?: never;
    readonly onClose?: never;
};
type CloseDeclaration<Context> = {
    /**
     * Declares whether closing this View is projected in the current Frame's frozen Context.
     * It does not revoke an already-adopted Turn's close call on the same opening; re-check live
     * business rules inside `execute` before mutating state.
     */
    readonly enabled?: Enabled<Context>;
    readonly execute: [Context] extends [undefined] ? (this: void) => ToolReturn : (this: void, call: { readonly context: Context }) => ToolReturn;
};
type ContextBusinessDeclaration<C, S extends ToolSchemas> =
    | ({ readonly tools: AuthorTools<C, S>; readonly onClose?: CloseDeclaration<C> }
        & (keyof S extends never ? { readonly onClose: CloseDeclaration<C> } : unknown))
    | { readonly tools?: AuthorTools<C, S>; readonly onClose: CloseDeclaration<C> };
interface DefineContextualViewType<C extends object> {
    <const M extends ViewMultiplicity, const S extends ToolSchemas = {}>(
        declaration: ViewTypeDeclaration<M> & ContextBusinessDeclaration<DeepReadonly<C>, S>,
    ): ViewType<S, M, DeepReadonly<C>>;
}
export function defineViewType<const M extends ViewMultiplicity, const S extends ToolSchemas = {}>(
    declaration: ViewTypeDeclaration<M> & { readonly tools?: AuthorTools<undefined, S>; readonly onClose?: CloseDeclaration<undefined> },
): ViewType<S, M, undefined>;
export function defineViewType(declaration: StaticViewTypeDeclaration): StaticViewType;
export function defineViewType<C extends object>(...check: [C] extends [JsonContext<C>] ? [] : [jsonContext: never]): DefineContextualViewType<C>;
export function defineViewType(declaration?: unknown): unknown {
    return arguments.length === 0 ? (input: unknown) => define(input, true) : define(declaration, false);
}

function define(input: unknown, contextual: boolean): ViewType {
    const fields = captureType(dataProperties(input, 'ViewType', 'TOOL_DEFINITION_INVALID', authorFields), contextual);
    const viewType = Object.freeze({
        ...fields,
        frame(...args: readonly unknown[]): ViewFrame { return buildViewFrame(viewType, args); },
    });
    Object.defineProperty(viewType.frame, frameCaptureKey, { value: enterFrameCapture });
    return viewType;
}

type OrdinaryDefinition = Extract<AppViewTypeDefinition, { multiplicity: string }>;
type Binding = OrdinaryDefinition['tools'][number];
type Close = NonNullable<OrdinaryDefinition['onClose']>;
type ContextCall = { readonly context: JsonObject };
type Callback = ((this: void, call: { readonly input: JsonObject; readonly context?: JsonObject }) => ToolReturn);
type CloseCallback = (this: void, call?: ContextCall) => ToolReturn;
type EnableCallback = (this: void, call?: ContextCall) => boolean;
type StaticFields = Omit<StaticViewType, 'frame'>;
type OrdinaryFields = Omit<SharedViewFields, 'tools' | 'onClose'> & {
    readonly tools: Readonly<Record<string, ToolFields & {
        readonly execute: Callback;
        readonly enabled?: EnableCallback;
    }>>;
    readonly onClose?: { readonly execute: CloseCallback; readonly enabled?: EnableCallback };
} & ({ readonly multiplicity: 'single'; readonly id: string } | { readonly multiplicity: 'multiple'; readonly idPrefix: string });

const typeFields = ['name', 'multiplicity', 'id', 'idPrefix', 'staticText', 'tools', 'onClose'];
const registeredFields = new Set([...typeFields, 'contextual', 'frame']);
const authorFields = new Set(typeFields);
const bindingFields = new Set(['execute', 'enabled']);
const toolFields = new Set(['description', 'inputSchema', ...bindingFields]);

function fail(code: string, reason: string, path: string): never {
    throw new SnapshotDataError(code, path, reason);
}

function dataProperties(value: unknown, label: string, code: string, allowed?: ReadonlySet<string>) {
    if (value === null || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(code, label + ' must be a plain object', label);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const result = new Map<string, unknown>();
    for (const key of Reflect.ownKeys(descriptors)) {
        if (typeof key !== 'string' || (allowed && !allowed.has(key))) fail(code, label + ' has an unsupported field', label);
        const field = descriptors[key]!;
        if (!field.enumerable || !('value' in field)) fail(code, label + '.' + key + ' must be an enumerable data property', label + '.' + key);
        result.set(key, field.value);
    }
    return result;
}

function captureCallbacks(fields: ReadonlyMap<string, unknown>, label: string, code: string) {
    const execute = fields.get('execute'), enabled = fields.get('enabled');
    if (typeof execute !== 'function' || (fields.has('enabled') && typeof enabled !== 'function'))
        fail(code, label + ' requires execute and optional enabled functions', label);
    return { execute, ...(enabled === undefined ? {} : { enabled: enabled as EnableCallback }) };
}

function captureType(fields: ReadonlyMap<string, unknown>, contextual?: boolean): StaticFields | OrdinaryFields {
    const registering = contextual === undefined;
    const code = registering ? 'VIEW_TYPE_INVALID' : 'TOOL_DEFINITION_INVALID';
    const name = fields.get('name');
    if (!isViewTypeName(name))
        fail(code, 'ViewType.name must use ASCII letters, digits or underscores and contain an ASCII letter', 'ViewType.name');
    if (registering && typeof fields.get('frame') !== 'function') fail(code, 'ViewType requires a frame function', name + '.frame');
    if (fields.has('staticText')) {
        const staticText = fields.get('staticText');
        const id = fields.has('id') || registering ? fields.get('id') : name;
        if (typeof staticText !== 'string' || !isInstanceName(id) || contextual ||
            [...fields.keys()].some(field => !['name', 'id', 'staticText', 'frame'].includes(field)))
            fail(code, 'A static ViewType declares only name, fixed id and staticText', name);
        return { name, id, staticText };
    }

    const multiplicity = fields.get('multiplicity');
    if (multiplicity !== 'single' && multiplicity !== 'multiple')
        fail(code, 'ViewType.multiplicity must be single or multiple', name + '.multiplicity');
    const namingField = multiplicity === 'single' ? 'id' : 'idPrefix';
    const naming = fields.has(namingField) || registering ? fields.get(namingField) : name;
    if (!isInstanceName(naming) || fields.has(multiplicity === 'single' ? 'idPrefix' : 'id'))
        fail(code, 'Declare a valid ' + namingField + ' for this ViewType', name + '.' + namingField);
    const expectsContext = registering ? fields.get('contextual') : contextual;
    if (typeof expectsContext !== 'boolean') fail(code, 'Declare whether the ViewType expects Context', name + '.contextual');
    const declared = fields.has('tools') || registering
        ? dataProperties(fields.get('tools'), name + '.tools', code) : new Map<string, unknown>();
    const tools: Record<string, OrdinaryFields['tools'][string]> = Object.create(null);
    for (const [key, input] of declared) {
        const label = name + '.' + key;
        const tool = dataProperties(input, label, code, toolFields);
        const description = tool.get('description');
        if (!isToolName(key) || typeof description !== 'string' || !description.trim())
            fail(code, 'Expected an ASCII Tool name and a description', label);
        const { execute, ...optional } = captureCallbacks(tool, label, code);
        let inputSchema = tool.get('inputSchema') as JsonSchemaObject;
        if (!registering) {
            const compiled = compileToolParameters(exportSchema(tool.has('inputSchema') ? inputSchema : emptyInputSchema));
            if (!compiled.ok) throw schemaDeclarationError(compiled.issue);
            inputSchema = compiled.contract.schema;
        }
        tools[key] = Object.freeze({ description, inputSchema, execute: execute as Callback, ...optional });
    }
    let onClose: OrdinaryFields['onClose'];
    if (fields.has('onClose')) {
        const label = name + '.onClose';
        const { execute, ...optional } = captureCallbacks(dataProperties(fields.get('onClose'), label, code, bindingFields), label, code);
        onClose = Object.freeze({ execute: execute as CloseCallback, ...optional });
    }
    if (expectsContext && declared.size === 0 && !onClose)
        fail(code, 'A typed ViewType requires a Tool or onClose', name);
    const behavior = { name, contextual: expectsContext, tools: Object.freeze(tools), ...(onClose ? { onClose } : {}) };
    return multiplicity === 'single' ? { ...behavior, multiplicity, id: naming } : { ...behavior, multiplicity, idPrefix: naming };
}

function enabledBinding(enabled: EnableCallback | undefined): Pick<Close, 'enabled'> {
    if (enabled === undefined) return {};
    return { enabled: context => context === undefined ? enabled() : enabled({ context }) };
}

function producerDefinition(type: StaticFields | OrdinaryFields): AppViewTypeDefinition {
    if ('staticText' in type) return type;
    const tools = Object.entries(type.tools).map(([name, { description, inputSchema, execute, enabled }]): Binding => ({
        name, description, inputSchema,
        execute: (input, context) => context === undefined ? execute({ input }) : execute({ input, context }),
        ...enabledBinding(enabled),
    }));
    const behavior = { name: type.name, contextual: type.contextual, tools,
        ...(type.onClose ? { onClose: closeBinding(type.onClose) } : {}) };
    return type.multiplicity === 'single'
        ? { ...behavior, multiplicity: 'single', id: type.id }
        : { ...behavior, multiplicity: 'multiple', idPrefix: type.idPrefix };

    function closeBinding({ execute, enabled }: NonNullable<OrdinaryFields['onClose']>): Close {
        return { execute: context => context === undefined ? execute() : execute({ context }), ...enabledBinding(enabled) };
    }
}

export function captureViewTypes(viewTypes: unknown): readonly {
    reference: ViewType; definition: AppViewTypeDefinition; capture: typeof enterFrameCapture;
}[] {
    if (!Array.isArray(viewTypes) || Object.getPrototypeOf(viewTypes) !== Array.prototype)
        fail('VIEW_TYPE_INVALID', 'App requires a plain viewTypes array', 'viewTypes');
    const descriptors = Object.getOwnPropertyDescriptors(viewTypes);
    const length = Object.getOwnPropertyDescriptor(viewTypes, 'length')?.value;
    if (!Number.isSafeInteger(length) || length < 0 || Reflect.ownKeys(descriptors).length !== length + 1)
        fail('VIEW_TYPE_INVALID', 'Expected only dense viewTypes array elements', 'viewTypes');
    const names = new Set<string>();
    return Array.from({ length }, (_, index) => {
        const field = descriptors[String(index)];
        const path = 'viewTypes[' + index + ']';
        if (!field || !field.enumerable || !('value' in field))
            fail('VIEW_TYPE_INVALID', 'Expected a ViewType data element', path);
        const fields = dataProperties(field.value, 'ViewType', 'VIEW_TYPE_INVALID', registeredFields);
        const type = captureType(fields);
        if (names.has(type.name)) fail('VIEW_TYPE_DUPLICATE', 'Duplicate ViewType ' + type.name, path);
        names.add(type.name);
        const capture: unknown = Object.getOwnPropertyDescriptor(fields.get('frame'), frameCaptureKey)?.value;
        if (typeof capture !== 'function')
            fail('VIEW_TYPE_INVALID', 'Use the frame function from defineViewType in the current SDK', path + '.frame');
        return { reference: field.value as ViewType, definition: producerDefinition(type), capture: capture as typeof enterFrameCapture };
    });
}
