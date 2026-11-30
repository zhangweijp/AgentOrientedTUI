// Run after building Core: node --expose-gc core/tests/fixtures/verify-snapshot-reachability.mjs
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createAppInteraction, createSnapshotCore, createTurnCoordinator } from '../../dist/host.js';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator } from '../../dist/producer.js';

assert.equal(typeof global.gc, 'function', 'Run the probe with --expose-gc');
const definition = { name: 'read', description: 'Read the current file', inputSchema: { type: 'object', properties: {} } };
const viewTypes = [{ name: 'File', multiplicity: 'single', tools: [definition] }];
const absent = { payload: false, tool: false, close: false };
const present = { payload: true, tool: true, close: true };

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
    registry.defineViewTypes(viewTypes);
    const owner = {};
    const generations = Array.from({ length: 12 }, (_, generation) => {
        const { tool, close, weak } = newCallbacks(generation);
        const committed = commitAppFrame(projection, registry, () => ({ views: [{ owner, type: 'File', body: String(generation),
            refs: [], context: { generation }, bindings: [{ name: 'read', execute: tool }], onClose: { execute: close },
        }] }));
        assert.equal(committed.ok, true, committed.issue?.message);
        return weak;
    });
    function counts() {
        const actual = generations.map(reachability);
        const current = actual.at(-1);
        return { tools: actual.filter(entry => entry.tool).length, closes: actual.filter(entry => entry.close).length,
            currentTool: current.tool, currentClose: current.close };
    }
    try {
        assert.equal(registry.inspect().views, 1);
        assert.equal(registry.inspect().bindings, 2);
        await verify('producer/current generation only', counts, { tools: 1, closes: 1, currentTool: true, currentClose: true });
    } finally { projection.close(); registry.dispose(); }
    await verify('producer/disposed', counts, { tools: 0, closes: 0, currentTool: false, currentClose: false });
}

function fixture(instanceId) {
    const identity = { appId: 'probe', instanceId };
    const core = createSnapshotCore(identity);
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    const registry = createViewOwnedTools(identity.appId, instanceId);
    const turns = createTurnCoordinator();
    const owner = {};
    const payloads = new Map();
    registry.defineViewTypes(viewTypes);
    const interaction = createAppInteraction(core.store, { ...identity, policy: {
        project({ source }) {
            const [ref] = Object.values(source.refs);
            assert.equal(ref.scope, 'private');
            // Observe the actual frozen Receiver value, without retaining it in the fixture.
            payloads.set(source.id, new WeakRef(ref.target.payload));
            return { refs: [{ viewId: 'File', refId: ref.id }], toolIds: Object.keys(source.tools), closeViewIds: ['File'] };
        },
        authorize: () => true,
        canReadReceipt: () => true,
    }, execution: { retain({ sourceEpoch }) {
        assert.equal(projection.token().epoch, sourceEpoch);
        const table = registry.retainExecution();
        return { retainExecution: table.retainExecution, release: table.release, execution: {
            resolve: operation => ({ execute: context => operation.kind === 'tool'
                ? table.invokeTypeTool(operation.tool, operation.receiver, context.effectiveInput)
                : table.closeView(operation.receiver.viewId, operation.receiver.viewInstanceId) }),
        } };
    } } });
    let stopped = false;
    return {
        turns,
        async sample(label) {
            const { tool, close, weak } = newCallbacks(label);
            const committed = commitAppFrame(projection, registry, () => ({ views: [{ owner, type: 'File', body: label,
                refs: [{ id: 'secret', scope: 'private', value: { label, nested: { data: label } }, valueSchema: { type: 'object' } }],
                bindings: [{ name: 'read', execute: tool }], onClose: { execute: close },
            }] }));
            assert.equal(committed.ok, true, committed.issue?.message);
            const accepted = projection.publishTo(core.committer, core.store.inspect().currentSnapshots ? undefined : registry.viewTypes());
            assert.equal(accepted.status, 'published', accepted.issue?.message);
            const observed = await turns.observe(interaction);
            assert.equal(observed.status, 'observed', observed.issue?.message);
            const { snapshot } = observed;
            const payload = payloads.get(snapshot.id);
            assert.ok(payload);
            payloads.delete(snapshot.id);
            assert.equal(Object.hasOwn(snapshot.refs[0], 'target'), false);
            return { snapshot, weak: { payload, ...weak } };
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
            assert.equal(registry.inspect().retainedBytes, 0);
        },
    };
}

function adopt(turns, snapshot) {
    const apps = snapshot ? [{ snapshot, viewIds: ['File'], toolIds: snapshot.tools.map(tool => tool.id),
        refs: [{ viewId: 'File', refId: 'secret' }], closeViewIds: ['File'] }] : [];
    const result = turns.adoptTurn({ apps });
    assert.equal(result.status, 'adopted', result.issue?.message);
    assert.deepEqual(result.cleanupIssues, []);
    return result.turn;
}

async function verifyLiveSource(adopted) {
    const label = adopted ? 'retired turn/live source' : 'released snapshot/live source';
    const app = fixture(label);
    try {
        const first = await app.sample('A');
        const turn = adopted ? adopt(app.turns, first.snapshot) : undefined;
        assert.deepEqual(first.snapshot.release(), []);
        const latest = await app.sample('B');
        assert.deepEqual(latest.snapshot.release(), []);
        if (turn) {
            await verify('active turn/original sample', () => reachability(first.weak), present);
            adopt(app.turns);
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
        const turn = mode === 'unadopted' ? undefined : adopt(app.turns, first.snapshot);
        if (mode === 'retired before stop') adopt(app.turns);
        await app.stop();
        if (mode === 'active at stop') {
            assert.equal(turn.isCurrent, true);
            assert.equal(turn.inspectRef('$ref.probe.File.secret', 'schema').status, 'ready');
            assert.equal(turn.inspectRef('$ref.probe.File.secret', 'value').issue.code, 'REF_VALUE_PRIVATE');
            await verify('stopped source/active turn', () => reachability(first.weak), { ...absent, payload: true });
            assert.deepEqual(turn.release(), []);
        }
        await verify('stopped source/' + mode + '/final', () => reachability(first.weak), absent);
        assert.deepEqual(first.snapshot.release(), []);
        assert.equal(first.snapshot.views[0].body, 'A');
        if (turn) assert.equal(turn.isCurrent, false);
    } finally { app.turns.close(); await app.stop(); }
}

await verifyProducerGenerations();
await verifyLiveSource(false);
await verifyLiveSource(true);
for (const mode of ['unadopted', 'retired before stop', 'active at stop']) await verifyStoppedSource(mode);
