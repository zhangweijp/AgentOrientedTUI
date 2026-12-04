import { expect, it, vi } from 'vitest';
import { createHostedAppInteraction, createSnapshotCore, createTurnCoordinator,
    type ExecutionFact, type InvocationContext,
} from '../host.js';
import { AppProducer, type AppFrameView } from '../producer.js';
import { checkWireJson, type AppObservation, type Invocation, type JsonObject, type ToolResult } from '../index.js';

function deferred<T = void>() {
    let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function fixture(checkDispatch?: Parameters<typeof createHostedAppInteraction>[1]['checkDispatch']) {
    const identity = { appId: 'app', instanceId: 'run' };
    const core = createSnapshotCore(identity);

    const projection = new AppProducer(identity.appId, identity.instanceId);
    const events: string[] = [];
    const entered = vi.fn<(context: InvocationContext) => void>();
    const controls = {
        waitForSample: undefined as (() => Promise<void>) | undefined,
        delayDispatch: undefined as ((context: InvocationContext) => Promise<void>) | undefined,
        finishClose: (): ToolResult | Promise<ToolResult> => ({ success: true }),
    };
    projection.defineViewTypes([{ name: 'Detail', id: 'detail', multiplicity: 'single', contextual: true,
        tools: [{ name: 'edit', description: 'Edit an item', inputSchema: { type: 'object', properties: {} },
            execute(_args, context) { events.push('edit ' + context?.target); return { success: true }; } }],
        onClose: {
            enabled: context => context?.canClose === true,
            execute(context) { events.push('close ' + context?.target); return controls.finishClose(); },
        },
    }]);
    function remove() {
        const result = projection.commit(() => ({ views: [] }));
        if (!result.ok) throw Error(result.issue.message);
        const received = projection.publishTo(core.committer);
        if (received.status === 'rejected') throw Error(received.issue.message);
    }
    let first = true;
    function publish(target: string, key = 'original', canClose = true, body = target) {
        const view: AppFrameView = { key, type: 'Detail', body, context: { target, canClose }, refs: [] };
        const result = projection.commit(() => ({ views: [view] }));
        if (!result.ok) throw Error(result.issue.message);
        const received = projection.publishTo(core.committer, { includeViewTypes: first });
        if (received.status === 'rejected') throw Error(received.issue.message);
        first = false;
    }
    publish('old');
    const turns = createTurnCoordinator();
    const { interaction, control } = createHostedAppInteraction(core.store, {
        ...identity,
        ...(checkDispatch === undefined ? {} : { checkDispatch }),
        async sampleProjection() {
            const latest = core.store.readLatest(identity.appId);
            if (latest.status !== 'ready') throw Error('Expected a healthy frame');
            const acquired = core.store.acquire(latest.snapshot.id);
            if (acquired.status === 'rejected') return acquired;
            const { hold } = acquired;
            try { await controls.waitForSample?.(); }
            catch (error) { hold.release(); throw error; }
            return { status: 'sampled', hold, execution: {
                resolve: () => ({ async execute(context, original): Promise<ExecutionFact> {
                    entered(context);
                    if (controls.delayDispatch) await controls.delayDispatch(context);
                    const { source } = context;
                    return source.kind === 'tool'
                        ? projection.invokeTypeTool(source.tool, source.receiver, context.effectiveArgs, original)
                        : projection.closeView(source.viewType, source.receiver, original);
                } }),
            } };
        },
    });
    async function adopt(closeOnly = false) {
        const turn = turns.beginTurn();
        const result = await turn.observe([interaction]);
        if (result.status === 'rejected') throw Error(result.issue.message);
        const app = result.apps[0]!;
        if (app.status === 'rejected') throw Error(app.issue.message);
        const snapshot = app.observation;
        const views = snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds }));
        const adopted = turn.adopt({ apps: [{ appId: snapshot.appId, instanceId: snapshot.instanceId, views: closeOnly ? [] : views, refs: [],
            closeViewIds: snapshot.views.filter(view => view.canClose).map(view => view.id) }] });
        if (adopted.status === 'rejected') throw Error(adopted.issue.message);
        return { snapshot, turn };
    }
    const close = (snapshot: AppObservation, invocationId = 'close'): Invocation =>
        ({ kind: 'closeView', appId: snapshot.appId, invocationId, viewId: snapshot.views[0]!.id });
    const edit = (snapshot: AppObservation, invocationId = 'edit'): Invocation =>
        ({ kind: 'tool', appId: snapshot.appId, invocationId, toolId: snapshot.tools[0]!.id, viewId: snapshot.views[0]!.id, args: {} });
    async function dispose() {
        turns.close();
        interaction.close();
        await interaction.whenClosed();
        expect(core.store.inspect().activeHolds).toBe(0);
        projection.close();

        core.lifecycle.dispose();
    }
    return { controls, entered, events, adopt, close, edit, publish, remove, core, interaction, control, turns, dispose };
}

