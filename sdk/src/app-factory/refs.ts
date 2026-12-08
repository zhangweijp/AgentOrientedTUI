import { canonicalJson, compileValueSchema, isRefId, isSnapshotDataError, SnapshotDataError } from '@aotui/core';
import type { AppFrameRef } from '@aotui/core/producer';
import type { FrameCopier } from './frames.js';
import { exportRefSchema, schemaDeclarationError, type ExportedRefSchema } from '../tools/schema-export.js';
import type { AuthorSchema, SchemaInput } from '../tools/schema-types.js';
import type { DeepReadonly } from '../tools/view-type-tool.js';
import { dataFields, invalid } from './data-fields.js';

interface RefOptions<Schema extends AuthorSchema> {
    readonly schema: Schema;
}

type RefSourceValue<Schema extends AuthorSchema> = NoInfer<DeepReadonly<SchemaInput<Schema>>>;

/** Register a Ref during this frame's synchronous callback. */
export interface FrameRef {
    <const Schema extends AuthorSchema>(
        id: string, value: readonly unknown[] & RefSourceValue<Schema>, options: RefOptions<Schema>,
    ): { readonly link: (label: string, index?: number) => string };
    <const Schema extends AuthorSchema>(
        id: string, value: RefSourceValue<Schema>, options: RefOptions<Schema>,
    ): { readonly link: (label: string) => string };
}

export type FrameCallback<Output> = (this: void, scope: { readonly ref: FrameRef }) => Output;

const optionFields = ['schema'];

function publicationSchema(frame: { previousSchema?: string }, id: string, schema: unknown): ExportedRefSchema {
    if (schema === undefined) invalid('Ref ' + id + '.schema', 'Declare a schema for every published Ref.');
    try {
        const exported = exportRefSchema(schema);
        const key = canonicalJson(exported.valueSchema);
        if (frame.previousSchema !== key) {
            const compiled = compileValueSchema(exported.valueSchema);
            if (!compiled.ok) throw schemaDeclarationError(compiled.issue);
            frame.previousSchema = key;
        }
        return exported;
    } catch (error) {
        if (isSnapshotDataError(error)) {
            const reason = Object.getOwnPropertyDescriptor(error, 'reason')?.value;
            const cause = Object.getOwnPropertyDescriptor(error, 'cause');
            throw new SnapshotDataError(
                error.code,
                'Ref ' + id + '.schema' + error.path.slice(1),
                typeof reason === 'string' ? reason : error.message,
                cause && 'value' in cause ? { cause: cause.value } : undefined,
            );
        }
        throw error;
    }
}

export function collectFrameRefs(build: FrameCallback<unknown>, copy: FrameCopier) {
    let current: { ids: Set<string>; refs: AppFrameRef[]; previousSchema?: string } | undefined = { ids: new Set(), refs: [] };
    try {
        return { output: build({ ref }), refs: Object.freeze(current.refs) };
    } finally {
        current = undefined;
    }

    function refLink(id: string, slot: number, rootType: string, itemType: (index: number) => string) {
        return { link(label: string, index?: number): string {
            if (index !== undefined) {
                if (current === undefined)
                    invalid('Ref ' + id, 'Build indexed Ref links inside the synchronous frame callback.');
                const items = current.refs[slot]?.value;
                if (!Array.isArray(items) || !Number.isSafeInteger(index) || index < 0 ||
                    index >= items.length || !Object.hasOwn(items, index)) {
                    invalid('Ref ' + id, 'Ref item index must select an element of the array.');
                }
            }
            const text = label.replace(/[\\[\]\\*_<>~`&!]/g, '\\$&').replace(/\r\n?|\n/g, '&#10;');
            return index === undefined ? `[${text}](${id}:${rootType})` : `[${text}](${id}[${index}]:${itemType(index)})`;
        } };
    }

    function ref(id: unknown, value: unknown, options: unknown) {
        const frame = current;
        if (frame === undefined) invalid('$.frame.ref', 'Register Refs inside the synchronous frame callback.');
        const path = typeof id === 'string' ? ('Ref ' + id).slice(0, 512) : '$.frame.ref';
        if (!isRefId(id)) invalid(path, 'Ref ID must match [A-Za-z_][A-Za-z0-9_]*.');
        if (frame.ids.has(id)) invalid(path, `Ref "${id}" is already registered in this frame.`);
        // Reserve the ID before a Standard Schema exporter can reenter ref().
        frame.ids.add(id);
        try {
            const { schema } = dataFields(options, optionFields, path + '.options');
            const captured = copy(value, path + '.value');
            const { valueSchema, rootType, itemType } = publicationSchema(frame, id, schema);
            const slot = frame.refs.length;
            frame.refs.push(Object.freeze({ id, valueSchema, value: captured }));
            return refLink(id, slot, rootType, itemType);
        } catch (error) {
            frame.ids.delete(id);
            throw error;
        }
    }
}
