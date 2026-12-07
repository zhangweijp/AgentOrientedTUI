import { compileValueSchema, isSnapshotDataError, SnapshotDataError, utf8Size, type JsonValue, type ToolParameterCompileResult } from '@aotui/core';
import type { StandardJSONSchemaV1 } from './schema-types.js';

type SchemaExportErrorCode =
    | 'TOOL_SCHEMA_INVALID'
    | 'TOOL_SCHEMA_UNSUPPORTED'
    | 'TOOL_SCHEMA_CAPACITY';

export class SchemaExportError extends SnapshotDataError {
    override readonly code: SchemaExportErrorCode;
    declare readonly reason: string;

    constructor(code: SchemaExportErrorCode, path: string, detail: string, options?: ErrorOptions) {
        const boundedPath = path.length <= MAX_DIAGNOSTIC_PATH ? path : `…${path.slice(-(MAX_DIAGNOSTIC_PATH - 1))}`;
        super(code, boundedPath, `${code} at ${boundedPath}: ${detail}`, options);
        this.name = 'SchemaExportError';
        this.code = code;
        Object.defineProperty(this, 'reason', { value: detail });
    }
}

export function schemaDeclarationError({ code, path, message }: Extract<ToolParameterCompileResult, { ok: false }>['issue']): SchemaExportError {
    const codes = {
        PARAMETER_DECLARATION_INVALID: 'TOOL_SCHEMA_INVALID',
        PARAMETER_DECLARATION_UNSUPPORTED: 'TOOL_SCHEMA_UNSUPPORTED',
        PARAMETER_DECLARATION_CAPACITY: 'TOOL_SCHEMA_CAPACITY',
    } as const;
    return new SchemaExportError(codes[code], path, message);
}

const MAX_DEPTH = 24;
const MAX_NODES = 5_000;
// Charge JSON-encoded bytes independently for raw author input capture and normalized export.
const MAX_UTF8_BYTES = 64 * 1024;
const MAX_DIAGNOSTIC_PATH = 240;
const draft = 'https://json-schema.org/draft/2020-12/schema';

type Position = 'schema' | 'schema-map' | 'schema-array' | 'data';
type NullableTargetType = 'string' | 'number' | 'integer' | 'object' | 'array' | 'boolean';

const NULLABLE_TYPE_RULES: Readonly<Record<NullableTargetType, readonly string[]>> = {
    string: ['minLength', 'maxLength'],
    number: ['minimum', 'maximum'],
    integer: ['minimum', 'maximum'],
    object: ['properties', 'required', 'additionalProperties'],
    array: ['items', 'prefixItems', 'minItems', 'maxItems'],
    boolean: [],
};
const SHARED_NULLABLE_KEYS = new Set(['type', 'description', 'default', 'enum', 'const']);

interface Budget {
    nodes: number;
    bytes: number;
    readonly active: WeakSet<object>;
}

function fail(code: SchemaExportErrorCode, path: string, detail: string): never {
    throw new SchemaExportError(code, path, detail);
}

function defineOwnData(target: Record<string, unknown>, key: string, value: unknown): void {
    Object.defineProperty(target, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
    });
}

function matchesNullableType(value: unknown, targetType: NullableTargetType): boolean {
    if (value === null) return true;
    switch (targetType) {
        case 'string': return typeof value === 'string';
        case 'boolean': return typeof value === 'boolean';
        case 'number': return typeof value === 'number' && Number.isFinite(value);
        case 'integer': return typeof value === 'number' && Number.isInteger(value);
        case 'array': return Array.isArray(value);
        case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    }
}

function joinAuthorPath(basePath: string, relativePath: string): string {
    if (!relativePath.startsWith('$')) return basePath;
    const suffix = relativePath.slice(1);
    return suffix ? `${basePath}${suffix}` : basePath;
}

