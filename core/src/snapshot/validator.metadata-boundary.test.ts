import { describe, expect, it } from 'vitest';
import { createSnapshotCore } from './store.js';
import { captureViewTypes, validatePreparedSnapshot } from './validate-snapshot.js';
import { canonicalJson, measureJson } from './json.js';
import { SNAPSHOT_RECEIVE_LIMITS } from './snapshot-support.js';
import { compileToolParameters } from '../tool/tool-parameters.js';
import { SNAPSHOT_SCHEMA_VERSION } from './types.js';

const text = '中文😀\n"\\\ud800';
const refId = '["view","m:1","ref"]';
const toolId = '["app","Type","read"]';
const empty = compileToolParameters({ type: 'object', properties: {} });
if (!empty.ok) throw new Error('Fixture Tool schema must compile');
const emptySchema = empty.contract.schema;
const expected = {
    canonicalContent: canonicalJson({
        schemaVersion: 10,
        views: [{ toolIds: [toolId], canClose: false, id: 'view', viewInstanceId: 'm:1', type: 'Type', name: 'View', body: text }],
        refs: { [refId]: { valueSchema: { type: 'object' }, scope: 'protected', id: 'ref', ownerViewId: 'view', ownerViewInstanceId: 'm:1', refType: 'Value',
            target: { kind: 'snapshot-value', payload: { text } } } },
        tools: { [toolId]: { multiplicity: 'single', id: toolId, name: 'read', viewType: 'Type',  description: 'Read value',
            inputSchema: emptySchema } },
    } as any),
    contentDigest: 'fnv1a64:e68c315f1778c9d8',
    emptyCanonicalContent: '{"refs":{},"schemaVersion":10,"tools":{},"views":[]}',
    emptyContentDigest: 'fnv1a64:05d5af8388735502',
};

function fixture() {
    return {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION, appId: 'app', instanceId: 'instance',
        sourceEpoch: 1, capturedAt: 1,
        views: [{ toolIds: [toolId], canClose: false, id: 'view', viewInstanceId: 'm:1', type: 'Type', name: 'View', body: text }],
        refs: { [refId]: { valueSchema: { type: 'object' }, scope: 'protected', id: 'ref', ownerViewId: 'view', ownerViewInstanceId: 'm:1', refType: 'Value',
            target: { kind: 'snapshot-value', payload: { text } } } },
        tools: { [toolId]: { multiplicity: 'single', id: toolId, name: 'read', viewType: 'Type',  description: 'Read value',
            inputSchema: emptySchema } },
    };
}

function boundaryFixture() {
    const input = fixture();
    input.refs[refId]!.target.payload.text = 'x'.repeat(20_000);
    return input;
}
function canonicalBytes(value: unknown): number {
    return new TextEncoder().encode(canonicalJson(value as any)).byteLength;
}

function frozenData(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.getPrototypeOf(value)).toBe(Array.isArray(value) ? Array.prototype : null);
    for (const property of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, property)!;
        expect('value' in descriptor).toBe(true);
        expect(descriptor.writable).toBe(false);
        frozenData(descriptor.value);
    }
}

