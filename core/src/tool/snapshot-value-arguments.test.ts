import { expect, it, vi } from 'vitest';
import { createSnapshotCore } from '../snapshot/store.js';
import { refKey, INVOCATION_INPUT_LIMITS, EXECUTION_ALLOCATION_LIMITS } from '../snapshot/snapshot-support.js';
import { copyJson, copyWireJson, checkWireJson, utf8Size } from '../snapshot/json.js';
import type { JsonObject, JsonValue, StoredRef } from '../snapshot/types.js';
import type { RefSlot } from '../index.js';
import { SNAPSHOT_SCHEMA_VERSION } from '../snapshot/types.js';
import { compileToolParameters } from './tool-parameters.js';
import { prepareViewTypeParameters, refSelectionKey, type SelectedRefGrant } from './snapshot-value-arguments.js';

const body = { email: 'one@example.test', 'display.name': '原值', '0': null };
const item = { type: 'object', properties: { email: { type: 'string' }, 'display.name': { type: 'string' }, '0': { type: 'null' } },
    required: ['email', 'display.name', '0'], additionalProperties: false };
const contact = { 'x-aotui-ref-kind': 'Contact', 'x-aotui-ref-value': item };
const number = { type: 'integer' };
const string = { type: 'string' };
const addr = (path: string) => 'app.list.' + path;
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
            value: payload, valueSchema, ...extra };
    }
    function publish(sequence: number, value: typeof body) {
        const values = [
            ref('people', [value], { type: 'array', items: item }, { refType: 'ContactList', itemType: 'Contact' }),
            ref('plain', [value], { type: 'array', items: item }),
            ref('number', 42, number), ref('secret', 'restricted', string, { scope: 'private' }),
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
        prepare(input: unknown, slots: readonly RefSlot[] = [], visibleRefs: readonly SelectedRefGrant[] = grants, viewInstanceId = 'm:1') {
            const owned = copyJson(input, INVOCATION_INPUT_LIMITS) as Readonly<Record<string, JsonValue>>;
            const source = { snapshot: original, snapshotId: 'sample', refs: visibleRefs === grants ? refs : select(visibleRefs) };
            return prepareViewTypeParameters(new Map([['app', source]]), {
                appId: original.appId, instanceId: 'run', viewId: 'list', viewInstanceId,
            }, contract, owned, slots);
        },
    };
}