function normalizeNullableType(output: Record<string, unknown>, path: string): Record<string, unknown> {
    const rawType = output.type;
    if (!Array.isArray(rawType) || rawType.length !== 2) return output;
    const [first, second] = rawType;
    if (typeof first !== 'string' || typeof second !== 'string' || first === second) return output;
    if (first !== 'null' && second !== 'null') return output;
    const nullFirst = first === 'null';
    const candidate = nullFirst ? second : first;
    if (!Object.hasOwn(NULLABLE_TYPE_RULES, candidate)) return output;
    const targetType = candidate as NullableTargetType;

    const typeRules = NULLABLE_TYPE_RULES[targetType];
    const allowed = new Set<string>([...SHARED_NULLABLE_KEYS, ...typeRules]);
    for (const key of Object.keys(output)) {
        if (key === 'anyOf') continue;
        if (!allowed.has(key)) {
            fail('TOOL_SCHEMA_UNSUPPORTED', propertyPath(path, key), 'Declaration uses unsupported tool parameter vocabulary.');
        }
    }
    if (Object.hasOwn(output, 'anyOf')) return output;

    if (Object.hasOwn(output, 'enum')) {
        const members = output.enum;
        if (!Array.isArray(members) || members.length === 0) {
            fail('TOOL_SCHEMA_INVALID', propertyPath(path, 'enum'), 'Expected a non-empty enum array.');
        }
        if (members.some(member => !matchesNullableType(member, targetType))) {
            fail('TOOL_SCHEMA_INVALID', propertyPath(path, 'enum'), `Enum members must match ${targetType} or null.`);
        }
    }

    const nonNullBranch: Record<string, unknown> = {};
    defineOwnData(nonNullBranch, 'type', targetType);
    for (const ruleKey of typeRules) {
        if (Object.hasOwn(output, ruleKey)) {
            defineOwnData(nonNullBranch, ruleKey, output[ruleKey]);
        }
    }
    // Validate relocated branch rules before wrapping into synthetic `anyOf` so diagnostics point at author paths.
    if (targetType === 'object' || targetType === 'array' || typeRules.some(ruleKey => Object.hasOwn(output, ruleKey))) {
        const compiled = compileValueSchema(nonNullBranch);
        if (!compiled.ok) {
            throw schemaDeclarationError({
                ...compiled.issue,
                path: joinAuthorPath(path, compiled.issue.path),
            });
        }
    }
    const nullBranch: Record<string, unknown> = {};
    defineOwnData(nullBranch, 'type', 'null');
    const branches = nullFirst ? [nullBranch, nonNullBranch] : [nonNullBranch, nullBranch];

    const rewritten: Record<string, unknown> = {};
    for (const key of Object.keys(output)) {
        if (key === 'type' || !SHARED_NULLABLE_KEYS.has(key)) continue;
        defineOwnData(rewritten, key, output[key]);
    }
    defineOwnData(rewritten, 'anyOf', branches);
    return rewritten;
}

function encodedStringBytes(value: string, budget: Budget, path: string): number {
    // Every UTF-16 code unit contributes at least one byte to a JSON string.
    // Reject clearly oversized values before allocating escaped text or an
    // encoder buffer for an arbitrarily large declaration.
    if (value.length > MAX_UTF8_BYTES - budget.bytes) {
        fail('TOOL_SCHEMA_CAPACITY', path, `Schema export byte budget exceeded (${MAX_UTF8_BYTES})`);
    }
    // JSON.stringify is applied only to a primitive string. It cannot invoke
    // application properties, `toJSON`, or accessors, and is used only to
    // count the JSON-encoded size; the value is never parsed back.
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return Number.POSITIVE_INFINITY;
    return utf8Size(encoded);
}

function propertyPath(path: string, key: string): string {
    const segment = key.length > 56 ? `${key.slice(0, 36)}…(${key.length} chars)` : key;
    const candidate = /^[A-Za-z_$~][\w$~-]*$/.test(segment)
        ? `${path}.${segment}`
        : `${path}[${JSON.stringify(segment)}]`;
    return candidate.length <= MAX_DIAGNOSTIC_PATH
        ? candidate
        : `…${candidate.slice(-(MAX_DIAGNOSTIC_PATH - 1))}`;
}

function addBytes(budget: Budget, bytes: number, path: string): void {
    budget.bytes += bytes;
    if (budget.bytes > MAX_UTF8_BYTES) {
        fail('TOOL_SCHEMA_CAPACITY', path, `Schema export byte budget exceeded (${MAX_UTF8_BYTES})`);
    }
}

function addNode(budget: Budget, depth: number, path: string): void {
    if (depth > MAX_DEPTH) fail('TOOL_SCHEMA_CAPACITY', path, `Export exceeds depth ${MAX_DEPTH}`);
    budget.nodes++;
    if (budget.nodes > MAX_NODES) fail('TOOL_SCHEMA_CAPACITY', path, `Export exceeds ${MAX_NODES} values`);
}

