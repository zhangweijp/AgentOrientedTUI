import { expect, it, vi } from 'vitest';
import { createSnapshotCore } from '../snapshot/store.js';
import { refKey, INVOCATION_INPUT_LIMITS, EXECUTION_ALLOCATION_LIMITS } from '../snapshot/snapshot-support.js';
import { copyJson, copyWireJson, checkWireJson, utf8Size } from '../snapshot/json.js';
import type { JsonObject, JsonValue, StoredRef } from '../snapshot/types.js';
import { SNAPSHOT_SCHEMA_VERSION } from '../snapshot/types.js';
import { compileToolParameters } from './tool-parameters.js';
import { normalizeRefSlots, prepareViewTypeParameters, refSelectionKey, type SelectedRefGrant } from './snapshot-value-arguments.js';

const body = { email: 'one@example.test', 'display.name': '原值', '0': null };
const item = { type: 'object', properties: { email: { type: 'string' }, 'display.name': { type: 'string' }, '0': { type: 'null' } },
    required: ['email', 'display.name', '0'], additionalProperties: false };
const number = { type: 'integer' };
const string = { type: 'string' };
const addr = (path: string) => 'app.list.' + path;
function fixture() {
    const core = createSnapshotCore({ appId: 'app', instanceId: 'run' });
    const schema = compileToolParameters({ type: 'object', properties: {
        ordinary: {}, items: { type: 'array', items: {} }, contact: item,
        labels: { type: 'array', items: item }, text: string, number,
        sealed: { type: 'array', items: false, minItems: 2, prefixItems: [string, number] },
    }, additionalProperties: false });
    if (!schema.ok) throw Error(schema.issue.message);
    const contract = schema.contract;
    const tool = { id: JSON.stringify(['app', 'list', 'take']), name: 'take', viewType: 'list',
        multiplicity: 'single' as const, description: 'Select a value', inputSchema: contract.schema };
    function ref(id: string, payload: JsonValue, valueSchema: JsonObject): StoredRef {
        return { id, ownerViewId: 'list', ownerViewInstanceId: 'm:1',
            value: payload, valueSchema };
    }
    function publish(sequence: number, value: typeof body) {
        const values = [
            ref('people', [value], { type: 'array', items: item }),
            ref('plain', [value], { type: 'array', items: item }),
            ref('number', 42, number), ref('secret', 'restricted', string),
            ref('wideA', '字'.repeat(116_000), string), ref('wideB', '字'.repeat(116_000), string),
            ref('encoded', ['$ref.app.list.secret', '$$ref.keep'], { type: 'array', items: string }),
        ];
        const result = core.committer.accept({ schemaVersion: SNAPSHOT_SCHEMA_VERSION, appId: 'app', instanceId: 'run',
            sourceEpoch: sequence,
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
        prepare(input: unknown, slots: readonly string[] = [], visibleRefs: readonly SelectedRefGrant[] = grants, viewInstanceId = 'm:1') {
            const owned = copyJson(input, INVOCATION_INPUT_LIMITS) as Readonly<Record<string, JsonValue>>;
            const source = { snapshot: original, snapshotId: 'sample', refs: visibleRefs === grants ? refs : select(visibleRefs) };
            const targets = normalizeRefSlots(slots, INVOCATION_INPUT_LIMITS.maxApproxBytes);
            if (targets.status === 'rejected') return targets;
            return prepareViewTypeParameters(new Map([['app', source]]), {
                appId: original.appId, instanceId: 'run', viewId: 'list', viewInstanceId,
            }, contract, owned, targets.slots);
        },
    };
}

it('keeps the whole slot and direct elements on the original Snapshot after an update', () => {
    const f = fixture();
    try {
        f.publish(2, { ...body, email: 'new@example.test' });
        const result = f.prepare({ items: [addr('people[0].email'), 'literal', addr('people[0]["display.name"]'), addr('people[0]["0"]')],
            contact: addr('people[0]'), labels: [addr('people[0]')], sealed: [addr('people[0].email'), addr('number')] }, [
            'sealed[1]', 'items[3]', 'contact', 'items[0]',
            'labels[0]', 'items[2]', 'sealed[0]',
        ]);
        expect(result).toMatchObject({ status: 'prepared', effectiveArgs: {
            items: [body.email, 'literal', body['display.name'], null], contact: body, labels: [body], sealed: [body.email, 42],
        } });
        if (result.status !== 'prepared') throw Error(result.issue.code);
        expect(result.refSources.map(source => source.targetPath)).toEqual([
            ['contact'], ['items', 0], ['items', 2], ['items', 3], ['labels', 0], ['sealed', 0], ['sealed', 1],
        ]);
        expect(result.refSources.every(source => source.snapshotId === 'sample')).toBe(true);
        expect(Object.isFrozen(result.effectiveArgs.contact)).toBe(true);
        expect(Object.isFrozen(result.effectiveArgs.items)).toBe(true);
        expect(f.core.store.inspect().activeHolds).toBe(1);
    } finally { f.close(); }
});
it('preserves every unmarked string and nested business value', () => {
    const f = fixture();
    try {
        const addressText = '$ref.' + addr('secret');
        const args = {
            ordinary: { $ref: '#/defs/User', list: [addressText, '$' + addressText] },
            items: ['$HOME', '$100', '$$HOME', '$.items[0].name', '$.ajax(opts)', 'body ' + addressText,
                '$$ref.x', '$$$ref.x', '$$$$ref.x', [addressText]],
            text: addressText,
        };
        expect(f.prepare(args)).toMatchObject({ status: 'prepared', refSources: [], effectiveArgs: args });
        expect(f.findRef).not.toHaveBeenCalled();
    } finally { f.close(); }
});

it('resolves only the explicitly selected slots and does not reinterpret expanded JSON', () => {
    const f = fixture();
    try {
        const slot = 'items[1]';
        const result = f.prepare({ ordinary: '$ref.app.list.people', items: ['$$ref.x', addr('people[0].email')] }, [slot]);
        expect(result).toMatchObject({
            status: 'prepared', effectiveArgs: { ordinary: '$ref.app.list.people', items: ['$$ref.x', body.email] },
            refSources: [{ targetPath: ['items', 1], address: 'app.list.people[0].email', value: body.email }],
        });
        expect(f.prepare({ items: addr('encoded') }, ['items'])).toMatchObject({
            status: 'prepared', effectiveArgs: { items: ['$ref.app.list.secret', '$$ref.keep'] },
            refSources: [{ targetPath: ['items'], address: addr('encoded') }],
        });
    } finally { f.close(); }
});
it.each([
    [{ contact: [addr('people[0]')] }, ['contact[0]'], 'TOOL_INVALID_ARGS'],
    [{ contact: addr('people[0].email') }, ['contact'], 'REF_VALUE_UNSUPPORTED'],
    [{ text: addr('people[0]') }, ['text'], 'REF_VALUE_UNSUPPORTED'],
    [{ text: addr('people[2].email') }, ['text'], 'REF_TARGET_UNSUPPORTED'],
    [{ text: addr('people[0][0]') }, ['text'], 'REF_TARGET_UNSUPPORTED'],
    [{ text: '$ref.' + addr('number') }, ['text'], 'TOOL_INVALID_ARGS'],
    [{ text: addr('unlisted') }, ['text'], 'REF_NOT_VISIBLE'],
    [{}, ['missing'], 'TOOL_INVALID_ARGS'],
    [{ ordinary: 5 }, ['ordinary'], 'TOOL_INVALID_ARGS'],
    [{ ordinary: addr('number') }, ['ordinary[0]'], 'TOOL_INVALID_ARGS'],
    [{ items: [addr('number')] }, ['items[1]'], 'TOOL_INVALID_ARGS'],
    [{ items: [addr('number')] }, ['items[-1]'], 'TOOL_INVALID_ARGS'],
    [{ items: [addr('number')] }, ['items', 'items[0]'], 'TOOL_INVALID_ARGS'],
    [{ text: addr('secret') }, ['text', 'text'], 'TOOL_INVALID_ARGS'],
    [{ ordinary: addr('wideA'), items: Array(240).fill(addr('wideB')) }, [
        'ordinary', ...Array.from({ length: 240 }, (_, index) => 'items[' + index + ']'),
    ], 'REF_ARGUMENT_BUDGET_EXCEEDED'],
] as const)('rejects unavailable or invalid parameters before dispatch %#', (input, slots, code) => {
    const f = fixture();
    try { expect(f.prepare(input, slots)).toMatchObject({ status: 'rejected', issue: { code } }); }
    finally { f.close(); }
});
it('accepts a complete expanded input beyond the retired per-Ref derived quota', () => {
    const f = fixture();
    try {
        const result = f.prepare({ ordinary: addr('wideA'), items: [addr('wideB')] }, ['ordinary', 'items[0]']);
        expect(result).toMatchObject({ status: 'prepared', effectiveArgs: { ordinary: '字'.repeat(116_000), items: ['字'.repeat(116_000)] } });
    } finally { f.close(); }
});
it('checks exact receiver identities for a Host allowlist', () => {
    const f = fixture();
    const slots = ['text'];
    try {
        expect(f.prepare({ text: addr('secret') }, slots)).toMatchObject({ status: 'prepared', effectiveArgs: { text: 'restricted' } });
        expect(f.prepare({ text: addr('secret') }, slots, f.grants, 'another-mount')).toMatchObject({ status: 'prepared' });
        const grant = { ...f.grants.find(ref => ref.refId === 'secret')!, consumers: [{
            appId: f.original.appId, instanceId: 'new-run', viewId: 'list', viewInstanceId: 'm:1',
        }] };
        expect(f.prepare({ text: addr('secret') }, slots, [grant])).toMatchObject({ status: 'rejected', issue: { code: 'REF_NOT_VISIBLE' } });

    } finally { f.close(); }
});
it('expands nested selectors at each occurrence without changing a shared literal branch', () => {
    const f = fixture();
    const key = 'z'.repeat(4097);
    const shared = { person: addr('people[0]'), amount: addr('number') };
    const args = { ordinary: { first: shared, second: shared, '0': { '': addr('number') },
        orders: [{ items: [0, 1, { product: addr('people[0].email') }] }],
        matrix: [[0], [2, addr('number')]], ['a.b']: addr('number'), ['含"引号']: addr('number'), [key]: addr('number') } };
    const slots = ['ordinary.first.person', 'ordinary.first.amount', 'ordinary["0"][""]',
        'ordinary.orders[0].items[2].product', 'ordinary.matrix[1][1]', 'ordinary["a.b"]',
        'ordinary[' + JSON.stringify('含"引号') + ']', 'ordinary.' + key];
    try {
        const result = f.prepare(args, slots);
        expect(result).toMatchObject({ status: 'prepared', effectiveArgs: { ordinary: {
            ...args.ordinary,
            first: { person: body, amount: 42 }, second: shared, '0': { '': 42 },
            orders: [{ items: [0, 1, { product: body.email }] }], matrix: [[0], [2, 42]],
            'a.b': 42, ['含"引号']: 42, [key]: 42,
        } } });
        expect(args.ordinary.first).toBe(args.ordinary.second);
        expect(shared).toEqual({ person: addr('people[0]'), amount: addr('number') });
        if (result.status !== 'prepared') throw Error(result.issue.message);
        expect(result.refSources.find(source => source.address.endsWith('.email'))).toMatchObject({
            path: [0, 'email'], targetPath: ['ordinary', 'orders', 0, 'items', 2, 'product'],
        });
        for (const target of ['ordinary[0]', 'ordinary.matrix["1"]', 'ordinary.matrix[1][3]', '.ordinary', '[0]', '',
            'ordinary.first.missing', 'ordinary.orders[01]']) {
            expect(f.prepare(args, [target])).toMatchObject({ status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS' } });
        }
        for (const paths of [
            ['ordinary.first.person', 'ordinary.first', 'ordinary.first0'],
            ['ordinary.first', 'ordinary.first0', 'ordinary["first"].person'],
            ['ordinary.first.person', 'ordinary.first["person"]'],
        ]) expect(f.prepare(args, paths)).toMatchObject({ status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS' } });
    } finally { f.close(); }
});

it('measures Command JSON wire bytes before allocating encoded data', () => {
    const raw = { '中文': '\\\"汉字\n'.repeat(500) + '😀\u001b\ufffe' };
    const bytes = utf8Size(JSON.stringify(raw));
    const captured = copyWireJson(raw, { ...INVOCATION_INPUT_LIMITS, maxCanonicalBytes: bytes });
    expect(captured).toEqual(raw);
    expect(captured).not.toBe(raw);
    expect(() => copyWireJson(raw, { ...INVOCATION_INPUT_LIMITS, maxCanonicalBytes: bytes - 1 })).toThrow(/Encoded JSON/);
    expect(() => checkWireJson(captured, { ...EXECUTION_ALLOCATION_LIMITS, maxCanonicalBytes: bytes })).not.toThrow();
    expect(() => checkWireJson(captured, { ...EXECUTION_ALLOCATION_LIMITS, maxCanonicalBytes: bytes - 1 })).toThrow(/Encoded JSON/);
    expect(() => copyWireJson({ bad: '\uD800' }, { ...INVOCATION_INPUT_LIMITS, maxCanonicalBytes: bytes })).toThrow(/well-formed Unicode/);
});
