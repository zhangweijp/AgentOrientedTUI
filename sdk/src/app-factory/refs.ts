import { compileValueSchema, isRefId, SnapshotDataError, type JsonValue, type RefScope } from '@aotui/core';
import type { AppFrameRef } from '@aotui/core/producer';
import { exportSchema, schemaDeclarationError, SchemaExportError } from '../tools/schema-export.js';
import type { AuthorSchema, JsonSchemaObject, SchemaInput } from '../tools/schema-types.js';
import type { DeepReadonly } from '../tools/view-type-tool.js';
import { dataFields, invalid } from './data-fields.js';

export interface RefOptions<Schema extends AuthorSchema = AuthorSchema> {
    readonly scope: RefScope;
    readonly refType?: string;
    readonly itemType?: string;
    readonly schema: Schema;
}

/** Schema and optional root type describe the whole array. */
export type ArrayRefOptions<Schema extends AuthorSchema = AuthorSchema> = RefOptions<Schema>;

export type RefSourceValue<Schema extends AuthorSchema> = NoInfer<DeepReadonly<SchemaInput<Schema>>>;

export interface PublishedRef extends RefOptions {
    readonly id: string;
    readonly value: unknown;
}

type PublishedArrayRef = PublishedRef & { readonly value: readonly unknown[] };

export function ref<const Schema extends AuthorSchema>(
    id: string, value: RefSourceValue<Schema>, options: RefOptions<Schema>,
): PublishedRef {
    const { schema, scope, refType, itemType } = options ?? {};
    const marker = refMarker(id, scope, refType, itemType);
    return { ...marker, value, schema: publicationSchema(id, schema) };
}

export function arrayRef<const Schema extends AuthorSchema>(
    id: string, values: readonly unknown[] & RefSourceValue<Schema>, options: ArrayRefOptions<Schema>,
): PublishedArrayRef {
    if (!Array.isArray(values)) {
        throw new SnapshotDataError('SNAPSHOT_INVALID', 'Ref ' + id, 'ArrayRef requires an array.');
    }
    return { ...ref<Schema>(id, values, options), value: values };
}

const reservedMarkerSyntax = /[\s\p{Cc}():\\<>]|&(?:#\d+|#[xX][\da-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/u;

function validateNominalType(type: unknown, path: string): asserts type is string | undefined {
    if (type !== undefined && (typeof type !== 'string' || !type || reservedMarkerSyntax.test(type)))
        invalid(path, 'Ref type must be non-empty and contain no whitespace, control character or reserved Markdown marker syntax.');
}

function refMarker(
    id: unknown, scope: unknown, refType: unknown, itemType: unknown,
): Pick<PublishedRef, 'id' | 'scope' | 'refType' | 'itemType'> {
    const path = typeof id === 'string' ? ('Ref ' + id).slice(0, 512) : '$.refs.id';
    if (!isRefId(id))
        invalid(path, 'Ref ID must match [A-Za-z_][A-Za-z0-9_]*.');
    validateNominalType(refType, path + '.refType');
    validateNominalType(itemType, path + '.itemType');
    if (scope !== 'private' && scope !== 'protected' && scope !== 'public')
        invalid(path + '.scope', 'Declare Ref scope as private, protected or public.');
    return { id, scope, ...(refType === undefined ? {} : { refType }), ...(itemType === undefined ? {} : { itemType }) };
}

const publicationFields = ['id', 'value', 'scope', 'refType', 'itemType', 'schema'];

function readPublication(publication: PublishedRef, path: string) {
    const { id, value, refType, itemType, scope, schema } = dataFields(publication, publicationFields, path);
    return { ...refMarker(id, scope, refType, itemType), value, schema };
}

/** Format a published Ref or an element selected from an array value. */
export function formatRef(label: string, publication: PublishedRef, index?: number): string {
    const { id, value, refType, scope, schema } = readPublication(publication, '$.ref');
    if (index !== undefined && (!Array.isArray(value) || !Number.isSafeInteger(index) || index < 0 ||
        index >= value.length || !Object.hasOwn(value, index))) {
        throw new SnapshotDataError('SNAPSHOT_INVALID', 'Ref ' + id, 'Ref item index must select an element of the array.');
    }
    const text = label.replace(/[\\[\]\\*_<>~`&!]/g, '\\$&').replace(/\r\n?|\n/g, '&#10;');
    if (index !== undefined) return `[${text}](${id}[${index}])`;
    const structuralType = publicationSchema(id, schema).type;
    return `[${text}](${scope} ${id}: ${refType ?? (typeof structuralType === 'string' ? structuralType : 'unknown')})`;
}

// Cache only the SDK's own deeply frozen exports. Author declarations may change.
const exportedSchemas = new WeakSet<object>();

function publicationSchema(id: string, schema: unknown): JsonSchemaObject {
    if (schema === undefined) invalid('Ref ' + id + '.schema', 'Declare a schema for every published Ref.');
    if (schema !== null && typeof schema === 'object' && exportedSchemas.has(schema)) return schema as JsonSchemaObject;
    try {
        const valueSchema = exportSchema(schema);
        const compiled = compileValueSchema(valueSchema);
        if (!compiled.ok) throw schemaDeclarationError(compiled.issue);
        exportedSchemas.add(valueSchema);
        return valueSchema;
    } catch (error) {
        if (error instanceof SchemaExportError)
            throw new SnapshotDataError(error.code, 'Ref ' + id + '.schema' + error.path.slice(1), error.reason);
        throw error;
    }
}

/** Read the author declaration; Core Producer owns the actual value capture and validation. */
export function readFrameRef(viewId: string, publication: PublishedRef, index: number): AppFrameRef {
    const { value, schema, ...marker } = readPublication(publication, 'View ' + viewId + '.refs[' + index + ']');
    const valueSchema = publicationSchema(marker.id, schema);
    if (marker.itemType !== undefined && !Array.isArray(value))
        invalid('Ref ' + viewId + '.' + marker.id + '.itemType', 'An itemType requires an array value.');
    // A raw author value crosses into the validated commit path, not into a trusted snapshot.
    return { ...marker, valueSchema, value: value as JsonValue };
}
