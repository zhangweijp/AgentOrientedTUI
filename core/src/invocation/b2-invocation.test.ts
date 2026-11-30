import { expect, it, vi } from 'vitest';
import { createHostedAppInteraction, createSnapshotCore, createTurnCoordinator,
    type ExecutionFact, type InvocationContext, type AppInteractionPolicy } from '../host.js';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator } from '../producer.js';
import type { AppSnapshot, Invocation } from '../index.js';

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

const success = (text = 'entered'): ExecutionFact => ({
    status: 'completed', result: { success: true, data: { text } },
});
const busy = { status: 'rejected', admitted: false, issue: { code: 'INVOCATION_BUSY' } };
const completed = { status: 'completed', admitted: true, result: { success: true } };
const unavailable = { status: 'unavailable', issue: { code: 'RESULT_UNAVAILABLE', message: 'The original receipt is unavailable.' } };

function fixture(instanceId = 'run') {
    let time = 10;
    const identity = { appId: 'app', instanceId };
    const core = createSnapshotCore({ ...identity, now: () => time });
    const tools = createViewOwnedTools(identity.appId, identity.instanceId);
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    tools.defineViewTypes([{ name: 'Detail', multiplicity: 'single', tools: [
        { name: 'edit', description: 'Edit', inputSchema: { type: 'object', properties: { note: { type: 'string' } } } },
    ] }]);
    const owner = {};
    const first = commitAppFrame(projection, tools, () => ({ views: [{
        type: 'Detail', owner, body: 'original', refs: [], bindings: [{ name: 'edit', execute: () => ({ success: true }) }],
        onClose: { execute: () => ({ success: true }) },
    }] }));
    if (!first.ok) throw Error(first.issue.message);
    const accepted = projection.publishTo(core.committer, tools.viewTypes());
    if (accepted.status === 'rejected') throw Error(accepted.issue.message);

    const controls = {
        execute: (_context: InvocationContext): ExecutionFact | Promise<ExecutionFact> => success(),
        authorize: (_context: InvocationContext): ReturnType<AppInteractionPolicy['authorize']> => true,
        read: (_metadata: Parameters<AppInteractionPolicy['canReadReceipt']>[0]): ReturnType<AppInteractionPolicy['canReadReceipt']> => true,
    };
    const entered: string[] = [];
    const authorized: string[] = [];
    const turns = createTurnCoordinator();
    const { interaction, control } = createHostedAppInteraction(core.store, {
        ...identity, now: () => time,
        policy: {
            project: ({ source }) => ({ toolIds: Object.keys(source.tools), refs: [], closeViewIds: source.views.map(view => view.id) }),
            authorize: context => { authorized.push(context.invocationId); return controls.authorize(context); },
            canReadReceipt: metadata => controls.read(metadata),
        },
        execution: {
            retain({ sourceEpoch }) {
                if (sourceEpoch !== projection.token().epoch) throw Error('Wrong source epoch');
                const held = tools.retainExecution();
                return { ...held, execution: {
                    resolve: () => ({ execute(context) { entered.push(context.invocationId); return controls.execute(context); } }),
                } };
            },
        },
    });
    async function observe() {
        const result = await turns.observe(interaction);
        if (result.status === 'rejected') throw Error(result.issue.message);
        const snapshot = result.snapshot;
        const adopted = turns.adoptTurn({ apps: [{ snapshot, viewIds: snapshot.views.map(view => view.id),
            toolIds: snapshot.tools.map(tool => tool.id), closeViewIds: snapshot.views.map(view => view.id), refs: [] }] });
        if (adopted.status === 'rejected') throw Error(adopted.issue.message);
        return { turn: adopted.turn, snapshot };
    }
    const request = (snapshot: AppSnapshot, invocationId: string): Invocation =>
        ({ kind: 'tool', appId: snapshot.appId, invocationId, toolId: snapshot.tools[0]!.id, input: {} });
    const close = (snapshot: AppSnapshot, invocationId: string): Invocation =>
        ({ kind: 'closeView', appId: snapshot.appId, invocationId, viewId: snapshot.views[0]!.id });
    async function dispose() {
        turns.close();
        interaction.close();
        await interaction.whenClosed();
        expect(core.store.inspect().activeHolds).toBe(0);
        projection.close();
        tools.dispose();
        core.lifecycle.dispose();
    }
    return { core, tools, observe, request, close, interaction, control, controls, entered, authorized, dispose,
        setTime(value: number) { time = value; } };
}

