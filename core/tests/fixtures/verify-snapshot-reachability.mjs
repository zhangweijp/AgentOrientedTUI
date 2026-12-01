// Run after building Core: node --expose-gc core/tests/fixtures/verify-snapshot-reachability.mjs
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createHostedAppInteraction, createSnapshotCore, createTurnCoordinator } from '../../dist/host.js';
import { originalViewContext } from '../../dist/snapshot/store.js';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator } from '../../dist/producer.js';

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
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    const registry = createViewOwnedTools(identity.appId, identity.instanceId);
    assert.equal('prepareFrame' in registry, false);
    assert.deepEqual(Object.getOwnPropertySymbols(registry), []);
    const callbacks = (() => {
        const { tool, close, weak } = newCallbacks('fixed');
        registry.defineViewTypes([{ name: 'File', multiplicity: 'single', contextual: true,
            tools: [{ ...definition, execute: tool }], onClose: { execute: close },
        }]);
        return weak;
    })();
    const owner = {};
    const generations = Array.from({ length: 12 }, (_, generation) => {
        const value = { generation };
        const committed = commitAppFrame(projection, registry, () => ({ views: [{
            owner, type: 'File', body: String(generation), refs: [], context: value,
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
        assert.equal(registry.inspect().views, 1);
        await verify('producer/current Context + fixed behavior', counts, { contexts: 1, tool: true, close: true });
    } finally { projection.close(); registry.dispose(); }
    await verify('producer/disposed', counts, { contexts: 0, tool: false, close: false });
}

function fixture(instanceId) {
    const identity = { appId: 'probe', instanceId };
    const core = createSnapshotCore(identity);
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    const registry = createViewOwnedTools(identity.appId, instanceId);
    const turns = createTurnCoordinator();
    const owner = {};
    let projectedPayload;
    registry.defineViewTypes([{ name: 'File', multiplicity: 'single', contextual: true,
        tools: [{ ...definition, execute: (_args, context) => ({ success: true, data: context.label }) }],
        onClose: { execute: context => ({ success: true, data: context.label }) },
    }]);
    const { interaction } = createHostedAppInteraction(core.store, { ...identity, policy: {
        project({ source }) {
            const [ref] = Object.values(source.refs);
            assert.equal(ref.scope, 'private');
            // Observe the actual frozen Receiver value, without retaining it in the fixture.
            projectedPayload = new WeakRef(ref.target.payload);
            return { refs: [{ viewId: 'File', refId: ref.id }], toolIds: Object.keys(source.tools), closeViewIds: ['File'] };
        },
        authorize: () => true,
        canReadReceipt: () => true,
    }, async sampleProjection() {
        const latest = core.store.readLatest(identity.appId);
        assert.equal(latest.status, 'ready');
        const acquired = core.store.acquire(latest.snapshot.id);
        assert.equal(acquired.status, 'acquired');
        return { status: 'sampled', hold: acquired.hold, execution: {
            resolve: operation => ({ execute: (invocation, context) => operation.kind === 'tool'
                ? registry.invokeTypeTool(operation.tool, operation.receiver, invocation.effectiveInput, context)
                : registry.closeView(operation.viewType, operation.receiver, context) }),
        } };
    } });
    let stopped = false;
    return {
        turns,
        async sample(label) {
            const committed = commitAppFrame(projection, registry, () => ({ views: [{ owner, type: 'File', body: label,
                refs: [{ id: 'secret', scope: 'private', value: { label, nested: { data: label } }, valueSchema: { type: 'object' } }],
                context: { label },
            }] }));
            assert.equal(committed.ok, true, committed.issue?.message);
            const accepted = projection.publishTo(core.committer, core.store.inspect().currentSnapshots ? undefined : registry.viewTypes());
            assert.equal(accepted.status, 'published', accepted.issue?.message);
            const context = new WeakRef(originalViewContext(accepted.snapshot, 'File'));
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
            registry.dispose();
            core.lifecycle.dispose();
            assert.equal(core.store.inspect().state, 'disposed');
            assert.equal(registry.inspect().views, 0);
        },
    };
}

function adopt(turn, snapshot) {
    const apps = snapshot ? [{ appId: snapshot.appId, instanceId: snapshot.instanceId,
        viewIds: ['File'], toolIds: snapshot.tools.map(tool => tool.id),
        refs: [{ viewId: 'File', refId: 'secret' }], closeViewIds: ['File'] }] : [];
    const result = turn.adopt({ apps });
    assert.equal(result.status, 'adopted', result.issue?.message);
    assert.deepEqual(result.cleanupIssues, []);
    return turn;
}

async function adoptEmpty(turns) {
    const turn = turns.beginTurn();
    assert.deepEqual(await turn.observe([]), { status: 'observed', apps: [] });
    adopt(turn);
}

async function verifyLiveSource(adopted) {
    const label = adopted ? 'retired turn/live source' : 'released preparation/live source';
    const app = fixture(label);
    try {
        const first = await app.sample('A');
        const turn = adopted ? adopt(first.turn, first.snapshot) : undefined;
        if (!turn) assert.deepEqual(first.turn.release(), []);
        const latest = await app.sample('B');
        assert.deepEqual(latest.turn.release(), []);
        if (turn) {
            await verify('active turn/original sample', () => reachability(first.weak), present);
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
        if (mode === 'retired before stop') await adoptEmpty(app.turns);
        await app.stop();
        if (mode === 'active at stop') {
            assert.equal(turn.isCurrent, true);
            assert.equal(turn.inspectRef('$ref.probe.File.secret', 'schema').status, 'ready');
            assert.equal(turn.inspectRef('$ref.probe.File.secret', 'value').issue.code, 'REF_VALUE_PRIVATE');
            await verify('stopped source/active turn', () => reachability(first.weak), { ...absent, payload: true });
            assert.deepEqual(turn.release(), []);
        }
        await verify('stopped source/' + mode + '/final', () => reachability(first.weak), absent);
        assert.deepEqual(first.turn.release(), []);
        assert.equal(first.snapshot.views[0].body, 'A');
        if (turn) assert.equal(turn.isCurrent, false);
    } finally { app.turns.close(); await app.stop(); }
}

await verifyProducerGenerations();
await verifyLiveSource(false);
await verifyLiveSource(true);
for (const mode of ['unadopted', 'retired before stop', 'active at stop']) await verifyStoppedSource(mode);
