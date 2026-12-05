import { expect, it, vi } from 'vitest';
import {
    createAppInteraction, createSnapshotCore, createTurnCoordinator, INVOCATION_INPUT_LIMITS,
    type ExecutionBinding, type InvocationContext,
} from '../host.js';
import { AppProducer, type AppFrameView } from '../producer.js';
import { utf8Size } from '../index.js';
import type { AppObservation, Invocation, JsonObject, JsonValue } from '../index.js';

function deferred<T = void>() {
    let resolve!: (value: T) => void, reject!: (value: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function fixture({ maxHeldSnapshotBytes, multiplicity = 'single', toolName = 'edit', returnInput = true }: {
    maxHeldSnapshotBytes?: number; multiplicity?: 'single' | 'multiple'; toolName?: string; returnInput?: boolean;
} = {}) {
    const identity = { appId: 'app', instanceId: 'run' };
    const core = createSnapshotCore({ ...identity, maxHeldSnapshotBytes });
    const projection = new AppProducer(identity.appId, identity.instanceId);

    let time = 10, clockFails = false, hostLive = true, first = true;
    const entries: Array<{ value: JsonValue; target: JsonValue }> = [];
    const execute = (input: JsonObject, context?: JsonObject) => {
        const item = { value: input.value ?? null, target: context?.target ?? null };
        entries.push(item);
        return { success: true as const, data: returnInput ? item : { target: item.target } };
    };
    const tools = [{ name: toolName, execute, enabled: (context?: JsonObject) => context?.enabled === true, description: 'Process the original Record',
        inputSchema: { type: 'object', properties: { value: {} } },
    }];
    projection.defineViewTypes(multiplicity === 'single' ? [{ name: 'Record', multiplicity, contextual: true, id: 'page', tools }]
        : [{ name: 'Record', multiplicity, contextual: true, tools }]);
    function publish(target: string, enabled = true, body = target) {
        const view: AppFrameView = {
            type: 'Record', key: 'record', body, refs: [], context: { target, enabled },
        };
        const result = projection.commit(() => ({ views: [view] }));
        if (!result.ok) throw Error(result.issue.message);
        const sampled = projection.publishTo(core.committer, { includeViewTypes: first });
        if (sampled.status === 'rejected') throw Error(sampled.issue.message);
        first = false;
    }
    publish('a');

    const controls = { resolve: (binding: ExecutionBinding): ExecutionBinding | null => binding };
    const dispatched: InvocationContext[] = [];
    const config = {
        ...identity,
        now: () => { if (clockFails) throw Error('private clock exception'); return time; },
        execution: {
            retain({ sourceEpoch }: { sourceEpoch: number }) {
                if (sourceEpoch !== projection.token().epoch) throw Error('Wrong execution publication');
                return { retainExecution: () => () => {}, release() {}, execution: {
                    resolve: () => controls.resolve({
                        execute(context, original) {
                            dispatched.push(context);
                            const { source, effectiveArgs } = context;
                            if (source.kind !== 'tool') return { status: 'rejected', issue: { code: 'VIEW_CLOSE_NOT_GRANTED', message: 'The fixture has no close action.' } };
                            return projection.invokeTypeTool(source.tool, source.receiver, effectiveArgs, original);
                        },
                    }),
                } };
            },
        },
    };
    const interaction = createAppInteraction(core.store, config);
    const turns = createTurnCoordinator<typeof interaction>(client => client === interaction && hostLive ? client : undefined);
    async function adopt() {
        const turn = turns.beginTurn();
        const result = await turn.observe([interaction]);
        if (result.status === 'rejected') throw Error(result.issue.message);
        const app = result.apps[0]!;
        if (app.status === 'rejected') throw Error(app.issue.message);
        const snapshot = app.observation;
        const adopted = turn.adopt({ apps: [{ appId: snapshot.appId, instanceId: snapshot.instanceId,
            views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), refs: [], closeViewIds: [] }] });
        if (adopted.status === 'rejected') throw Error(adopted.issue.message);
        return { snapshot, turn };
    }
    const request = (snapshot: AppObservation, invocationId = 'call', value?: JsonValue): Invocation => ({
        kind: 'tool', appId: snapshot.appId, invocationId, toolId: snapshot.tools[0]!.id, viewId: snapshot.views[0]!.id,
        args: value === undefined ? {} : { value },
    });
    async function dispose() {
        turns.close();
        interaction.close();
        await interaction.whenClosed();
        expect(core.store.inspect().activeHolds).toBe(0);
        projection.close();

        core.lifecycle.dispose();
    }
    return { core, config, entries, dispatched, controls, turns, projection, interaction, adopt,
        request, publish, dispose, setTime: (value: number) => { time = value; },
        failClock: (value: boolean) => { clockFails = value; },
        setHostLive: (value: boolean) => { hostLive = value; },
    };
}

it('captures ordinary arguments and the original handler context before awaiting execution', async () => {
    const f = fixture(), gate = deferred();
    f.controls.resolve = original => ({ async execute(context, viewContext) {
        await gate.promise;
        return original.execute(context, viewContext);
    } });
    try {
        const { snapshot, turn } = await f.adopt();
        const value = { nested: ['original'] };
        const pending = turn.invoke(f.request(snapshot, 'a', value));
        value.nested[0] = 'mutated by caller';
        f.publish('b', false);
        gate.resolve();
        const result = await pending;
        expect(result).toMatchObject({ status: 'completed', admitted: true, result: { success: true,
            data: { value: { nested: ['original'] }, target: 'a' },
        } });
        expect(f.dispatched[0]?.rawArgs).toEqual({ value: { nested: ['original'] } });
        expect(Object.isFrozen(f.dispatched[0]?.effectiveArgs)).toBe(true);
        expect(turn.release()).toEqual([]);
        const future = await f.adopt();
        expect(future.snapshot.tools).toHaveLength(0);
        expect(f.entries).toHaveLength(1);
    } finally { gate.resolve(); await f.dispose(); }
});

it('continues using the original adopted data through a producer fault and samples the recovery independently', async () => {
    const f = fixture();
    try {
        const original = await f.adopt();
        expect(f.projection.commit(() => { throw Error('ordinary projection error'); }).ok).toBe(false);
        expect(f.projection.publishTo(f.core.committer).status).toBe('rejected');
        expect(await f.interaction.preview()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
        expect(() => f.turns.beginTurn()).toThrow(expect.objectContaining({ code: 'TURN_ACTIVE_EXISTS' }));
        expect(await original.turn.invoke(f.request(original.snapshot, 'actual'))).toMatchObject({ status: 'completed',
            result: { data: { target: 'a' } },
        });
        f.publish('b');
        expect(original.turn.release()).toEqual([]);
        const recovered = await f.adopt();
        expect(await recovered.turn.invoke(f.request(recovered.snapshot, 'next'))).toMatchObject({ status: 'completed',
            result: { data: { target: 'b' } },
        });
        expect(new Set(f.dispatched.map(call => call.source.snapshotId)).size).toBe(2);
        expect(await original.turn.invoke(f.request(original.snapshot, 'stale'))).toMatchObject({ admitted: false });
        expect(await f.interaction.readReceipt({ turnId: original.turn.id, invocationId: 'actual' })).toMatchObject({ status: 'completed' });
    } finally { await f.dispose(); }
});

it('keeps independent execution evidence when only the private Context changes', async () => {
    const f = fixture();
    try {
        const original = await f.adopt();
        const previous = f.core.store.readLatest(original.snapshot.appId);
        if (previous.status !== 'ready') throw Error('Missing original data');
        f.publish('new target', true, 'a');
        const current = f.core.store.readLatest(original.snapshot.appId);
        if (current.status !== 'ready') throw Error('Missing current data');
        expect(current.snapshot.id).not.toBe(previous.snapshot.id);
        expect(current.snapshot.views).toEqual(previous.snapshot.views);
        expect(current.snapshot.tools).toEqual(previous.snapshot.tools);
        expect(await original.turn.invoke(f.request(original.snapshot, 'old'))).toMatchObject({ status: 'completed',
            result: { data: { target: 'a' } },
        });
        expect(original.turn.release()).toEqual([]);
        const next = await f.adopt();
        expect(await next.turn.invoke(f.request(next.snapshot, 'new'))).toMatchObject({ status: 'completed',
            result: { data: { target: 'new target' } },
        });
        expect(new Set(f.dispatched.map(call => call.source.snapshotId)).size).toBe(2);
    } finally { await f.dispose(); }
});

it.each(['actor', 'observationId', 'mode', 'source', 'effects', 'tasks', 'viewInstanceId', 'input'] as const)
('rejects caller-supplied invocation authority field %s before execution', async field => {
    const f = fixture();
    try {
        const { snapshot, turn } = await f.adopt();
        const request = { ...f.request(snapshot), [field]: 'unexpected' };
        expect(await turn.invoke(request)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_INVALID' } });
        expect(f.dispatched).toEqual([]);
        expect(f.entries).toEqual([]);
        expect(f.interaction.inspect().receiptEntries).toBe(0);
    } finally { await f.dispose(); }
});

it('rejects request and execution-binding accessors without invoking them', async () => {
    const f = fixture(), getter = vi.fn(() => { throw Error('private getter'); });
    try {
        const { snapshot, turn } = await f.adopt();
        const request = Object.defineProperty(f.request(snapshot), 'args', { enumerable: true, get: getter });
        expect(await turn.invoke(request)).toMatchObject({ admitted: false, issue: { code: 'INVOCATION_INVALID' } });
        f.controls.resolve = binding => Object.defineProperty(binding, 'execute', { enumerable: true, get: getter });
        expect(await turn.invoke(f.request(snapshot))).toMatchObject({ admitted: false, issue: { code: 'EXECUTION_BINDING_FAILED' } });
        expect(getter).not.toHaveBeenCalled();
        expect(f.entries).toEqual([]);
        expect(f.interaction.inspect().receiptEntries).toBe(0);
        expect(f.core.store.inspect().activeHolds).toBe(1);
    } finally { await f.dispose(); }
});

it('rejects the retired policy field before retaining a sample or consulting the clock', async () => {
    const f = fixture();
    const getter = vi.fn(() => { throw Error('private config'); });
    const now = vi.fn(() => 1);
    const retain = vi.fn(f.config.execution.retain);
    const base = { ...f.config, now, execution: { retain } };
    try {
        for (const options of [{ ...base, policy: undefined }, { ...base, policy: {} },
            Object.defineProperty({ ...base }, 'policy', { enumerable: true, get: getter })]) {
            expect(() => createAppInteraction(f.core.store, options)).toThrow(TypeError);
        }
        expect(getter).not.toHaveBeenCalled();
        expect(now).not.toHaveBeenCalled();
        expect(retain).not.toHaveBeenCalled();
        expect(f.core.store.inspect().activeHolds).toBe(0);
    } finally { await f.dispose(); }
});

it('requires the actual store identity capability at construction', async () => {
    const f = fixture();
    try {
        const store = { ...f.core.store };
        Reflect.deleteProperty(store, 'readAppIdentity');
        expect(() => Reflect.apply(createAppInteraction, undefined, [store, f.config])).toThrow(TypeError);
    } finally { await f.dispose(); }
});

it('refuses invocation when Runtime hold bookkeeping is full and permits retry after release', async () => {
    const f = fixture({ maxHeldSnapshotBytes: 384 });
    try {
        const { turn, snapshot } = await f.adopt();
        const current = f.core.store.readLatest(snapshot.appId);
        if (current.status !== 'ready') throw Error('Missing current source');
        const extra = f.core.store.acquire(current.snapshot.id);
        if (extra.status !== 'acquired') throw Error(extra.issue.message);
        const request = f.request(snapshot);
        try {
            expect(await turn.invoke(request)).toMatchObject({ status: 'rejected', admitted: false,
                issue: { code: 'SNAPSHOT_CAPACITY' } });
            expect(f.interaction.inspect()).toMatchObject({ activeInvocations: 0, receiptEntries: 0 });
            expect(f.entries).toEqual([]);
            expect(f.core.store.inspect().activeHolds).toBe(2);
        } finally { extra.hold.release(); }
        expect(await turn.invoke(request)).toMatchObject({ status: 'completed', admitted: true });
        expect(f.core.store.inspect().activeHolds).toBe(1);
    } finally { await f.dispose(); }
});

it.each([
    ['allocated bytes', () => 'x'.repeat(INVOCATION_INPUT_LIMITS.maxApproxBytes)],
    ['unsafe depth', () => Array.from({ length: 164 }).reduce<JsonValue>(value => ({ value }), null)],
    ['sparse array', () => Array(1_000_000_000)],
    ['undeclared property', () => undefined],
])('refuses invalid or oversized %s input before execution and keeps the ID unclaimed', async (kind, raw) => {
    const f = fixture();
    try {
        const { snapshot, turn } = await f.adopt();
        const valid = f.request(snapshot, 'a', 'valid');
        const request = kind === 'undeclared property'
            ? { ...valid, args: { view_id: 'page' } }
            : f.request(snapshot, 'a', raw());
        expect(await turn.invoke(request)).toMatchObject({ status: 'rejected', admitted: false });
        expect(f.dispatched).toEqual([]);
        expect(f.entries).toEqual([]);
        expect(f.interaction.inspect().receiptEntries).toBe(0);
        expect(await turn.invoke(valid)).toMatchObject({ status: 'completed' });
    } finally { await f.dispose(); }
});

it('accepts valid inputs beyond the retired raw limits with a required multiple View ID', async () => {
    const f = fixture({ multiplicity: 'multiple', returnInput: false });
    try {
        const { snapshot, turn } = await f.adopt();
        const input = Array(12_000).fill(null);
        expect(await turn.invoke(f.request(snapshot, 'large-array', input))).toMatchObject({ status: 'completed', admitted: true });
        expect(f.entries[0]?.value).toHaveLength(input.length);
        let nested: JsonValue = 'x'.repeat(144 * 1024);
        for (let i = 0; i < 52; i++) nested = { nested };
        expect(await turn.invoke(f.request(snapshot, 'deep', nested))).toMatchObject({ status: 'completed', admitted: true });
        expect(f.entries[1]?.value).toEqual(nested);
    } finally { await f.dispose(); }
});

it('executes a large Tool ID and keeps its original ID without retaining the raw request', async () => {
    const f = fixture({ toolName: 'x'.repeat(140 * 1024) });
    try {
        const { snapshot, turn } = await f.adopt();
        const request = f.request(snapshot, 'large-tool');
        expect(utf8Size(JSON.stringify(request))).toBeGreaterThan(136 * 1024);
        const receipt = await turn.invoke(request);
        expect(receipt).toMatchObject({ status: 'completed', admitted: true });
        expect(await turn.invoke(request)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await turn.invoke(f.request(snapshot, 'large-tool', 'different input')))
            .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(f.entries).toHaveLength(1);
        expect(f.dispatched.map(({ invocationId }) => invocationId)).toEqual(['large-tool']);
    } finally { await f.dispose(); }
});

it.each(['retire', 'host', 'stop'] as const)('rechecks %s after resolving the execution binding', async change => {
    const f = fixture();
    try {
        const { snapshot, turn } = await f.adopt();
        f.controls.resolve = binding => {
            if (change === 'retire') turn.release();
            if (change === 'host') f.setHostLive(false);
            if (change === 'stop') f.core.lifecycle.stop();
            return binding;
        };
        expect(await turn.invoke(f.request(snapshot))).toMatchObject({ status: 'rejected', admitted: false });
        expect(f.interaction.inspect()).toMatchObject({ receiptEntries: 0, activeInvocations: 0 });
        expect(f.entries).toEqual([]);
    } finally { await f.dispose(); }
});

it('reads the original receipt after retirement and keeps the original request identity', async () => {
    const f = fixture();
    try {
        const { snapshot, turn } = await f.adopt();
        const request = f.request(snapshot);
        const receipt = await turn.invoke(request);
        expect(receipt).toMatchObject({ status: 'completed', admitted: true });
        expect(await turn.invoke(request)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(f.entries).toHaveLength(1);
        expect(turn.release()).toEqual([]);
        const successor = await f.adopt();
        const next = await successor.turn.invoke(f.request(successor.snapshot, 'call', 'later'));
        expect(next).toMatchObject({ status: 'completed', turnId: successor.turn.id, result: { data: { value: 'later' } } });
        expect(await f.interaction.readReceipt({ turnId: turn.id, invocationId: 'call' })).toEqual(receipt);
        expect(await f.interaction.readReceipt({ turnId: successor.turn.id, invocationId: 'call' })).toEqual(next);
    } finally { await f.dispose(); }
});

it('delivers the live receipt to the original waiter when the completion clock fails while preserving deduplication', async () => {
    const f = fixture(), gate = deferred(), entered = deferred();
    try {
        const { snapshot, turn } = await f.adopt();
        f.controls.resolve = original => ({ async execute(context, originalContext) {
            entered.resolve();
            await gate.promise;
            return original.execute(context, originalContext);
        } });
        const running = turn.invoke(f.request(snapshot));
        await entered.promise;
        expect(f.interaction.inspect().activeInvocations).toBe(1);
        f.failClock(true);
        gate.resolve();
        expect(await running).toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
        expect(f.interaction.inspect()).toMatchObject({ activeInvocations: 0, receiptEntries: 1, receiptContents: 0 });
        expect(await f.interaction.readReceipt({ turnId: turn.id, invocationId: 'call' })).toMatchObject({ status: 'unavailable' });
        expect(await turn.invoke(f.request(snapshot))).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await turn.invoke(f.request(snapshot, 'call', 'different'))).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' },
        });
        expect(await turn.invoke(f.request(snapshot, 'new'))).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'INVOCATION_CLOCK_INVALID' },
        });
        expect(f.entries).toHaveLength(1);
    } finally { gate.resolve(); await f.dispose(); }
});

