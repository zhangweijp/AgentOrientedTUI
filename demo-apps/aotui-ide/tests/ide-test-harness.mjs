import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire, syncBuiltinESMExports } from 'node:module';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const factsFile = process.argv[2];
const facts = { profile: 'scoped-ide-view-type-parameters-v1', startedAt: new Date().toISOString(), cases: [], calls: [], cleanup: [], passed: false };
const working = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'aotui-full-ide-')));
const consumer = process.env.AOTUI_IDE_CONSUMER ?? path.join(working, 'consumer'), modules = path.join(consumer, 'node_modules');
const apps = [];
const threads = createRequire(import.meta.url)('node:worker_threads');
let createRuntime, nodeWorkerBackend, entry, sequence = 0;
async function setup() {
    if (!process.env.AOTUI_IDE_CONSUMER) {
    await fs.mkdir(path.join(modules, '@aotui'), { recursive: true });
    await fs.mkdir(path.join(modules, '@agentina'), { recursive: true });
    for (const [source, target] of [['core', '@aotui/core'], ['runtime', '@aotui/runtime'], ['sdk', '@aotui/sdk'], ['demo-apps/aotui-ide', '@agentina/aotui-ide']]) {
        const base = path.join(modules, target); await fs.mkdir(base);
        await fs.copyFile(path.join(repo, source, 'package.json'), path.join(base, 'package.json'));
        await fs.cp(path.join(repo, source, 'dist'), path.join(base, 'dist'), { recursive: true });
        if (source === 'demo-apps/aotui-ide') for (const asset of ['native-lsp', 'toolchain'])
            await fs.cp(path.join(repo, source, asset), path.join(base, asset), { recursive: true });
    }
    for (const source of ['core', 'runtime', 'sdk', 'demo-apps/aotui-ide']) {
        const deps = path.join(repo, source, 'node_modules');
        for (const name of await fs.readdir(deps)) {
            if (name.startsWith('.') || name === '@aotui' || name === '@agentina') continue;
            try { await fs.symlink(path.join(deps, name), path.join(modules, name), 'dir'); }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
        }
    }
    }
    const runtime = pathToFileURL(path.join(modules, '@aotui/runtime/package.json'));
    const { exports } = JSON.parse(await fs.readFile(runtime, 'utf8'));
    ({ createRuntime } = await import(new URL(exports['.'].import, runtime).href));
    ({ nodeWorkerBackend } = await import(new URL('./dist/transport/node-worker-transport.js', runtime).href));
    const idePackage = path.join(modules, '@agentina/aotui-ide');
    const ideManifest = JSON.parse(await fs.readFile(path.join(idePackage, 'package.json'), 'utf8'));
    const packageMain = ideManifest.main;
    if (typeof packageMain !== 'string' || !packageMain.trim() || path.isAbsolute(packageMain) ||
        path.win32.parse(packageMain).root !== '') {
        throw new Error('IDE package manifest must define a relative main entry');
    }
    const ideMainPath = path.resolve(idePackage, packageMain);
    const relativeMainPath = path.relative(idePackage, ideMainPath);
    if (relativeMainPath === '..' || relativeMainPath.startsWith('..' + path.sep) || path.isAbsolute(relativeMainPath)) {
        throw new Error('IDE package main entry must stay inside the package');
    }
    entry = pathToFileURL(await fs.realpath(ideMainPath)).href;
    const ideModule = await import(entry);
    assert.ok(ideModule.default && !Object.hasOwn(ideModule, 'ideEntryForRoute'), 'IDE package exposes its managed App');
}
async function eventually(read, label, ms = 15000) {
    const end = Date.now() + ms;
    while (true) {
        const value = await read(); if (value) return value;
        if (Date.now() >= end) throw Error('Barrier expired: ' + label);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}
function eventuallyProjected(x, read, label) {
    return eventually(async () => {
        const { turn, result } = await observe(x);
        assert.deepEqual(turn.release(), []);
        return result.status === 'observed' && read();
    }, label);
}
const latestObservation = x => x.latest;
const toolNames = x => (latestObservation(x)?.tools ?? []).map(tool => tool.name);
const viewText = (x, id) => latestObservation(x)?.views.find(view => view.id === id)?.body ?? '';
function fileView(x, file) { return latestObservation(x)?.views.find(view => view.type === 'FileDetail' && view.body.includes(file)); }

// Fault fixtures customize the actual Worker and inspect its physical exit.
// Keep the packaged Node transport responsible for wire validation and channel drain.
function trackedBackend(x, options) {
    return { start(launch, emit) {
        const Worker = threads.Worker;
        threads.Worker = class FixtureWorker extends Worker {
            constructor(script, boot) {
                const fixture = options.worker;
                super(fixture?.script ?? process.env.AOTUI_IDE_WORKER_SCRIPT ?? script,
                    { ...boot, ...fixture?.options, stdout: true, stderr: true,
                        workerData: { ...fixture?.options?.workerData, ...boot.workerData } });
                x.worker = this;
                for (const stream of [this.stdout, this.stderr]) stream.on('data', buffer => {
                    x.logs.push(String(buffer));
                    if (x.logs.length > 30) x.logs.shift();
                });
                x.exited = new Promise(resolve => this.once('exit', resolve));
                fixture?.started?.(this);
            }
        };
        syncBuiltinESMExports();
        try { return nodeWorkerBackend.start(launch, emit); }
        finally { threads.Worker = Worker; syncBuiltinESMExports(); }
    } };
}
async function start(root, id, options = {}) {
    const data = options.data ?? path.join(working, id, 'data'); await fs.mkdir(data, { recursive: true });
    const x = { id, logs: [], data, closed: false, updates: 0 }; apps.push(x);
    x.runtime = createRuntime({ worker: { timeoutMs: options.timeoutMs ?? 45_000, maxWorkers: 1 },
        executionBackends: { fixture: trackedBackend(x, options) } });
    x.desktop = await x.runtime.createDesktop();
    x.desktop.output.subscribe(signal => {
        if (signal.reason === 'view_updated' || signal.reason === 'projection_recovered') x.updates++;
    });
    const modulePath = options.wrapEntry ? await options.wrapEntry(entry) : entry;
    x.desktop.registerApp({ installationId: id, name: 'system_ide', modulePath, backend: 'fixture',
        config: { projectPath: root, ideSessionKey: options.sessionKey ?? id,
            ideHistoryPath: options.historyPath ?? path.join(working, 'history', id + '.json'),
            enableDiagnosticsRead: options.slices !== false, enableWorkspaceCreate: options.slices !== false, AOTUI_DATA_DIR: data },
    });
    x.app = await x.desktop.openApp(id);
    try { await eventuallyProjected(x, () => toolNames(x).includes('multi_open_file'), id + ' ready'); }
    catch (error) { console.error('APP DEBUG', x.logs, await x.app.preview()); throw error; }
    return x;
}
async function observe(x) {
    const turn = x.desktop.beginTurn();
    const batch = await turn.observe([x.app]);
    const result = batch.status === 'observed' ? batch.apps[0] : batch;
    if (result.status === 'observed') x.latest = result.observation;
    return { turn, result };
}
async function capture(x) {
    const { turn, result } = await observe(x);
    if (result.status !== 'observed') {
        assert.deepEqual(turn.release(), []);
        assert.fail(JSON.stringify(result));
    }
    return { turn, observation: result.observation };
}
function adopt(turn, observation) {
    const { appId, instanceId, views, refs } = observation;
    const result = turn.adopt({ turn, apps: [{ appId, instanceId, views: views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: refs.map(({ viewId, refId, consumers }) => ({
            viewId, refId, ...(consumers === undefined ? {} : { consumers }),
        })),
        closeViewIds: views.filter(view => view.canClose).map(view => view.id) }] });
    assert.equal(result.status, 'adopted', JSON.stringify(result.issue));
    assert.deepEqual(result.cleanupIssues, []);
}
async function invoke(x, name, args, { view = 'workspace', status = 'succeeded', changes = true, observation, turn } = {}) {
    const ownsTurn = !turn;
    let released = false;
    if (ownsTurn) ({ turn, observation } = await capture(x));
    try {
        if (ownsTurn) adopt(turn, observation);
        const receiver = observation.views.find(page => page.id === view);
        const tool = observation.tools.find(tool => tool.name === name && receiver?.toolIds.includes(tool.id));
        assert.ok(name === 'closeView' ? receiver?.canClose : tool, name + ' is available on ' + view);
        const before = x.updates, started = performance.now();
        const identity = { appId: observation.appId, invocationId: 'ide-' + ++sequence };
        const reply = await turn.invoke(name === 'closeView' ? { ...identity, kind: 'closeView', viewId: view } :
            { ...identity, kind: 'tool', toolId: tool.id, viewId: view, args });
        const outcome = reply.status === 'completed' ? reply.result.success ? 'succeeded' : 'failed' : reply.status;
        facts.calls.push({ name, view, status: outcome, elapsedMs: performance.now() - started, reply });
        assert.equal(outcome, status, name + ': ' + JSON.stringify(reply));
        if (ownsTurn) {
            released = true;
            assert.deepEqual(turn.release(), []);
        }
        if (changes && status === 'succeeded') {
            if (ownsTurn) {
                await eventuallyProjected(x, () => x.updates > before, name + ' published snapshot');
            } else {
                await eventually(async () => {
                    if (x.updates <= before) return false;
                    const previewed = await x.app.preview();
                    if (previewed.status !== 'previewed') return false;
                    x.latest = { ...x.latest, views: previewed.views };
                    return true;
                }, name + ' published snapshot');
            }
        }
        return reply;
    } finally { if (ownsTurn && !released) assert.deepEqual(turn.release(), []); }
}
async function close(x) {
    const report = await x.app.beginClose().completion;
    facts.cleanup.push({ id: x.id, report });
    assert.equal(report.ok, true, JSON.stringify({ report, workerLogs: x.logs }));
    assert.deepEqual(report.appCleanup.map(cleanup => cleanup.status), ['completed']);
    assert.equal(report.resourcesReleased, true);
    assert.equal(x.worker.threadId, -1);
    await finish(x);
    return report;
}
async function finish(x) {
    let report = await x.runtime.beginClose().completion;
    if (!report.resourcesReleased) {
        if (x.worker?.threadId > 0) await x.worker.terminate();
        report = await x.runtime.beginClose().completion;
    }
    assert.equal(report.resourcesReleased, true, JSON.stringify(report));
    x.closed = true;
    return report;
}
async function runCase(name, run) { const started = performance.now(); await run(); facts.cases.push({ name, elapsedMs: performance.now() - started, passed: true }); console.log('PASS', name); }
await setup();
export { repo, factsFile, facts, working, consumer, modules, createRuntime, entry, apps, start, observe, capture, adopt,
    latestObservation, toolNames, viewText, fileView, invoke, close, finish, eventuallyProjected, runCase };
