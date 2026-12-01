import { expect, it, vi } from 'vitest';
import { createSnapshotCore } from '../snapshot/store.js';
import { refKey, INVOCATION_INPUT_LIMITS, EXECUTION_ALLOCATION_LIMITS } from '../snapshot/snapshot-support.js';
import { copyJson, copyWireJson, checkWireJson, utf8Size } from '../snapshot/json.js';
import type { JsonObject, JsonValue, StoredRef } from '../snapshot/types.js';
import { SNAPSHOT_SCHEMA_VERSION } from '../snapshot/types.js';
import { compileToolParameters } from './tool-parameters.js';
import { prepareViewTypeParameters, refSelectionKey, type SelectedRefGrant } from './snapshot-value-arguments.js';

const body = { email: 'one@example.test', 'display.name': '原值', '0': null };
const item = { type: 'object', properties: { email: { type: 'string' }, 'display.name': { type: 'string' }, '0': { type: 'null' } },
    required: ['email', 'display.name', '0'], additionalProperties: false };
const contact = { 'x-aotui-ref-kind': 'Contact', 'x-aotui-ref-value': item };
const number = { type: 'integer' };
const string = { type: 'string' };
const addr = (path: string) => '$ref.app.list.' + path;
function fixture() {
    const core = createSnapshotCore({ appId: 'app', instanceId: 'run' });
    const schema = compileToolParameters({ type: 'object', properties: {
        ordinary: {}, items: { type: 'array', items: {} }, nominal: contact,
        labels: { type: 'array', items: contact }, text: string, number,
        sealed: { type: 'array', items: false, minItems: 2, prefixItems: [string, number] },
    }, additionalProperties: false });
    if (!schema.ok) throw Error(schema.issue.message);
    const contract = schema.contract;
    const tool = { id: JSON.stringify(['app', 'list', 'take']), name: 'take', viewType: 'list',
        multiplicity: 'single' as const, description: 'Select a value', inputSchema: contract.schema };
    function ref(id: string, payload: JsonValue, valueSchema: JsonObject, extra: Partial<StoredRef> = {}): StoredRef {
        return { id, ownerViewId: 'list', ownerViewInstanceId: 'm:1', refType: 'Contact', scope: 'protected',
            target: { kind: 'snapshot-value', payload }, valueSchema, ...extra };
    }
    function publish(sequence: number, value: typeof body) {
        const values = [
            ref('people', [value], { type: 'array', items: item }, { refType: 'ContactList', itemType: 'Contact' }),
            ref('plain', [value], { type: 'array', items: item }),
            ref('number', 42, number), ref('secret', 'restricted', string, { scope: 'private' }),
            ref('wideA', '字'.repeat(116_000), string), ref('wideB', '字'.repeat(116_000), string),
        ];
        const result = core.committer.accept({ schemaVersion: SNAPSHOT_SCHEMA_VERSION, appId: 'app', instanceId: 'run',
            sourceEpoch: sequence, capturedAt: 1,
            views: [{ id: 'list', type: 'list', viewInstanceId: 'm:1', name: 'List', body: 'Contacts', canClose: false, toolIds: [tool.id] }],
            refs: Object.fromEntries(values.map(ref => [refKey('list', 'm:1', ref.id), ref])),
            tools: { [tool.id]: tool },
        }, sequence === 1 ? [{ name: 'list', multiplicity: 'single', contextual: false, hasClose: false, id: 'list', tools: [{ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }] }] : undefined);
        if (result.status === 'rejected') throw Error(result.issue.message);
        return result.snapshot;
    }
    const original = publish(1, body);
    const held = core.store.acquire(original.id);
    if (held.status !== 'acquired') throw Error(held.issue.code);
    const grants = Object.values(original.refs).map(ref => ({ refId: ref.id, viewId: 'list', viewInstanceId: 'm:1' }));
    const select = (grants: readonly SelectedRefGrant[]) => new Map(grants.map(grant => [refSelectionKey(grant.viewId, grant.refId), grant]));
    const refs = select(grants);
    const findRef = vi.spyOn(refs, 'get');
    return {
        publish, original, core, findRef, grants, close() { held.hold.release(); core.lifecycle.dispose(); },
        prepare(input: unknown, visibleRefs: readonly SelectedRefGrant[] = grants, viewInstanceId = 'm:1') {
            const owned = copyJson(input, INVOCATION_INPUT_LIMITS) as Readonly<Record<string, JsonValue>>;
            const source = { snapshot: original, snapshotId: 'sample', refs: visibleRefs === grants ? refs : select(visibleRefs) };
            return prepareViewTypeParameters(new Map([['app', source]]), {
                appId: original.appId, instanceId: 'run', viewId: 'list', viewInstanceId,
            }, contract, owned);
        },
    };
}

