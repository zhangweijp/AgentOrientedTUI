// Run after building Core: node --expose-gc core/tests/fixtures/verify-snapshot-reachability.mjs
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createHostedAppInteraction, createSnapshotCore, createTurnCoordinator } from '../../dist/host.js';
import { originalViewContext } from '../../dist/snapshot/store.js';
import { AppProducer } from '../../dist/producer.js';

assert.equal(typeof global.gc, 'function', 'Run the probe with --expose-gc');
const definition = { name: 'read', description: 'Read the current file', inputSchema: { type: 'object', properties: {} } };
const absent = { payload: false, context: false };
const present = { payload: true, context: true };

async function verify(label, read, expected) {
    const limit = 40;
    for (let cycle = 1; cycle <= limit; cycle++) {
        // A WeakRef created or dereferenced earlier in this job is kept alive
        // until the job ends. Each GC and observation gets a separate turn.
        await nextTurn();
        global.gc();
        await nextTurn();
        const actual = read();
        const matches = Object.keys(expected).every(key => actual[key] === expected[key]);
        if (matches || cycle === limit) {
            console.log(JSON.stringify({ label, cycle, ...actual }));
            assert.deepEqual(actual, expected, label);
            return;
        }
    }
}

function reachability(refs) {
    return Object.fromEntries(Object.entries(refs).map(([key, ref]) => [key, ref.deref() !== undefined]));
}

function newCallbacks(label) {
    function tool() { return { success: true, data: label }; }
    function close() { return { success: true, data: label }; }
    return { tool, close, weak: { tool: new WeakRef(tool), close: new WeakRef(close) } };
}

async function verifyProducerGenerations() {
    const identity = { appId: 'probe', instanceId: 'generations' };
    const projection = new AppProducer(identity.appId, identity.instanceId);

    assert.equal('prepareFrame' in projection, false);
    assert.deepEqual(Object.getOwnPropertySymbols(projection), []);
    const callbacks = (() => {
        const { tool, close, weak } = newCallbacks('fixed');
        projection.defineViewTypes([{ name: 'File', multiplicity: 'single', contextual: true,
            tools: [{ ...definition, execute: tool }], onClose: { execute: close },
        }]);
        return weak;
    })();
    const generations = Array.from({ length: 12 }, (_, generation) => {
        const value = { generation };
        const committed = projection.commit(() => ({ views: [{
            type: 'File', body: String(generation), refs: [], context: value,
        }] }));
        assert.equal(committed.ok, true, committed.issue?.message);
        const stored = projection.nextPublication().draft.viewContexts.File;
        assert.notEqual(stored, value);
        assert.equal(Object.isFrozen(stored), true);
        return new WeakRef(stored);
    });
    function counts() {
        const contexts = generations.filter(ref => ref.deref() !== undefined).length;
        return { contexts, ...reachability(callbacks) };
    }
    try {
        assert.equal(projection.nextPublication().draft.views.length, 1);
        await verify('producer/current Context + fixed behavior', counts, { contexts: 1, tool: true, close: true });
    } finally { projection.close(); }
    await verify('producer/disposed', counts, { contexts: 0, tool: false, close: false });
}

