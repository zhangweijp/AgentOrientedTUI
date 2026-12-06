import { expect, it, vi } from 'vitest';
import { createHostedAppInteraction, createSnapshotCore, createTurnCoordinator,
    type ExecutionFact, type InvocationContext } from '../host.js';
import { AppProducer } from '../producer.js';
import type { AppObservation, Invocation, Turn } from '../index.js';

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

const duplicate = { status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } };
const lookup = (turn: Turn, invocationId: string) => ({ turnId: turn.id, invocationId });

function fixture(instanceId = 'run') {
    const identity = { appId: 'app', instanceId };
    const core = createSnapshotCore(identity);

    const projection = new AppProducer(identity.appId, identity.instanceId);
    projection.defineViewTypes([{ name: 'Detail', multiplicity: 'single', contextual: false, onClose: { execute: () => ({ success: true }) }, tools: [
        { name: 'edit', execute: () => ({ success: true }), description: 'Edit', inputSchema: { type: 'object', properties: { note: { type: 'string' } } } },
    ] }]);
    const first = projection.commit(() => ({ views: [{
        type: 'Detail', body: 'original', refs: [],
    }] }));
    if (!first.ok) throw Error(first.issue.message);
    const accepted = projection.publishTo(core.committer, { includeViewTypes: true });
    if (accepted.status === 'rejected') throw Error(accepted.issue.message);

    const controls = {
        execute: (_context: InvocationContext): ExecutionFact | Promise<ExecutionFact> => success(),
        checkDispatch: () => {},
    };
    const entered: string[] = [];
    const turns = createTurnCoordinator();
    const { interaction, control } = createHostedAppInteraction(core.store, {
        ...identity, checkDispatch: () => controls.checkDispatch(),
        execution: {
            retain({ sourceEpoch }) {
                if (sourceEpoch !== projection.token().epoch) throw Error('Wrong source epoch');
                return { retainExecution: () => () => {}, release() {}, execution: {
                    resolve: () => ({ execute(context) { entered.push(context.invocationId); return controls.execute(context); } }),
                } };
            },
        },
    });
    async function observe(coordinator = turns) {
        const turn = coordinator.beginTurn();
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

        core.lifecycle.dispose();
    }
    return { core, observe, request, close, interaction, control, controls, entered, dispose };
}

it('admits one actual Tool or close per App and immediately refuses other IDs', async () => {
    const f = fixture(), peer = fixture('peer'), started = deferred(), gate = deferred<ExecutionFact>();
    f.controls.execute = () => { started.resolve(); return gate.promise; };
    try {
        const { turn, snapshot } = await f.observe();
        const req = f.request(snapshot, 'a');
        const a = turn.invoke(req);
        await started.promise;
        expect(await turn.invoke(req, { timeoutMs: 0 })).toMatchObject(duplicate);
        expect(await turn.invoke({ ...req, args: null } as never)).toMatchObject(duplicate);
        expect(f.interaction.inspect().activeInvocation).toEqual({
            status: 'pending', appId: snapshot.appId, instanceId: snapshot.instanceId, turnId: turn.id, invocationId: 'a',
        });
        expect(await turn.invoke(f.close(snapshot, 'b'))).toMatchObject(busy);
        expect(await turn.invoke(f.request(snapshot, 'c'))).toMatchObject(busy);
        expect(f.interaction.inspect()).toMatchObject({ activeInvocations: 1 });
        expect(f.entered).toEqual(['a']);
        const other = await peer.observe();
        expect(await other.turn.invoke(peer.request(other.snapshot, 'a'))).toMatchObject(completed);
        gate.resolve(success());
        expect(await a).toMatchObject(completed);
        expect(f.entered).toEqual(['a']);
        expect(await turn.invoke(f.close(snapshot, 'b'))).toMatchObject(completed);
        expect(f.entered).toEqual(['a', 'b']);
    } finally { gate.resolve(success()); await f.dispose(); await peer.dispose(); }
});