describe('Snapshot metadata boundary', () => {
    it('keeps complete metadata, escaped Unicode data, and detached frozen maps', () => {
        const input = fixture();
        const original = structuredClone(input);
        const checked = validatePreparedSnapshot(input);
        expect(checked.ok).toBe(true);
        if (!checked.ok) throw new Error('Expected a valid fixture');
        expect(checked.value).toEqual({
            draft: original, canonicalContent: expected.canonicalContent,
            canonicalBytes: canonicalBytes(JSON.parse(expected.canonicalContent)) * 2,
            contentBytes: new TextEncoder().encode(expected.canonicalContent), bytes: expect.any(Number),
        });
        expect(Reflect.ownKeys(checked.value)).toEqual(['draft', 'canonicalContent', 'canonicalBytes', 'contentBytes', 'bytes']);
        expect(Object.isFrozen(checked)).toBe(true);
        expect(Object.isFrozen(checked.value)).toBe(true);
        frozenData(checked.value.draft);
        expect(Object.isFrozen(input)).toBe(false);
        input.views[0].body = 'changed';
        input.refs[refId].target.payload.text = 'changed';
        expect(checked.value.draft).toEqual(original);
    });

    it('rejects accessors without calling the getter or freezing caller data', () => {
        const input = fixture();
        let calls = 0;
        Object.defineProperty(input.views[0], 'body', {
            enumerable: true, configurable: true, get() { calls++; return text; },
        });
        const checked = validatePreparedSnapshot(input);
        expect(checked.ok).toBe(false);
        if (checked.ok) throw new Error('Expected accessor rejection');
        expect(checked.issue.code).toBe('SNAPSHOT_SERIALIZATION_ERROR');
        expect(checked.envelope).toEqual({ appId: 'app', instanceId: 'instance', sourceEpoch: 1 });
        expect(calls).toBe(0);
        expect(Object.isFrozen(input.views[0])).toBe(false);
    });

    it('uses a safe Context-map root when malformed data names no public page', () => {
        const privateKey = 'PRIVATE_UNMATCHED_CONTEXT_KEY';
        const checked = validatePreparedSnapshot({ ...fixture(), viewContexts: { [privateKey]: { invalid: undefined } } });
        expect(checked).toMatchObject({ ok: false, issue: {
            code: 'SNAPSHOT_SERIALIZATION_ERROR', path: '$.viewContexts', message: 'Expected finite JSON data',
        } });
        expect(JSON.stringify(checked)).not.toContain(privateKey);
    });

    it('keeps strict field rejection ahead of invalid identity', () => {
        const checked = validatePreparedSnapshot({ ...fixture(), appId: '', extra: true });
        expect(checked).toEqual({ ok: false, issue: {
            code: 'SNAPSHOT_INVALID', path: '$.extra', message: 'Unknown Snapshot field',
        } });
        expect(Reflect.ownKeys(checked)).toEqual(['ok', 'issue']);
        expect(Object.isFrozen(checked)).toBe(true);
    });

    it('validates instance names without imposing a separate metadata quota', () => {
        const base = fixture();
        const view = { ...base.views[0]!, id: '', name: 'Item', toolIds: [] };
        const draft = (id: string) => ({ ...base, views: [{ ...view, id }], refs: {}, tools: {} });
        expect(validatePreparedSnapshot(draft('file-甲\n')).ok).toBe(false);
        expect(validatePreparedSnapshot(draft('1_file')).ok).toBe(true);
        const long = draft('x'.repeat(20_000));
        expect(validatePreparedSnapshot(long).ok).toBe(true);
        expect(validatePreparedSnapshot(long,{...SNAPSHOT_RECEIVE_LIMITS,maxApproxBytes:measureJson(long, SNAPSHOT_RECEIVE_LIMITS) - 1})).toMatchObject({
            ok:false,issue:{code:'SNAPSHOT_CAPACITY'},
        });
    });

    it.each(['bad-name', 'bad.name', 'bad name', '中文', 'edit\n', '', '_99'])
    ('validates the same ASCII Tool name in sealed declarations and received frames %j', name => {
        const base = fixture();
        const namedId = JSON.stringify(['app', 'Type', name]);
        const named = { ...base.tools[toolId], name, id: namedId };
        const declaration = [{ name: 'Type', id: 'view', multiplicity: 'single', contextual: false, hasClose: false,
            tools: [{ name, description: named.description, inputSchema: named.inputSchema }] }];
        const frame = { ...base, views: [{ ...base.views[0], toolIds: [namedId] }], tools: { [namedId]: named } };
        if (name === '_99') {
            expect(() => captureViewTypes(declaration, SNAPSHOT_RECEIVE_LIMITS)).not.toThrow();
            expect(validatePreparedSnapshot(frame).ok).toBe(true);
        } else {
            expect(() => captureViewTypes(declaration, SNAPSHOT_RECEIVE_LIMITS)).toThrow(expect.objectContaining({
                code: 'SNAPSHOT_INVALID', path: '$.viewTypes[0].tools[0].name',
            }));
            expect(validatePreparedSnapshot(frame)).toMatchObject({
                ok: false, issue: { code: 'SNAPSHOT_INVALID', path: '$.tools[' + JSON.stringify(namedId) + '].name' },
            });
        }
    });

    it.each([-1, 0, 1])('checks receiver copy allocation at the configured boundary %+i', delta => {
        const input = boundaryFixture(), bytes = canonicalBytes(input);
        const checked = validatePreparedSnapshot(input, { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: measureJson(input, SNAPSHOT_RECEIVE_LIMITS) + delta });
        expect(checked.ok).toBe(delta >= 0);
        if (!checked.ok) expect(checked).toEqual({ ok: false, issue: {
            code: 'SNAPSHOT_CAPACITY', path: expect.any(String), message: expect.stringContaining('byte'),
        }, envelope: { appId: 'app', instanceId: 'instance', sourceEpoch: 1 } });
        else expect(checked.value.bytes).toBeGreaterThan(bytes);
    });

    it('protects receiver allocation independently of canonical UTF-8 identity', () => {
        const input = boundaryFixture();
        input.appId = '1_app';
        input.instanceId = text + '\udc00';
        input.sourceEpoch = Number.MAX_SAFE_INTEGER;
        input.capturedAt = 12_345_678_901;
        input.refs[refId]!.target.payload.text = text.repeat(600);
        input.views[0]!.toolIds = [];
        const frame = { ...input, tools: {} };
        const bytes = canonicalBytes(frame);
        expect(validatePreparedSnapshot(frame, { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: measureJson(frame, SNAPSHOT_RECEIVE_LIMITS) }))
            .toMatchObject({ ok: true, value: { bytes: expect.any(Number) } });
        expect(validatePreparedSnapshot(frame, { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: measureJson(frame, SNAPSHOT_RECEIVE_LIMITS) - 1 }))
            .toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY', path: expect.any(String), message: expect.stringContaining('byte') } });
    });

    it('preserves unchanged identity, explicit degraded state, and recovery revision', () => {
        const core = createSnapshotCore({ appId: 'app', instanceId: 'instance', now: () => 7 });
        try {
            const first = core.committer.accept(fixture(), [{ name: 'Type', multiplicity: 'single', contextual: false, hasClose: true, id:'view',tools:[{name:'read',description:'Read value',inputSchema:emptySchema}] }]);
            if (first.status !== 'published') throw new Error('Expected publication');
            expect(Object.getOwnPropertyDescriptor(first.snapshot, 'contentDigest')).toEqual({
                value: expected.contentDigest, writable: false, enumerable: true, configurable: false,
            });
            const same = core.committer.accept({ ...fixture(), sourceEpoch: 2 });
            expect(same.status).toBe('unchanged');
            if (same.status !== 'unchanged') throw new Error('Expected unchanged');
            expect(same.snapshot).toBe(first.snapshot);
            const bad = core.committer.accept({ ...fixture(), sourceEpoch: 3, extra: true });
            expect(bad.status).toBe('rejected');
            const degraded = core.store.readLatest('app');
            expect(degraded.status).toBe('degraded');
            if (degraded.status !== 'degraded') throw new Error('Expected degraded');
            expect(degraded).not.toHaveProperty('lastGood');
            expect(core.store.getById(first.snapshot.id)).toMatchObject({status:'found',snapshot:first.snapshot});
            const repair = fixture();
            repair.sourceEpoch = 4;
            repair.views[0].body = 'new';
            const recovered = core.committer.accept(repair);
            if (recovered.status !== 'published') throw new Error('Expected recovery');
            expect(recovered.snapshot.revision).toBe(2);
            expect(core.store.inspect().heldSnapshots).toBe(0);
        } finally { core.lifecycle.dispose(); }
    });
});