it('admits one actual Tool or close per App and immediately refuses other IDs', async () => {
    const f = fixture(), peer = fixture('peer'), started = deferred(), gate = deferred<ExecutionFact>();
    f.controls.execute = () => { started.resolve(); return gate.promise; };
    try {
        const { turn, snapshot } = await f.observe();
        const req = f.request(snapshot, 'a');
        const a = turn.invoke(req);
        await started.promise;
        f.controls.read = () => false;
        expect(await f.interaction.readReceipt('a')).toEqual(unavailable);
        expect(await turn.invoke(req)).toEqual(unavailable);
        f.controls.read = () => true;
        const duplicate = turn.invoke(req);
        expect(await f.interaction.readReceipt('a')).toEqual({
            status: 'pending', admitted: true, appId: snapshot.appId, instanceId: snapshot.instanceId, invocationId: 'a',
        });
        expect(await turn.invoke(f.close(snapshot, 'b'))).toMatchObject(busy);
        expect(await turn.invoke(f.request(snapshot, 'c'))).toMatchObject(busy);
        expect(await f.interaction.readReceipt('b')).toEqual(unavailable);
        expect(f.interaction.inspect()).toMatchObject({ activeInvocations: 1, receiptEntries: 1, receiptContents: 0 });
        expect(f.entered).toEqual(['a']);
        expect(f.authorized).toEqual(['a']);
        const other = await peer.observe();
        expect(await other.turn.invoke(peer.request(other.snapshot, 'a'))).toMatchObject(completed);
        gate.resolve(success());
        expect(await a).toEqual(await duplicate);
        expect(await f.interaction.readReceipt('a')).toMatchObject(completed);
        expect(f.entered).toEqual(['a']);
        expect(await turn.invoke(f.close(snapshot, 'b'))).toMatchObject(completed);
        expect(f.entered).toEqual(['a', 'b']);
    } finally { gate.resolve(success()); await f.dispose(); await peer.dispose(); }
});

it('returns no admission facts when read permission changes while a duplicate waits', async () => {
    const f = fixture(), entered = deferred(), reading = deferred(), actual = deferred<ExecutionFact>();
    f.controls.execute = () => { entered.resolve(); return actual.promise; };
    try {
        const { turn, snapshot } = await f.observe();
        const request = f.request(snapshot, 'a');
        const original = turn.invoke(request);
        await entered.promise;
        f.controls.read = () => { reading.resolve(); return true; };
        const duplicate = turn.invoke(request);
        await reading.promise;
        f.controls.read = () => false;
        actual.resolve(success());
        expect(await duplicate).toEqual(unavailable);
        expect(await original).toEqual({ ...unavailable, admitted: true,
            appId: snapshot.appId, instanceId: snapshot.instanceId, invocationId: 'a',
        });
        f.controls.read = () => true;
        expect(await turn.invoke(request)).toMatchObject(completed);
        expect(f.entered).toEqual(['a']);
        expect(f.authorized).toEqual(['a']);
    } finally { actual.resolve(success()); await f.dispose(); }
});

