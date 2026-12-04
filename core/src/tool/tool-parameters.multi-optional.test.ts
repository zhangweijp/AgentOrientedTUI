import { afterEach, describe, expect, it } from 'vitest';
import { SNAPSHOT_SCHEMA_VERSION } from '../snapshot/types.js';
import { canonicalJson, compileToolParameters, utf8Size, type AppObservation, type JsonObject, type RefSlot } from '../index.js';
import { createAppInteraction, createSnapshotCore, createTurnCoordinator } from '../host.js';
import { createViewOwnedTools } from '../producer.js';
import { refKey } from '../snapshot/snapshot-support.js';
import { prepareViewTypeParameters, refSelectionKey } from './snapshot-value-arguments.js';
import { prepareMountedFrame } from './view-owned-tools.js';

const ref = (kind = 'Note', payload: any = { type: 'object' }) => ({
    'x-aotui-ref-kind': kind, 'x-aotui-ref-value': payload });
const list = () => ref('Note[]', { type: 'array', items: { type: 'object' } });
const notes = [{ id: 'n1', title: 'First', meta: { rank: 1 } }, { id: 'n2', title: 'Second', meta: { rank: 2 } }];
const aSlot = { param: 'a' };
const bothSlots = [aSlot, { param: 'b' }];
const addresses = { a: 'app.aa_1.a', b: 'app.aa_1.b' };
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
function frozen(value: any): void {
    if (value !== null && typeof value === 'object') {
        expect(Object.isFrozen(value)).toBe(true);
        for (const child of Object.values(value)) frozen(child);
    }
}
function fixture(fields: Record<string, any> = { a: ref(), b: ref() }, required = Object.keys(fields),
    values: Record<string, any> = { a: notes[0], b: notes[1] }, kinds: Record<string, string> = {}) {
    const schema = { type: 'object', properties: { ...fields, ordinary: { type: 'string', enum: ['keep'], default: 'keep' } },
        required, additionalProperties: false };
    const compiled = compileToolParameters(schema);
    if (!compiled.ok) throw Error(JSON.stringify(compiled.issue));
    const { contract } = compiled;
    const core = createSnapshotCore({ appId: 'app', instanceId: 'run' }), registry = createViewOwnedTools('app', 'run');
    cleanup.push(() => { registry.dispose(); core.lifecycle.dispose(); });
    const entries: any[] = [], dispatches: any[] = [], projected: string[] = [];
    registry.defineViewTypes([{ name: 'NoteView', multiplicity: 'multiple', idPrefix: 'aa', contextual: false, tools: [{
        name: 'inspect', description: 'Inspect refs', inputSchema: schema, execute(args) {
            frozen(args); entries.push(args);
            return { success: true, data: { message: 'Recorded.' } };
        },
    }] }]);
    const plan = prepareMountedFrame(registry, [{ key: 'note', type: 'NoteView' }]);
    plan.accept();
    const [view] = plan.instances, [tool] = plan.tools;
    const receiver = {viewId:view.viewId,viewInstanceId:view.viewInstanceId};
    let seq = 0;
    const visible = Object.keys(values).map(id => ({ refId: id, viewId: view.viewId, viewInstanceId: view.viewInstanceId }));
    function publish(next = values) {
        const n = ++seq;
        const result = core.committer.accept({ schemaVersion: SNAPSHOT_SCHEMA_VERSION, appId: 'app', instanceId: 'run', sourceEpoch: n,
            views: [{ toolIds: view.toolIds, canClose: view.canClose, id: view.viewId, type: view.viewType, viewInstanceId: view.viewInstanceId, name: 'Notes', body: 'Current notes ' + n }],
            refs: Object.fromEntries(Object.entries(next).map(([id, payload]) => [refKey(view.viewId, view.viewInstanceId, id), { scope: 'protected',
                id, ownerViewId: view.viewId, ownerViewInstanceId: view.viewInstanceId, valueSchema: Array.isArray(payload) ? { type: 'array', items: {} } : { type: 'object' },
                refType: kinds[id] ?? fields[id]?.['x-aotui-ref-kind'] ?? 'Note', value: payload,
            }])), tools: { [tool.id]: tool } }, n === 1 ? registry.viewTypes() : undefined);
        expect(result.status, JSON.stringify(result)).toBe('published');
        if (result.status !== 'published') throw Error('Publication failed'); return result.snapshot;
    }
    const original = publish();
    const turns = createTurnCoordinator();
    const client = createAppInteraction(core.store, { now: () => 0, appId: 'app', instanceId: 'run', policy: {
        project({ source }) {
            projected.push(source.id);
            return { refs: Object.values(source.refs).map(r => ({ viewId: r.ownerViewId, refId: r.id })),
                views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), closeViewIds: [] };
        },
        authorize: () => true, canReadReceipt: () => true,
    }, execution: { retain() {
        return { retainExecution: () => () => {}, release() {}, execution: {
            resolve: source => source.kind === 'tool' ? { execute: context => {
                dispatches.push(context);
                return registry.invokeTypeTool(source.tool, source.receiver, context.effectiveArgs);
            } } : null,
        } };
    } } });
    cleanup.push(async () => {
        turns.close();
        client.close(); await client.whenClosed(); registry.dispose(); core.lifecycle.dispose();
        expect(client.inspect()).toMatchObject({ closed: true });
        expect(registry.inspect()).toMatchObject({ state: 'disposed', views: 0 });
        expect(core.store.inspect().activeHolds).toBe(0);
    });
    const sources = new Map([['app', { snapshot: original, snapshotId: 'argument-fixture-sample',
        refs: new Map(visible.map(grant => [refSelectionKey(grant.viewId, grant.refId), grant])),
    }]]);
    function prepare(args: any, slots?: readonly RefSlot[]) {
        return prepareViewTypeParameters(sources, { appId: original.appId, instanceId: 'run', ...receiver }, contract, args, slots);
    }
    function prepared(args: any, slots?: readonly RefSlot[]) {
        const p = prepare(args, slots); expect(p.status, JSON.stringify(p)).toBe('prepared');
        if (p.status !== 'prepared') throw Error(p.issue.code); return p;
    }
    async function observe() {
        const turn = turns.beginTurn();
        const observed = await turn.observe([client]);
        if (observed.status !== 'observed') throw new Error(observed.issue.message);
        const app = observed.apps[0]!;
        if (app.status !== 'observed') throw new Error(app.issue.message);
        return { turn, snapshot: app.observation };
    }
    const selection = (snapshot: AppObservation) => ({ appId: snapshot.appId, instanceId: snapshot.instanceId,
        views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [] });
    function adopt({ turn, snapshot }: Awaited<ReturnType<typeof observe>>) {
        const result = turn.adopt({ apps: [selection(snapshot)] });
        if (result.status !== 'adopted') throw new Error(result.issue.message);
        return turn;
    }
    const request = (invocationId: string, args: JsonObject = addresses, refSlots: readonly RefSlot[] = bothSlots) => ({
        kind: 'tool' as const, appId: original.appId, invocationId, toolId: tool.id, viewId: view.viewId, args, refSlots,
    });
    return { core, view, original, publish, entries, dispatches, projected, prepare, prepared, client, turns, observe, selection, adopt, request };
}

