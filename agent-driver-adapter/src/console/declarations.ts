/* Adapted from DeepSeek Harness ts-types.ts at 2e39e70496aa02986ca6a820c5d497e816b69d7e.
 * Copyright (c) 2026 DeepSeek. See LICENSE.deepseek-harness. */
import type { JsonValue } from '@aotui/core';
import type { PresentedRef } from '@aotui/runtime/adapters';

type JsonObject = Readonly<Record<string, JsonValue>>;
export interface ConsoleToolDeclaration {
    readonly name: string;
    readonly businessSchema: JsonObject;
    readonly description?: string;
    readonly multiplicity: 'single' | 'multiple';
    /** System tools take literal inputs such as inspect_ref.address. */
    readonly system?: true;
}

const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const key = (name: string): string => identifier.test(name) ? name : JSON.stringify(name);
const field = (path: string, name: string) => identifier.test(name) ? path + '.' + name : path + '[' + JSON.stringify(name) + ']';
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const schemaKeys = new Set(['type', 'description', 'default', 'enum', 'const', 'anyOf', 'properties', 'required',
    'additionalProperties', 'items', 'prefixItems', 'minItems', 'maxItems', 'minLength', 'maxLength', 'minimum', 'maximum']);

class UnsupportedSchema extends Error {
    constructor(readonly path: string) { super('Cannot represent this schema in the program.'); }
}

function scalar(value: unknown, path: string): string {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) return 'readonly [' + value.map((item, index) => scalar(item, path + '[' + index + ']')).join(', ') + ']';
    if (object(value)) return '{ ' + Object.keys(value).sort().map(name =>
        'readonly ' + key(name) + ': ' + scalar(value[name], field(path, name))).join('; ') + ' }';
    throw new UnsupportedSchema(path);
}