function isPlainObject(value: object): boolean {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function childPosition(position: Position, key: string): Position {
    if (position !== 'schema') return 'data';
    if (key === 'properties') return 'schema-map';
    if (key === 'anyOf' || key === 'prefixItems') return 'schema-array';
    if (key === 'items') return 'schema';
    return 'data';
}

function standardInput(schema: object & Record<'~standard', unknown>, path: string): unknown {
    try {
        const standard = schema['~standard'] as StandardJSONSchemaV1['~standard'] | undefined;
        if (standard?.version !== 1 || typeof standard.jsonSchema?.input !== 'function') {
            fail('TOOL_SCHEMA_UNSUPPORTED', path, 'Expected Standard JSON Schema v1 with jsonSchema.input().');
        }
        return standard.jsonSchema.input({ target: 'draft-2020-12' });
    } catch (error) {
        if (isSnapshotDataError(error)) throw error;
        throw new SchemaExportError('TOOL_SCHEMA_UNSUPPORTED', path, 'Standard JSON Schema input() could not export draft-2020-12.', { cause: error });
    }
}

function copyValue(value: unknown, position: Position, path: string, depth: number, budget: Budget, schemaRoot = false): unknown {
    addNode(budget, depth, path);

    const standard = schemaRoot && value !== null && typeof value === 'object' && '~standard' in value;
    if (standard) {
        value = standardInput(value as object & Record<'~standard', unknown>, propertyPath(path, '~standard'));
    }
    if (value === null) {
        addBytes(budget, 4, path);
        return null;
    }
    if (typeof value === 'boolean') {
        addBytes(budget, value ? 4 : 5, path);
        return value;
    }
    if (typeof value === 'string') {
        addBytes(budget, encodedStringBytes(value, budget, path), path);
        return value;
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) fail('TOOL_SCHEMA_INVALID', path, 'Non-finite numbers are not JSON values');
        const jsonNumber = Object.is(value, -0) ? '0' : String(value);
        addBytes(budget, jsonNumber.length, path);
        return value;
    }
    if (typeof value !== 'object') {
        fail('TOOL_SCHEMA_INVALID', path, `Unsupported value type: ${typeof value}`);
    }

    if (budget.active.has(value)) fail('TOOL_SCHEMA_INVALID', path, 'Cyclic Schema or data is not supported');
    budget.active.add(value);
    try {
        if (Array.isArray(value)) return copyArray(value, position, path, depth, budget);
        if (!isPlainObject(value)) fail('TOOL_SCHEMA_INVALID', path, 'Only plain objects can be exported');
        return copyObject(value, position, path, depth, budget, schemaRoot, standard);
    } finally {
        budget.active.delete(value);
    }
}

function copyArray(input: unknown[], position: Position, path: string, depth: number, budget: Budget): readonly unknown[] {
    if (Object.getPrototypeOf(input) !== Array.prototype) {
        fail('TOOL_SCHEMA_INVALID', path, 'Array subclasses and custom prototypes are not supported');
    }
    const descriptors = Object.getOwnPropertyDescriptors(input);
    if (Reflect.ownKeys(descriptors).some(key => typeof key === 'symbol')) {
        fail('TOOL_SCHEMA_INVALID', path, 'Symbol properties are not supported');
    }
    const lengthDescriptor = Object.getOwnPropertyDescriptor(input, 'length');
    const length = lengthDescriptor && 'value' in lengthDescriptor ? lengthDescriptor.value : undefined;
    if (!Number.isSafeInteger(length) || length < 0) fail('TOOL_SCHEMA_INVALID', path, 'Malformed array length');
    for (const key of Object.keys(descriptors)) {
        if (key === 'length') continue;
        if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= length) {
            fail('TOOL_SCHEMA_INVALID', propertyPath(path, key), 'Arrays may contain only indexed entries');
        }
        const descriptor = descriptors[key]!;
        if (!descriptor.enumerable || !('value' in descriptor)) {
            fail('TOOL_SCHEMA_INVALID', propertyPath(path, key), 'Array entries must be enumerable data properties');
        }
    }
    if (Object.keys(descriptors).filter(key => key !== 'length').length !== length) {
        fail('TOOL_SCHEMA_INVALID', path, 'Sparse arrays are not supported');
    }

    addBytes(budget, 2 + Math.max(0, length - 1), path);
    const result: unknown[] = [];
    for (let index = 0; index < length; index++) {
        const descriptor = descriptors[String(index)]!;
        const nextPosition = position === 'schema-array' ? 'schema' : 'data';
        result.push(copyValue(descriptor.value, nextPosition, `${path}[${index}]`, depth + 1, budget));
    }
    return result;
}

