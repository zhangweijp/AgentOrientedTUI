// Wave 2 / B8: independent installed-package probes. Run each case in a fresh
// Node v24.15.0 --expose-gc process; use the original Wave 1 five-case probe too.
// Usage: node --expose-gc verify-inflight-retention.mjs <baseline|fixed|hold-only> <case> [heap-directory]
// hold-only is a deliberately incomplete test artifact (not a released candidate).
import assert from 'node:assert/strict';
import { setImmediate as next, setTimeout as delay } from 'node:timers/promises';
import { writeHeapSnapshot } from 'node:v8';
import { join } from 'node:path';
import { createHostedAppInteraction, createSnapshotCore, createTurnCoordinator } from '@aotui/core/host';
import { AppProducer } from '@aotui/core/producer';

const [mode, name, heapDir] = process.argv.slice(2);
assert.equal(process.version, 'v24.15.0');
assert.equal(typeof global.gc, 'function');
assert.ok(['baseline', 'fixed', 'hold-only'].includes(mode));
const noHostedHold = mode !== 'baseline', noHostedRetention = mode === 'fixed';
const mib = 1024 * 1024;
const report = (event, values) => console.log(JSON.stringify({ mode, case: name, event, ...values }));
const address = 'probe.Archive.selected.part';
const required = { status: 'completed', admitted: true };
const valueSchema = { type: 'object', properties: { part: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] } }, required: ['part'] };
function expectCompleted(result, version, value) {
    assert.deepEqual([result.status, result.admitted, result.result?.success, result.result?.data?.version, result.result?.data?.value],
        [required.status, required.admitted, true, version, value], JSON.stringify(result.issue));
}
function expectRejected(result, code) {
    assert.equal(result.status, 'rejected', JSON.stringify(result));
    assert.equal(result.admitted, false);
    assert.equal(result.issue.code, code, JSON.stringify(result));
}
async function until(test) {
    const deadline = performance.now() + 10_000;
    while (!test()) { assert.ok(performance.now() < deadline, 'real execution did not settle'); await delay(2); }
}
async function weakState(refs, expected) {
    let actual, cycle;
    for (cycle = 1; cycle <= 40; cycle++) {
        await next(); global.gc(); await next();
        actual = Object.fromEntries(Object.entries(refs).map(([key, ref]) => [key, ref.deref() !== undefined]));
        if (Object.entries(expected).every(([key, value]) => actual[key] === value)) break;
    }
    for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key + ': ' + JSON.stringify(actual));
    return { ...actual, gcCycles: Math.min(cycle, 40) };
}
function oldWitnesses(core) {
    const read = core.store.readLatest('probe');
    assert.equal(read.status, 'ready');
    const unused = Object.values(read.snapshot.refs).find(ref => ref.id === 'unused').value;
    const selected = Object.values(read.snapshot.refs).find(ref => ref.id === 'selected').value;
    // Do not hand the actual Store snapshot or value to the test caller.
    return { archive: new WeakRef(unused), selectedRoot: new WeakRef(selected), selectedPart: new WeakRef(selected.part) };
}
async function saveHeap(label) {
    if (!heapDir) return;
    // End the job in which a WeakRef was dereferenced before capturing the heap.
    await next(); global.gc(); await next();
    const file = writeHeapSnapshot(join(heapDir, label + '.heapsnapshot'));
    report('heap', { file });
}