it('keeps the whole slot and direct elements on the original Snapshot after an update', () => {
    const f = fixture();
    try {
        f.publish(2, { ...body, email: 'new@example.test' });
        const result = f.prepare({ items: [addr('people[0].email'), 'literal', addr('people[0]["display.name"]'), addr('people[0]["0"]')],
            nominal: addr('people[0]'), labels: [addr('people[0]')], sealed: [addr('people[0].email'), addr('number')] }, [
            { param: 'sealed', index: 1 }, { param: 'items', index: 3 }, { param: 'nominal' }, { param: 'items', index: 0 },
            { param: 'labels', index: 0 }, { param: 'items', index: 2 }, { param: 'sealed', index: 0 },
        ]);
        expect(result).toMatchObject({ status: 'prepared', effectiveArgs: {
            items: [body.email, 'literal', body['display.name'], null], nominal: body, labels: [body], sealed: [body.email, 42],
        } });
        if (result.status !== 'prepared') throw Error(result.issue.code);
        expect(result.refSources.map(source => [source.param, source.index])).toEqual([
            ['items', 0], ['items', 2], ['items', 3], ['labels', 0], ['nominal', undefined], ['sealed', 0], ['sealed', 1],
        ]);
        expect(result.refSources.every(source => source.snapshotId === 'sample')).toBe(true);
        expect(Object.isFrozen(result.effectiveArgs.nominal)).toBe(true);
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
        const slot = { param: 'items', index: 1 };
        const result = f.prepare({ ordinary: '$ref.app.list.people', items: ['$$ref.x', addr('people[0].email')] }, [slot]);
        expect(result).toMatchObject({
            status: 'prepared', effectiveArgs: { ordinary: '$ref.app.list.people', items: ['$$ref.x', body.email] },
            refSources: [{ ...slot, address: 'app.list.people[0].email', value: body.email }],
        });
        expect(f.prepare({ items: addr('encoded') }, [{ param: 'items' }])).toMatchObject({
            status: 'prepared', effectiveArgs: { items: ['$ref.app.list.secret', '$$ref.keep'] },
            refSources: [{ param: 'items', address: addr('encoded') }],
        });
    } finally { f.close(); }
});
it.each([
    [{ nominal: body }, [], 'REF_TYPE_MISMATCH'],
    [{ nominal: addr('plain[0]') }, [{ param: 'nominal' }], 'REF_TYPE_MISMATCH'],
    [{ nominal: [addr('people[0]')] }, [{ param: 'nominal', index: 0 }], 'TOOL_INVALID_ARGS'],
    [{ nominal: addr('people[0].email') }, [{ param: 'nominal' }], 'REF_TYPE_MISMATCH'],
    [{ labels: [addr('plain[0]')] }, [{ param: 'labels', index: 0 }], 'REF_TYPE_MISMATCH'],
    [{ labels: [addr('people[0]'), body] }, [{ param: 'labels', index: 0 }], 'REF_TYPE_MISMATCH'],
    [{ labels: addr('plain') }, [{ param: 'labels' }], 'TOOL_INVALID_ARGS'],
    [{ labels: addr('people') }, [{ param: 'labels' }], 'TOOL_INVALID_ARGS'],
    [{ text: addr('people[0]') }, [{ param: 'text' }], 'REF_VALUE_UNSUPPORTED'],
    [{ text: addr('people[2].email') }, [{ param: 'text' }], 'REF_TARGET_UNSUPPORTED'],
    [{ text: addr('people[0][0]') }, [{ param: 'text' }], 'REF_TARGET_UNSUPPORTED'],
    [{ text: '$ref.' + addr('number') }, [{ param: 'text' }], 'TOOL_INVALID_ARGS'],
    [{ text: addr('unlisted') }, [{ param: 'text' }], 'REF_NOT_VISIBLE'],
    [{}, [{ param: 'missing' }], 'TOOL_INVALID_ARGS'],
    [{ ordinary: 5 }, [{ param: 'ordinary' }], 'TOOL_INVALID_ARGS'],
    [{ ordinary: addr('number') }, [{ param: 'ordinary', index: 0 }], 'TOOL_INVALID_ARGS'],
    [{ items: [addr('number')] }, [{ param: 'items', index: 1 }], 'TOOL_INVALID_ARGS'],
    [{ items: [addr('number')] }, [{ param: 'items', index: -1 }], 'TOOL_INVALID_ARGS'],
    [{ items: [addr('number')] }, [{ param: 'items' }, { param: 'items', index: 0 }], 'TOOL_INVALID_ARGS'],
    [{ text: addr('secret') }, [{ param: 'text' }, { param: 'text' }], 'TOOL_INVALID_ARGS'],
    [{ ordinary: addr('wideA'), items: Array(240).fill(addr('wideB')) }, [
        { param: 'ordinary' }, ...Array.from({ length: 240 }, (_, index) => ({ param: 'items', index })),
    ], 'REF_ARGUMENT_BUDGET_EXCEEDED'],
] as const)('rejects unavailable or invalid parameters before dispatch %#', (input, slots, code) => {
    const f = fixture();
    try { expect(f.prepare(input, slots)).toMatchObject({ status: 'rejected', issue: { code } }); }
    finally { f.close(); }
});
it('accepts a complete expanded input beyond the retired per-Ref derived quota', () => {
    const f = fixture();
    try {
        const result = f.prepare({ ordinary: addr('wideA'), items: [addr('wideB')] }, [{ param: 'ordinary' }, { param: 'items', index: 0 }]);
        expect(result).toMatchObject({ status: 'prepared', effectiveArgs: { ordinary: '字'.repeat(116_000), items: ['字'.repeat(116_000)] } });
    } finally { f.close(); }
});
it('checks exact receiver identities for a private Ref and a Host allowlist', () => {
    const f = fixture();
    const slots = [{ param: 'text' }];
    try {
        expect(f.prepare({ text: addr('secret') }, slots)).toMatchObject({ status: 'prepared', effectiveArgs: { text: 'restricted' } });
        expect(f.prepare({ text: addr('secret') }, slots, f.grants, 'another-mount')).toMatchObject({
            status: 'rejected', issue: { code: 'TOOL_PERMISSION_DENIED' },
        });
        const grant = { ...f.grants.find(ref => ref.refId === 'secret')!, consumers: [{
            appId: f.original.appId, instanceId: 'new-run', viewId: 'list', viewInstanceId: 'm:1',
        }] };
        expect(f.prepare({ text: addr('secret') }, slots, [grant])).toMatchObject({ status: 'rejected', issue: { code: 'REF_NOT_VISIBLE' } });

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