it.each([false, true])('rechecks asynchronous permission races with the same ID set to %s', async sameId => {
    const f = fixture(), entered = deferred(), actual = deferred<ExecutionFact>();
    const first = deferred<boolean>(), second = deferred<boolean>();
    const gates = [first, second];
    f.controls.authorize = () => gates.shift()!.promise;
    f.controls.execute = () => { entered.resolve(); return actual.promise; };
    try {
        const { turn, snapshot } = await f.observe();
        const a = turn.invoke(f.request(snapshot, 'a'));
        const b = turn.invoke(f.request(snapshot, sameId ? 'a' : 'b'));
        expect(f.interaction.inspect()).toMatchObject({ activeAuthorizations: 2, activeInvocations: 0, receiptEntries: 0 });
        first.resolve(true);
        await entered.promise;
        second.resolve(true);
        if (!sameId) expect(await b).toMatchObject(busy);
        expect(f.interaction.inspect().receiptEntries).toBe(1);
        const changing = { ...f.request(snapshot, 'a'), input: { note: 'different' } };
        expect(await turn.invoke(changing)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ID_CONFLICT' } });
        actual.resolve(success());
        if (sameId) expect(await b).toEqual(await a);
        expect(await a).toMatchObject(completed);
        expect(f.entered).toEqual(['a']);
    } finally { first.resolve(true); second.resolve(true); actual.resolve(success()); await f.dispose(); }
});

it('ends cancelled admission without claiming the ID while the actual policy settles', async () => {
    const f = fixture(), gate = deferred<boolean>(), abort = new AbortController();
    f.controls.authorize = ({ invocationId }) => invocationId === 'a' ? gate.promise : true;
    try {
        const { turn, snapshot } = await f.observe();
        const pending = turn.invoke(f.request(snapshot, 'a'), { signal: abort.signal });
        abort.abort();
        expect(await pending).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_WAIT_ENDED' } });
        expect(f.interaction.inspect()).toMatchObject({ activeAuthorizations: 1, activeInvocations: 0, receiptEntries: 0 });
        expect(await turn.invoke(f.request(snapshot, 'b'))).toMatchObject(completed);
        gate.resolve(true);
        expect(await f.interaction.readReceipt('a')).toEqual(unavailable);
        expect(f.entered).toEqual(['b']);
    } finally { gate.resolve(true); await f.dispose(); }
});

it.each([4, 5])('checks a 5 ms wait deadline before admitting authorization at %i ms', async elapsed => {
    vi.useFakeTimers();
    const f = fixture(), gate = deferred<boolean>();
    f.controls.authorize = () => gate.promise;
    try {
        const { turn, snapshot } = await f.observe();
        const work = turn.invoke(f.request(snapshot, 'a'), { timeoutMs: 5 });
        await vi.advanceTimersByTimeAsync(elapsed);
        gate.resolve(true);
        const result = await work;
        if (elapsed === 4) {
            expect(result).toMatchObject(completed);
            expect(f.entered).toEqual(['a']);
        } else {
            expect(result).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_WAIT_ENDED' } });
            expect(f.entered).toEqual([]);
            expect(await f.interaction.readReceipt('a')).toEqual(unavailable);
        }
    } finally { gate.resolve(true); await f.dispose(); vi.useRealTimers(); }
});

it.each(['denies', 'throws'] as const)('reads the identical request already admitted during a suspended authorization that later %s', async mode => {
    const f = fixture(), earlier = deferred<boolean>(), actual = deferred<ExecutionFact>(), entered = deferred();
    const first = earlier.promise.then(value => {
        if (mode === 'throws') throw Error('private earlier authorization error');
        return value;
    });
    const permissions = [first, Promise.resolve(true)];
    f.controls.authorize = () => permissions.shift()!;
    f.controls.execute = () => { entered.resolve(); return actual.promise; };
    try {
        const { turn, snapshot } = await f.observe();
        const request = f.request(snapshot, 'same');
        const a = turn.invoke(request), b = turn.invoke(request);
        await entered.promise;
        actual.resolve(success());
        const admitted = await b;
        expect(admitted).toMatchObject(completed);
        earlier.resolve(false);
        expect(await a).toEqual(admitted);
        expect(f.entered).toEqual(['same']);
        expect(f.interaction.inspect().receiptEntries).toBe(1);
    } finally { earlier.resolve(false); actual.resolve(success()); await f.dispose(); }
});

it('a timed-out wait does not cancel the operation, release its source, or free the App slot', async () => {
    vi.useFakeTimers();
    const f = fixture(), started = deferred(), gate = deferred<ExecutionFact>();
    let executionSignal: InvocationContext['signal'] | undefined;
    f.controls.execute = context => { executionSignal = context.signal; started.resolve(); return gate.promise; };
    try {
        const { turn, snapshot } = await f.observe();
        const request = f.request(snapshot, 'a');
        const work = turn.invoke(request, { timeoutMs: 5 });
        await started.promise;
        await vi.advanceTimersByTimeAsync(5);
        expect(await work).toMatchObject({ status: 'pending', admitted: true, invocationId: 'a' });
        const duplicate = turn.invoke(request, { timeoutMs: 5 });
        await vi.advanceTimersByTimeAsync(5);
        expect(await duplicate).toEqual(await work);
        expect(f.entered).toEqual(['a']);
        expect(executionSignal?.aborted).toBe(false);
        expect(f.core.store.inspect().activeHolds).toBe(2);
        const next = await f.observe();
        expect(turn.isCurrent).toBe(false);
        expect(f.core.store.inspect().activeHolds).toBe(2);
        expect(await next.turn.invoke(f.request(next.snapshot, 'b'))).toMatchObject(busy);
        gate.resolve(success('late'));
        await vi.advanceTimersByTimeAsync(0);
        expect(await f.interaction.readReceipt('a')).toMatchObject({ ...completed, result: { success: true, data: { text: 'late' } } });
        expect(f.core.store.inspect().activeHolds).toBe(1);
        expect(await next.turn.invoke(f.request(next.snapshot, 'b'))).toMatchObject(completed);
    } finally { gate.resolve(success()); await f.dispose(); vi.useRealTimers(); }
});

it('publishes early Unknown with the real slot and hold intact until the execution actually exits', async () => {
    const f = fixture(), started = deferred(), gate = deferred<ExecutionFact>();
    f.controls.execute = () => { started.resolve(); return gate.promise; };
    try {
        const { turn, snapshot } = await f.observe();
        const work = turn.invoke(f.request(snapshot, 'first'));
        await started.promise;
        f.control.reportUnknown();
        const unknown = await work;
        expect(unknown).toMatchObject({ status: 'unknown', admitted: true, invocationId: 'first' });
        expect(await f.interaction.readReceipt('first')).toEqual(unknown);
        expect(await turn.invoke(f.request(snapshot, 'next'))).toMatchObject(busy);
        f.control.blockDispatch({ code: 'EXECUTION_CHANNEL_ENDED', message: 'The execution channel ended.' });
        expect(await turn.invoke(f.request(snapshot, 'new'))).toMatchObject({ status: 'rejected', admitted: false,
            issue: { code: 'EXECUTION_CHANNEL_ENDED' },
        });
        expect(await turn.invoke(f.request(snapshot, 'first'))).toEqual(unknown);
        turn.release();
        expect(f.core.store.inspect().activeHolds).toBe(1);
        expect(f.interaction.inspect()).toMatchObject({ activeInvocations: 1, activeInvocation: { status: 'unknown' } });
        const finished = vi.fn();
        void f.interaction.whenClosed().then(finished);
        f.interaction.close();
        await Promise.resolve();
        expect(finished).not.toHaveBeenCalled();
        expect(f.core.store.inspect().activeHolds).toBe(1);
        gate.resolve(success('late real completion'));
        await f.interaction.whenClosed();
        expect(finished).toHaveBeenCalledOnce();
        expect(f.core.store.inspect().activeHolds).toBe(0);
    } finally { gate.resolve(success()); await f.dispose(); }
});

it('preserves an exception as an admitted Unknown and releases the actually terminated execution', async () => {
    const f = fixture();
    try {
        const { turn, snapshot } = await f.observe();
        f.controls.execute = () => { throw Error('private app failure'); };
        const request = f.request(snapshot, 'throw');
        const uncertain = await turn.invoke(request);
        expect(uncertain).toMatchObject({ status: 'unknown', admitted: true });
        expect(JSON.stringify(uncertain)).not.toContain('private app failure');
        expect(f.core.store.inspect().activeHolds).toBe(1);
        expect(await turn.invoke(request)).toEqual(uncertain);
        f.controls.execute = () => success();
        expect(await turn.invoke(f.request(snapshot, 'next'))).toMatchObject(completed);
        expect(f.entered).toEqual(['throw', 'next']);
    } finally { await f.dispose(); }
});

it('keeps live-turn dedup after the exact receipt TTL and forgets the retired record', async () => {
    const f = fixture();
    try {
        const { turn, snapshot } = await f.observe();
        const req = f.request(snapshot, 'a');
        expect(await turn.invoke(req)).toMatchObject(completed);
        f.setTime(60_009);
        expect(await f.interaction.readReceipt('a')).toMatchObject(completed);
        f.setTime(60_010);
        expect(await f.interaction.readReceipt('a')).toEqual(unavailable);
        expect(await turn.invoke(req)).toEqual({ ...unavailable, admitted: true,
            appId: snapshot.appId, instanceId: snapshot.instanceId, invocationId: 'a',
        });
        f.controls.read = () => false;
        expect(await turn.invoke(req)).toEqual(unavailable);
        expect(f.interaction.inspect()).toMatchObject({ receiptEntries: 1, receiptContents: 0 });
        expect(f.entered).toEqual(['a']);
        turn.release();
        expect(f.interaction.inspect()).toMatchObject({ receiptEntries: 0, receiptContents: 0 });
        expect(await turn.invoke(req)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TURN_NOT_ACTIVE' } });
    } finally { await f.dispose(); }
});

it('observes execution statistics without advancing the receipt clock', async () => {
    const f = fixture();
    try {
        const { turn, snapshot } = await f.observe();
        expect(await turn.invoke(f.request(snapshot, 'a'))).toMatchObject(completed);
        f.setTime(60_010);
        expect(f.control.readStats()).toMatchObject({ receiptEntries: 1, receiptContents: 1 });
        expect(f.interaction.inspect()).toMatchObject({ receiptEntries: 1, receiptContents: 0 });
    } finally { await f.dispose(); }
});

it.each(['readReceipt', 'invoke'] as const)('keeps a timed-out receipt permission callback from %s owned until it settles', async method => {
    vi.useFakeTimers();
    const f = fixture(), gate = deferred<boolean>();
    try {
        const { turn, snapshot } = await f.observe();
        const request = f.request(snapshot, 'a');
        expect(await turn.invoke(request)).toMatchObject(completed);
        f.controls.read = () => gate.promise;
        const wait = { timeoutMs: 5 };
        const waiting = method === 'readReceipt' ? f.interaction.readReceipt('a', wait) : turn.invoke(request, wait);
        await vi.advanceTimersByTimeAsync(5);
        expect(await waiting).toEqual(unavailable);
        expect(f.control.readStats()).toMatchObject({ activeReads: 1, activeInvocations: 0, receiptContents: 1 });
        gate.resolve(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.control.readStats()).toMatchObject({ activeReads: 0, activeInvocations: 0, receiptContents: 1 });
        expect(await f.interaction.readReceipt('a')).toMatchObject(completed);
        expect(f.entered).toEqual(['a']);
        expect(f.authorized).toEqual(['a']);
    } finally { gate.resolve(true); await f.dispose(); vi.useRealTimers(); }
});

it('settles the real call even if the caller signal refuses listener cleanup', async () => {
    const f = fixture();
    const removeEventListener = vi.fn(() => { throw Error('caller refused listener removal'); });
    const signal = { aborted: false, addEventListener: vi.fn(), removeEventListener };
    try {
        const { turn, snapshot } = await f.observe();
        const result = await turn.invoke(f.request(snapshot, 'cleanup'), { signal });
        expect(result).toMatchObject(completed);
        expect(removeEventListener).toHaveBeenCalled();
        expect(f.entered).toEqual(['cleanup']);
    } finally { await f.dispose(); }
});

it('accepts an invocation ID beyond 256 bytes that fits the complete request', async () => {
    const f = fixture();
    try {
        const { turn, snapshot } = await f.observe();
        const id = '调用'.repeat(150);
        const result = await turn.invoke(f.request(snapshot, id));
        expect(result).toMatchObject({ ...completed, invocationId: id });
        expect(await f.interaction.readReceipt(id)).toEqual(result);
        expect(await turn.invoke(f.request(snapshot, id))).toEqual(result);
        expect(f.entered).toEqual([id]);
    } finally { await f.dispose(); }
});

it('actual large receipts only evict oldest retired bodies and never block new work', async () => {
    const f = fixture();
    try {
        const { turn, snapshot } = await f.observe();
        f.controls.execute = ({ invocationId }) => success(invocationId.padEnd(500 * 1024, 'x'));
        for (let index = 0; index < 36; index++) {
            expect((await turn.invoke(f.request(snapshot, 'large-' + index))).status).toBe('completed');
        }
        expect(f.interaction.inspect()).toMatchObject({ receiptEntries: 36, receiptContents: 36, retiredReceiptBytes: 0 });
        expect((await f.interaction.readReceipt('large-0')).status).toBe('completed');
        const next = await f.observe();
        expect(await f.interaction.readReceipt('large-0')).toEqual(unavailable);
        expect((await f.interaction.readReceipt('large-35')).status).toBe('completed');
        expect(f.interaction.inspect().retiredReceiptBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
        expect((await next.turn.invoke(f.request(next.snapshot, 'new'))).status).toBe('completed');
        expect(f.entered).toHaveLength(37);
    } finally { await f.dispose(); }
});
