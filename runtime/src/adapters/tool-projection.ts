import { canonicalJson, checkWireJson, copyWireJson, isSnapshotDataError, MAX_SAFE_JSON_NUMBER } from '@aotui/core';
import type { AppObservation, Issue, JsonObject, JsonValue, RefDescriptor, ToolDescriptor } from '@aotui/core';
import { encodeRefLiteral, REF_ADDRESS_PREFIX } from './native-invocation.js';

export interface PresentedRef {
    readonly source: Pick<AppObservation, 'appId' | 'instanceId'>;
    readonly ref: RefDescriptor;
}

const REF_KIND = 'x-aotui-ref-kind';
const hint = 'A compatible $ref.app_id.view_id.ref_id address is also accepted.';
const stringHint = 'A compatible $ref.app_id.view_id.ref_id address is also accepted; escape literal "$ref." prefixes with an extra "$".';
/** Model input hint. Core resolves addresses against the adopted Turn. */
export const NATIVE_RESTRICTED_REF_ADDRESS_SCHEMA = Object.freeze({
    type: 'string', description: 'A complete $ref.app_id.view_id.ref_id address.',
});
// Bound the actual model-facing JSON, including the generated Ref alternatives.
const modelSchemaLimits = { maxDepth: 48, maxNodes: 100_000, maxCanonicalBytes: 64 * 1024 };
const object = (value: JsonValue | undefined): value is JsonObject =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
const pathOf = (path: string, name: string) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)
    ? path + '.' + name : path + '[' + JSON.stringify(name) + ']';

export class ModelToolSchemaError extends Error implements Issue {
    readonly code = 'MODEL_TOOL_SCHEMA_UNSUPPORTED';
    constructor(readonly path: string, message: string) { super(message); }
}
function unsupported(path: string, message: string): never {
    throw new ModelToolSchemaError(path, message);
}
function annotation(key: string) { return key === 'description' || key === 'default'; }
function unconstrained(schema: JsonObject, type?: string) {
    return Object.keys(schema).every(key => annotation(key) || key === 'type' && schema.type === type)
        && (type === undefined ? schema.type === undefined : schema.type === type);
}
function pureUnion(schema: JsonObject): boolean {
    return Array.isArray(schema.anyOf) && Object.keys(schema).every(key => key === 'anyOf' || annotation(key));
}
function stringLiteral(value: JsonValue) { return typeof value === 'string' ? encodeRefLiteral(value) : value; }

/** Only exact duplicates and obvious containment in {} / string are reduced. */
function reduce(branches: readonly JsonObject[]): JsonObject[] {
    const unique = [...new Map(branches.map(branch => [canonicalJson(branch), branch])).values()];
    const universal = unique.find(branch => unconstrained(branch));
    if (universal) return [universal];
    const string = unique.find(branch => unconstrained(branch, 'string'));
    if (!string) return unique;
    return unique.filter(branch => branch === string || !(branch.type === 'string' ||
        typeof branch.const === 'string' || Array.isArray(branch.enum) && branch.enum.every(value => typeof value === 'string')));
}

function alternatives(branches: readonly JsonObject[], field: JsonObject, description?: string): JsonObject {
    return { ...(branches.length === 1 ? branches[0]! : { anyOf: branches }),
        ...(description === undefined ? {} : { description }),
        ...(Object.hasOwn(field, 'default') ? { default: field.default! } : {}) };
}

function addressOnly(field: JsonObject): JsonObject {
    const kind = field[REF_KIND] as string;
    const label = kind.length <= 128 ? kind + ' Ref' : 'type-matched Ref';
    const description = typeof field.description === 'string' ? field.description + ' ' : '';
    return { ...NATIVE_RESTRICTED_REF_ADDRESS_SCHEMA,
        description: description + 'Requires a published ' + label + '. Use "$ref.app_id.view_id.ref_id"; do not omit the "$ref." prefix.' };
}

function addressSlot(field: JsonObject): JsonObject {
    if (unconstrained(field)) return field;
    if (unconstrained(field, 'string')) {
        const description = (typeof field.description === 'string' ? field.description + ' ' : '') + stringHint;
        return { ...field, description };
    }
    const description = (typeof field.description === 'string' ? field.description + ' ' : '') + hint;
    const branches = pureUnion(field) ? field.anyOf as readonly JsonObject[] : [field];
    const literals = reduce(branches);
    if (!literals.some(branch => unconstrained(branch) || unconstrained(branch, 'string'))) {
        literals.push(NATIVE_RESTRICTED_REF_ADDRESS_SCHEMA);
    }
    return alternatives(literals, field, description);
}