function fixture(instanceId) {
    const identity = { appId: 'probe', instanceId };
    const core = createSnapshotCore(identity);
    const projection = new AppProducer(identity.appId, identity.instanceId);

    const turns = createTurnCoordinator();
    let projectedPayload;
    projection.defineViewTypes([{ name: 'File', multiplicity: 'single', contextual: true,
        tools: [{ ...definition, execute: (_args, context) => ({ success: true, data: context.label }) }],
        onClose: { execute: context => ({ success: true, data: context.label }) },
    }]);
    const { interaction } = createHostedAppInteraction(core.store, { ...identity, async sampleProjection() {
        const latest = core.store.readLatest(identity.appId);
        assert.equal(latest.status, 'ready');
        const acquired = core.store.acquire(latest.snapshot.id);
        assert.equal(acquired.status, 'acquired');
        // Observe the frozen Receiver value without owning it in the fixture.
        const [ref] = Object.values(acquired.hold.snapshot.refs);
        assert.equal(ref.valueSchema.type, 'object');
        projectedPayload = new WeakRef(ref.value);
        return { status: 'sampled', hold: acquired.hold, execution: {
            resolve: operation => ({ execute: (invocation, context) => operation.kind === 'tool'
                ? projection.invokeTypeTool(operation.tool, operation.receiver, invocation.effectiveArgs, context)
                : projection.closeView(operation.viewType, operation.receiver, context) }),
        } };
    } });
    let stopped = false;
    function publish(label) {
        const committed = projection.commit(() => ({ views: [{ type: 'File', body: label,
            refs: [{ id: 'secret', value: { label, nested: { data: label } }, valueSchema: { type: 'object' } }],
            context: { label },
        }] }));
        assert.equal(committed.ok, true, committed.issue?.message);
        const accepted = projection.publishTo(core.committer, { includeViewTypes: core.store.inspect().currentSnapshots === 0 });
        assert.equal(accepted.status, 'published', accepted.issue?.message);
        return new WeakRef(originalViewContext(accepted.snapshot, 'File'));
    }
    return {
        turns, publish,
        async sample(label, context = publish(label)) {
            const turn = turns.beginTurn();
            const observed = await turn.observe([interaction]);
            assert.equal(observed.status, 'observed', observed.issue?.message);
            assert.equal(observed.apps[0].status, 'observed', observed.apps[0].issue?.message);
            const snapshot = observed.apps[0].observation;
            const payload = projectedPayload;
            assert.ok(payload);
            projectedPayload = undefined;
            assert.equal(Object.hasOwn(snapshot.refs[0], 'target'), false);
            return { turn, snapshot, weak: { payload, context } };
        },
        async stop() {
            if (stopped) return;
            stopped = true;
            core.lifecycle.stop();
            interaction.close();
            await interaction.whenClosed();
            assert.equal(core.store.inspect().activeHolds, 0);
            projection.close();

            core.lifecycle.dispose();
            assert.equal(core.store.inspect().state, 'disposed');
            assert.throws(() => projection.nextPublication(), { code: 'PROJECTION_CLOSED' });
        },
    };
}

function adopt(turn, snapshot) {
    const apps = snapshot ? [{ appId: snapshot.appId, instanceId: snapshot.instanceId,
        views: [{ viewId: 'File', toolIds: snapshot.views[0].toolIds }],
        refs: [{ viewId: 'File', refId: 'secret' }], closeViewIds: ['File'] }] : [];
    const result = turn.adopt({ turn, apps });
    assert.equal(result.status, 'adopted', result.issue?.message);
    assert.deepEqual(result.cleanupIssues, []);
    return turn;
}

async function adoptEmpty(turns) {
    const turn = turns.beginTurn();
    assert.deepEqual(await turn.observe([]), { status: 'observed', apps: [] });
    adopt(turn);
    assert.deepEqual(turn.release(), []);
}

async function verifyLiveSource(adopted) {
    const label = adopted ? 'retired turn/live source' : 'released preparation/live source';
    const app = fixture(label);
    try {
        const first = await app.sample('A');
        const turn = adopted ? adopt(first.turn, first.snapshot) : undefined;
        const nextContext = app.publish('B');
        if (turn) await verify('active turn/original sample', () => reachability(first.weak), present);
        assert.deepEqual(first.turn.release(), []);
        const latest = await app.sample('B', nextContext);
        assert.deepEqual(latest.turn.release(), []);
        if (turn) {
            await adoptEmpty(app.turns);
        }
        await verify(label + '/original sample', () => reachability(first.weak), absent);
        await verify(label + '/current sample control', () => reachability(latest.weak), present);
        // Keep both ordinary Host handles live through the checks above.
        assert.equal(first.snapshot.views[0].body, 'A');
        if (turn) assert.equal(turn.isCurrent, false);
    } finally { app.turns.close(); await app.stop(); }
}