it('keeps the whole slot and direct elements on the original Snapshot after an update', () => {
    const f = fixture();
    try {
        f.publish(2, { ...body, email: 'new@example.test' });
        const result = f.prepare({ items: [addr('people[0].email'), 'literal', addr('people[0]["display.name"]'), addr('people[0]["0"]')],
            nominal: addr('people[0]'), labels: [addr('people[0]')], sealed: [addr('people[0].email'), addr('number')] });
        expect(result).toMatchObject({ status: 'prepared', effectiveArgs: {
            items: [body.email, 'literal', body['display.name'], null], nominal: body, labels: [body], sealed: [body.email, 42],
        } });
        if (result.status !== 'prepared') throw Error(result.issue.code);
        expect(result.refSources.map(source => [source.param, source.index])).toEqual([
            ['items', 0], ['items', 2], ['items', 3], ['nominal', undefined], ['labels', 0], ['sealed', 0], ['sealed', 1],
        ]);
        expect(result.refSources.every(source => source.snapshotId === 'sample')).toBe(true);
        expect(Object.isFrozen(result.effectiveArgs.nominal)).toBe(true);
        expect(Object.isFrozen(result.effectiveArgs.items)).toBe(true);
        expect(f.core.store.inspect().activeHolds).toBe(1);
    } finally { f.close(); }
});
it('recognizes only the reserved complete prefix and decodes literal selection once', () => {
    const f = fixture();
    try {
        const literals = ['$HOME', '$100', '$$HOME', '$.items[0].name', '$.ajax(opts)', 'body ' + addr('secret')];
        const nested = { $ref: '#/defs/User', list: [addr('secret'), '$' + addr('secret')] };
        const result = f.prepare({ ordinary: nested, items: [...literals, '$$ref.x', '$$$ref.x', '$$$$ref.x', [addr('secret')]],
            text: '$$$ref.x' });
        expect(result).toMatchObject({ status: 'prepared', refSources: [], effectiveArgs: {
            ordinary: nested, items: [...literals, '$ref.x', '$$ref.x', '$$$ref.x', [addr('secret')]], text: '$$ref.x',
        } });
        expect(f.findRef).not.toHaveBeenCalled();
    } finally { f.close(); }
});
it.each([
    [{ nominal: body }, 'REF_TYPE_MISMATCH'],
    [{ nominal: addr('plain[0]') }, 'REF_TYPE_MISMATCH'],
    [{ nominal: addr('people[0].email') }, 'REF_TYPE_MISMATCH'],
    [{ labels: [addr('plain[0]')] }, 'REF_TYPE_MISMATCH'],
    [{ labels: addr('plain') }, 'TOOL_INVALID_ARGS'],
    [{ labels: addr('people') }, 'TOOL_INVALID_ARGS'],
    [{ text: addr('people[0]') }, 'REF_VALUE_UNSUPPORTED'],
    [{ text: addr('people[2].email') }, 'REF_TARGET_UNSUPPORTED'],
    [{ text: addr('people[0][0]') }, 'REF_TARGET_UNSUPPORTED'],
    [{ text: '$ref.not-an-address' }, 'TOOL_INVALID_ARGS'],
    [{ text: addr('unlisted') }, 'REF_NOT_VISIBLE'],
    [{ ordinary: addr('wideA'), items: Array(240).fill(addr('wideB')) }, 'REF_ARGUMENT_BUDGET_EXCEEDED'],
] as const)('rejects unavailable or invalid parameters before dispatch %#', (input, code) => {
    const f = fixture();
    try { expect(f.prepare(input)).toMatchObject({ status: 'rejected', issue: { code } }); }
    finally { f.close(); }
});
it('accepts a complete expanded input beyond the retired per-Ref derived quota', () => {
    const f = fixture();
    try {
        const result = f.prepare({ ordinary: addr('wideA'), items: [addr('wideB')] });
        expect(result).toMatchObject({ status: 'prepared', effectiveArgs: { ordinary: '字'.repeat(116_000), items: ['字'.repeat(116_000)] } });
    } finally { f.close(); }
});
it('checks exact receiver identities for a private Ref and a Host allowlist', () => {
    const f = fixture();
    try {
        expect(f.prepare({ text: addr('secret') })).toMatchObject({ status: 'prepared', effectiveArgs: { text: 'restricted' } });
        expect(f.prepare({ text: addr('secret') }, f.grants, 'another-mount')).toMatchObject({
            status: 'rejected', issue: { code: 'TOOL_PERMISSION_DENIED' },
        });
        const grant = { ...f.grants.find(ref => ref.refId === 'secret')!, consumers: [{
            appId: f.original.appId, instanceId: 'new-run', viewId: 'list', viewInstanceId: 'm:1',
        }] };
        expect(f.prepare({ text: addr('secret') }, [grant])).toMatchObject({ status: 'rejected', issue: { code: 'REF_NOT_VISIBLE' } });

    } finally { f.close(); }
});
it('measures Command JSON wire bytes before allocating encoded data', () => {
    const raw = { '中文': '\\\"汉字\n'.repeat(500) + '\uD800' };
    const bytes = utf8Size(JSON.stringify(raw));
    const captured = copyWireJson(raw, { ...INVOCATION_INPUT_LIMITS, maxCanonicalBytes: bytes });
    expect(captured).toEqual(raw);
    expect(captured).not.toBe(raw);
    expect(() => copyWireJson(raw, { ...INVOCATION_INPUT_LIMITS, maxCanonicalBytes: bytes - 1 })).toThrow(/Encoded JSON/);
    expect(() => checkWireJson(captured, { ...EXECUTION_ALLOCATION_LIMITS, maxCanonicalBytes: bytes })).not.toThrow();
    expect(() => checkWireJson(captured, { ...EXECUTION_ALLOCATION_LIMITS, maxCanonicalBytes: bytes - 1 })).toThrow(/Encoded JSON/);
});