it.each(['dispatch', 'listener'] as const)('rechecks the same ID after a synchronous %s callback reenters', async callback => {
    const f = fixture();
    try {
        const { turn, snapshot } = await f.observe();
        const request = f.request(snapshot, 'same');
        let inner: ReturnType<Turn['invoke']> | undefined;
        const reenter = () => { inner = turn.invoke(request); };
        let signal;
        if (callback === 'dispatch') {
            f.controls.checkDispatch = () => { f.controls.checkDispatch = () => {}; reenter(); };
        } else {
            signal = { aborted: false, addEventListener: reenter, removeEventListener() {} };
        }
        expect(await turn.invoke(request, { signal })).toMatchObject(duplicate);
        expect(await inner).toMatchObject(completed);
        expect(f.entered).toEqual(['same']);
    } finally { await f.dispose(); }
});

it.each([4, 5])('checks the wait deadline after dispatch validation at %i ms', async elapsed => {
    vi.useFakeTimers();
    const f = fixture();
    try {
        const { turn, snapshot } = await f.observe();
        const request = f.request(snapshot, 'a');
        f.controls.checkDispatch = () => { vi.advanceTimersByTime(elapsed); };
        const result = await turn.invoke(request, { timeoutMs: 5 });
        if (elapsed === 4) expect(result).toMatchObject(completed);
        else {
            expect(result).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_WAIT_ENDED' } });
            expect(f.entered).toEqual([]);
            expect(await turn.invoke(request)).toMatchObject(completed);
        }
        expect(f.entered).toEqual(['a']);
    } finally { await f.dispose(); vi.useRealTimers(); }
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
        expect(f.interaction.inspect().activeInvocation).toMatchObject({ status: 'pending', turnId: turn.id, invocationId: 'a' });
        expect(f.entered).toEqual(['a']);
        expect(executionSignal?.aborted).toBe(false);
        expect(f.core.store.inspect().activeHolds).toBe(2);
        expect(turn.release()).toEqual([]);
        const next = await f.observe();
        expect(turn.isCurrent).toBe(false);
        expect(f.core.store.inspect().activeHolds).toBe(2);
        expect(await next.turn.invoke(f.request(next.snapshot, 'b'))).toMatchObject(busy);
        gate.resolve(success('late'));
        await vi.advanceTimersByTimeAsync(0);
        expect(f.interaction.inspect().activeInvocations).toBe(0);
        expect(f.entered).toEqual(['a']);
        expect(await turn.invoke(request)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TURN_NOT_ACTIVE' } });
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
        expect(f.interaction.inspect().activeInvocation).toMatchObject({ status: 'unknown', turnId: turn.id, invocationId: 'first' });
        expect(await turn.invoke(f.request(snapshot, 'next'))).toMatchObject(busy);
        f.control.blockDispatch({ code: 'EXECUTION_CHANNEL_ENDED', message: 'The execution channel ended.' });
        expect(await turn.invoke(f.request(snapshot, 'new'))).toMatchObject({ status: 'rejected', admitted: false,
            issue: { code: 'EXECUTION_CHANNEL_ENDED' },
        });
        expect(await turn.invoke(f.request(snapshot, 'first'))).toMatchObject(duplicate);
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
        expect(await turn.invoke(request)).toMatchObject(duplicate);
        f.controls.execute = () => success();
        expect(await turn.invoke(f.request(snapshot, 'next'))).toMatchObject(completed);
        expect(f.entered).toEqual(['throw', 'next']);
    } finally { await f.dispose(); }
});

