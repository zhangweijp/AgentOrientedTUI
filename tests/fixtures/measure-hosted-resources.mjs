// Copy to an independent Runtime/SDK consumer and run with node --expose-gc.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime, readAppManifest } from '@aotui/runtime';
import { projectDesktop } from '@aotui/runtime/adapters';

const [profile = 'near-limit', ttlOption] = process.argv.slice(2);
assert.ok(['baseline', 'near-limit'].includes(profile));
assert.ok(ttlOption === undefined || ttlOption === '--wall-ttl');
const fileBytes = profile === 'baseline' ? 1_250_000 : 4_190_000;
const label = ['Node Worker', 'Python Command'];
const mib = 1024 * 1024;
const round = number => +number.toFixed(2);
const report = (event, data) => console.log(JSON.stringify({ event, profile, fileBytes, ...data }));
const cpuMs = baseline => {
    const { user, system } = process.cpuUsage(baseline);
    return round((user + system) / 1000);
};
function memory() {
    const { rss, heapUsed } = process.memoryUsage();
    return { rssMiB: round(rss / mib), heapMiB: round(heapUsed / mib), maxRssKiB: process.resourceUsage().maxRSS };
}
function latency(samples) {
    samples.sort((a, b) => a - b);
    const at = percentile => round(samples[Math.ceil(samples.length * percentile) - 1]);
    return { count: samples.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) };
}
function expectedPrefix(generation) { return `generation ${String(generation).padStart(3, '0')}:`; }

const runtimeRoot = fileURLToPath(new URL('../', import.meta.resolve('@aotui/runtime')));
const folder = await realpath(await mkdtemp(join(tmpdir(), 'aotui-hosted-resources-')));
const files = [join(folder, 'node'), join(folder, 'python')];
const pythonStats = join(folder, 'python-stats.json');
const pythonWrapper = join(folder, 'measure-python.py');
const runtime = createRuntime({ worker: { timeoutMs: 15_000, maxWorkers: 2 } });
let turn;

async function writeGeneration(generation) {
    const value = Buffer.alloc(fileBytes, 'a');
    value.write(expectedPrefix(generation));
    await Promise.all(files.map(path => writeFile(join(path, 'A.txt'), value)));
}
function release(turn) { assert.deepEqual(turn.release(), []); }
async function prepare(desktop, apps) {
    const candidate = desktop.beginTurn();
    try {
        const result = await candidate.observe(apps);
        assert.equal(result.status, 'observed', JSON.stringify(result.issue));
        const snapshots = result.apps.map(outcome => {
            assert.equal(outcome.status, 'observed', JSON.stringify(outcome.issue));
            return outcome.observation;
        });
        return { turn: candidate, snapshots };
    } catch (error) { release(candidate); throw error; }
}
function adopt({ turn, snapshots }) {
    try {
        const adopted = turn.adopt({ apps: snapshots.map(snapshot => ({ appId: snapshot.appId, instanceId: snapshot.instanceId,
            views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
            refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [],
        })) });
        assert.equal(adopted.status, 'adopted');
        assert.deepEqual(adopted.cleanupIssues, []);
        return turn;
    } finally { if (!turn.isCurrent) release(turn); }
}
function request(snapshot, name, invocationId, input) {
    const tool = snapshot.tools.find(tool => tool.name === name);
    assert.ok(tool, `${snapshot.appId} ${name}`);
    const receivers = snapshot.views.filter(view => view.toolIds.includes(tool.id));
    assert.equal(receivers.length, 1, `${snapshot.appId} ${name} must have one receiver`);
    return { kind: 'tool', appId: snapshot.appId, toolId: tool.id, viewId: receivers[0].id, invocationId, args: input };
}
async function refresh(requests, success = true) {
    const results = await Promise.all(requests.map(item => turn.invoke(item)));
    for (const result of results) {
        assert.equal(result.status, 'completed', JSON.stringify(result.issue));
        assert.equal(result.admitted, true);
        assert.equal(result.result.success, success, JSON.stringify(result.result.error));
        assert.equal(result.result.data?.projection, undefined);
    }
    return results;
}
function checkBody(snapshot, generation) {
    const view = snapshot.views.find(view => view.name === 'A.txt');
    assert.ok(view?.body.includes(expectedPrefix(generation)), `missing generation ${generation}`);
    return view;
}

