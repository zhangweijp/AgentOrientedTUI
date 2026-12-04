import { expect, it, vi } from 'vitest';
import { createHostedAppInteraction, createSnapshotCore, createTurnCoordinator,
    type ExecutionFact, type InvocationContext, type AppInteractionPolicy } from '../host.js';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator } from '../producer.js';
import type { AppObservation, Invocation } from '../index.js';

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
    const core = createSnapshotCore(identity);
    const tools = createViewOwnedTools(identity.appId, identity.instanceId);
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    tools.defineViewTypes([{ name: 'Detail', multiplicity: 'single', contextual: false, onClose: { execute: () => ({ success: true }) }, tools: [
        { name: 'edit', execute: () => ({ success: true }), description: 'Edit', inputSchema: { type: 'object', properties: { note: { type: 'string' } } } },
    ] }]);
    const first = commitAppFrame(projection, tools, () => ({ views: [{
        type: 'Detail', body: 'original', refs: [],
    }] }));
    if (!first.ok) throw Error(first.issue.message);
    const accepted = projection.publishTo(core.committer, tools.viewTypes());
    if (accepted.status === 'rejected') throw Error(accepted.issue.message);

    const controls = {
        execute: (_context: InvocationContext): ExecutionFact | Promise<ExecutionFact> => success(),
        authorize: (_context: InvocationContext): ReturnType<AppInteractionPolicy['authorize']> => true,
        read: (_metadata: Parameters<AppInteractionPolicy['canReadReceipt']>[0]): ReturnType<AppInteractionPolicy['canReadReceipt']> => true,
        now: () => time,
    };
    const entered: string[] = [];
    const authorized: string[] = [];
    const turns = createTurnCoordinator();
    const { interaction, control } = createHostedAppInteraction(core.store, {
        ...identity, now: () => controls.now(),
        policy: {
            project: ({ source }) => ({ views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
                refs: [], closeViewIds: source.views.map(view => view.id) }),
            authorize: context => { authorized.push(context.invocationId); return controls.authorize(context); },
            canReadReceipt: metadata => controls.read(metadata),
        },
        execution: {
            retain({ sourceEpoch }) {
                if (sourceEpoch !== projection.token().epoch) throw Error('Wrong source epoch');
                return { retainExecution: () => () => {}, release() {}, execution: {
                    resolve: () => ({ execute(context) { entered.push(context.invocationId); return controls.execute(context); } }),
                } };
            },
        },
    });
    async function observe() {
        const turn = turns.beginTurn();
        const result = await turn.observe([interaction]);
        if (result.status === 'rejected') throw Error(result.issue.message);
        const app = result.apps[0]!;
        if (app.status === 'rejected') throw Error(app.issue.message);
        const snapshot = app.observation;
        const adopted = turn.adopt({ apps: [{ appId: snapshot.appId, instanceId: snapshot.instanceId,
            views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
            closeViewIds: snapshot.views.map(view => view.id), refs: [] }] });
        if (adopted.status === 'rejected') throw Error(adopted.issue.message);
        return { turn, snapshot };
    }
    const request = (snapshot: AppObservation, invocationId: string): Invocation =>
        ({ kind: 'tool', appId: snapshot.appId, invocationId, toolId: snapshot.tools[0]!.id, viewId: snapshot.views[0]!.id, args: {} });
    const close = (snapshot: AppObservation, invocationId: string): Invocation =>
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
    const firstStarted = deferred(), secondStarted = deferred();
    const gates = [{ gate: first, started: firstStarted }, { gate: second, started: secondStarted }];
    f.controls.authorize = () => { const { gate, started } = gates.shift()!; started.resolve(); return gate.promise; };
    f.controls.execute = () => { entered.resolve(); return actual.promise; };
    try {
        const { turn, snapshot } = await f.observe();
        const a = turn.invoke(f.request(snapshot, 'a'));
        await firstStarted.promise;
        const b = turn.invoke(f.request(snapshot, sameId ? 'a' : 'b'));
        await secondStarted.promise;
        expect(f.interaction.inspect()).toMatchObject({ activeAuthorizations: 2, activeInvocations: 0, receiptEntries: 0 });
        first.resolve(true);
        await entered.promise;
        second.resolve(true);
        if (!sameId) expect(await b).toMatchObject(busy);
        expect(f.interaction.inspect().receiptEntries).toBe(1);
        const changing = { ...f.request(snapshot, 'a'), args: { note: 'different' } };
        expect(await turn.invoke(changing)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ID_CONFLICT' } });
        actual.resolve(success());
        if (sameId) expect(await b).toEqual(await a);
        expect(await a).toMatchObject(completed);
        expect(f.entered).toEqual(['a']);
    } finally { first.resolve(true); second.resolve(true); actual.resolve(success()); await f.dispose(); }
});