it('keeps live-turn dedup without a historical result or expiration clock', async () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
        const { turn, snapshot } = await f.observe();
        const req = f.request(snapshot, 'a');
        expect(await turn.invoke(req)).toMatchObject(completed);
        expect(f.interaction).not.toHaveProperty('readReceipt');
        expect(f.interaction.inspect()).toEqual({ closed: false, activeInvocations: 0 });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(await turn.invoke(req)).toMatchObject(duplicate);
        expect(f.entered).toEqual(['a']);
        turn.release();
        expect(await turn.invoke(req)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TURN_NOT_ACTIVE' } });
        const next = await f.observe();
        expect(await next.turn.invoke(f.request(next.snapshot, 'a'))).toMatchObject(completed);
        expect(f.entered).toEqual(['a', 'a']);
    } finally { await f.dispose(); vi.useRealTimers(); }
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
        expect(await turn.invoke(f.request(snapshot, id))).toMatchObject(duplicate);
        expect(f.entered).toEqual([id]);
    } finally { await f.dispose(); }
});

it('delivers large results directly without retaining a retired result pool', async () => {
    const f = fixture();
    try {
        const { turn, snapshot } = await f.observe();
        f.controls.execute = ({ invocationId }) => success(invocationId.padEnd(320 * 1024, 'x'));
        for (let index = 0; index < 36; index++) {
            const id = 'large-' + index;
            expect(await turn.invoke(f.request(snapshot, id))).toMatchObject({ ...completed, result: { data: { text: id.padEnd(320 * 1024, 'x') } } });
        }
        expect(turn.release()).toEqual([]);
        const next = await f.observe();
        expect((await next.turn.invoke(f.request(next.snapshot, 'new'))).status).toBe('completed');
        expect(f.entered).toHaveLength(37);
    } finally { await f.dispose(); }
});

it('delivers repeated large results without a history pool and preserves live admission markers', async () => {
    const f = fixture();
    try {
        const { turn, snapshot } = await f.observe();
        const data = 'x'.repeat(500 * 1024);
        f.controls.execute = () => success(data);
        for (let index = 0; index < 88; ++index) {
            expect(await turn.invoke(f.request(snapshot, 'pressure-' + index))).toMatchObject({ ...completed, result: { data: { text: data } } });
        }
        const request = f.request(snapshot, 'pressure-87');
        expect(await turn.invoke(request)).toMatchObject(duplicate);
        expect(await turn.invoke({ ...request, args: { note: 'different' } })).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' },
        });
        expect(f.entered).toHaveLength(88);
    } finally { await f.dispose(); }
});


it('keeps equal local IDs independent in two Turns observing the same Run', async () => {
    const f = fixture(), secondCoordinator = createTurnCoordinator();
    try {
        const a = await f.observe(), b = await f.observe(secondCoordinator);
        expect(a.turn.id).not.toBe(b.turn.id);
        const left = lookup(a.turn, '7'), right = lookup(b.turn, '7');
        f.controls.execute = context => success(context.turnId);
        const first = await a.turn.invoke(f.request(a.snapshot, '7'));
        const second = await b.turn.invoke(f.request(b.snapshot, '7'));
        expect(first).toMatchObject({ ...completed, ...left, result: { data: { text: a.turn.id } } });
        expect(second).toMatchObject({ ...completed, ...right, result: { data: { text: b.turn.id } } });
        expect(a.turn.release()).toEqual([]);
        expect(await b.turn.invoke(f.request(b.snapshot, '7'))).toMatchObject(duplicate);
        expect(await b.turn.invoke(f.request(b.snapshot, '7'))).toMatchObject(duplicate);
        expect(await a.turn.invoke(f.request(a.snapshot, '7'))).toMatchObject({ admitted: false, issue: { code: 'TURN_NOT_ACTIVE' } });
        expect(b.turn.release()).toEqual([]);
        expect(f.entered).toEqual(['7', '7']);
    } finally { secondCoordinator.close(); await f.dispose(); }
});

