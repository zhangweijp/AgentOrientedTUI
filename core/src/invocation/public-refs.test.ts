import { describe, expect, it } from 'vitest';
import { createSnapshotCore } from '../snapshot/store.js';
import { refKey, REF_READ_ADDRESS_LIMITS } from '../snapshot/snapshot-support.js';
import { SNAPSHOT_SCHEMA_VERSION, type JsonObject, type JsonValue, type RefScope } from '../snapshot/types.js';
import { refSelectionKey, type RefArgumentSource } from '../tool/snapshot-value-arguments.js';
import { inspectTurnRef, readTurnPublicRefs } from './public-refs.js';

function sample(appId: string, entries: readonly { id: string; scope: RefScope; value: JsonValue; schema: JsonObject }[]): RefArgumentSource {
    const instanceId = 'run', viewId = 'file', viewInstanceId = 'm:1';
    const core = createSnapshotCore({ appId, instanceId });
    try {
        const result = core.committer.accept({ schemaVersion: SNAPSHOT_SCHEMA_VERSION, appId, instanceId,
            sourceEpoch: 1,
            views: [{ id: viewId, viewInstanceId, type: 'File', name: 'File', body: '', toolIds: [], canClose: false }],
            tools: {}, refs: Object.fromEntries(entries.map(entry => [refKey(viewId, viewInstanceId, entry.id), {
                id: entry.id, ownerViewId: viewId, ownerViewInstanceId: viewInstanceId, scope: entry.scope,
                valueSchema: entry.schema, value: entry.value,
            }])),
        }, [{ name: 'File', multiplicity: 'single', contextual: false, hasClose: true, id: viewId, tools: [] }]);
        if (result.status !== 'published') throw new Error('Expected a Ref fixture publication');
        return { snapshot: result.snapshot, snapshotId: appId + '-sample', refs: new Map(entries.map(({ id }) => [
            refSelectionKey(viewId, id), { viewId, viewInstanceId, refId: id, consumers: [] },
        ])) };
    } finally { core.lifecycle.dispose(); }
}

const limited = { status: 'rejected', issue: { code: 'REF_READ_CAPACITY', message: expect.any(String) } };