function fixture({ local = false, archiveBytes = 256, budget = false } = {}) {
    const identity = { appId: 'probe', instanceId: name };
    const core = createSnapshotCore(identity), producer = new AppProducer(identity.appId, identity.instanceId);
    const turns = createTurnCoordinator();
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const controls = { block: false, resolve: undefined, retain: undefined };
    let writes = 0, leases = 0, executionReleases = 0, sampleReleases = 0, leaseRead = 0;
    let first = true, version = 1;
    // The retained dispatch uses only the selected subvalue; the unselected marker
    // is never passed to the handler. Capture only small scalar facts in test logs.
    producer.defineViewTypes([
        { name: 'Edit', multiplicity: 'single', contextual: true, tools: [{
            name: 'save', description: 'Save using the original Context and selected Ref',
            inputSchema: { type: 'object', properties: { value: {}, other: {} } },
            async execute(args, ctx) {
                writes++;
                const original = ctx.version;
                const selected = typeof args.value === 'string' ? args.value.length : args.value?.label ?? null;
                if (controls.block) { entered.resolve(); await gate.promise; }
                assert.equal(ctx.version, original);
                assert.equal(typeof args.value === 'string' ? args.value.length : args.value?.label ?? null, selected);
                return { success: true, data: { version: original, value: selected } };
            },
        }] },
        { name: 'Archive', multiplicity: 'single', contextual: true, tools: [] },
    ]);
    function publish(nextVersion) {
        version = nextVersion;
        const result = producer.commit(() => ({ views: [
            { type: 'Edit', body: 'version ' + version, refs: [], context: { version } },
            { type: 'Archive', body: 'archive ' + version,
                refs: [
                    { id: 'unused', value: version === 1 ? { wave2UnrelatedArchive: 'old-value', payload: { n: 42 } } : { newArchive: true }, valueSchema: { type: 'object' } },
                    { id: 'selected', value: budget ? { part: 'x'.repeat(13 * mib) } : { part: { label: version === 1 ? 'selected-A' : 'selected-B' } },
                        valueSchema: budget ? { type: 'object', properties: { part: { type: 'string' } }, required: ['part'] } : valueSchema },
                ], context: { text: 'x'.repeat(version === 1 ? archiveBytes : 1024) } },
        ] }));
        assert.equal(result.ok, true, result.issue?.message);
        const committed = producer.publishTo(core.committer, { includeViewTypes: first });
        first = false;
        // Never leak a strong reference to the committed snapshot out of this function.
        return { status: committed.status, issue: committed.issue?.code };
    }
    assert.equal(publish(1).status, 'published');
    const weak = budget ? undefined : oldWitnesses(core);
    const execution = { resolve(source) {
        controls.resolve?.();
        return { execute(context, original) {
            assert.equal(context.source, source);
            assert.equal(context.source.receiver.viewId, 'Edit');
            assert.ok(Object.isFrozen(context.effectiveArgs));
            if (budget) assert.equal(context.effectiveArgs.value.length, 13 * mib);
            else {
                assert.deepEqual(Object.keys(context.effectiveArgs.value), ['label']);
                assert.equal(context.effectiveArgs.value.label, original.version === 1 ? 'selected-A' : 'selected-B');
                assert.ok(Object.isFrozen(context.effectiveArgs.value));
            }
            return producer.invokeTypeTool(source.tool, source.receiver, context.effectiveArgs, original);
        } };
    } };
    const { interaction, control } = createHostedAppInteraction(core.store, local ? {
        ...identity, execution: { retain({ snapshot }) {
            return { execution, retainExecution() {
                leases++; controls.retain?.();
                return () => { leaseRead = snapshot.views.length; executionReleases++; };
            }, release() { sampleReleases++; } };
        } },
    } : { ...identity, async sampleProjection() {
        const read = core.store.readLatest(identity.appId);
        assert.equal(read.status, 'ready');
        const acquired = core.store.acquire(read.snapshot.id);
        assert.equal(acquired.status, 'acquired');
        return { status: 'sampled', hold: acquired.hold, execution };
    } });
    const stats = () => ({ ...core.store.inspect(), activeInvocations: interaction.inspect().activeInvocations,
        writes, leases, executionReleases, sampleReleases, leaseRead });
    async function adopt(coordinator = turns) {
        const turn = coordinator.beginTurn(), observed = await turn.observe([interaction]);
        assert.equal(observed.status, 'observed');
        const first = observed.apps[0]; assert.equal(first.status, 'observed', JSON.stringify(first.issue));
        const o = first.observation;
        const v = o.views.find(view => view.id === 'Edit');
        const adopted = turn.adopt({ apps: [{ appId: o.appId, instanceId: o.instanceId,
            views: [{ viewId: v.id, toolIds: v.toolIds }, { viewId: 'Archive', toolIds: [] }],
            refs: [{ viewId: 'Archive', refId: 'selected' }], closeViewIds: [] }] });
        assert.equal(adopted.status, 'adopted', JSON.stringify(adopted.issue));
        return { turn, request: (invocationId, args = { value: address }, refSlots = ['value']) =>
            ({ kind: 'tool', appId: o.appId, toolId: v.toolIds[0], viewId: v.id, invocationId, args, refSlots }) };
    }
    function release(turn) { assert.deepEqual(turn.release(), []); }
    async function settle() { gate.resolve(); await until(() => interaction.inspect().activeInvocations === 0); }
    async function dispose() {
        gate.resolve(); turns.close(); interaction.close(); await interaction.whenClosed();
        assert.equal(core.store.inspect().activeHolds, 0);
        producer.close(); core.lifecycle.dispose();
    }
    return { core, turns, control, interaction, controls, gate, entered, weak, publish, stats, adopt, release, settle, dispose };
}