it('retains complete metadata for a legal empty Snapshot application', () => {
    const input = { ...fixture(), views: [], refs: {}, tools: {} };
    const checked = validatePreparedSnapshot(input);
    if (!checked.ok) throw new Error('Expected legal empty Snapshot');
    expect(checked.value).toEqual({ draft: input, canonicalContent: expected.emptyCanonicalContent,
        canonicalBytes: expected.emptyCanonicalContent.length * 2,
        contentBytes: new TextEncoder().encode(expected.emptyCanonicalContent), bytes: expect.any(Number) });
    frozenData(checked.value.draft);
    const core = createSnapshotCore({ appId: input.appId, instanceId: input.instanceId });
    try {
        expect(core.committer.accept(input, [])).toMatchObject({ status: 'published', snapshot: { contentDigest: expected.emptyContentDigest } });
    } finally { core.lifecycle.dispose(); }
});

it('enforces a configured limit against the complete receiver copy', () => {
    const input = boundaryFixture();
    const checked = validatePreparedSnapshot(input, { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: measureJson(input, SNAPSHOT_RECEIVE_LIMITS) - 1 });
    expect(checked).toMatchObject({ ok: false, issue: {
        code: 'SNAPSHOT_CAPACITY', path: expect.any(String), message: expect.stringContaining('byte'),
    } });
});