describe('Ref inspection and batch reads from adopted data', () => {
    it('returns the original root schema with parsed path and reads only the public values of selected Refs', () => {
        const field = { type: 'string' }, schema = { type: 'object', properties: { optional: field } };
        const unionSchema = {
            anyOf: [
                { type: 'object', properties: { kind: { const: 'a' }, count: { type: 'integer' } }, required: ['kind', 'count'] },
                { type: 'object', properties: { kind: { const: 'b' }, label: { type: 'string' } }, required: ['kind', 'label'] },
            ],
        };
        const openSchema = { type: 'object' };
        const tupleSchema = { type: 'array', minItems: 2, items: false, prefixItems: [{ type: 'string' }, { const: 'fixed' }] };
        const constSchema = { const: { secret: 'hidden' } };
        const source = sample('files', [
            { id: 'private', scope: 'private', value: {}, schema },
            { id: 'protected', scope: 'protected', value: {}, schema },
            { id: 'public', scope: 'public', value: { optional: 'original' }, schema },
            { id: 'union', scope: 'protected', value: { kind: 'a', count: 1 }, schema: unionSchema },
            { id: 'open', scope: 'private', value: { dynamic: 42 }, schema: openSchema },
            { id: 'tuple', scope: 'protected', value: ['head', 'fixed'], schema: tupleSchema },
            { id: 'fixed', scope: 'private', value: { secret: 'hidden' }, schema: constSchema },
        ]);
        const sources = new Map([['files', source]]);
        for (const scope of ['private', 'protected']) {
            expect(inspectTurnRef(sources, 'files.file.' + scope, 'schema')).toEqual({ status: 'ready', schema, path: [] });
            expect(inspectTurnRef(sources, 'files.file.' + scope + '.optional', 'schema')).toEqual({ status: 'ready', schema, path: ['optional'] });
            expect(inspectTurnRef(sources, 'files.file.' + scope, 'value')).toMatchObject({ status: 'rejected', issue: { code: 'REF_VALUE_PRIVATE' } });
        }
        expect(inspectTurnRef(sources, 'files.file.public.optional', 'value')).toEqual({ status: 'ready', value: 'original' });
        // Non-existent subkeys still return the original root schema and path without probing values.
        expect(inspectTurnRef(sources, 'files.file.public.missing', 'schema')).toEqual({ status: 'ready', schema, path: ['missing'] });
        expect(inspectTurnRef(sources, 'files.file.public.missing', 'value')).toMatchObject({ status: 'rejected', issue: { code: 'REF_NOT_VISIBLE' } });
        // Parent unions, open objects, tuples, const roots, and string vs numeric segments stay lossless.
        expect(inspectTurnRef(sources, 'files.file.union.label', 'schema')).toEqual({ status: 'ready', schema: unionSchema, path: ['label'] });
        expect(inspectTurnRef(sources, 'files.file.open["dynamic.key"].absent', 'schema')).toEqual({ status: 'ready', schema: openSchema, path: ['dynamic.key', 'absent'] });
        expect(inspectTurnRef(sources, 'files.file.tuple[0]', 'schema')).toEqual({ status: 'ready', schema: tupleSchema, path: [0] });
        expect(inspectTurnRef(sources, 'files.file.tuple["0"]', 'schema')).toEqual({ status: 'ready', schema: tupleSchema, path: ['0'] });
        expect(inspectTurnRef(sources, 'files.file.fixed.secret', 'schema')).toEqual({ status: 'ready', schema: constSchema, path: ['secret'] });
        expect(inspectTurnRef(sources, 'files.file.unlisted.field', 'schema')).toMatchObject({ status: 'rejected', issue: { code: 'REF_NOT_VISIBLE' } });
        expect(inspectTurnRef(sources, 'files.file.public[', 'schema')).toMatchObject({ status: 'rejected', issue: { code: 'REF_INSPECTION_INVALID' } });
        const all = readTurnPublicRefs(sources);
        expect(all).toEqual({ status: 'ready', refs: [
            { appId: 'files', viewId: 'file', refId: 'public', path: [], value: { optional: 'original' } },
        ] });
        if (all.status !== 'ready') throw Error(all.issue.message);
        expect(all.refs[0]?.value).toBe(source.snapshot.refs[refKey('file', 'm:1', 'public')]?.value);
        expect(readTurnPublicRefs(sources, [])).toEqual({ status: 'ready', refs: [] });
        expect(readTurnPublicRefs(sources, ['files.file.public.optional', 'files.file.public["optional"]'])).toEqual({
            status: 'ready', refs: [{ appId: 'files', viewId: 'file', refId: 'public', path: ['optional'], value: 'original' }],
        });
        expect(readTurnPublicRefs(sources, ['files.file.public', 'files.file.protected'])).toEqual({
            status: 'rejected', issue: { code: 'REF_VALUE_PRIVATE', message: expect.any(String) },
        });
        expect(readTurnPublicRefs(sources, ['files.file.public', 'files.file.public['])).toEqual({
            status: 'rejected', issue: { code: 'REF_INSPECTION_INVALID', message: expect.any(String), path: '$.addresses[1]' },
        });
    });

    it('captures address data without reading array getters and rejects sparse input', () => {
        const addresses = new Array<string>(1);
        const invalid = { status: 'rejected', issue: { code: 'REF_INSPECTION_INVALID', path: '$.addresses[0]' } };
        expect(readTurnPublicRefs(new Map(), addresses)).toMatchObject(invalid);
        let getterCalls = 0;
        Object.defineProperty(addresses, '0', { enumerable: true, get() { getterCalls++; return 'files.file.selected'; } });
        expect(readTurnPublicRefs(new Map(), addresses)).toMatchObject(invalid);
        expect(getterCalls).toBe(0);
        const ownLength = new Proxy(['files.file.selected'], {
            get(target, key, receiver) {
                if (key === 'length') throw new Error('Array length was read through get');
                return Reflect.get(target, key, receiver);
            },
        });
        expect(readTurnPublicRefs(new Map(), ownLength)).toMatchObject({ status: 'rejected', issue: { code: 'REF_NOT_VISIBLE' } });
    });

    it('reads more than 256 selected roots and charges the actual explicit input', () => {
        const id = 'a'.repeat(1000), schema = { type: 'integer' };
        const entries = Array.from({ length: 257 }, (_, value) => ({ id: 'file_' + value, value, schema, scope: 'public' as const }));
        const sources = new Map([['files', sample('files', [...entries, { id, value: 0, schema, scope: 'public' }])]]);
        const expected = { status: 'ready', refs: entries.map(entry => ({ appId: 'files', viewId: 'file', refId: entry.id, path: [], value: entry.value })) };
        expect(readTurnPublicRefs(sources)).toMatchObject({ status: 'ready', refs: [...expected.refs,
            { appId: 'files', viewId: 'file', refId: id, path: [], value: 0 }] });
        expect(readTurnPublicRefs(sources, entries.map(entry => 'files.file.' + entry.id))).toEqual(expected);
        const addresses = Array<string>(160).fill('files.file.' + id);
        expect(Buffer.byteLength(JSON.stringify(addresses), 'utf8')).toBeGreaterThan(REF_READ_ADDRESS_LIMITS.maxCanonicalBytes);
        expect(readTurnPublicRefs(sources, addresses)).toEqual(limited);
    });

    it.each<{ reason: string; value: JsonValue; schema: JsonObject }>([
        { reason: 'encoded bytes', value: '中'.repeat(700_000), schema: { type: 'string' } },
        { reason: 'nodes', value: Array<null>(100_000).fill(null), schema: { type: 'array', items: { type: 'null' } } },
    ])('rejects the complete batch on $reason across independent sources', ({ value, schema }) => {
        const entries = [{ id: 'data', scope: 'public' as const, value, schema }];
        const sources = new Map([['a', sample('a', entries)], ['b', sample('b', entries)]]);
        expect(readTurnPublicRefs(sources, ['a.file.data'])).toMatchObject({ status: 'ready' });
        expect(readTurnPublicRefs(sources, ['b.file.data'])).toMatchObject({ status: 'ready' });
        expect(readTurnPublicRefs(sources, ['a.file.data', 'b.file.data'])).toEqual(limited);
    });
});
