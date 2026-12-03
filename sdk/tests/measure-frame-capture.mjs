import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const [entry, workload, repetitions = '5'] = process.argv.slice(2);
const workloads = {
    normal: { pages: 2, refs: 2, length: 64, accepted: true },
    near: { pages: 1, refs: 3, length: 400_000, accepted: true },
    'many-pages': { pages: 64, refs: 1, length: 32_768, accepted: false },
    'many-refs': { pages: 1, refs: 64, length: 65_536, accepted: false },
};
const config = workloads[workload];
const runs = Number(repetitions);
assert.ok(entry && config && Number.isSafeInteger(runs) && runs > 0 && global.gc,
    'Use node --expose-gc measure-frame-capture.mjs PATH_TO_SDK_INDEX normal|near|many-pages|many-refs [repetitions]');
const { createApp, defineViewType } = await import(pathToFileURL(resolve(entry)).href);
const Page = defineViewType()({
    name: 'Page', multiplicity: 'multiple', onClose: { execute: () => ({ success: true }) },
});
const refOptions = { scope: 'private', schema: { type: 'array', items: { type: 'string' } } };
const appName = 'measure';
const identity = { appId: appName, instanceId: 'instance' };
let author;
let deliver;
const factory = createApp({ app_name: appName, initialize(app) {
    author = app;
    app.defineViewTypes([Page]);
    assert.equal(app.publish(() => []).ok, true);
} });
let hello;
factory.connect(packet => { hello = packet; })({ type: 'hello', protocol: 'aotui-app', major: 5 });
const receive = factory.connect(packet => deliver?.(packet));
receive({ type: 'hello', protocol: hello.protocol, major: hello.major });
async function request(type, fields) {
    return new Promise(resolve => {
        deliver = packet => { if (packet.id === type) resolve(packet); };
        receive({ type, id: type, ...fields });
    });
}
const initialized = await request('initialize', { ...identity, desktopId: 'desk', name: appName, toolsEnabled: true, capabilities: [] });
assert.equal(initialized.status, 'ready', JSON.stringify(initialized));
assert.equal((await request('open')).status, 'done');

function run(options, count) {
    const array = Array(options.length).fill('value');
    let arraysVisited = 0, elementsRead = 0;
    const value = count ? new Proxy(array, {
        ownKeys(target) { arraysVisited++; return Reflect.ownKeys(target); },
        getOwnPropertyDescriptor(target, key) {
            if (key !== 'length') elementsRead++;
            return Reflect.getOwnPropertyDescriptor(target, key);
        },
    }) : array;
    let pagesStarted = 0, refsRegistered = 0;
    let heap = process.memoryUsage().heapUsed;
    const sampleHeap = () => { heap = Math.max(heap, process.memoryUsage().heapUsed); };
    const time = performance.now();
    const cpu = process.cpuUsage();
    const result = author.publish(() => Array.from({ length: options.pages }, (_, page) => {
        pagesStarted++;
        const frame = Page.frame(({ ref }) => {
            for (let i = 0; i < options.refs; i++) {
                ref('ref' + i, value, refOptions);
                refsRegistered++;
                sampleHeap();
            }
            return { key: String(page), body: 'Page ' + page, context: { value } };
        });
        sampleHeap();
        return frame;
    }));
    const ms = performance.now() - time;
    const { user, system } = process.cpuUsage(cpu);
    sampleHeap();
    assert.equal(result.ok, options.accepted, JSON.stringify(result));
    if (!result.ok) assert.equal(result.issue.code, 'SNAPSHOT_CAPACITY', JSON.stringify(result));
    assert.equal(author.publish(() => []).ok, true);
    return { ms, cpuMs: (user + system) / 1000, sampledPeakHeap: heap, pagesStarted, refsRegistered,
        ...(count ? { arraysVisited, elementsRead, issue: result.issue } : {}) };
}

try {
    for (let i = 0; i < 3; i++) run(workloads.normal, false);
    const before = process.memoryUsage();
    const samples = [];
    for (let i = 0; i < runs; i++) {
        global.gc();
        samples.push(run(config, false));
    }
    global.gc();
    const afterTimed = process.memoryUsage();
    const timedPeakRssKiB = process.resourceUsage().maxRSS;
    const visits = run(config, true);
    global.gc();
    console.log(JSON.stringify({ workload, config, node: process.version, sdk: resolve(entry),
        warmup: 3, before, samples, timedPeakRssKiB, afterTimed, visits, after: process.memoryUsage() }));
} finally { await request('close'); }