it('ends cancelled admission without claiming the ID while the actual policy settles', async () => {
    const f = fixture(), gate = deferred<boolean>(), abort = new AbortController(), authorizing = deferred();
    f.controls.authorize = ({ invocationId }) => {
        if (invocationId !== 'a') return true;
        authorizing.resolve();
        return gate.promise;
    };
    try {
        const { turn, snapshot } = await f.observe();
        const pending = turn.invoke(f.request(snapshot, 'a'), { signal: abort.signal });
        await authorizing.promise;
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
    const f = fixture(), gate = deferred<boolean>(), authorizing = deferred();
    f.controls.authorize = () => { authorizing.resolve(); return gate.promise; };
    try {
        const { turn, snapshot } = await f.observe();
        const work = turn.invoke(f.request(snapshot, 'a'), { timeoutMs: 5 });
        await authorizing.promise;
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
    const authorizing = deferred();
    const permissions = [first, Promise.resolve(true)];
    f.controls.authorize = () => { authorizing.resolve(); return permissions.shift()!; };
    f.controls.execute = () => { entered.resolve(); return actual.promise; };
    try {
        const { turn, snapshot } = await f.observe();
        const request = f.request(snapshot, 'same');
        const a = turn.invoke(request);
        await authorizing.promise;
        const b = turn.invoke(request);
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
        const reading = deferred();
        f.controls.read = () => { reading.resolve(); return true; };
        const duplicate = turn.invoke(request, { timeoutMs: 5 });
        await reading.promise;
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
        const reading = deferred();
        f.controls.read = () => { reading.resolve(); return gate.promise; };
        const wait = { timeoutMs: 5 };
        const waiting = method === 'readReceipt' ? f.interaction.readReceipt('a', wait) : turn.invoke(request, wait);
        await reading.promise;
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
        f.controls.execute = ({ invocationId }) => success(invocationId.padEnd(320 * 1024, 'x'));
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

it('returns the new actual result when history is full and preserves its live fingerprint', async () => {
    const f = fixture();
    try {
        const { turn, snapshot } = await f.observe();
        const data = 'x'.repeat(500 * 1024);
        f.controls.execute = () => success(data);
        for (let index = 0; index < 36; ++index) {
            expect((await turn.invoke(f.request(snapshot, 'pressure-' + index))).status).toBe('completed');
        }
        expect(f.interaction.inspect().receiptEntries).toBe(36);
        expect(f.interaction.inspect().receiptContents).toBeLessThan(36);
        expect(await f.interaction.readReceipt('pressure-35')).toEqual(unavailable);
        const request = f.request(snapshot, 'pressure-35');
        expect(await turn.invoke(request)).toMatchObject({ status: 'unavailable', admitted: true });
        expect(await turn.invoke({ ...request, args: { note: 'different' } })).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ID_CONFLICT' },
        });
        expect(f.entered).toHaveLength(36);
    } finally { await f.dispose(); }
});


it('deduplicates canonical key order using SHA-256 without reauthorizing or reexecuting', async () => {
    const f = fixture();
    const digest = vi.spyOn(globalThis.crypto.subtle, 'digest');
    try {
        const { turn, snapshot } = await f.observe();
        const request = { ...f.request(snapshot, 'canonical'), args: { note: 'same' } };
        const first = await turn.invoke(request);
        const reordered = Object.fromEntries(Object.entries(request).reverse()) as Invocation;
        expect(await turn.invoke(reordered)).toEqual(first);
        expect(await turn.invoke({ ...request, args: { note: 'changed' } })).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ID_CONFLICT' },
        });
        expect(f.entered).toEqual(['canonical']);
        expect(f.authorized).toEqual(['canonical']);
        expect(digest).toHaveBeenCalledTimes(3);
        expect(digest.mock.calls.every(([algorithm]) => algorithm === 'SHA-256')).toBe(true);
    } finally { digest.mockRestore(); await f.dispose(); }
});

it('cancels the fingerprint wait without admitting a call or pretending native work has ended', async () => {
    const f = fixture(), gate = deferred<ArrayBuffer>(), abort = new AbortController();
    const digest = vi.spyOn(globalThis.crypto.subtle, 'digest').mockReturnValueOnce(gate.promise);
    try {
        const { turn, snapshot } = await f.observe();
        const work = turn.invoke(f.request(snapshot, 'hashing'), { signal: abort.signal });
        expect(digest).toHaveBeenCalledOnce();
        abort.abort();
        expect(await work).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_WAIT_ENDED' } });
        expect(f.authorized).toEqual([]);
        expect(f.entered).toEqual([]);
        expect(f.interaction.inspect().receiptEntries).toBe(0);
        f.interaction.close();
        const closed = vi.fn();
        void f.interaction.whenClosed().then(closed);
        await Promise.resolve();
        expect(closed).not.toHaveBeenCalled();
        gate.resolve(new ArrayBuffer(32));
        await f.interaction.whenClosed();
        expect(closed).toHaveBeenCalledOnce();
    } finally { gate.resolve(new ArrayBuffer(32)); digest.mockRestore(); await f.dispose(); }
});

it('does not authorize or dispatch a late fingerprint from a retired Turn', async () => {
    const f = fixture(), gate = deferred<ArrayBuffer>();
    const digest = vi.spyOn(globalThis.crypto.subtle, 'digest').mockReturnValueOnce(gate.promise);
    try {
        const { turn, snapshot } = await f.observe();
        const work = turn.invoke(f.request(snapshot, 'old'));
        expect(digest).toHaveBeenCalledOnce();
        const next = await f.observe();
        gate.resolve(new ArrayBuffer(32));
        expect(await work).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TURN_NOT_ACTIVE' } });
        expect(f.authorized).toEqual([]);
        expect(f.entered).toEqual([]);
        expect(await next.turn.invoke(f.request(next.snapshot, 'new'))).toMatchObject(completed);
        expect(f.entered).toEqual(['new']);
    } finally { gate.resolve(new ArrayBuffer(32)); digest.mockRestore(); await f.dispose(); }
});

it('bounds outstanding non-cooperative authorization after each caller has stopped waiting', async () => {
    const f = fixture(), releasePolicy = deferred<boolean>();
    try {
        const { turn, snapshot } = await f.observe();
        let pending = 0;
        for (let index = 0; index < 130; ++index) {
            const entered = deferred<void>();
            const caller = new AbortController();
            f.controls.authorize = () => { entered.resolve(); return releasePolicy.promise; };
            const result = turn.invoke(f.request(snapshot, 'pending-policy-' + index), { signal: caller.signal });
            const first = await Promise.race([result, entered.promise.then(() => 'entered' as const)]);
            if (first !== 'entered') {
                expect(first).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_CAPACITY' } });
                break;
            }
            pending++;
            caller.abort();
            expect(await result).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_WAIT_ENDED' } });
        }
        expect(pending).toBeGreaterThan(100);
        expect(pending).toBeLessThan(130);
        expect(f.interaction.inspect()).toMatchObject({ activeAuthorizations: pending, receiptEntries: 0 });
        expect(f.entered).toEqual([]);
        f.interaction.close();
        const closed = vi.fn();
        void f.interaction.whenClosed().then(closed);
        await Promise.resolve();
        expect(closed).not.toHaveBeenCalled();
        releasePolicy.resolve(true);
        await f.interaction.whenClosed();
        expect(closed).toHaveBeenCalledOnce();
        expect(f.interaction.inspect().activeAuthorizations).toBe(0);
        expect(f.entered).toEqual([]);
    } finally { releasePolicy.resolve(true); await f.dispose(); }
});

it('bounds live dedup records by actual identifier storage without evicting accepted fingerprints', async () => {
    const f = fixture();
    try {
        const { turn, snapshot } = await f.observe();
        const payload = 'locator'.repeat(73_000);
        const accepted: string[] = [];
        for (let index = 0; index < 10; ++index) {
            const id = payload + index;
            const result = await turn.invoke(f.request(snapshot, id));
            if (result.status === 'rejected') {
                expect(result).toMatchObject({ admitted: false, issue: { code: 'INVOCATION_CAPACITY' } });
                break;
            }
            expect(result).toMatchObject(completed);
            accepted.push(id);
        }
        expect(accepted).toHaveLength(4);
        expect(f.interaction.inspect().receiptEntries).toBe(accepted.length);
        const original = f.request(snapshot, accepted[0]!);
        expect(await turn.invoke(original)).toMatchObject(completed);
        expect(await turn.invoke({ ...original, args: { note: 'different' } })).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ID_CONFLICT' },
        });
        expect(f.entered.map(id => id.at(-1))).toEqual(['0', '1', '2', '3']);
    } finally { await f.dispose(); }
});

it('does not retain a receipt or arm expiry when the retention clock closes the interaction during finish', async () => {
    let time = 1_000;
    let closeOnNextClock = false;
    const f = fixture('close-during-finish');
    f.controls.now = () => {
        time += 10;
        if (closeOnNextClock) {
            closeOnNextClock = false;
            f.interaction.close();
        }
        return time;
    };
    f.controls.execute = async () => {
        closeOnNextClock = true;
        return { status: 'completed', result: { success: true, data: { note: 'finished-while-closing' } } };
    };
    try {
        const { turn, snapshot } = await f.observe();
        const result = await turn.invoke(f.request(snapshot, 'close-during-finish'));
        expect(result).toMatchObject({ status: 'unavailable', admitted: true, invocationId: 'close-during-finish' });
        await f.interaction.whenClosed();
        expect(await f.interaction.readReceipt('close-during-finish')).toEqual(unavailable);
        expect(f.interaction.inspect()).toMatchObject({
            closed: true,
            activeInvocations: 0,
            receiptEntries: 0,
            receiptContents: 0,
            receiptBytes: 0,
            retiredReceiptBytes: 0,
        });
    } finally { await f.dispose(); }
});