/** Compile literal spellings at exactly the decoded positions. Nested business JSON is untouched. */
function wireLiterals(schema: JsonObject, directItems: boolean, path: string): JsonObject {
    const field = { ...schema };
    const literal = (value: JsonValue) => directItems && Array.isArray(value) ? value.map(stringLiteral) : stringLiteral(value);
    if (Object.hasOwn(schema, 'const')) field.const = literal(schema.const!);
    if (Object.hasOwn(schema, 'default')) field.default = literal(schema.default!);
    if (Array.isArray(schema.enum)) field.enum = schema.enum.map(literal);
    if (typeof schema.maxLength === 'number' && schema.maxLength >= REF_ADDRESS_PREFIX.length)
        field.maxLength = Math.min(schema.maxLength + 1, MAX_SAFE_JSON_NUMBER);

    const hasArrayChoice = Array.isArray(schema.const) || Array.isArray(schema.enum) && schema.enum.some(Array.isArray);
    if (Array.isArray(schema.anyOf)) {
        // Do not distribute arbitrary intersecting constraints across resolved-array alternatives.
        if (directItems && !pureUnion(schema) && (schema.type === 'array' || schema.type === undefined &&
            (hasArrayChoice || Object.hasOwn(schema, 'const') || Object.hasOwn(schema, 'enum'))))
            unsupported(path + '.anyOf', 'Intersecting array/choice alternatives exceed the standard generation profile.');
        field.anyOf = schema.anyOf.map((branch, index) => {
            if (!object(branch)) unsupported(path + '.anyOf[' + index + ']', 'Expected a schema object.');
            return wireLiterals(branch, directItems, path + '.anyOf[' + index + ']');
        });
    }
    if (!directItems) return field;

    const element = (item: JsonValue, itemPath: string): JsonObject => {
        if (!object(item)) unsupported(itemPath, 'Expected an element schema object.');
        return typeof item[REF_KIND] === 'string' ? addressOnly(item) : addressSlot(wireLiterals(item, false, itemPath));
    };
    if (object(schema.items)) field.items = element(schema.items, path + '.items');
    if (Array.isArray(schema.prefixItems)) field.prefixItems = schema.prefixItems.map((item, index) =>
        element(item, path + '.prefixItems[' + index + ']'));

    if (schema.type === 'array' && (Object.hasOwn(schema, 'const') || Object.hasOwn(schema, 'enum'))) {
        // The widened array branch contains the original wire-literal array branch:
        // same type, lengths and compiled element constraints, without resolved-array choices.
        // A fixed empty tuple has no directly decoded elements and needs no widening.
        if (schema.items !== false || Array.isArray(schema.prefixItems) && schema.prefixItems.length > 0) {
            delete field.const;
            delete field.enum;
        }
    } else if (schema.type === undefined && hasArrayChoice) {
        // Untyped choices can also contain ordinary objects/scalars. Retain those literals.
        if (Object.hasOwn(schema, 'const') && Object.hasOwn(schema, 'enum'))
            unsupported(path + '.enum', 'Intersecting untyped array choices exceed the standard generation profile.');
        const array = { type: 'array', items: {} };
        if (Array.isArray(schema.const)) return alternatives([array], field, typeof field.description === 'string' ? field.description : undefined);
        const rest = (field.enum as readonly JsonValue[]).filter(value => !Array.isArray(value));
        return alternatives([...(rest.length ? [{ ...field, enum: rest }] : []), array], field,
            typeof field.description === 'string' ? field.description : undefined);
    }
    return field;
}

/** Derive the model input from the sealed business declaration and multiplicity. */
export function projectNativeToolSchema(tool: Pick<ToolDescriptor, 'inputSchema' | 'multiplicity' | 'viewType'>): JsonObject {
    try {
        const input = tool.inputSchema;
        checkWireJson(input, modelSchemaLimits);
        if (!object(input) || input.type !== 'object' || !object(input.properties) || !Array.isArray(input.required))
            unsupported('$', 'Expected a sealed business parameter object.');
        const properties = Object.fromEntries(Object.entries(input.properties).map(([name, schema]) => {
            const path = pathOf('$.properties', name);
            if (!object(schema)) unsupported(path, 'Expected a business parameter schema.');
            if (typeof schema[REF_KIND] === 'string') return [name, addressOnly(schema)];
            const field = wireLiterals(schema, true, path);
            const addressArray = object(schema.items) && typeof schema.items[REF_KIND] === 'string';
            return [name, addressArray ? field : addressSlot(field)];
        }));
        const businessArgs = { ...input, properties };
        const multiple = tool.multiplicity === 'multiple';
        return copyWireJson({
            type: 'object',
            properties: {
                ...(multiple ? { view_id: { type: 'string', description: 'Receiving ' + tool.viewType + ' page XML view_id.' } } : {}),
                args: businessArgs,
            },
            required: multiple ? ['view_id', 'args'] : ['args'],
            additionalProperties: false,
        }, modelSchemaLimits) as JsonObject;
    } catch (error) {
        if (isSnapshotDataError(error)) unsupported(error.path, error.message);
        throw error;
    }
}
