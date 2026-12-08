import { canonicalJson, checkWireJson, copyWireJson, isSnapshotDataError } from '@aotui/core';
import type { AppObservation, Issue, JsonObject, JsonValue, RefDescriptor, ToolDescriptor } from '@aotui/core';

export interface PresentedRef {
    readonly source: Pick<AppObservation, 'appId' | 'instanceId'>;
    readonly ref: RefDescriptor;
}

// Bound the generated schema, including its Ref alternatives.
const modelSchemaLimits = { maxDepth: 48, maxNodes: 100_000, maxCanonicalBytes: 64 * 1024 };
const addressSchema = { type: 'string' } as const;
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
function schemaAt(value: JsonValue, path: string): JsonObject {
    if (!object(value)) unsupported(path, 'Expected a schema object.');
    return value;
}
function acceptsAnyAddress(schema: JsonObject) {
    return Object.keys(schema).every(key => key === 'description' || key === 'default' ||
        key === 'type' && schema.type === 'string');
}
function reduceUnion(branches: readonly JsonObject[]): JsonObject[] {
    const unique = [...new Map(branches.map(branch => [canonicalJson(branch), branch])).values()];
    const wildcard = unique.find(branch => branch.type === undefined && acceptsAnyAddress(branch));
    if (wildcard) return [wildcard];
    if (!unique.some(acceptsAnyAddress)) return unique;
    // A broad string already covers bounded strings. Keep literal suggestions.
    return unique.filter(branch => branch.type !== 'string' || acceptsAnyAddress(branch) ||
        Object.hasOwn(branch, 'enum') || Object.hasOwn(branch, 'const') || Object.hasOwn(branch, 'anyOf'));
}
function withAddress(schema: JsonObject): JsonObject {
    const { description, default: example, ...body } = schema;
    const union = Array.isArray(body.anyOf) && Object.keys(body).length === 1;
    const branches = union ? reduceUnion(body.anyOf as readonly JsonObject[]) : [body];
    if (!union && acceptsAnyAddress(body)) return schema;
    if (!branches.some(acceptsAnyAddress)) branches.push(addressSchema);
    return { ...(branches.length === 1 ? branches[0]! : { anyOf: branches }),
        ...(description === undefined ? {} : { description }), ...(example === undefined ? {} : { default: example }) };
}

// A container constant restricts final values. Its generation schema keeps the
// literal structure and admits addresses at positions inside it.
function literalShape(value: JsonValue): JsonObject {
    if (Array.isArray(value)) {
        return { type: 'array', items: false, minItems: value.length, maxItems: value.length,
            ...(value.length ? { prefixItems: value.map(item => withAddress(literalShape(item))) } : {}) };
    }
    if (object(value)) {
        const properties = Object.fromEntries(Object.entries(value).map(([key, field]) => [key, withAddress(literalShape(field))]));
        return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
    }
    return scalarConstant({}, value);
}

function scalarConstant(field: JsonObject, value: JsonValue): JsonObject {
    const { const: _constant, enum: _choices, ...rules } = field;
    const type = value === null ? 'null' : typeof value;
    return { ...rules, type: rules.type ?? type, ...(value === null && (rules.type === undefined || rules.type === 'null')
        ? {} : { enum: [value] }) };
}

function generationShape(schema: JsonObject, path: string): JsonObject {
    const field = { ...schema };
    const property = (value: JsonValue, position: string) => withAddress(generationShape(schemaAt(value, position), position));
    if (object(schema.properties)) field.properties = Object.fromEntries(Object.entries(schema.properties).map(([name, value]) =>
        [name, property(value, pathOf(path + '.properties', name))]));
    if (object(schema.items)) field.items = property(schema.items, path + '.items');
    if (Array.isArray(schema.prefixItems)) field.prefixItems = schema.prefixItems.map((value, index) => property(value, path + '.prefixItems[' + index + ']'));
    if (Array.isArray(schema.anyOf)) field.anyOf = schema.anyOf.map((value, index) => {
        const branch = path + '.anyOf[' + index + ']';
        return generationShape(schemaAt(value, branch), branch);
    });

    const constant = schema.const;
    const enumeration = Array.isArray(schema.enum) ? schema.enum : undefined;
    if (constant !== undefined && enumeration && !enumeration.some(value => canonicalJson(value) === canonicalJson(constant))) {
        // There is no literal satisfying both rules. Keep the contradiction in the declaration.
        return field;
    }
    const choices = constant !== undefined ? [constant] : enumeration ?? [];
    if (!choices.some(value => object(value) || Array.isArray(value))) {
        return constant === undefined ? field : scalarConstant(field, constant);
    }
    delete field.const;
    delete field.enum;
    if (schema.type === 'array' || schema.type === 'object' && object(schema.properties)) return field;

    // An untyped mixed enum can describe disjoint object, array, and scalar
    // alternatives. Group its scalar literals and enumerate its container shapes.
    const containers = choices.filter(value => object(value) || Array.isArray(value)).map(literalShape);
    const scalars = choices.filter(value => !object(value) && !Array.isArray(value));
    const alternatives = [...containers, ...(scalars.length ? [{ enum: scalars }] : [])];
    return { ...(alternatives.length === 1 ? alternatives[0]! : { anyOf: alternatives }),
        ...(schema.description === undefined ? {} : { description: schema.description }),
        ...(schema.default === undefined ? {} : { default: schema.default }) };
}

/** Derive the model input from the sealed business declaration and multiplicity. */
export function projectNativeToolSchema(tool: Pick<ToolDescriptor, 'inputSchema' | 'multiplicity' | 'viewType'>): JsonObject {
    try {
        const input = tool.inputSchema;
        checkWireJson(input, modelSchemaLimits);
        if (!object(input) || input.type !== 'object' || !object(input.properties) || !Array.isArray(input.required))
            unsupported('$', 'Expected a sealed business parameter object.');
        const multiple = tool.multiplicity === 'multiple';
        return copyWireJson({
            type: 'object',
            properties: {
                ...(multiple ? { view_id: { type: 'string', description: 'Receiving ' + tool.viewType + ' page XML view_id.' } } : {}),
                args: generationShape(input, '$.properties.args'),
                refSlots: { type: 'array', items: { type: 'string' },
                    description: 'Paths relative to args whose values are bare Ref addresses (without any :Type link suffix), e.g. ["invitation.person"]. Use [] when passing no Refs.' },
            },
            required: multiple ? ['view_id', 'args', 'refSlots'] : ['args', 'refSlots'],
            additionalProperties: false,
        }, modelSchemaLimits) as JsonObject;
    } catch (error) {
        if (isSnapshotDataError(error)) unsupported(error.path, error.message);
        throw error;
    }
}