it('retains the exact close action through an ordinary context or enabled update', async () => {
    const f = fixture();
    try {
        const { turn, snapshot } = await f.adopt(true);
        f.publish('new', undefined, false);
        expect(await turn.invoke(f.edit(snapshot))).toMatchObject({ status: 'rejected', admitted: false });
        expect(await turn.invoke(f.close(snapshot))).toMatchObject({ status: 'completed', admitted: true });
        expect(await turn.invoke(f.close(snapshot))).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(f.events).toEqual(['close old']);
        expect(turn.release()).toEqual([]);
        const newTurn = await f.adopt(true);
        expect(await newTurn.turn.invoke(f.close(newTurn.snapshot, 'fresh'))).toMatchObject({ status: 'rejected', admitted: false });
        expect(f.events).toEqual(['close old']);
    } finally { await f.dispose(); }
});

it('counts the original private Context and receiver fields against close dispatch capacity', async () => {
    const limit = 1024, target = 'private-' + 'c'.repeat(2 * limit);
    const check = vi.fn<NonNullable<Parameters<typeof createHostedAppInteraction>[1]['checkDispatch']>>((source, input, context) => {
        expect(source.kind).toBe('closeView');
        expect(input).toBeUndefined();
        checkWireJson({ ...source.receiver, operation: source.kind, context }, {
            maxDepth: 12, maxNodes: 100, maxCanonicalBytes: limit,
        });
    });
    const f = fixture(check);
    try {
        f.publish(target, undefined, true, 'public body');
        const { turn, snapshot } = await f.adopt(true);
        f.publish('short latest Context', undefined, false, 'public body');
        expect(await turn.invoke(f.close(snapshot))).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'REF_ARGUMENT_BUDGET_EXCEEDED' },
        });
        expect(check).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            kind: 'closeView', receiver: { viewId: 'detail', viewInstanceId: 'm:1' },
        }), undefined, { target, canClose: true });
        expect(f.entered).not.toHaveBeenCalled();
        expect(f.interaction.inspect().receiptEntries).toBe(0);
    } finally { await f.dispose(); }
});

it('rejects edit at original producer entry after close removed the page and retains both admitted outcomes', async () => {
    const f = fixture();
    f.controls.finishClose = () => { f.remove(); return { success: true }; };
    try {
        const { turn, snapshot } = await f.adopt();
        const result = await turn.invoke(f.close(snapshot));
        expect(result).toMatchObject({ status: 'completed', admitted: true });
        const edit = f.edit(snapshot);
        const rejected = await turn.invoke(edit);
        expect(rejected).toMatchObject({ status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } });
        expect(await turn.invoke(edit)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await turn.invoke(f.close(snapshot))).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await f.interaction.readReceipt({ turnId: turn.id, invocationId: edit.invocationId })).toEqual(rejected);
        expect(f.events).toEqual(['close old']);
        expect(f.entered).toHaveBeenCalledTimes(2);
    } finally { await f.dispose(); }
});

it.each(['tool', 'closeView'] as const)('rejects delayed %s entry against a same-ID replacement without rebinding', async kind => {
    const f = fixture(), entered = deferred(), gate = deferred();
    f.controls.delayDispatch = () => { entered.resolve(); return gate.promise; };
    try {
        const { turn, snapshot } = await f.adopt();
        const request = kind === 'tool' ? f.edit(snapshot) : f.close(snapshot);
        const work = turn.invoke(request);
        await entered.promise;
        f.publish('replacement', 'new opening');
        gate.resolve();
        const rejected = await work;
        expect(rejected).toMatchObject({ status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } });
        expect(await turn.invoke(request)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(f.events).toHaveLength(0);
        expect(f.entered).toHaveBeenCalledOnce();
    } finally { gate.resolve(); await f.dispose(); }
});