describe('sample adoption with object and array Refs', () => {
    it('keeps the original Preparing observation while previewing the latest publication', async () => {
        const f = fixture();
        const original = await f.observe();
        f.publish({ a: notes[1], b: notes[0] });
        expect(await f.client.preview()).toMatchObject({ status: 'previewed', views: [{ body: 'Current notes 2' }] });
        expect(await original.turn.invoke(f.request('not-adopted'))).toMatchObject({ status: 'rejected', admitted: false });
        expect(f.entries).toHaveLength(0);
        expect(await f.adopt(original).invoke(f.request('original'))).toMatchObject({ status: 'completed', admitted: true });
        expect(f.entries).toEqual([{ a: notes[0], b: notes[1] }]);
        const fresh = await f.observe();
        expect(fresh.turn.adopt({ apps: [] })).toMatchObject({ status: 'adopted' });
        expect(await fresh.turn.invoke(f.request('empty-turn'))).toMatchObject({ status: 'rejected', admitted: false });
    });
    it('switches the selected original refs only on adoption and keeps the first receipt readable', async () => {
        const f = fixture({ a: ref(), b: list() }, ['a', 'b'], { a: notes[0], b: notes });
        const first = await f.observe(), old = f.adopt(first);
        f.publish({ a: notes[1], b: [notes[1]] });
        const next = await f.observe();
        expect(await old.invoke(f.request('before-adopt'))).toMatchObject({ status: 'completed', admitted: true });
        expect(f.entries[0]).toMatchObject({ a: notes[0], b: notes });
        const current = f.adopt(next);
        expect(await old.invoke(f.request('stale'))).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TURN_NOT_ACTIVE' } });
        expect(f.entries).toHaveLength(1);
        expect(await f.client.readReceipt('before-adopt')).toMatchObject({ status: 'completed', admitted: true });
        expect(f.entries).toHaveLength(1); // A receipt remains readable; it does not execute again.
        expect(await current.invoke(f.request('current'))).toMatchObject({ status: 'completed', admitted: true });
        expect(f.entries[1]).toMatchObject({ a: notes[1], b: [notes[1]] });
        expect(first.turn.adopt({ apps: [f.selection(first.snapshot)] })).toMatchObject({ status: 'rejected' });
        expect(f.core.store.getById(f.original.id).status).toBe('rejected');
        expect(f.core.store.inspect()).toMatchObject({ heldSnapshots: 0, heldSnapshotBytes: 0 });
    });

    it('preserves an independent holder and current data while releasing only the superseded source', async () => {
        const f = fixture();
        const first = await f.observe();
        const shared = f.core.store.acquire(f.original.id); if (shared.status !== 'acquired') throw Error('shared holder');
        try {
            f.adopt(first);
            const current = f.publish({ a: notes[1], b: notes[0] });
            f.adopt(await f.observe());
            expect(f.core.store.getById(f.original.id).status).toBe('found');
            expect(f.core.store.getById(current.id).status).toBe('found');
            shared.hold.release(); shared.hold.release();
            expect(f.core.store.getById(f.original.id).status).toBe('rejected');
            expect(f.core.store.getById(current.id).status).toBe('found');
        } finally { shared.hold.release(); }
    });

    it('leaves the original selection active after failed adoption and Preparing Turn release', async () => {
        const f = fixture();
        const old = f.adopt(await f.observe());
        f.publish({ a: notes[1], b: notes[0] });
        const unadopted = await f.observe();
        const selection = f.selection(unadopted.snapshot);
        expect(unadopted.turn.adopt({ apps: [{ ...selection, views: [{ viewId: 'missing', toolIds: [] }] }] })).toMatchObject({ status: 'rejected' });
        unadopted.turn.release();
        expect(unadopted.turn.adopt({ apps: [selection] })).toMatchObject({ status: 'rejected' });
        expect(await old.invoke(f.request('still-original'))).toMatchObject({ status: 'completed', admitted: true });
        expect(f.entries[0]).toMatchObject({ a: notes[0], b: notes[1] });
        f.client.close();
        const stopped = f.turns.beginTurn();
        expect(await stopped.observe([f.client])).toMatchObject({ status: 'observed', apps: [{ status: 'rejected' }] });
        stopped.release();
        expect(f.core.store.inspect()).toMatchObject({ heldSnapshots: 0, heldSnapshotBytes: 0, activeHolds: 0 });
    });
});

