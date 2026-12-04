import { expect, it, vi } from 'vitest';
import {
    createAppInteraction, createSnapshotCore, createTurnCoordinator, INVOCATION_INPUT_LIMITS,
    type AppInteractionPolicy, type ExecutionBinding, type InvocationContext, type ReceiptMetadata,
} from '../host.js';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator, type AppFrameView } from '../producer.js';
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
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    const registry = createViewOwnedTools(identity.appId, identity.instanceId);
    let time = 10, clockFails = false, hostLive = true, toolsVisible = true, first = true;
    const entries: Array<{ value: JsonValue; target: JsonValue }> = [];
    const execute = (input: JsonObject, context?: JsonObject) => {
        const item = { value: input.value ?? null, target: context?.target ?? null };
        entries.push(item);
        return { success: true as const, data: returnInput ? item : { target: item.target } };
    };
    const tools = [{ name: toolName, execute, enabled: (context?: JsonObject) => context?.enabled === true, description: 'Process the original Record',
        inputSchema: { type: 'object', properties: { value: {} } },
    }];
    registry.defineViewTypes(multiplicity === 'single' ? [{ name: 'Record', multiplicity, contextual: true, id: 'page', tools }]
        : [{ name: 'Record', multiplicity, contextual: true, tools }]);
    function publish(target: string, enabled = true, body = target) {
        const view: AppFrameView = {
            type: 'Record', key: 'record', body, refs: [], context: { target, enabled },
        };
        const result = commitAppFrame(projection, registry, () => ({ views: [view] }));
        if (!result.ok) throw Error(result.issue.message);
        const sampled = projection.publishTo(core.committer, first ? registry.viewTypes() : undefined);
        if (sampled.status === 'rejected') throw Error(sampled.issue.message);
        first = false;
    }
    publish('a');

    const controls = {
        project: ({ source }: Parameters<AppInteractionPolicy['project']>[0]): ReturnType<AppInteractionPolicy['project']> =>
            ({ views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), refs: [], closeViewIds: [] }),
        authorize: (_context: InvocationContext): ReturnType<AppInteractionPolicy['authorize']> => true,
        canReadReceipt: (_metadata: ReceiptMetadata): ReturnType<AppInteractionPolicy['canReadReceipt']> => true,
        resolve: (binding: ExecutionBinding): ExecutionBinding | null => binding,
    };
    const authorized: InvocationContext[] = [];
    const projected: string[] = [];
    const read: ReceiptMetadata[] = [];
    const config = {
        ...identity,
        now: () => { if (clockFails) throw Error('private clock exception'); return time; },
        canExposeTools: () => toolsVisible,
        policy: {
            project: (context: Parameters<AppInteractionPolicy['project']>[0]) => {
                projected.push(context.source.id);
                return controls.project(context);
            },
            authorize: (context: InvocationContext) => { authorized.push(context); return controls.authorize(context); },
            canReadReceipt: (metadata: ReceiptMetadata) => { read.push(metadata); return controls.canReadReceipt(metadata); },
        },
        execution: {
            retain({ sourceEpoch }: { sourceEpoch: number }) {
                if (sourceEpoch !== projection.token().epoch) throw Error('Wrong execution publication');
                return { retainExecution: () => () => {}, release() {}, execution: {
                    resolve: () => controls.resolve({
                        execute(context, original) {
                            const { source, effectiveArgs } = context;
                            if (source.kind !== 'tool') return { status: 'rejected', issue: { code: 'VIEW_CLOSE_NOT_GRANTED', message: 'The fixture has no close action.' } };
                            return registry.invokeTypeTool(source.tool, source.receiver, effectiveArgs, original);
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
        registry.dispose();
        core.lifecycle.dispose();
    }
    return { core, config, entries, authorized, projected, read, controls, turns, projection, registry, interaction, adopt,
        request, publish, dispose, setTime: (value: number) => { time = value; },
        failClock: (value: boolean) => { clockFails = value; },
        setHostLive: (value: boolean) => { hostLive = value; },
        setToolsVisible: (value: boolean) => { toolsVisible = value; },
    };
}

it('captures ordinary arguments and the original handler context before awaiting Host authorization', async () => {
    const f = fixture(), gate = deferred<boolean>();
    f.controls.authorize = () => gate.promise;
    try {
        const { snapshot, turn } = await f.adopt();
        const value = { nested: ['original'] };
        const pending = turn.invoke(f.request(snapshot, 'a', value));
        value.nested[0] = 'mutated by caller';
        f.publish('b', false);
        gate.resolve(true);
        const result = await pending;
        expect(result).toMatchObject({ status: 'completed', admitted: true, result: { success: true,
            data: { value: { nested: ['original'] }, target: 'a' },
        } });
        expect(f.authorized[0]?.rawArgs).toEqual({ value: { nested: ['original'] } });
        expect(Object.isFrozen(f.authorized[0]?.effectiveArgs)).toBe(true);
        expect(f.authorized[0]?.source.snapshotId).toBe(f.projected[0]);
        const future = await f.adopt();
        expect(future.snapshot.tools).toHaveLength(0);
        expect(f.entries).toHaveLength(1);
    } finally { gate.resolve(true); await f.dispose(); }
});

it('continues using the original adopted data through a producer fault and samples the recovery independently', async () => {
    const f = fixture();
    try {
        const original = await f.adopt();
        expect(commitAppFrame(f.projection, f.registry, () => { throw Error('ordinary projection error'); }).ok).toBe(false);
        expect(f.projection.publishTo(f.core.committer).status).toBe('rejected');
        const degraded = f.turns.beginTurn();
        expect(await degraded.observe([f.interaction])).toMatchObject({ status: 'observed', apps: [{ status: 'rejected' }] });
        degraded.release();
        expect(await original.turn.invoke(f.request(original.snapshot, 'actual'))).toMatchObject({ status: 'completed',
            result: { data: { target: 'a' } },
        });
        f.publish('b');
        const recovered = await f.adopt();
        expect(f.projected).toHaveLength(2);
        expect(f.projected[1]).not.toBe(f.projected[0]);
        expect(await recovered.turn.invoke(f.request(recovered.snapshot, 'next'))).toMatchObject({ status: 'completed',
            result: { data: { target: 'b' } },
        });
        expect(await original.turn.invoke(f.request(original.snapshot, 'stale'))).toMatchObject({ admitted: false });
        expect(await f.interaction.readReceipt('actual')).toMatchObject({ status: 'completed' });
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
        const next = await f.adopt();
        expect(f.projected).toHaveLength(2);
        expect(f.projected[1]).not.toBe(f.projected[0]);
        expect(await next.turn.invoke(f.request(next.snapshot, 'new'))).toMatchObject({ status: 'completed',
            result: { data: { target: 'new target' } },
        });
    } finally { await f.dispose(); }
});

it.each(['actor', 'observationId', 'mode', 'source', 'effects', 'tasks', 'viewInstanceId', 'input'] as const)
('rejects caller-supplied invocation authority field %s before policy or business callbacks', async field => {
    const f = fixture();
    try {
        const { snapshot, turn } = await f.adopt();
        const request = { ...f.request(snapshot), [field]: 'unexpected' };
        expect(await turn.invoke(request)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_INVALID' } });
        expect(f.authorized).toEqual([]);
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

it('does not re-read the public configuration policy after capturing its original methods', async () => {
    const f = fixture();
    const getter = vi.fn(() => { throw Error('private config'); });
    try {
        const corrupt = Object.defineProperty({ ...f.config }, 'policy', { enumerable: true, get: getter });
        expect(() => createAppInteraction(f.core.store, corrupt)).toThrow('Invalid App interaction configuration');
        const replacement = vi.fn(() => false);
        f.config.policy.authorize = replacement;
        const { turn, snapshot } = await f.adopt();
        expect(await turn.invoke(f.request(snapshot))).toMatchObject({ status: 'completed' });
        expect(replacement).not.toHaveBeenCalled();
        expect(getter).not.toHaveBeenCalled();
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
])('refuses invalid or oversized %s input before authorization and keeps the ID unclaimed', async (kind, raw) => {
    const f = fixture();
    try {
        const { snapshot, turn } = await f.adopt();
        const valid = f.request(snapshot, 'a', 'valid');
        const request = kind === 'undeclared property'
            ? { ...valid, args: { view_id: 'page' } }
            : f.request(snapshot, 'a', raw());
        expect(await turn.invoke(request)).toMatchObject({ status: 'rejected', admitted: false });
        expect(f.authorized).toEqual([]);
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

it('executes a large Tool ID and keeps its original fingerprint without retaining the raw request', async () => {
    const f = fixture({ toolName: 'x'.repeat(140 * 1024) });
    try {
        const { snapshot, turn } = await f.adopt();
        const request = f.request(snapshot, 'large-tool');
        expect(utf8Size(JSON.stringify(request))).toBeGreaterThan(136 * 1024);
        const receipt = await turn.invoke(request);
        expect(receipt).toMatchObject({ status: 'completed', admitted: true });
        expect(await turn.invoke(request)).toEqual(receipt);
        expect(await turn.invoke(f.request(snapshot, 'large-tool', 'different input')))
            .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ID_CONFLICT' } });
        expect(f.entries).toHaveLength(1);
        expect(f.authorized.map(({ invocationId }) => invocationId)).toEqual(['large-tool']);
    } finally { await f.dispose(); }
});

it.each(['throw', 'false'] as const)('keeps Host authorization %s unadmitted without exposing private data', async denial => {
    const f = fixture();
    try {
        const { snapshot, turn } = await f.adopt();
        f.controls.authorize = () => { if (denial === 'throw') throw Error('secret'); return false; };
        const denied = await turn.invoke(f.request(snapshot));
        expect(denied).toMatchObject({ status: 'rejected', admitted: false, issue: {
            code: denial === 'throw' ? 'INVOCATION_AUTHORIZATION_FAILED' : 'INVOCATION_PERMISSION_DENIED',
        } });
        expect(JSON.stringify(denied)).not.toContain('secret');
        expect(f.entries).toEqual([]);
        expect(f.interaction.inspect().receiptEntries).toBe(0);
        f.controls.authorize = () => true;
        expect(await turn.invoke(f.request(snapshot))).toMatchObject({ status: 'completed' });
    } finally { await f.dispose(); }
});

it.each(['retire', 'host', 'stop'] as const)('rechecks %s after asynchronous authorization and before admission', async change => {
    const f = fixture(), gate = deferred<boolean>();
    f.controls.authorize = () => gate.promise;
    try {
        const { snapshot, turn } = await f.adopt();
        const pending = turn.invoke(f.request(snapshot));
        if (change === 'retire') turn.release();
        if (change === 'host') f.setHostLive(false);
        if (change === 'stop') f.core.lifecycle.stop();
        gate.resolve(true);
        expect(await pending).toMatchObject({ status: 'rejected', admitted: false });
        expect(f.interaction.inspect()).toMatchObject({ receiptEntries: 0, activeInvocations: 0 });
        expect(f.entries).toEqual([]);
    } finally { gate.resolve(true); await f.dispose(); }
});

it('a change in future tool projection leaves an already adopted grant intact', async () => {
    const f = fixture();
    try {
        const { snapshot, turn } = await f.adopt();
        f.setToolsVisible(false);
        expect(await turn.invoke(f.request(snapshot))).toMatchObject({ status: 'completed' });
        const next = await f.adopt();
        expect(next.snapshot.tools).toHaveLength(0);
        expect(f.entries).toHaveLength(1);
    } finally { await f.dispose(); }
});

it('reads the original record only on permission and reveals no difference between denied and absent results', async () => {
    const f = fixture();
    try {
        const { snapshot, turn } = await f.adopt();
        const request = f.request(snapshot);
        f.controls.canReadReceipt = () => false;
        expect(await turn.invoke(request)).toMatchObject({ status: 'unavailable', admitted: true, invocationId: 'call' });
        const omitted = await f.interaction.readReceipt('absent');
        expect(await f.interaction.readReceipt('call')).toEqual(omitted);
        expect(await turn.invoke(request)).toEqual(omitted);
        f.controls.canReadReceipt = () => { throw Error('private read policy'); };
        expect(await f.interaction.readReceipt('call')).toEqual(omitted);
        expect(await turn.invoke(request)).toEqual(omitted);
        f.controls.canReadReceipt = () => true;
        expect(await turn.invoke(request)).toMatchObject({ status: 'completed', admitted: true });
        expect(f.entries).toHaveLength(1);
        expect(f.read.at(-1)).toEqual({
            appId: snapshot.appId, instanceId: snapshot.instanceId, invocationId: 'call', snapshotId: f.projected[0],
            operation: { kind: 'tool', toolId: snapshot.tools[0]!.id, viewId: snapshot.views[0]!.id, viewInstanceId: snapshot.views[0]!.viewInstanceId },
        });
        const successor = await f.adopt();
        expect(await successor.turn.invoke(f.request(successor.snapshot))).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ID_CONFLICT' },
        });
        expect(await f.interaction.readReceipt('call')).toMatchObject({ status: 'completed' });
    } finally { await f.dispose(); }
});

it('rechecks receipt expiry after an asynchronous read policy allows it', async () => {
    const f = fixture(), gate = deferred<boolean>();
    try {
        const { snapshot, turn } = await f.adopt();
        expect(await turn.invoke(f.request(snapshot))).toMatchObject({ status: 'completed' });
        f.controls.canReadReceipt = () => gate.promise;
        const reading = f.interaction.readReceipt('call');
        f.setTime(60_010);
        gate.resolve(true);
        expect(await reading).toEqual(await f.interaction.readReceipt('absent'));
        expect(await turn.invoke(f.request(snapshot))).toMatchObject({ status: 'unavailable', admitted: true });
        expect(f.entries).toHaveLength(1);
    } finally { gate.resolve(true); await f.dispose(); }
});

it('delivers the live receipt to an authorized waiter when the completion clock fails while preserving deduplication', async () => {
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
        expect(await f.interaction.readReceipt('call')).toMatchObject({ status: 'unavailable' });
        expect(await turn.invoke(f.request(snapshot))).toMatchObject({ status: 'unavailable', admitted: true });
        expect(await turn.invoke(f.request(snapshot, 'call', 'different'))).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ID_CONFLICT' },
        });
        expect(await turn.invoke(f.request(snapshot, 'new'))).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'INVOCATION_CLOCK_INVALID' },
        });
        expect(f.entries).toHaveLength(1);
    } finally { gate.resolve(); await f.dispose(); }
});

it('rechecks canReadReceipt before delivering a live receipt when retention fails', async () => {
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
        f.failClock(true);
        f.controls.canReadReceipt = () => false;
        gate.resolve();
        expect(await running).toMatchObject({ status: 'unavailable', admitted: true, invocationId: 'call' });
        expect(f.interaction.inspect()).toMatchObject({ activeInvocations: 0, receiptEntries: 1, receiptContents: 0 });
        expect(f.entries).toHaveLength(1);
    } finally { gate.resolve(); await f.dispose(); }
});

it('uses monotonic performance.now() for default wait deadlines and receipt retention regardless of Date.now() jumps', async () => {
    const identity = { appId: 'app', instanceId: 'monotonic-run' };
    const core = createSnapshotCore(identity);
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    const registry = createViewOwnedTools(identity.appId, identity.instanceId);
    let wallClock = 1_000_000;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => wallClock);
    const entered = deferred(), release = deferred();
    let calls = 0;
    registry.defineViewTypes([{ name: 'Doc', multiplicity: 'single', contextual: false, id: 'doc', tools: [{
        name: 'write', description: 'Write document', inputSchema: { type: 'object', properties: { view_id: { type: 'string' } } },
        async execute(args) {
            calls++;
            entered.resolve();
            await release.promise;
            return { success: true, data: { view_id: args.view_id ?? null } };
        },
    }] }]);
    const commit = commitAppFrame(projection, registry, () => ({ views: [{ type: 'Doc', body: 'hi', refs: [] }] }));
    if (!commit.ok) throw Error(commit.issue.message);
    const published = projection.publishTo(core.committer, registry.viewTypes());
    if (published.status === 'rejected') throw Error(published.issue.message);
    const interaction = createAppInteraction(core.store, {
        ...identity,
        policy: {
            project: ({ source }) => ({ views: source.views.map(v => ({ viewId: v.id, toolIds: v.toolIds })), refs: [], closeViewIds: [] }),
            authorize: () => true, canReadReceipt: () => true,
        },
        execution: {
            retain: () => ({ retainExecution: () => () => {}, release() {}, execution: {
                resolve: source => source.kind === 'tool'
                    ? { execute: context => registry.invokeTypeTool(source.tool, source.receiver, context.effectiveArgs) }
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
        expect(await interaction.readReceipt('wall-jump')).toMatchObject({ status: 'completed', admitted: true });
    } finally {
        release.resolve();
        dateSpy.mockRestore();
        turns.close();
        interaction.close();
        await interaction.whenClosed();
        projection.close();
        registry.dispose();
        core.lifecycle.dispose();
    }
});