it('reclaims only the retired Turn admission budget and preserves other live markers', async () => {
    const f = fixture(), other = createTurnCoordinator();
    try {
        const { turn, snapshot } = await f.observe(), b = await f.observe(other);
        const prefix = 'invocation-'.padEnd(16_384, 'x');
        const bRequest = f.request(b.snapshot, 'other');
        expect(await b.turn.invoke(bRequest)).toMatchObject(completed);
        let unseen: Invocation | undefined;
        for (let index = 0; index < 145; index++) {
            const request = f.request(snapshot, prefix + index);
            const outcome = await turn.invoke(request);
            if (outcome.status === 'rejected') {
                expect(outcome).toMatchObject({ admitted: false, issue: { code: 'INVOCATION_CAPACITY' } });
                unseen = request;
                break;
            }
            expect(outcome).toMatchObject(completed);
        }
        expect(f.entered.length).toBeGreaterThan(65);
        if (!unseen) throw Error('Expected bounded admission records');
        const count = f.entered.length;
        expect(await turn.invoke(f.request(snapshot, prefix + '0'))).toMatchObject(duplicate);
        expect(await turn.invoke(unseen)).toMatchObject({ admitted: false, issue: { code: 'INVOCATION_CAPACITY' } });
        expect(turn.release()).toEqual([]);
        expect(await b.turn.invoke(bRequest)).toMatchObject(duplicate);
        expect(await b.turn.invoke({ ...unseen, appId: b.snapshot.appId })).toMatchObject(completed);
        expect(await b.turn.invoke({ ...unseen, appId: b.snapshot.appId })).toMatchObject(duplicate);
        expect(f.entered).toHaveLength(count + 1);
    } finally { other.close(); await f.dispose(); }
});

it('bounds live dedup records by actual identifier storage without evicting accepted markers', async () => {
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
        const original = f.request(snapshot, accepted[0]!);
        expect(await turn.invoke(original)).toMatchObject(duplicate);
        expect(await turn.invoke({ ...original, args: { note: 'different' } })).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' },
        });
        expect(f.entered.map(id => id.at(-1))).toEqual(['0', '1', '2', '3']);
    } finally { await f.dispose(); }
});

it('preserves the first live unavailable result when close races actual completion', async () => {
    const f = fixture('close-during-finish'), entered = deferred(), gate = deferred<ExecutionFact>();
    f.controls.execute = () => { entered.resolve(); return gate.promise; };
    try {
        const { turn, snapshot } = await f.observe();
        const work = turn.invoke(f.request(snapshot, 'close-during-finish'));
        await entered.promise;
        f.interaction.close();
        expect(f.interaction.inspect()).toMatchObject({ closed: true, activeInvocations: 1 });
        gate.resolve(success('finished-while-closing'));
        expect(await work).toMatchObject({ status: 'unavailable', admitted: true, appId: snapshot.appId,
            instanceId: snapshot.instanceId, turnId: turn.id, invocationId: 'close-during-finish' });
        await f.interaction.whenClosed();
        expect(f.interaction.inspect()).toEqual({ closed: true, activeInvocations: 0 });
        expect(f.entered).toEqual(['close-during-finish']);
    } finally { gate.resolve(success()); await f.dispose(); }
});

it('delivers an already-settled terminal receipt when synchronous execution crosses timeoutMs before the timer fires', async () => {
    let monotonic = 1_000;
    const nowSpy = vi.spyOn(globalThis.performance, 'now').mockImplementation(() => monotonic);
    const f = fixture('sync-over-deadline');
    f.controls.execute = () => {
        monotonic += 80;
        return { status: 'completed', result: { success: true, data: { note: 'settled-before-timer' } } };
    };
    try {
        const { turn, snapshot } = await f.observe();
        const result = await turn.invoke(f.request(snapshot, 'sync-over-deadline'), { timeoutMs: 25 });
        expect(result).toMatchObject({
            status: 'completed',
            admitted: true,
            turnId: turn.id,
            invocationId: 'sync-over-deadline',
            result: { success: true, data: { note: 'settled-before-timer' } },
        });
        expect(f.entered).toEqual(['sync-over-deadline']);
    } finally {
        nowSpy.mockRestore();
        await f.dispose();
    }
});