function copyObject(input: object, position: Position, path: string, depth: number, budget: Budget, schemaRoot: boolean,
    standard: boolean): Record<string, unknown> {
    const descriptors = Object.getOwnPropertyDescriptors(input);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.some(key => typeof key === 'symbol')) fail('TOOL_SCHEMA_INVALID', path, 'Symbol properties are not supported');

    const exportedKeys: string[] = [];
    for (const rawKey of keys) {
        const key = rawKey as string;
        const descriptor = descriptors[key]!;
        const fieldPath = propertyPath(path, key);
        if (standard && key === '~standard') continue;
        if (!('value' in descriptor)) fail('TOOL_SCHEMA_INVALID', fieldPath, 'Accessors are not supported');
        if (!descriptor.enumerable) fail('TOOL_SCHEMA_INVALID', fieldPath, 'Use a plain JSON Schema or the Standard JSON Schema exporter.');
        exportedKeys.push(key);
    }

    addBytes(budget, 2 + Math.max(0, exportedKeys.length - 1), path);
    let output: Record<string, unknown> = {};
    for (const key of exportedKeys) {
        const descriptor = descriptors[key]!;
        const keyPath = propertyPath(path, key);
        addBytes(budget, encodedStringBytes(key, budget, keyPath) + 1, keyPath);
        const nextPosition = position === 'schema'
            ? childPosition(position, key)
            : position === 'schema-map' ? 'schema' : 'data';
        const value = copyValue(descriptor.value, nextPosition, keyPath, depth + 1, budget);
        if (schemaRoot && key === '$schema') {
            if (value !== draft && value !== draft + '#') {
                fail('TOOL_SCHEMA_UNSUPPORTED', keyPath, 'Use the JSON Schema draft 2020-12 dialect.');
            }
            continue;
        }
        if (position === 'schema') {
            if (key === 'title' || key === '$comment') {
                if (typeof value !== 'string') {
                    fail('TOOL_SCHEMA_INVALID', keyPath, `Expected "${key}" annotation to be a string.`);
                }
                continue;
            }
            if (key === 'examples') {
                if (!Array.isArray(value)) {
                    fail('TOOL_SCHEMA_INVALID', keyPath, 'Expected "examples" annotation to be an array.');
                }
                continue;
            }
        }
        defineOwnData(output, key, value);
    }

    if (position === 'schema' && Object.hasOwn(output, 'enum') && !Object.hasOwn(output, 'type')) {
        const values = output.enum;
        if (Array.isArray(values) && values.length > 0 && values.every(value => typeof value === 'string')) {
            defineOwnData(output, 'type', 'string');
        }
    }
    if (position === 'schema' && Array.isArray(output.type)) {
        output = normalizeNullableType(output, path);
    }

    return output;
}

function verifyAndFreezeOutput(value: unknown, path: string, depth: number, budget: Budget): JsonValue {
    addNode(budget, depth, path);
    if (value === null) {
        addBytes(budget, 4, path);
        return null;
    }
    if (typeof value === 'boolean') {
        addBytes(budget, value ? 4 : 5, path);
        return value;
    }
    if (typeof value === 'string') {
        addBytes(budget, encodedStringBytes(value, budget, path), path);
        return value;
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) fail('TOOL_SCHEMA_INVALID', path, 'Non-finite numbers are not JSON values');
        const jsonNumber = Object.is(value, -0) ? '0' : String(value);
        addBytes(budget, jsonNumber.length, path);
        return value;
    }
    if (Array.isArray(value)) {
        addBytes(budget, 2 + Math.max(0, value.length - 1), path);
        for (let index = 0; index < value.length; index++) {
            verifyAndFreezeOutput(value[index], `${path}[${index}]`, depth + 1, budget);
        }
        return Object.freeze(value) as unknown as JsonValue;
    }
    if (value !== null && typeof value === 'object') {
        const obj = value as Record<string, unknown>;
        const keys = Object.keys(obj);
        addBytes(budget, 2 + Math.max(0, keys.length - 1), path);
        for (const key of keys) {
            const keyPath = propertyPath(path, key);
            addBytes(budget, encodedStringBytes(key, budget, keyPath) + 1, keyPath);
            verifyAndFreezeOutput(obj[key], keyPath, depth + 1, budget);
        }
        return Object.freeze(obj) as unknown as JsonValue;
    }
    fail('TOOL_SCHEMA_INVALID', path, `Unsupported value type: ${typeof value}`);
}

/** Export a deeply frozen declaration for the Core Schema compiler. */
export function exportSchema(schema: unknown): Readonly<Record<string, JsonValue>> {
    const inputBudget: Budget = { nodes: 0, bytes: 0, active: new WeakSet() };
    const exported = copyValue(schema, 'schema', '$', 0, inputBudget, true);
    if (!exported || typeof exported !== 'object' || Array.isArray(exported)) {
        fail('TOOL_SCHEMA_INVALID', '$', 'Expected a JSON Schema object.');
    }
    const outputBudget: Budget = { nodes: 0, bytes: 0, active: new WeakSet() };
    return verifyAndFreezeOutput(exported, '$', 0, outputBudget) as Readonly<Record<string, JsonValue>>;
}