try {
    await Promise.all(files.map(path => mkdir(path)));
    await writeGeneration(0);
    await writeFile(pythonWrapper, `import json, os, resource, runpy, sys
from pathlib import Path
app = runpy.run_path(sys.argv[1])
class MeasuredConnection(app["Connection"]):
    def send(self, message):
        if "cleanup" in message:
            used = resource.getrusage(resource.RUSAGE_SELF)
            Path(sys.argv[2]).write_text(json.dumps({"pid": os.getpid(), "cpuMs": round((used.ru_utime + used.ru_stime) * 1000, 2), "maxRssKiB": used.ru_maxrss // (1024 if sys.platform == "darwin" else 1)}))
        super().send(message)
app["run"](connection=MeasuredConnection())
`);
    const desktop = await runtime.createDesktop();
    const { metadata, modulePath } = await readAppManifest(join(runtimeRoot, 'examples/files'));
    desktop.registerApp({ installationId: 'files-node', name: metadata.app_name, modulePath, config: { folder: files[0] } });
    desktop.registerApp({ installationId: 'files-python', name: 'python_files', config: { folder: files[1] },
        command: ['python3', '-B', pythonWrapper, join(runtimeRoot, 'examples/python-files.py'), pythonStats] });
    const apps = await Promise.all(['files-node', 'files-python'].map(id => desktop.openApp(id)));
    const initial = await prepare(desktop, apps);
    turn = adopt(initial);
    await refresh(initial.snapshots.map(snapshot => request(snapshot, 'open_file', 'open', { name: 'A.txt' })));

    const prepared = await prepare(desktop, apps);
    const originals = prepared.snapshots;
    turn = adopt(prepared);
    const addresses = originals.map(snapshot => {
        const view = checkBody(snapshot, 0);
        const descriptor = snapshot.refs.find(ref => ref.viewId === view.id);
        assert.ok(descriptor);
        return `${snapshot.appId}.${view.id}.${descriptor.refId}`;
    });
    function refBytes(address) {
        const value = turn.inspectRef(address, 'value');
        assert.equal(value.status, 'ready');
        assert.equal(value.value.length, fileBytes);
        assert.ok(value.value.startsWith(expectedPrefix(0)));
        return Buffer.byteLength(value.value);
    }
    const selectedBytes = originals.map((snapshot, index) => Buffer.byteLength(checkBody(snapshot, 0).body) + refBytes(addresses[index]));
    const route = originals.map(({ appId, tools, views }) => ({ appId, tools,
        views: views.map(({ id, toolIds }) => ({ id, toolIds })) }));
    originals.length = 0;
    const reload = id => [request(route[0], 'open_file', id, { name: 'A.txt' }), request(route[1], 'reload_a', id, {})];
    const replayRequests = reload('replay');
    const receipts = await refresh(replayRequests);
    const settledAt = performance.now();
    const elapsed = () => round(performance.now() - settledAt);
    for (let index = 0; index < 3; index++) release((await prepare(desktop, apps)).turn);
    global.gc?.();
    const idleMemory = memory();
    const eventLoop = monitorEventLoopDelay({ resolution: 10 });
    eventLoop.enable();
    await delay(15);
    const sampleCpu = process.cpuUsage(), sampleTimes = [];
    for (let index = 0; index < 20; index++) {
        const started = performance.now();
        release((await prepare(desktop, apps)).turn);
        sampleTimes.push(performance.now() - started);
    }
    eventLoop.disable();
    report('parallel-observe-and-release', { selectedBytes, idleMemory, elapsedMs: round(sampleTimes.reduce((a, b) => a + b, 0)),
        cpuMs: cpuMs(sampleCpu), latency: latency(sampleTimes), eventLoopDelayP95Ms: round(eventLoop.percentile(95) / 1e6),
        eventLoopDelayMaxMs: round(eventLoop.max / 1e6), memory: memory() });

    const changes = [], changeCpu = process.cpuUsage();
    let generation = 0;
    const catalog = desktop.listApps().map(app => ({ app }));
    let presentationBytes = 0;
    while (generation < 20) {
        const start = performance.now();
        await writeGeneration(++generation);
        await refresh(reload(`reload-${generation}`));
        const candidate = await prepare(desktop, apps);
        try {
            assert.throws(() => desktop.beginTurn(), { code: 'TURN_PREPARING_EXISTS' });
            for (const snapshot of candidate.snapshots) checkBody(snapshot, generation);
            const planInput = { turn: candidate.turn, apps: apps.map(({ appId, instanceId }) => ({ appId, instanceId })),
                catalog, capabilities: [] };
            const compact = projectDesktop({ ...planInput, compact: true });
            const full = projectDesktop(planInput);
            assert.equal(full.status, 'ready');
            assert.equal(compact.status, 'ready');
            assert.equal(full.turn, candidate.turn);
            assert.equal(compact.turn, candidate.turn);
            assert.equal(full.views.some(view => view.content.includes(expectedPrefix(generation))), true);
            presentationBytes = Buffer.byteLength(JSON.stringify(full.views));
            assert.equal(turn.isCurrent, true);
            addresses.forEach(refBytes);
        } finally { release(candidate.turn); }
        changes.push(performance.now() - start);
    }
    const recovered = await prepare(desktop, apps);
    try { for (const snapshot of recovered.snapshots) checkBody(snapshot, generation); }
    finally { release(recovered.turn); }
    assert.equal(turn.isCurrent, true);
    global.gc?.();
    report('repeated-preparing-release', { generations: generation, presentationBytes, originalRefsIntact: true,
        sameCommitsObservable: true, originalTurnActive: true, cpuMs: cpuMs(changeCpu), latency: latency(changes), memory: memory() });

    const callsCpu = process.cpuUsage(), calls = [];
    for (let index = 0; index < 500; index++) {
        const start = performance.now();
        await refresh(route.map(snapshot => request(snapshot, 'open_file', `missing-${index}`, { name: 'missing.txt' })), false);
        calls.push(performance.now() - start);
    }
    for (const [index, app] of apps.entries()) assert.deepEqual(await app.readReceipt('replay'), receipts[index]);
    const loaded = generation;
    await writeGeneration(++generation);
    if (ttlOption) await delay(Math.max(0, 60_150 - (performance.now() - settledAt)));
    for (const [index, item] of replayRequests.entries()) {
        const repeated = await turn.invoke(item);
        if (ttlOption) {
            assert.equal((await apps[index].readReceipt('replay')).status, 'unavailable');
            assert.equal(repeated.status, 'unavailable');
            assert.equal(repeated.admitted, true);
            for (const field of ['appId', 'instanceId', 'invocationId']) assert.equal(repeated[field], receipts[index][field]);
        } else assert.deepEqual(repeated, receipts[index]);
        checkBody(await apps[index].preview(), loaded);
        refBytes(addresses[index]);
    }
    // The same operation with a new ID must observe the new disk contents.
    await refresh(reload('new-invocation'));
    for (const app of apps) checkBody(await app.preview(), generation);
    report('long-turn', { admissions: 2 * calls.length, oldReceiptBody: ttlOption ? 'expired' : 'present',
        elapsedMs: elapsed(), replayEntered: false, originalRefsIntact: true, cpuMs: cpuMs(callsCpu), latency: latency(calls), memory: memory() });

    assert.deepEqual(turn.release(), []);
    assert.equal(turn.isCurrent, false);
    const closed = await Promise.all(apps.map(app => app.beginClose().completion));
    for (const record of closed) assert.deepEqual([record.state, record.ok, record.resourcesReleased], ['settled', true, true]);
    assert.deepEqual(desktop.listApps().map(app => app.status), ['registered', 'registered']);
    const shutdown = await runtime.beginClose().completion;
    assert.deepEqual([shutdown.ok, shutdown.resourcesReleased], [true, true]);
    const child = JSON.parse(await readFile(pythonStats, 'utf8'));
    assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
    global.gc?.();
    report('closed', { apps: label, resourcesReleased: true, pythonProcessExited: true, python: child, memory: memory() });
} finally {
    turn?.release();
    try { assert.equal((await runtime.beginClose().completion).resourcesReleased, true); }
    finally { await rm(folder, { recursive: true, force: true }); }
}