async function verifyStoppedSource(mode) {
    const app = fixture(mode);
    try {
        const first = await app.sample('A');
        const turn = mode === 'unadopted' ? undefined : adopt(first.turn, first.snapshot);
        if (mode === 'retired before stop') { assert.deepEqual(turn.release(), []); await adoptEmpty(app.turns); }
        await app.stop();
        if (mode === 'active at stop') {
            assert.equal(turn.isCurrent, true);
            assert.equal(turn.inspectRef('probe.File.secret', 'schema').status, 'ready');
            assert.equal(turn.inspectRef('probe.File.secret', 'value').status, 'ready');
            await verify('stopped source/active turn', () => reachability(first.weak), { ...absent, payload: true });
            assert.deepEqual(turn.release(), []);
        }
        await verify('stopped source/' + mode + '/final', () => reachability(first.weak), absent);
        assert.deepEqual(first.turn.release(), []);
        assert.equal(first.snapshot.views[0].body, 'A');
        if (turn) assert.equal(turn.isCurrent, false);
    } finally { app.turns.close(); await app.stop(); }
}

async function verifyExplicitOriginRetentionAndRelease() {
    // 1. Live Turn retains { app, interaction, authority } through GC when caller drops outer wrapper handle.
    const mapping = new WeakMap();
    const turns = createTurnCoordinator(handle => mapping.get(handle));
    const core = createSnapshotCore({ appId: 'origin', instanceId: 'live' });
    const projection = new AppProducer('origin', 'live');
    projection.defineViewTypes([{ name: 'File', multiplicity: 'single', contextual: true,
        tools: [{ ...definition, execute: (_args, context) => ({ success: true, data: { label: context.label } }) }],
    }]);
    let committed = projection.commit(() => ({ views: [{ type: 'File', body: 'A', context: { label: 'A' },
        refs: [{ id: 'secret', valueSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] }, value: { label: 'A' } }] }] }));
    assert.equal(committed.ok, true);
    assert.equal(projection.publishTo(core.committer, { includeViewTypes: true }).status, 'published');
    const snapshotRef = (() => {
        const latest = core.store.readLatest('origin');
        assert.equal(latest.status, 'ready');
        return new WeakRef(latest.snapshot);
    })();
    let retainedSelection;
    const { wrapperRef, interactionRef, retainedTurn, snap } = await (async () => {
        const { interaction } = createHostedAppInteraction(core.store, { appId: 'origin', instanceId: 'live', async sampleProjection() {
            const latest = core.store.readLatest('origin');
            assert.equal(latest.status, 'ready');
            const acquired = core.store.acquire(latest.snapshot.id);
            assert.equal(acquired.status, 'acquired');
            return { status: 'sampled', hold: acquired.hold, execution: { resolve: source => ({
                execute: ({ effectiveArgs }, context) => projection.invokeTypeTool(source.tool, source.receiver, effectiveArgs, context),
            }) } };
        } });
        const wrapper = { tag: 'ephemeral-handle' };
        mapping.set(wrapper, interaction);
        const retainedTurn = turns.beginTurn();
        const observed = await retainedTurn.observe([wrapper]);
        assert.equal(observed.status, 'observed');
        assert.equal(observed.apps[0].status, 'observed');
        return {
            wrapperRef: new WeakRef(wrapper),
            interactionRef: new WeakRef(interaction),
            retainedTurn,
            snap: observed.apps[0].observation,
        };
    })();
    // Caller dropped `wrapper` and `interaction`; cross-event-loop GC must NOT revoke the Preparing Turn!
    await verify('live preparing turn retains wrapper + interaction', () => ({
        wrapper: wrapperRef.deref() !== undefined, interaction: interactionRef.deref() !== undefined,
    }), { wrapper: true, interaction: true });
    retainedSelection = { turn: retainedTurn, apps: [{ appId: snap.appId, instanceId: snap.instanceId,
        views: [{ viewId: 'File', toolIds: snap.views[0].toolIds }],
        refs: [{ viewId: 'File', refId: 'secret' }], closeViewIds: [] }] };
    assert.equal(retainedTurn.adopt(retainedSelection).status, 'adopted');
    await verify('live active turn retains wrapper + interaction', () => ({
        wrapper: wrapperRef.deref() !== undefined, interaction: interactionRef.deref() !== undefined,
    }), { wrapper: true, interaction: true });
    const inspected = retainedTurn.inspectRef('origin.File.secret', 'value');
    assert.equal(inspected.status, 'ready');
    assert.equal(inspected.value.label, 'A');
    assert.equal((await retainedTurn.invoke({
        kind: 'tool', appId: 'origin', toolId: snap.tools[0].id, viewId: 'File', invocationId: 'after-gc', args: {},
    })).status, 'completed');

    // Release Turn while deliberately keeping `retainedTurn` and `retainedSelection` alive!
    assert.deepEqual(retainedTurn.release(), []);
    assert.equal(core.store.inspect().activeHolds, 0);
    core.lifecycle.stop();
    projection.close();
    core.lifecycle.dispose();
    await verify('released active turn unlinks wrapper, interaction, and snapshot even with turn retained', () => ({
        wrapper: wrapperRef.deref() !== undefined, interaction: interactionRef.deref() !== undefined, snapshot: snapshotRef.deref() !== undefined,
    }), { wrapper: false, interaction: false, snapshot: false });
    assert.equal(retainedTurn.isCurrent, false);
    assert.equal(retainedSelection.turn, retainedTurn);
    turns.close();

    // 2. Released Preparing Turn with a non-cooperative hanging sample Promise releases wrapper immediately and frees late hold once.
    const hangMap = new WeakMap();
    const hangTurns = createTurnCoordinator(handle => hangMap.get(handle));
    const hangCore = createSnapshotCore({ appId: 'hang', instanceId: 'run' });
    const hangProducer = new AppProducer('hang', 'run');
    hangProducer.defineViewTypes([{ name: 'File', multiplicity: 'single', contextual: false, tools: [] }]);
    assert.equal(hangProducer.commit(() => ({ views: [{ type: 'File', body: 'H', refs: [] }] })).ok, true);
    assert.equal(hangProducer.publishTo(hangCore.committer, { includeViewTypes: true }).status, 'published');
    let resolveSample, holdReleases = 0;
    const sampleGate = new Promise(resolve => { resolveSample = resolve; });
    const { hangWrapperRef, hangInteractionRef, hangTurn, hangPromise: initialHangPromise } = (() => {
        const { interaction } = createHostedAppInteraction(hangCore.store, { appId: 'hang', instanceId: 'run', async sampleProjection() {
            const latest = hangCore.store.readLatest('hang');
            assert.equal(latest.status, 'ready');
            const acquired = hangCore.store.acquire(latest.snapshot.id);
            assert.equal(acquired.status, 'acquired');
            const wrappedHold = { snapshot: acquired.hold.snapshot, release() { holdReleases++; acquired.hold.release(); } };
            await sampleGate;
            return { status: 'sampled', hold: wrappedHold, execution: { resolve: () => null } };
        } });
        const wrapper = { tag: 'hanging-wrapper' };
        hangMap.set(wrapper, interaction);
        const hangTurn = hangTurns.beginTurn();
        const hangPromise = hangTurn.observe([wrapper]);
        return {
            hangWrapperRef: new WeakRef(wrapper),
            hangInteractionRef: new WeakRef(interaction),
            hangTurn,
            hangPromise,
        };
    })();
    let hangPromise = initialHangPromise;
    assert.deepEqual(hangTurn.release(), []);
    // Wrapper MUST be collectable even while sampleGate is still pending and hangTurn is held!
    await verify('released preparing turn unlinks wrapper while sample still hangs', () => ({
        wrapper: hangWrapperRef.deref() !== undefined,
    }), { wrapper: false });
    resolveSample();
    const lateOutcome = await hangPromise;
    assert.equal(lateOutcome.status, 'rejected');
    assert.equal(lateOutcome.issue.code, 'TURN_NOT_ACTIVE');
    assert.equal(holdReleases, 1);
    assert.equal(hangCore.store.inspect().activeHolds, 0);
    hangCore.lifecycle.stop();
    hangProducer.close();
    hangCore.lifecycle.dispose();
    hangPromise = undefined;
    resolveSample = undefined;
    await verify('settled late sample allows interaction GC with old turn retained', () => ({
        interaction: hangInteractionRef.deref() !== undefined,
    }), { interaction: false });
    assert.equal(hangTurn.isCurrent, false);
    hangTurns.close();
}

await verifyProducerGenerations();
await verifyLiveSource(false);
await verifyLiveSource(true);
for (const mode of ['unadopted', 'retired before stop', 'active at stop']) await verifyStoppedSource(mode);
await verifyExplicitOriginRetentionAndRelease();