function schemaType(schema: unknown, path: string, untyped: string, position: 'root' | 'argument' | 'value' = 'value'): string {
    if (schema === undefined) return untyped;
    if (!object(schema)) throw new UnsupportedSchema(path);
    for (const name of Object.keys(schema)) if (!schemaKeys.has(name)) throw new UnsupportedSchema(field(path, name));
    const constraints: string[] = [];
    if (Object.hasOwn(schema, 'const')) constraints.push(scalar(schema.const, path + '.const'));
    if (Array.isArray(schema.enum)) constraints.push(schema.enum.map((value, index) => scalar(value, path + '.enum[' + index + ']')).join(' | '));
    if (Array.isArray(schema.anyOf)) {
        constraints.push(schema.anyOf.map((branch, index) => schemaType(branch, path + '.anyOf[' + index + ']', untyped, position)).join(' | '));
    }
    let base: string | undefined;
    switch (schema.type) {
        case undefined: break;
        case 'string': case 'boolean': case 'null': base = schema.type; break;
        case 'integer': case 'number': base = 'number'; break;
        case 'array': {
            if (schema.items === false) {
                const prefix = schema.prefixItems ?? [];
                if (!Array.isArray(prefix) || prefix.length !== schema.minItems) throw new UnsupportedSchema(path + '.prefixItems');
                base = 'readonly [' + prefix.map((item, index) => (position === 'argument' ? slotType(item, path + '.prefixItems[' + index + ']', false) : schemaType(item, path + '.prefixItems[' + index + ']', untyped))).join(', ') + ']';
            } else {
                if (Object.hasOwn(schema, 'prefixItems')) throw new UnsupportedSchema(path + '.prefixItems');
                base = 'ReadonlyArray<' + (position === 'argument' ? slotType(schema.items, path + '.items', false) : schemaType(schema.items, path + '.items', untyped)) + '>';
            }
            break;
        }
        case 'object': {
            if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean')
                throw new UnsupportedSchema(path + '.additionalProperties');
            const required = new Set(Array.isArray(schema.required) ? schema.required : []);
            const entries = Object.entries(object(schema.properties) ? schema.properties : {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
            const fields = entries.map(([name, prop]) =>
                'readonly ' + key(name) + (required.has(name) ? ': ' : '?: ') + (position === 'root' && name !== 'view_id' ? slotType(prop, field(path + '.properties', name), true) : schemaType(prop, field(path + '.properties', name), untyped)));
            const extra = 'Readonly<Record<string, ' + (schema.additionalProperties === false ? 'never' : position === 'root' ? 'BusinessArgument' : untyped) + '>>';
            base = fields.length ? '{ ' + fields.join('; ') + ' }' : extra;
            if (fields.length && schema.additionalProperties !== false) base += ' & ' + extra;
            break;
        }
        default: throw new UnsupportedSchema(path + '.type');
    }
    const types = [...(base === undefined ? [] : [base]), ...constraints];
    return types.length > 1 ? types.map(type => '(' + type + ')').join(' & ') : types[0] ?? untyped;
}

function slotType(schema: unknown, path: string, whole: boolean): string {
    if (object(schema) && typeof schema['x-aotui-ref-kind'] === 'string') return 'RefArgument';
    const literal = schemaType(schema, path, 'JsonValue', whole ? 'argument' : 'value');
    if (whole && literal === 'JsonValue') return 'BusinessArgument';
    if (object(schema) && object(schema.items) && typeof schema.items['x-aotui-ref-kind'] === 'string') return literal;
    return whole ? 'Argument<' + literal + '>' : literal + ' | RefArgument';
}

function inputType(tool: ConsoleToolDeclaration): string {
    const schema = tool.businessSchema;
    if (tool.system) return schemaType(schema, '$', 'JsonValue');
    if (tool.multiplicity === 'single') return schemaType(schema, '$', 'JsonValue', 'root');
    return schemaType({ ...schema, properties: { ...schema.properties as JsonObject, view_id: { type: 'string' } },
        required: [...(Array.isArray(schema.required) ? schema.required : []), 'view_id'] }, '$', 'JsonValue', 'root');
}

type Branch = { children: Map<string, Branch>; schema?: unknown; leaf?: true };
function refsType(refs: readonly PresentedRef[]): string {
    const root: Branch = { children: new Map() };
    for (const { source: { appId }, ref: { viewId, refId, valueSchema, scope } } of refs) {
        if (scope !== 'public') continue;
        let branch = root;
        for (const segment of [appId, viewId, refId]) {
            const child: Branch = branch.children.get(segment) ?? { children: new Map() };
            branch.children.set(segment, child);
            branch = child;
        }
        branch.leaf = true;
        branch.schema = valueSchema;
    }
    const draw = (branch: Branch): string => {
        if (branch.leaf) {
            try { return 'Imported<' + schemaType(branch.schema, '$', 'unknown') + '>'; }
            catch (error) { if (error instanceof UnsupportedSchema) return 'unknown'; throw error; }
        }
        if (!branch.children.size) return 'Readonly<Record<never, never>>';
        return '{ ' + [...branch.children.keys()].sort().map(name => 'readonly ' + key(name) + '?: ' + draw(branch.children.get(name)!)).join('; ') + ' }';
    };
    return draw(root);
}

export const RUN_CODE = 'run_code';
const types = [
    'type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };',
    'declare const refArgument: unique symbol;',
    'type RefArgument = { readonly [refArgument]: true };',
    'type Argument<T> = RefArgument | (T extends readonly unknown[] ? { readonly [I in keyof T]: T[I] | RefArgument } : T);',
    'type BusinessArgument = Argument<JsonValue>;',
    'declare function ref(address: string): RefArgument;',
    'type Imported<T> = T extends readonly (infer E)[] ? T | { readonly [i: number]: Imported<E> | undefined } : T extends object ? { readonly [K in keyof T]?: Imported<T[K]> } : T;',
    'declare function inspect(...values: unknown[]): void;',
    'declare class ToolCallError extends Error {',
    '  private constructor();',
    '  readonly name: "ToolCallError";',
    '  readonly toolName: keyof typeof tools;',
    '  readonly code: string;',
    '}',
];

export function consoleDeclarations(tools: readonly ConsoleToolDeclaration[], refs: readonly PresentedRef[]) {
    const names: string[] = [];
    const signatures: string[] = [];
    const issues: { tool: string; path: string }[] = [];
    for (const tool of [...tools].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
        const { name, businessSchema } = tool;
        if (name === RUN_CODE) continue;
        try {
            const args = inputType(tool);
            const labels = Object.entries(businessSchema.properties ?? {}).flatMap(([param, value]) => {
                if (!object(value)) return [];
                const item = object(value.items) ? value.items['x-aotui-ref-kind'] : undefined;
                const nominal = value['x-aotui-ref-kind'] ?? item;
                return typeof nominal === 'string' ? [JSON.stringify(param) + (item ? ' elements' : '') +
                    ' require ref(address) from a published ' + JSON.stringify(nominal) + '.'] : [];
            });
            if (tool.description) labels.unshift(tool.description);
            if (labels.length) signatures.push('  /** ' + labels.join(' ').replaceAll('*/', '* /').replaceAll('\n', ' ') + ' */');
            signatures.push('  ' + key(name) + '(args: ' + args + '): Promise<unknown>;');
            names.push(name);
        } catch (error) {
            if (!(error instanceof UnsupportedSchema)) throw error;
            issues.push({ tool: name, path: error.path });
        }
    }
    return { names, issues, declaration: [...types, 'declare const refs: ' + refsType(refs) + ';',
        'declare const tools: {', ...signatures, '};'].join('\n') };
}
