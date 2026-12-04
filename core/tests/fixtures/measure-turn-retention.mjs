// Run with node --expose-gc after building Core, or copy this file to an installed Core consumer.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createHostedAppInteraction, createSnapshotCore, createTurnCoordinator } from '../../dist/host.js';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator } from '../../dist/producer.js';

const mib = 1024 * 1024;
const mem = () => {
    global.gc?.();
    const { rss, heapUsed } = process.memoryUsage();
    return { rssMiB: +(rss / mib).toFixed(2), heapMiB: +(heapUsed / mib).toFixed(2) };
};
const report = (event, values) => console.log(JSON.stringify({ event, ...values }));
const opt = process.argv[2];
const identity = { appId: 'work', instanceId: 'turn-measure' };
const core = createSnapshotCore(identity);
const pages = createViewOwnedTools(identity.appId, identity.instanceId);
const projection = new SemanticProjectionCoordinator({ identity: () => identity });
const schema = { type: 'object', properties: { mode: { type: 'string' }, text: { type: 'string' } }, required: ['mode'] };
const entered = Promise.withResolvers(), complete = Promise.withResolvers();
let executions = 0;
pages.defineViewTypes([{ name: 'Page', multiplicity: 'single', contextual: false, tools: [{
        name: 'save', description: 'Save', inputSchema: schema, async execute({ mode }) {
            const index = ++executions;
            if (mode === 'hold') { entered.resolve(); await complete.promise; }
            if (mode === 'large') {
                const value = Buffer.alloc(192 * 1024, 65 + index % 26).toString('ascii');
                return { success: true, data: { value, index } };
            }
            return { success: true, data: { index } };
        },
    }],
}]);
const commit = commitAppFrame(projection, pages, () => ({ views: [{
    type: 'Page', body: 'Save a document', refs: [],
}] }));
assert.equal(commit.ok, true);
assert.equal(projection.publishTo(core.committer, pages.viewTypes()).status, 'published');
const desktop = createTurnCoordinator();
const { interaction, control } = createHostedAppInteraction(core.store, {
    ...identity, policy: {
        project: ({ source }) => ({ views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), refs: [], closeViewIds: [] }),
        authorize: () => true, canReadReceipt: () => true,
    }, async sampleProjection() {
        const latest = core.store.readLatest(identity.appId);
        assert.equal(latest.status, 'ready');
        const acquired = core.store.acquire(latest.snapshot.id);
        assert.equal(acquired.status, 'acquired');
        return { status: 'sampled', hold: acquired.hold, execution: {
            resolve: source => ({ async execute({ effectiveArgs }, context) {
                return pages.invokeTypeTool(source.tool, source.receiver, effectiveArgs, context);
            } }),
        } };
    },
});
async function adopt() {
    const turn = desktop.beginTurn();
    try {
        const observed = await turn.observe([interaction]);
        assert.equal(observed.status, 'observed');
        assert.equal(observed.apps[0].status, 'observed');
        const snapshot = observed.apps[0].observation;
        const viewId = snapshot.views[0].id;
        const adopted = turn.adopt({ apps: [{ appId: snapshot.appId, instanceId: snapshot.instanceId,
            views: [{ viewId, toolIds: [snapshot.tools[0].id] }], refs: [], closeViewIds: [] }] });
        assert.equal(adopted.status, 'adopted');
        assert.deepEqual(adopted.cleanupIssues, []);
        return { turn, invoke(invocationId, mode, text, options) {
            return turn.invoke({ invocationId, kind: 'tool', appId: snapshot.appId, toolId: snapshot.tools[0].id, viewId,
                args: { mode, ...(text === undefined ? {} : { text }) } }, options);
        } };
    } finally { if (!turn.isCurrent) assert.deepEqual(turn.release(), []); }
}
const initial = mem();
const cpu = process.cpuUsage();
const start = performance.now();
try {
    const first = await adopt();
    if (opt === '--wall-ttl') {
        const item = await first.invoke('wall-clock', 'small');
        const settled = performance.now();
        assert.equal(item.status, 'completed');
        await delay(Math.max(0, 59_000 - (performance.now() - settled)));
        assert.equal((await interaction.readReceipt('wall-clock')).status, 'completed');
        const presentMs = performance.now() - settled;
        await delay(Math.max(0, 60_080 - (performance.now() - settled)));
        assert.equal((await interaction.readReceipt('wall-clock')).status, 'unavailable');
        const replay = await first.invoke('wall-clock', 'small');
        assert.equal(replay.status, 'unavailable');
        assert.equal(replay.admitted, true);
        assert.equal(executions, 1);
        report('wall-ttl', { presentMs: Math.round(presentMs), expiredAtCheckMs: Math.round(performance.now() - settled),
            records: interaction.inspect().receiptEntries, executions });
    } else {
        const latencies = [];
        for (let i = 0; i < 1000; i++) {
            const before = performance.now();
            const text = Buffer.alloc(16 * 1024, 65 + i % 26).toString('ascii');
            const result = await first.invoke('small-' + i, 'small', text);
            assert.equal(result.status, 'completed');
            latencies.push(performance.now() - before);
        }
        latencies.sort((a, b) => a - b);
        report('long-active-turn', { calls: executions, records: interaction.inspect().receiptEntries,
            p50Ms: +latencies[499].toFixed(3), p95Ms: +latencies[949].toFixed(3), memory: mem() });
        for (let i = 0; i < 80; i++) assert.equal((await first.invoke('large-' + i, 'large')).status, 'completed');
        const live = interaction.inspect();
        assert.equal(live.receiptContents, 1080);
        assert.equal(live.retiredReceiptBytes, 0);
        assert.equal((await first.invoke('large-0', 'large')).status, 'completed');
        assert.equal(executions, 1080);
        report('active-receipt-bodies', { bodies: live.receiptContents, bytes: live.receiptBytes, memory: mem() });

        const next = await adopt();
        const history = interaction.inspect();
        assert.ok(history.receiptBytes < live.receiptBytes && history.receiptBytes > 0);
        assert.equal((await interaction.readReceipt('large-0')).status, 'unavailable');
        assert.equal((await interaction.readReceipt('large-79')).status, 'completed');
        assert.equal((await next.invoke('still-runs', 'small')).status, 'completed');
        report('retired-receipt-bodies', { bodies: history.receiptContents, bytes: history.retiredReceiptBytes, memory: mem() });

        const promise = next.invoke('in-flight', 'hold', undefined, { timeoutMs: 50 });
        await entered.promise;
        const afterWait = await promise;
        assert.deepEqual([afterWait.status, afterWait.admitted, interaction.inspect().activeInvocations], ['pending', true, 1]);
        control.reportUnknown();
        assert.equal((await interaction.readReceipt('in-flight')).status, 'unknown');
        const busy = await next.invoke('busy', 'small');
        assert.deepEqual([busy.status, busy.admitted, busy.issue.code], ['rejected', false, 'INVOCATION_BUSY']);
        assert.deepEqual(next.turn.release(), []);
        const waiting = core.store.inspect();
        assert.equal(waiting.activeHolds, 1);
        report('unknown-real-work', { active: interaction.inspect().activeInvocations, holds: waiting.activeHolds, memory: mem() });
        interaction.close();
        assert.equal(interaction.inspect().activeInvocations, 1);
        complete.resolve();
        await interaction.whenClosed();
        assert.equal(core.store.inspect().activeHolds, 0);
        assert.equal(interaction.inspect().activeInvocations, 0);
    }
} finally {
    complete.resolve();
    assert.deepEqual(desktop.close(), []);
    interaction.close();
    await interaction.whenClosed();
    projection.close();
    pages.dispose();
    core.lifecycle.dispose();
}
await delay(0);
const used = process.cpuUsage(cpu);
report('released', { initial, final: mem(), entries: interaction.inspect().receiptEntries, actual: executions,
    holds: core.store.inspect().activeHolds, currentOpenings: pages.inspect().views,
    elapsedMs: Math.round(performance.now() - start), cpuMs: Math.round((used.user + used.system) / 1000),
    maxRssKiB: process.resourceUsage().maxRSS });