it('uses monotonic performance.now() for default wait deadlines and receipt retention regardless of Date.now() jumps', async () => {
    const identity = { appId: 'app', instanceId: 'monotonic-run' };
    const core = createSnapshotCore(identity);
    const projection = new AppProducer(identity.appId, identity.instanceId);

    let wallClock = 1_000_000;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => wallClock);
    const entered = deferred(), release = deferred();
    let calls = 0;
    projection.defineViewTypes([{ name: 'Doc', multiplicity: 'single', contextual: false, id: 'doc', tools: [{
        name: 'write', description: 'Write document', inputSchema: { type: 'object', properties: { view_id: { type: 'string' } } },
        async execute(args) {
            calls++;
            entered.resolve();
            await release.promise;
            return { success: true, data: { view_id: args.view_id ?? null } };
        },
    }] }]);
    const commit = projection.commit(() => ({ views: [{ type: 'Doc', body: 'hi', refs: [] }] }));
    if (!commit.ok) throw Error(commit.issue.message);
    const published = projection.publishTo(core.committer, { includeViewTypes: true });
    if (published.status === 'rejected') throw Error(published.issue.message);
    const interaction = createAppInteraction(core.store, {
        ...identity,
        execution: {
            retain: () => ({ retainExecution: () => () => {}, release() {}, execution: {
                resolve: source => source.kind === 'tool'
                    ? { execute: context => projection.invokeTypeTool(source.tool, source.receiver, context.effectiveArgs) }
                    : null,
            } }),
        },
    });
    const turns = createTurnCoordinator();
    try {
        const turn = turns.beginTurn();
        const obs = await turn.observe([interaction]);
        if (obs.status !== 'observed' || obs.apps[0]?.status !== 'observed') throw Error('observe failed');
        const snap = obs.apps[0].observation;
        expect(turn.adopt({ apps: [{ appId: snap.appId, instanceId: snap.instanceId,
            views: snap.views.map(v => ({ viewId: v.id, toolIds: v.toolIds })), refs: [], closeViewIds: [] }] }).status).toBe('adopted');

        // Jump wall clock backward before admission and forward during wait; monotonic deadlines must not drift or reject.
        wallClock -= 60_000;
        const req: Invocation = { kind: 'tool', appId: snap.appId, toolId: snap.tools[0]!.id, viewId: 'doc',
            invocationId: 'wall-jump', args: { view_id: 'business-17' } };
        const pending = turn.invoke(req, { timeoutMs: 250 });
        await entered.promise;
        wallClock += 180_000;
        release.resolve();
        expect(await pending).toMatchObject({
            status: 'completed', admitted: true, result: { success: true, data: { view_id: 'business-17' } },
        });
        expect(calls).toBe(1);
        // Receipt retention also uses monotonic clock, so a +180s Date.now jump must not expire the receipt.
        expect(await interaction.readReceipt({ turnId: turn.id, invocationId: 'wall-jump' })).toMatchObject({ status: 'completed', admitted: true });
    } finally {
        release.resolve();
        dateSpy.mockRestore();
        turns.close();
        interaction.close();
        await interaction.whenClosed();
        projection.close();

        core.lifecycle.dispose();
    }
});
