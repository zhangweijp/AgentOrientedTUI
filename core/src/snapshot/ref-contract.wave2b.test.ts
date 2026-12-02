import { describe, expect, it } from 'vitest';
import { canonicalJson, copyJson, utf8Size } from './json.js';
import { createSnapshotCore } from './store.js';
import { refKey } from './snapshot-support.js';
import { validatePreparedSnapshot } from './validate-snapshot.js';
import { SNAPSHOT_SCHEMA_VERSION, type JsonValue, type PreparedAppSnapshotDraft, type SnapshotCore } from './types.js';
import { compileToolParameters } from '../tool/tool-parameters.js';

const fixtureJsonSchema = { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }, { type: 'object' }, { type: 'array', items: {} }] };


const appId = 'wave2b';
const instanceId = 'wave2b-run';
const mountA = 'm:1';
const mountB = 'm:2';
const toolId = JSON.stringify([appId, 'FileDetail', 'inspect']);
const argsLimits = { maxDepth: 24, maxNodes: 10_000, maxApproxBytes: 128 * 1024 };
const refParameters = compileToolParameters({ type: 'object', properties: { file: { 'x-aotui-ref-kind': 'File', 'x-aotui-ref-value': { type: 'object' } } }, required: ['file'], additionalProperties: true });
if (!refParameters.ok) throw new Error('Invalid Ref fixture');