describe('multi/optional: actual registration, original source, and instance invocation', () => {
    it.each([
        ['objects', { a: ref(), b: ref() }, { a: notes[0], b: notes[1] }],
        ['object/list', { a: ref(), b: list() }, { a: notes[0], b: notes }],
        ['lists', { a: list(), b: list() }, { a: notes, b: [] }],
    ])('resolves all %s from the adopted sample and preserves ordinary input', async (_label, fields, values) => {
        const f = fixture(fields as any, ['a', 'b'], values as any);
        const sample = await f.observe(), turn = f.adopt(sample);
        f.publish({ b: [], a: { changed: true } });
        const result = await turn.invoke(f.request('original', { b: addresses.b, a: addresses.a, ordinary: 'keep' }, bothSlots.slice().reverse()));
        expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed', admitted: true });
        expect(f.entries).toEqual([{ ...values as any, ordinary: 'keep' }]); expect(f.dispatches).toHaveLength(1);
        expect(f.dispatches[0].rawArgs).toEqual({ ...addresses, ordinary: 'keep' });
        expect(f.dispatches[0].refSources).toEqual(['a', 'b'].map(param => expect.objectContaining({ param, refId: param,
            refType: (fields as any)[param]['x-aotui-ref-kind'], snapshotId: f.projected[0], viewId: f.view.viewId, viewInstanceId: f.view.viewInstanceId })));
        frozen(f.entries[0]); turn.release();
        expect(await turn.invoke(f.request('released'))).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TURN_NOT_ACTIVE' } });
        expect(f.entries).toHaveLength(1);
    });
    it.each([['optional object', { a: ref() }], ['optional list', { a: list() }],
        ['all optional', { a: ref(), b: list() }]])('leaves %s absent without defaulting', (_label, fields) => {
        const f = fixture(fields as any, [], {}); const p = f.prepared({});
        expect(p.effectiveArgs).toEqual({}); expect(p.refSources).toEqual([]); frozen(p.effectiveArgs);
    });
    it('resolves a present optional list while keeping the absent optional object absent', () => {
        const f = fixture({ a: ref(), b: list(), c: ref() }, ['a'], { a: notes[0], b: notes });
        const p = f.prepared(addresses, bothSlots); expect(p.effectiveArgs).toEqual({ a: notes[0], b: notes });
        expect(Object.hasOwn(p.effectiveArgs, 'c')).toBe(false); expect(p.refSources.map(s => s.param)).toEqual(['a', 'b']); frozen(p.effectiveArgs);
    });
    it('permits the same Ref in compatible fields without acquiring another source lease', () => {
        const f = fixture(); const p = f.prepared({ a: addresses.a, b: addresses.a }, bothSlots); expect(p.effectiveArgs).toEqual({ a: notes[0], b: notes[0] });
        expect(p.effectiveArgs.a).toBe(p.effectiveArgs.b); expect(p.refSources.map(s => s.refId)).toEqual(['a', 'a']);
        expect(f.core.store.inspect().activeHolds).toBe(0);
    });
    it.each([['missing', {}, 'TOOL_INVALID_ARGS'], ['ungranted', { b: 'app.aa_1.missing' }, 'REF_NOT_VISIBLE'],
        ['wrong type', { b: addresses.b }, 'REF_TYPE_MISMATCH'], ['invalid ordinary', { b: addresses.b, ordinary: 'changed' }, 'TOOL_INVALID_ARGS']])
        ('rejects second Ref %s before dispatch or business', async (kind, input, code) => {
            const f = fixture(undefined, undefined, undefined, kind === 'wrong type' ? { b: 'Task' } : {});
            const turn = f.adopt(await f.observe());
            const result = await turn.invoke(f.request('denied', { a: addresses.a, ...input as JsonObject }, kind === 'missing' ? [aSlot] : bothSlots));
            expect(result).toMatchObject({ status: 'rejected', admitted: false, issue: { code } });
            expect(f.dispatches).toEqual([]); expect(f.entries).toEqual([]); turn.release();
            expect(f.core.store.inspect().activeHolds).toBe(0);
        });
    it.each([undefined, null, '', [], {}, 0, false])('rejects present invalid optional value %j rather than skipping it', b => {
        const f = fixture({ a: ref(), b: ref() }, ['a']);
        expect(f.prepare({ a: addresses.a, b }, [aSlot])).toMatchObject({ status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS', path: '$.b', message: expect.stringContaining('not marked as a Ref') } });
        expect(f.core.store.inspect().activeHolds).toBe(0);
    });
});

// Independent arithmetic is used to place combined values on the existing limits.
function measure(value: any) {
    let nodes = 0, depth = 0;
    const walk = (v: any, d: number) => { nodes++; depth = Math.max(depth, d);
        if (Array.isArray(v)) v.forEach(x => walk(x, d + 1));
        else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, d + 1);
    }; walk(value, 0); return { nodes, depth, canonical: utf8Size(canonicalJson(value)) };
}
function nested(n: number): any { let x = {}; while (n--) x = { next: x }; return x; }
function budgetResult(f: ReturnType<typeof fixture>, args: any, slots: readonly RefSlot[], over: boolean) {
    const p = f.prepare(args, slots);
    if (over) expect(p).toMatchObject({ status: 'rejected', issue: { code: 'REF_ARGUMENT_BUDGET_EXCEEDED' } });
    else expect(p.status, JSON.stringify(p)).toBe('prepared');
    expect(f.core.store.inspect().activeHolds).toBe(0);
}
describe('multi/optional: actual execution admission after Ref resolution', () => {
    it.each([true, false])('counts a repeated Ref independently of field order (large first %s)', largeFirst => {
        const large = { text: 'x'.repeat(512 * 1024) };
        const arraySlots = (length: number) => Array.from({ length }, (_, index) => ({ param: 'a', index }));
        const address = addresses.a;
        const f = fixture({ a: {}, b: {} }, [], { a: large });
        budgetResult(f, largeFirst ? { a: Array(200).fill(address), b: 'literal' } :
            { b: 'literal', a: Array(200).fill(address) }, arraySlots(200), true);
        const permitted = f.prepare({ b: 'literal', a: Array(12).fill(address) }, arraySlots(12));
        if (permitted.status !== 'prepared') throw Error(permitted.issue.message);
        expect(permitted.refSources).toHaveLength(12);
        expect(permitted.effectiveArgs.a).toEqual(Array(12).fill(large));
    });
    it.each([23, 25, 45, 64])('accepts a valid Ref at depth %i from the complete args root', depth => {
        const values = { a: notes[0], b: nested(depth - 1) };
        expect(measure(values).depth).toBe(depth);
        budgetResult(fixture(undefined, undefined, values), addresses, bothSlots, false);
    });
});
