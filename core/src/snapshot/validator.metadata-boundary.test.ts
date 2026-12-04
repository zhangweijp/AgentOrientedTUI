import { describe, expect, it } from 'vitest';
import { createSnapshotCore } from './store.js';
import { captureViewTypes, prepareSnapshotContent } from './validate-snapshot.js';
import { canonicalJson, measureJson } from './json.js';
import { SNAPSHOT_RECEIVE_LIMITS } from './snapshot-support.js';
import { compileToolParameters } from '../tool/tool-parameters.js';
import { SNAPSHOT_SCHEMA_VERSION } from './types.js';

const text = '中文😀\n"\\\u001b\ufffe';
const refId = '["view","m:1","ref"]';
const toolId = '["app","Type","read"]';
const empty = compileToolParameters({ type: 'object', properties: {} });
if (!empty.ok) throw new Error('Fixture Tool schema must compile');
const emptySchema = empty.contract.schema;
const canonicalContentFixture = canonicalJson({
    schemaVersion: 12,
    views: [{ toolIds: [toolId], canClose: false, id: 'view', viewInstanceId: 'm:1', type: 'Type', name: 'View', body: text }],
    refs: { [refId]: { valueSchema: { type: 'object' }, id: 'ref', ownerViewId: 'view', ownerViewInstanceId: 'm:1',
        value: { text } } },
    tools: { [toolId]: { multiplicity: 'single', id: toolId, name: 'read', viewType: 'Type',  description: 'Read value',
        inputSchema: emptySchema } },
} as any);
const expected = {
    canonicalContent: canonicalContentFixture,
    emptyCanonicalContent: '{"refs":{},"schemaVersion":12,"tools":{},"views":[]}',
};

function fixture() {
    return {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION, appId: 'app', instanceId: 'instance',
        sourceEpoch: 1,
        views: [{ toolIds: [toolId], canClose: false, id: 'view', viewInstanceId: 'm:1', type: 'Type', name: 'View', body: text }],
        refs: { [refId]: { valueSchema: { type: 'object' }, id: 'ref', ownerViewId: 'view', ownerViewInstanceId: 'm:1',
            value: { text } } },
        tools: { [toolId]: { multiplicity: 'single', id: toolId, name: 'read', viewType: 'Type',  description: 'Read value',
            inputSchema: emptySchema } },
    };
}