function draft(sourceEpoch = 1, valueA: JsonValue = { value: 'A' }, a = mountA): PreparedAppSnapshotDraft {
    return {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION, appId, instanceId,
        sourceEpoch, capturedAt: sourceEpoch,
        views: [['fd_' + a.slice(2), a], ['fd_2', mountB]].map(([id, viewInstanceId]) => ({
            toolIds: [toolId], canClose: false, id, viewInstanceId, type: 'FileDetail', name: id, body: '[File](file)',
        })),
        refs: {
            [refKey('fd_' + a.slice(2), a, 'file')]: { valueSchema: fixtureJsonSchema, scope: 'protected',
                id: 'file', ownerViewId: 'fd_' + a.slice(2), ownerViewInstanceId: a, refType: 'File',
                value: valueA,
            },
            [refKey('fd_2', mountB, 'file')]: { valueSchema: { type: 'object' }, scope: 'protected',
                id: 'file', ownerViewId: 'fd_2', ownerViewInstanceId: mountB, refType: 'File',
                value: { value: 'B' },
            },
        },
        tools: { [toolId]: { multiplicity: 'multiple',
            id: toolId, name: 'inspect', viewType: 'FileDetail',  description: 'Inspect',
            inputSchema: refParameters.contract.schema,
        } },
    };
}
function start(options: Omit<Parameters<typeof createSnapshotCore>[0], 'appId' | 'instanceId'> = {}) {
    return createSnapshotCore({ appId, instanceId, ...options });
}
function publish(core: SnapshotCore, input = draft()) {
    const result = core.committer.accept(input, core.store.inspect().currentSnapshots ? undefined : [{ name: 'FileDetail', multiplicity: 'multiple', contextual: false, hasClose: true, tools: [{name:'inspect', description:'Inspect', inputSchema: refParameters.contract.schema}] }]);
    expect(result.status).toBe('published');
    if (result.status !== 'published' || result.snapshot.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) throw new Error('Expected a committed snapshot');
    return result.snapshot;
}
const keyA = refKey('fd_1', mountA, 'file');
const keyB = refKey('fd_2', mountB, 'file');
describe('Stored Ref ownership and frozen data', () => {
    it('stores two same-named Refs under their exact openings', () => {
        const source = publish(start());
        expect(source.refs[keyA].value).toEqual({ value: 'A' });
        expect(source.refs[keyB].value).toEqual({ value: 'B' });
        expect(Object.hasOwn(source.refs, refKey('fd_1', mountB, 'file'))).toBe(false);
    });

    it('Ref-only A to B publishes a new immutable value while old source and Tool stay usable', () => {
        const core = start(); const originalValue = { nested: { value: 'A' } };
        const old = publish(core, draft(1, originalValue));
        const held = core.store.acquire(old.id); if (held.status !== 'acquired') throw Error('holder');
        originalValue.nested.value = 'caller mutation';
        const fresh = publish(core, draft(2, { nested: { value: 'B' } }));
        expect(fresh.id).not.toBe(old.id);
        expect(fresh.views).toEqual(old.views);
        expect(fresh.tools).toEqual(old.tools);
        const historical = held.hold.snapshot.refs[keyA];
        expect(historical.value).toEqual({ nested: { value: 'A' } });
        const payload = historical.value as { nested: { value: string } };
        expect(Object.isFrozen(payload.nested)).toBe(true);
        expect(() => { payload.nested.value = 'mutation'; }).toThrow(TypeError);
        expect(fresh.refs[keyA].value).toEqual({ nested: { value: 'B' } });
        expect(core.store.getById(old.id)).toMatchObject({ status: 'found', snapshot: { tools: { [toolId]: { id: toolId } } } });
        held.hold.release(); expect(core.store.inspect().activeHolds).toBe(0);
    });

    it('remount never retargets an old Ref while another same-type View keeps the shared Tool active', () => {
        const core = start(); const old = publish(core);
        const held = core.store.acquire(old.id); if (held.status !== 'acquired') throw Error('holder');
        const fresh = publish(core, draft(2, { value: 'replacement' }, 'm:3'));
        expect(held.hold.snapshot.refs[keyA].value).toEqual({ value: 'A' });
        expect(Object.hasOwn(fresh.refs, keyA)).toBe(false);
        expect(Object.hasOwn(old.refs, refKey('fd_1', 'm:3', 'file'))).toBe(false);
        expect(fresh.views.find(view => view.id === 'fd_2')?.toolIds).toEqual(old.views.find(view => view.id === 'fd_2')?.toolIds);
        expect(fresh.views.find(view => view.id === 'fd_1')).toBeUndefined();
        expect(fresh.views.find(view => view.id === 'fd_3')).toMatchObject({ viewInstanceId: 'm:3', toolIds: [toolId] });
        expect(fresh.tools).toEqual(old.tools);
        held.hold.release(); expect(core.store.inspect().activeHolds).toBe(0);
    });

    it('a missing Ref in A cannot resolve to B even though B owns a Ref with the same id', () => {
        const core = start(); const input = draft();
        const source = publish(core, { ...input, refs: { [refKey('fd_2', mountB, 'file')]: input.refs[refKey('fd_2', mountB, 'file')] } });
        expect(Object.hasOwn(source.refs, keyA)).toBe(false);
        expect(source.refs[keyB].value).toEqual({ value: 'B' });
        expect(Object.hasOwn(source.refs, refKey('fd_1', mountA, '[File B](file)'))).toBe(false);
    });

    it.each([
        ['App', { appId: 'other_app' }, 'APP_NOT_REGISTERED'],
        ['AppInstance', { instanceId: 'other-run' }, 'APP_INSTANCE_MISMATCH'],
    ] as const)('rejects a complete frame belonging to another %s', (_name, override, code) => {
        const core = start();
        const source = publish(core);
        expect(core.committer.accept({ ...draft(2), ...override, views: [], refs: {}, tools: {} })).toMatchObject({
            status: 'rejected', issue: { code },
        });
        expect(core.store.readLatest(appId)).toMatchObject({ status: 'ready', snapshot: source });
    });

    it('returns the Ref type and business payload from the snapshot', () => {
        const core = start(); const input = draft();
        const source = publish(core, { ...input, refs: {
            ...input.refs,
            [refKey('fd_1', mountA, 'file')]: {
                ...input.refs[refKey('fd_1', mountA, 'file')], refType: 'Todo',
                value: { id: 'no-resource-is-opened', version: 'v1' },
            },
        } });
        expect(source.refs[keyA]).toMatchObject({
            refType: 'Todo',
            value: { id: 'no-resource-is-opened', version: 'v1' },
        });
    });

    it('requires the owning opening and an explicit JSON value on each descriptor', () => {
        const input = draft(); const key = refKey('fd_1', mountA, 'file');
        const { value, ...descriptor } = input.refs[key];
        for (const ref of [
            { ...input.refs[key], ownerViewInstanceId: mountB },
            descriptor,
            { ...descriptor, target: { kind: 'snapshot-value', payload: value } },
            { ...input.refs[key], target: value },
            { ...input.refs[key], extraAuthority: true },
        ]) expect(validatePreparedSnapshot({ ...input, refs: { ...input.refs, [key]: ref } })).toMatchObject({
            ok: false, issue: { code: 'SNAPSHOT_INVALID' },
        });
        expect(validatePreparedSnapshot({ ...input, tools: {
            [toolId]: { ...input.tools[toolId], refParams: { file: 'File' } },
        } })).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_INVALID' } });
    });

    it('preserves null and object keys in ordinary Ref data', () => {
        const businessRecord = { target: { kind: 'snapshot-value', payload: null }, value: '$ref.x' };
        const stored = publish(start(), draft(1, businessRecord));
        expect(stored.refs[keyA].value).toEqual(businessRecord);
        expect(publish(start(), draft(1, null)).refs[keyA].value).toBeNull();
    });

    it('stopping an App removes its current Snapshot while pinned Ref data is retained', () => {
        const core = start(); const source = publish(core);
        const held = core.store.acquire(source.id); if (held.status !== 'acquired') throw Error('holder');
        core.lifecycle.stop();
        expect(held.hold.snapshot.refs[keyA].value).toEqual({ value: 'A' });
        expect(core.store.readLatest(appId)).toMatchObject({ status: 'stopped' });
        held.hold.release(); expect(core.store.inspect().activeHolds).toBe(0);
    });
});