async function inFlight(waitKind) {
    const f = fixture(); f.controls.block = true;
    try {
        const a = await f.adopt(), abort = new AbortController();
        const waiting = a.turn.invoke(a.request('slow'), waitKind === 'aborted' ? { signal: abort.signal } : undefined);
        await f.entered.promise;
        assert.equal(f.stats().writes, 1);
        assert.equal(f.stats().activeHolds, noHostedHold ? 1 : 2);
        if (waitKind === 'aborted') { abort.abort(); assert.equal((await waiting).status, 'pending'); }
        if (waitKind === 'unknown') { f.control.reportUnknown(); assert.equal((await waiting).status, 'unknown'); }
        f.release(a.turn);
        assert.equal(f.stats().activeHolds, noHostedHold ? 0 : 1);
        assert.equal(f.publish(2).status, 'published');
        const b = waitKind === 'close' ? undefined : await f.adopt();
        if (b) { expectRejected(await b.turn.invoke(b.request('busy')), 'INVOCATION_BUSY'); f.release(b.turn); }
        const live = await weakState(f.weak, { archive: !noHostedRetention, selectedRoot: !noHostedRetention, selectedPart: true });
        report('during', { ...f.stats(), ...live });
        await saveHeap('during');
        let closed = false;
        if (waitKind === 'close') {
            f.interaction.close(); void f.interaction.whenClosed().then(() => { closed = true; });
            await next(); assert.equal(closed, false); assert.equal(f.stats().activeInvocations, 1);
        }
        await f.settle();
        if (waitKind === 'live') expectCompleted(await waiting, 1, 'selected-A');
        if (waitKind === 'close') { assert.equal((await waiting).status, 'unavailable'); await f.interaction.whenClosed(); assert.equal(closed, true); }
        if (waitKind === 'unknown') assert.equal((await waiting).status, 'unknown');
        if (waitKind === 'aborted') assert.equal((await waiting).status, 'pending');
        assert.equal(f.stats().writes, 1);
        const retired = await weakState(f.weak, { archive: false, selectedRoot: false, selectedPart: false });
        report('settled', { ...f.stats(), ...retired });
        await saveHeap('settled');
    } finally { await f.dispose(); }
}

async function sameTurn() {
    const f = fixture();
    try {
        const a = await f.adopt();
        expectCompleted(await a.turn.invoke(a.request('first')), 1, 'selected-A');
        assert.equal(f.stats().activeHolds, 1);
        assert.equal(f.publish(2).status, 'published');
        await weakState(f.weak, { archive: true, selectedRoot: true, selectedPart: true });
        expectCompleted(await a.turn.invoke(a.request('second')), 1, 'selected-A');
        expectRejected(await a.turn.invoke(a.request('first')), 'INVOCATION_ALREADY_ADMITTED');
        assert.equal(f.stats().activeHolds, 1); assert.equal(f.stats().writes, 2);
        f.release(a.turn);
        const gone = await weakState(f.weak, { archive: false, selectedRoot: false, selectedPart: false });
        const b = await f.adopt();
        expectCompleted(await b.turn.invoke(b.request('first')), 2, 'selected-B');
        f.release(b.turn);
        report('settled', { ...f.stats(), ...gone });
    } finally { await f.dispose(); }
}

async function peerTurn() {
    const f = fixture(), peer = createTurnCoordinator(); f.controls.block = true;
    try {
        const a = await f.adopt(), b = await f.adopt(peer), abort = new AbortController();
        const waiting = a.turn.invoke(a.request('slow'), { signal: abort.signal });
        await f.entered.promise; abort.abort(); assert.equal((await waiting).status, 'pending');
        f.release(a.turn); assert.equal(f.publish(2).status, 'published');
        expectRejected(await b.turn.invoke(b.request('blocked')), 'INVOCATION_BUSY');
        assert.equal(f.stats().activeHolds, noHostedHold ? 1 : 2);
        report('peer-owned', { ...f.stats(), ...await weakState(f.weak, { archive: true, selectedRoot: true, selectedPart: true }) });
        f.release(b.turn);
        report('only-execution', { ...f.stats(), ...await weakState(f.weak, { archive: !noHostedRetention, selectedRoot: !noHostedRetention, selectedPart: true }) });
        assert.equal(f.stats().activeHolds, noHostedHold ? 0 : 1);
        await f.settle();
        const next = await f.adopt();
        f.controls.block = false; expectCompleted(await next.turn.invoke(next.request('blocked')), 2, 'selected-B'); f.release(next.turn);
        report('settled', { ...f.stats(), ...await weakState(f.weak, { archive: false, selectedRoot: false, selectedPart: false }) });
    } finally { peer.close(); await f.dispose(); }
}

async function resolveReentry() {
    const f = fixture();
    try {
        const a = await f.adopt(); f.controls.resolve = () => f.release(a.turn);
        expectRejected(await a.turn.invoke(a.request('reenter')), 'TURN_NOT_ACTIVE');
        assert.equal(f.stats().writes, 0); assert.equal(f.stats().activeHolds, 0);
        assert.equal(f.stats().activeInvocations, 0);
        f.controls.resolve = undefined; assert.equal(f.publish(2).status, 'published');
        const b = await f.adopt(); expectCompleted(await b.turn.invoke(b.request('reenter')), 2, 'selected-B'); f.release(b.turn);
        report('settled', { ...f.stats(), ...await weakState(f.weak, { archive: false, selectedRoot: false, selectedPart: false }) });
    } finally { await f.dispose(); }
}