it('allows an already entered close to settle its actual business result after replacing the page', async () => {
    const f = fixture(), entered = deferred(), gate = deferred<ToolResult>();
    const business: ToolResult = { success: false, error: { code: 'BUSINESS_CONFLICT', message: 'External record changed' } };
    const finish = f.controls.finishClose;
    f.controls.finishClose = () => { entered.resolve(); return gate.promise; };
    try {
        const { turn, snapshot } = await f.adopt();
        const work = turn.invoke(f.close(snapshot));
        await entered.promise;
        f.publish('replacement', 'new opening');
        gate.resolve(business);
        const result = await work;
        expect(result).toMatchObject({ status: 'completed', admitted: true, result: business });
        expect(await turn.invoke(f.close(snapshot))).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(f.events).toEqual(['close old']);
    } finally { gate.resolve(business); f.controls.finishClose = finish; await f.dispose(); }
});

it('closes admission when the transport capacity check reenters', async () => {
    const check = vi.fn(() => f.interaction.close());
    const f = fixture(check);
    try {
        const { turn, snapshot } = await f.adopt();
        expect(await turn.invoke(f.edit(snapshot))).toMatchObject({ status: 'rejected', admitted: false });
        expect(check).toHaveBeenCalledOnce();
        await f.interaction.whenClosed();
        expect(f.interaction.inspect()).toMatchObject({ receiptEntries: 0, activeInvocations: 0 });
        expect(f.entered).not.toHaveBeenCalled();
    } finally { await f.dispose(); }
});

for (const order of ['execution first', 'sample first']) {
    it('drains actual execution and sampling during close, ' + order, async () => {
        const f = fixture(), execution = deferred<ToolResult>(), sampleGate = deferred();
        const executing = deferred(), sampling = deferred();
        const sampler = createTurnCoordinator();
        try {
            const { turn, snapshot } = await f.adopt();
            expect(await turn.invoke(f.edit(snapshot))).toMatchObject({ status: 'completed' });
            expect(await f.interaction.readReceipt({ turnId: turn.id, invocationId: 'edit' })).toMatchObject({ status: 'completed' });
            f.controls.finishClose = () => { executing.resolve(); return execution.promise; };
            f.controls.waitForSample = () => { sampling.resolve(); return sampleGate.promise; };
            const work = turn.invoke(f.close(snapshot));
            const preparing = sampler.beginTurn();
            const sample = preparing.observe([f.interaction]);
            await Promise.all([executing.promise, sampling.promise]);
            f.interaction.close();
            const settled = vi.fn();
            const completion = f.interaction.whenClosed();
            void completion.then(settled);
            expect(f.interaction.inspect()).toMatchObject({ activeInvocations: 1 });
            expect(f.core.store.inspect().activeHolds).toBeGreaterThanOrEqual(1);
            const finishExecution = () => execution.resolve({ success: true });
            const finishSample = () => sampleGate.resolve();
            const sequence = order === 'execution first' ? [finishExecution, finishSample] : [finishSample, finishExecution];
            sequence[0]!();
            await new Promise<void>(done => setImmediate(done));
            expect(settled).not.toHaveBeenCalled();
            sequence[1]!();
            expect(await f.interaction.readReceipt({ turnId: turn.id, invocationId: 'edit' })).toMatchObject({ status: 'unavailable' });
            expect(await work).toMatchObject({ status: 'unavailable', admitted: true });
            expect(await sample).toMatchObject({ status: 'observed', apps: [{ status: 'rejected' }] });
            preparing.release();
            await completion;
            expect(settled).toHaveBeenCalledOnce();
            expect(f.interaction.inspect()).toMatchObject({ activeInvocations: 0, receiptEntries: 0 });
            expect(f.core.store.inspect().activeHolds).toBe(0);
        } finally {
            execution.resolve({ success: true });
            sampleGate.resolve();
            sampler.close();
            await f.dispose();
        }
    });
}