describe('Wave 2B: current JSON budgets at prospective expansion boundaries (no resolver)', () => {
    it('a Snapshot-legal payload can exceed the existing Tool args byte budget', () => {
        const core = start(); const value = { text: 'x'.repeat(140 * 1024) };
        const source = publish(core, draft(1, value));
        expect(source.refs[keyA].value).toEqual(value);
        expect(() => copyJson({ file: value }, argsLimits)).toThrow('byte budget');
    });

    it('repeated aliases cost bytes and produce separate copies, even when their source payload is shared', () => {
        const value = { text: 'x'.repeat(36 * 1024) };
        expect(() => copyJson({ first: value }, argsLimits)).not.toThrow();
        expect(() => copyJson({ first: value, second: value }, argsLimits)).toThrow('byte budget');
        const small = { text: 'small' };
        const copied = copyJson({ first: small, second: small }, argsLimits) as Record<string, JsonValue>;
        expect(copied.first).toEqual(copied.second);
        expect(copied.first).not.toBe(copied.second);
        expect(utf8Size(canonicalJson(copied))).toBe(52);
    });

    it('counts depth from the resulting args root rather than from an isolated Ref payload', () => {
        let value: JsonValue = 'leaf';
        for (let n = 0; n < 24; n++) value = { child: value };
        expect(() => copyJson(value, argsLimits)).not.toThrow();
        expect(validatePreparedSnapshot(draft(1, value)).ok).toBe(true);
        expect(() => copyJson({ file: value }, argsLimits)).toThrow('Depth budget');
    });

    it('charges repeated payload nodes against the aggregate args node budget', () => {
        const value = Array.from({ length: 5_000 }, () => null);
        expect(() => copyJson({ first: value }, argsLimits)).not.toThrow();
        expect(() => copyJson({ first: value, second: value }, argsLimits)).toThrow('Node budget');
    });
});