async function signalReentry() {
    const f = fixture(); let removed = 0;
    try {
        const a = await f.adopt();
        const signal = { aborted: false, addEventListener() { f.release(a.turn); }, removeEventListener() { removed++; } };
        expectRejected(await a.turn.invoke(a.request('reenter'), { signal }), 'TURN_NOT_ACTIVE');
        assert.equal(removed, 1); assert.equal(f.stats().activeHolds, 0); assert.equal(f.stats().writes, 0);
        const b = await f.adopt();
        const aborted = { aborted: false, addEventListener(_type, listener) { this.aborted = true; listener(); }, removeEventListener() { removed++; } };
        expectRejected(await b.turn.invoke(b.request('pre-abort'), { signal: aborted }), 'INVOCATION_WAIT_ENDED');
        assert.equal(removed, 2); assert.equal(f.stats().writes, 0);
        expectCompleted(await b.turn.invoke(b.request('pre-abort')), 1, 'selected-A');
        f.release(b.turn);
        report('settled', { ...f.stats(), listenerRemovals: removed });
    } finally { await f.dispose(); }
}

async function budget() {
    const f = fixture({ budget: true });
    try {
        const a = await f.adopt();
        const duplicate = a.request('budget', { value: address, other: address }, ['value', 'other']);
        expectRejected(await a.turn.invoke(duplicate), 'REF_ARGUMENT_BUDGET_EXCEEDED');
        assert.equal(f.stats().writes, 0); assert.equal(f.stats().activeHolds, 1);
        // Same ID was not admitted. The single 13 MiB string (26 MiB approximate
        // UTF-16 payload) remains legal; a second occurrence is charged, not aliased for free.
        expectCompleted(await a.turn.invoke(a.request('budget')), 1, 13 * mib);
        expectRejected(await a.turn.invoke(a.request('budget')), 'INVOCATION_ALREADY_ADMITTED');
        f.release(a.turn);
        report('settled', { ...f.stats(), selectedUtf16Bytes: 26 * mib, repeatedPayloadBytes: 52 * mib });
    } finally { await f.dispose(); }
}

async function localLease() {
    const f = fixture({ local: true, archiveBytes: 17 * mib }); f.controls.block = true;
    try {
        const a = await f.adopt(), abort = new AbortController();
        const waiting = a.turn.invoke(a.request('slow'), { signal: abort.signal });
        await f.entered.promise; abort.abort(); assert.equal((await waiting).status, 'pending');
        f.release(a.turn);
        const during = f.stats(), candidate = f.publish(2);
        report('local-capacity', { ...during, commit: candidate.status, issue: candidate.issue });
        assert.equal(during.activeHolds, 1, 'custom Local execution must keep its real Store charge');
        assert.equal(candidate.status, 'rejected'); assert.equal(candidate.issue, 'SNAPSHOT_CAPACITY');
        assert.deepEqual([during.leases, during.executionReleases, during.sampleReleases], [1, 0, 1]);
        report('during', { ...f.stats(), ...await weakState(f.weak, { archive: true, selectedRoot: true, selectedPart: true }) });
        await saveHeap('during');
        await f.settle();
        assert.deepEqual([f.stats().leases, f.stats().executionReleases, f.stats().leaseRead], [1, 1, 2]);
        assert.equal(f.publish(2).status, 'published');
        report('settled', { ...f.stats(), ...await weakState(f.weak, { archive: false, selectedRoot: false, selectedPart: false }) });
        f.controls.block = false;
        const b = await f.adopt(); f.controls.retain = () => f.release(b.turn);
        expectRejected(await b.turn.invoke(b.request('retain-reentry')), 'SNAPSHOT_UNAVAILABLE');
        assert.equal(f.stats().activeHolds, 0);
        assert.deepEqual([f.stats().leases, f.stats().executionReleases, f.stats().sampleReleases, f.stats().writes], [2, 2, 2, 1]);
        report('reentry-cleanup', f.stats());
    } finally { await f.dispose(); }
}

const cases = {
    'hosted-live': () => inFlight('live'),
    'hosted-aborted': () => inFlight('aborted'),
    'hosted-unknown': () => inFlight('unknown'),
    'hosted-close': () => inFlight('close'),
    'same-turn': sameTurn,
    'peer-turn': peerTurn,
    'resolve-reentry': resolveReentry,
    'signal-reentry': signalReentry,
    'ref-budget': budget,
    'local-lease': localLease,
};
assert.ok(Object.hasOwn(cases, name), name);
report('start', { core: import.meta.resolve('@aotui/core/host'), node: process.version });
await cases[name]();
report('PASS', {});
