import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const factsFile = process.argv[2];
const facts = { profile: 'scoped-ide-view-type-parameters-v1', startedAt: new Date().toISOString(), cases: [], calls: [], cleanup: [], passed: false };
const working = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'aotui-full-ide-')));
const consumer = process.env.AOTUI_IDE_CONSUMER ?? path.join(working, 'consumer'), modules = path.join(consumer, 'node_modules');
const apps = [];
let Host, connectNodeWorker, createTurnCoordinator, defaultProjectionLimits, entry, sequence = 0;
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
    Host = (await import(pathToFileURL(path.join(modules, '@aotui/runtime/dist/engine/app/worker-host.js')))).AppWorkerHost;
    ({ connectNodeWorker } = await import(pathToFileURL(path.join(modules, '@aotui/runtime/dist/adapters/node-worker-transport.js'))));
    ({ DEFAULT_PROJECTION_LIMITS: defaultProjectionLimits } = await import(pathToFileURL(path.join(modules, '@aotui/core/dist/index.js'))));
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
    const coreManifest = pathToFileURL(path.join(modules, '@aotui/core/package.json'));
    const { exports: coreExports } = JSON.parse(await fs.readFile(coreManifest, 'utf8'));
    const { isTUIAppFactory, hasViewTypeToolAuthoringProtocol } = await import(new URL(coreExports['.'].import, coreManifest).href);
    ({ createTurnCoordinator } = await import(new URL(coreExports['./host'].import, coreManifest).href));
    const factory = ideModule.default;
    if (!isTUIAppFactory(factory) || !hasViewTypeToolAuthoringProtocol(factory) ||
        Object.hasOwn(ideModule, 'ideEntryForRoute')) {
        throw new Error('IDE package main must default-export the managed TUIAppFactory');
    }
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
    const client = scope(x);
    return eventually(async () => {
        await client.preview();
        return read();
    }, label);
}
const snapshot = x => x.host.snapshotReceiver?.core.store.readLatest(x.id)?.snapshot;
const toolNames = x => Object.values(snapshot(x)?.tools ?? {}).map(tool => tool.name);
const viewText = (x, id) => snapshot(x)?.views.find(view => view.id === id)?.content.value ?? '';
function fileView(x, file) { return snapshot(x)?.views.find(view => view.type === 'FileDetail' && view.content.value.includes(file)); }
async function start(root, id, options = {}) {
    const data = options.data ?? path.join(working, id, 'data'); await fs.mkdir(data, { recursive: true });
    const worker = options.worker ?? new Worker(process.env.AOTUI_IDE_WORKER_SCRIPT ?? path.join(modules, '@aotui/runtime/dist/worker-runtime/index.js'), { stdout: true, stderr: true });
    const logs = [], messages = [];
    worker.stdout?.on('data', buffer => { logs.push(String(buffer)); if (logs.length > 30) logs.shift(); });
    worker.stderr?.on('data', buffer => { logs.push(String(buffer)); if (logs.length > 30) logs.shift(); });
    worker.on('message', message => { if (message.type !== 'SNAPSHOT_PREPARED') messages.push(message.type); });
    const appId = id.replaceAll('-', '_');
    const host = new Host({ appId, desktopId: 'test', appModulePath: entry, toolsEnabled: true, projectionLimits: defaultProjectionLimits,
        runtimeConfig: { worker: { timeoutMs: 45000, maxWorkers: 1 } },
        config: { projectPath: root, ideSessionKey: options.sessionKey ?? id,
            ideHistoryPath: options.historyPath ?? path.join(working, 'history', id + '.json'),
            enableDiagnosticsRead: options.slices !== false, enableWorkspaceCreate: options.slices !== false, AOTUI_DATA_DIR: data },
    });
    host.startExecution = emit => connectNodeWorker(worker, host.executionOptions, emit, host.acceptFrame, host.kindOf, host.name);
    const x = { id: appId, host, worker, logs, messages, data, turns: createTurnCoordinator(), closed: false }; apps.push(x);
    await host.start(); await host.open();
    try { await eventuallyProjected(x, () => toolNames(x).includes('multi_open_file'), id + ' ready'); }
    catch (error) { console.error('APP DEBUG', logs, await host.preview()); throw error; }
    return x;
}
function scope(x) {
    const opened = x.host.getAppInteraction();
    assert.equal(opened.status, 'ready', JSON.stringify(opened));
    return {
        preview: () => x.host.preview(),
        prepare: () => x.host.prepareObservation(client =>
            x.turns.prepareObservation(client, () => x.host.getAppInteraction().status === 'ready')),
        adopt(candidate) {
            const result = x.turns.adoptTurn({ apps: [{ candidate }] });
            if (result.status !== 'adopted') {
                candidate.discard();
                throw Error(JSON.stringify(result.issue));
            }
            return result.turn;
        },
    };
}
async function invoke(x, name, args, { view = 'workspace', status = 'succeeded', changes = true, observation, turn } = {}) {
    const ownsTurn = !turn;
    if (ownsTurn) {
        const client = scope(x), prepared = await client.prepare();
        assert.equal(prepared.status, 'prepared', JSON.stringify(prepared.issue));
        observation = prepared.candidate.observation;
        turn = client.adopt(prepared.candidate);
    }
    try {
        const receiver = observation.views.find(page => page.id === view);
        const tool = observation.tools.find(tool => tool.name === name && tool.viewType === receiver?.type &&
            (!tool.eligibleViewIds || tool.eligibleViewIds.includes(view)));
        assert.ok(tool, 'Tool ' + name + ' is available on ' + view);
        const beforeRevision = snapshot(x).revision, started = performance.now();
        const reply = await turn.invoke(x.id, { invocationId: 'ide-' + ++sequence, observationId: observation.observationId, toolId: tool.id,
            ...(tool.multiplicity === 'multiple' ? { viewId: view } : {}), input: args });
        assert.equal(reply.kind, 'receipt', name + ': ' + JSON.stringify(reply));
        const outcome = reply.receipt.outcome;
        facts.calls.push({ name, view, status: outcome.status, elapsedMs: performance.now() - started, outcome });
        assert.equal(outcome.status, status, name + ': ' + JSON.stringify(outcome));
        // Callers disable this for tool calls whose displayed state is unchanged.
        // A Tool receipt completes its handler; rendering may publish afterwards.
        if (changes && status === 'succeeded')
            await eventuallyProjected(x, () => snapshot(x).revision > beforeRevision, name + ' published snapshot');
        return outcome;
    } finally { if (ownsTurn) turn.release(); }
}
async function close(x) {
    await x.host.close();
    const report = await x.host.waitForResourceRelease(); facts.cleanup.push({ id: x.id, report });
    if (report.appCleanup?.support === 'managed') assert.deepEqual([report.appCleanup.report.state, report.appCleanup.report.issues], ['completed', []]);
    assert.equal(report.resourcesReleased, true);
    assert.equal(report.worker, 'exited');
    assert.equal(x.worker.threadId, -1);
    x.closed = true;
    return report;
}
async function runCase(name, run) { const started = performance.now(); await run(); facts.cases.push({ name, elapsedMs: performance.now() - started, passed: true }); console.log('PASS', name); }
await setup();
export { repo, factsFile, facts, working, consumer, modules, apps, start, scope, snapshot, toolNames, viewText, fileView, invoke, close, eventuallyProjected, runCase };