function boundaryFixture() {
    const input = fixture();
    input.refs[refId]!.value.text = 'x'.repeat(20_000);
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
        const checked = prepareSnapshotContent(input);
        expect(checked.ok).toBe(true);
        if (!checked.ok) throw new Error('Expected a valid fixture');
        expect(checked.value).toEqual({
            draft: original, canonicalContent: expected.canonicalContent,
            canonicalBytes: canonicalBytes(JSON.parse(expected.canonicalContent)) * 2,
            bytes: expect.any(Number),
        });
        expect(Reflect.ownKeys(checked.value)).toEqual(['draft', 'canonicalContent', 'canonicalBytes', 'bytes']);
        expect(Object.isFrozen(checked)).toBe(true);
        expect(Object.isFrozen(checked.value)).toBe(true);
        frozenData(checked.value.draft);
        expect(Object.isFrozen(input)).toBe(false);
        input.views[0].body = 'changed';
        input.refs[refId].value.text = 'changed';
        expect(checked.value.draft).toEqual(original);
    });

    it('rejects accessors without calling the getter or freezing caller data', () => {
        const input = fixture();
        let calls = 0;
        Object.defineProperty(input.views[0], 'body', {
            enumerable: true, configurable: true, get() { calls++; return text; },
        });
        const checked = prepareSnapshotContent(input);
        expect(checked.ok).toBe(false);
        if (checked.ok) throw new Error('Expected accessor rejection');
        expect(checked.issue.code).toBe('SNAPSHOT_SERIALIZATION_ERROR');
        expect(checked.envelope).toEqual({ appId: 'app', instanceId: 'instance', sourceEpoch: 1 });
        expect(calls).toBe(0);
        expect(Object.isFrozen(input.views[0])).toBe(false);
    });

    it('uses a safe Context-map root when malformed data names no public page', () => {
        const privateKey = 'PRIVATE_UNMATCHED_CONTEXT_KEY';
        const checked = prepareSnapshotContent({ ...fixture(), viewContexts: { [privateKey]: { invalid: undefined } } });
        expect(checked).toMatchObject({ ok: false, issue: {
            code: 'SNAPSHOT_SERIALIZATION_ERROR', path: '$.viewContexts', message: 'Expected finite JSON data',
        } });
        expect(JSON.stringify(checked)).not.toContain(privateKey);
    });

    it('keeps strict field rejection ahead of invalid identity', () => {
        const checked = prepareSnapshotContent({ ...fixture(), appId: '', extra: true });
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
        expect(prepareSnapshotContent(draft('file-甲\n')).ok).toBe(false);
        expect(prepareSnapshotContent(draft('1_file')).ok).toBe(true);
        const long = draft('x'.repeat(20_000));
        expect(prepareSnapshotContent(long).ok).toBe(true);
        expect(prepareSnapshotContent(long,{...SNAPSHOT_RECEIVE_LIMITS,maxApproxBytes:measureJson(long, SNAPSHOT_RECEIVE_LIMITS) - 1})).toMatchObject({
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
            expect(prepareSnapshotContent(frame).ok).toBe(true);
        } else {
            expect(() => captureViewTypes(declaration, SNAPSHOT_RECEIVE_LIMITS)).toThrow(expect.objectContaining({
                code: 'SNAPSHOT_INVALID', path: '$.viewTypes[0].tools[0].name',
            }));
            expect(prepareSnapshotContent(frame)).toMatchObject({
                ok: false, issue: { code: 'SNAPSHOT_INVALID', path: '$.tools[' + JSON.stringify(namedId) + '].name' },
            });
        }
    });

    it.each([-1, 0, 1])('checks receiver copy allocation at the configured boundary %+i', delta => {
        const input = boundaryFixture(), bytes = canonicalBytes(input);
        const checked = prepareSnapshotContent(input, { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: measureJson(input, SNAPSHOT_RECEIVE_LIMITS) + delta });
        expect(checked.ok).toBe(delta >= 0);
        if (!checked.ok) expect(checked).toEqual({ ok: false, issue: {
            code: 'SNAPSHOT_CAPACITY', path: expect.any(String), message: expect.stringContaining('byte'),
        }, envelope: { appId: 'app', instanceId: 'instance', sourceEpoch: 1 } });
        else expect(checked.value.bytes).toBeGreaterThan(bytes);
    });

    it('protects receiver allocation independently of canonical UTF-8 identity', () => {
        const input = boundaryFixture();
        input.appId = '1_app';
        input.instanceId = text + '\u001b';
        input.sourceEpoch = Number.MAX_SAFE_INTEGER;
        input.refs[refId]!.value.text = text.repeat(600);
        input.views[0]!.toolIds = [];
        const frame = { ...input, tools: {} };
        expect(prepareSnapshotContent(frame, { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: measureJson(frame, SNAPSHOT_RECEIVE_LIMITS) }))
            .toMatchObject({ ok: true, value: { bytes: expect.any(Number) } });
        expect(prepareSnapshotContent(frame, { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: measureJson(frame, SNAPSHOT_RECEIVE_LIMITS) - 1 }))
            .toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY', path: expect.any(String), message: expect.stringContaining('byte') } });
    });

    it('preserves unchanged identity, explicit degraded state, and recovery revision', () => {
        const core = createSnapshotCore({ appId: 'app', instanceId: 'instance' });
        try {
            const first = core.committer.accept(fixture(), [{ name: 'Type', multiplicity: 'single', contextual: false, hasClose: true, id:'view',tools:[{name:'read',description:'Read value',inputSchema:emptySchema}] }]);
            if (first.status !== 'published') throw new Error('Expected publication');
            expect(first.snapshot.views[0]?.body).toBe(text);
            expect(Object.isFrozen(first.snapshot)).toBe(true);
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
    const checked = prepareSnapshotContent(input);
    if (!checked.ok) throw new Error('Expected legal empty Snapshot');
    expect(checked.value).toEqual({ draft: input, canonicalContent: expected.emptyCanonicalContent,
        canonicalBytes: expected.emptyCanonicalContent.length * 2,
        bytes: expect.any(Number) });
    frozenData(checked.value.draft);
    const core = createSnapshotCore({ appId: input.appId, instanceId: input.instanceId });
    try {
        expect(core.committer.accept(input, [])).toMatchObject({ status: 'published', snapshot: { views: [], refs: {}, tools: {} } });
    } finally { core.lifecycle.dispose(); }
});

it('enforces a configured limit against the complete receiver copy', () => {
    const input = boundaryFixture();
    const checked = prepareSnapshotContent(input, { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: measureJson(input, SNAPSHOT_RECEIVE_LIMITS) - 1 });
    expect(checked).toMatchObject({ ok: false, issue: {
        code: 'SNAPSHOT_CAPACITY', path: expect.any(String), message: expect.stringContaining('byte'),
    } });
});

describe('LT-02 first-seal ViewType Tool schema normalization', () => {
    const viewTypeWith = (inputSchema: Record<string, unknown>) => [{
        name: 'Type', id: 'view', multiplicity: 'single', contextual: false, hasClose: false,
        tools: [{ name: 'op', description: 'Operate', inputSchema }],
    }];

    it('normalizes Unicode required order, optional required, and preserves enum/prefixItems/nested rules', () => {
        // Python Unicode code-point order: U+E000 < U+1F600; JS UTF-16 order: U+D83D < U+E000.
        const pyOrder = captureViewTypes(viewTypeWith({
            type: 'object',
            properties: {
                '\uE000': { type: 'string', enum: ['z', 'a'] },
                '😀': { type: 'array', items: false, minItems: 2, prefixItems: [{ type: 'string' }, { type: 'integer' }] },
                nested: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } }, required: ['b', 'a'] },
            },
            required: ['\uE000', '😀'],
            additionalProperties: true,
        }), SNAPSHOT_RECEIVE_LIMITS);
        const jsOrder = captureViewTypes(viewTypeWith({
            type: 'object',
            properties: {
                '😀': { type: 'array', items: false, minItems: 2, prefixItems: [{ type: 'string' }, { type: 'integer' }] },
                '\uE000': { type: 'string', enum: ['z', 'a'] },
                nested: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'string' } }, required: ['a', 'b'] },
            },
            required: ['😀', '\uE000'],
            additionalProperties: true,
        }), SNAPSHOT_RECEIVE_LIMITS);
        expect(pyOrder).toEqual(jsOrder);
        const sealedSchema = (pyOrder[0] as { tools: readonly { inputSchema: any }[] }).tools[0]!.inputSchema;
        expect(sealedSchema.required).toEqual(['😀', '\uE000']);
        expect(sealedSchema.additionalProperties).toBe(true);
        expect(sealedSchema.properties['\uE000'].enum).toEqual(['z', 'a']);
        expect(sealedSchema.properties['😀'].prefixItems).toEqual([{ type: 'string' }, { type: 'integer' }]);
        expect(sealedSchema.properties.nested.required).toEqual(['a', 'b']);
        expect(sealedSchema.properties.nested).not.toHaveProperty('additionalProperties');

        // Omitting required defaults to [].
        const omittedReq = captureViewTypes(viewTypeWith({
            type: 'object',
            properties: { text: { type: 'string' } },
            additionalProperties: false,
        }), SNAPSHOT_RECEIVE_LIMITS);
        expect((omittedReq[0] as { tools: readonly { inputSchema: any }[] }).tools[0]!.inputSchema.required).toEqual([]);
    });

    it('rejects missing explicit wire root additionalProperties and duplicate/unknown required, while allowing business view_id', () => {
        expect(() => captureViewTypes(viewTypeWith({
            type: 'object', properties: { a: { type: 'string' } }, required: ['a'],
        }), SNAPSHOT_RECEIVE_LIMITS)).toThrow(expect.objectContaining({
            code: 'SNAPSHOT_INVALID', path: '$.viewTypes[0].tools[0].inputSchema.additionalProperties',
        }));
        expect(() => captureViewTypes(viewTypeWith({
            type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'a'], additionalProperties: false,
        }), SNAPSHOT_RECEIVE_LIMITS)).toThrow(expect.objectContaining({
            code: 'PARAMETER_DECLARATION_INVALID', path: '$.viewTypes[0].tools[0].inputSchema.required',
        }));
        expect(() => captureViewTypes(viewTypeWith({
            type: 'object', properties: { a: { type: 'string' } }, required: ['missing'], additionalProperties: false,
        }), SNAPSHOT_RECEIVE_LIMITS)).toThrow(expect.objectContaining({
            code: 'PARAMETER_DECLARATION_INVALID', path: '$.viewTypes[0].tools[0].inputSchema.required',
        }));
        const withBusinessViewId = captureViewTypes(viewTypeWith({
            type: 'object', properties: { view_id: { type: 'string' } }, required: ['view_id'], additionalProperties: false,
        }), SNAPSHOT_RECEIVE_LIMITS);
        expect((withBusinessViewId[0] as { tools: readonly { inputSchema: any }[] }).tools[0]!.inputSchema).toEqual({
            type: 'object', properties: { view_id: { type: 'string' } }, required: ['view_id'], additionalProperties: false,
        });
    });

    it.each([
        [{ title: 'Unsupported annotation' }, '.title', 'PARAMETER_DECLARATION_UNSUPPORTED'],
        [{ properties: { count: { type: 'number', minimum: 2, maximum: 1 } } }, '.properties.count.maximum', 'PARAMETER_DECLARATION_INVALID'],
        [{ properties: { text: { type: 'string', pattern: 'a' } } }, '.properties.text.pattern', 'PARAMETER_DECLARATION_UNSUPPORTED'],
    ])('preserves the direct diagnostic in a valid wire root: %s', (field, leaf, code) => {
        const schema = { type: 'object', properties: {}, additionalProperties: false, ...field };
        const direct = compileToolParameters(schema);
        expect(direct).toMatchObject({ ok: false, issue: { code, path: '$' + leaf } });
        if (direct.ok) throw Error('Expected a declaration failure');
        expect(() => captureViewTypes(viewTypeWith(schema), SNAPSHOT_RECEIVE_LIMITS)).toThrow(expect.objectContaining({
            code, path: '$.viewTypes[0].tools[0].inputSchema' + leaf, message: direct.issue.message,
        }));
    });

    it('reports the wire Tool declaration budget separately from malformed frame data', () => {
        const schema = { type: 'object', properties: {}, additionalProperties: false, description: 'x'.repeat(70 * 1024) };
        const direct = compileToolParameters(schema);
        expect(direct).toMatchObject({ ok: false, issue: { code: 'PARAMETER_DECLARATION_CAPACITY' } });
        if (direct.ok) throw Error('Expected a declaration capacity failure');
        expect(() => captureViewTypes(viewTypeWith(schema), SNAPSHOT_RECEIVE_LIMITS)).toThrow(expect.objectContaining({
            code: 'TOOL_SCHEMA_CAPACITY', message: direct.issue.message,
            path: '$.viewTypes[0].tools[0].inputSchema' + direct.issue.path.slice(1),
        }));
    });

});
