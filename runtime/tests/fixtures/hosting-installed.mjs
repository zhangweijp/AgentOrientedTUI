import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRuntime, readAppManifest } from '@aotui/runtime';

const [repository, evidence] = process.argv.slice(2);
assert.ok(repository && evidence);
const runtimeDirectory = resolve(dirname(fileURLToPath(import.meta.resolve('@aotui/runtime'))), '..');
const root = await realpath(await mkdtemp(join(tmpdir(), 'aotui-hosted-apps-')));
const runtime = createRuntime({ worker: { timeoutMs: 8_000, maxWorkers: 2 } });
const desktop = await runtime.createDesktop();
const facts = { runtimeDirectory, tests: {}, passed: false };
let lastId = 0;

async function inspect(app, check = () => true) {
    const deadline = Date.now() + 6_000;
    do {
        const turn = desktop.beginTurn();
        let keep = false;
        try {
            const observed = await turn.observe([app]);
            assert.equal(observed.status, 'observed', JSON.stringify(observed));
            const outcome = observed.apps[0];
            assert.equal(outcome.status, 'observed', JSON.stringify(outcome));
            if (check(outcome.observation)) {
                keep = true;
                return { turn, snapshot: outcome.observation };
            }
        } finally { if (!keep) assert.deepEqual(turn.release(), []); }
        await pause(20);
    } while (Date.now() < deadline);
    assert.fail('App did not publish the expected state: ' + app.appId);
}

async function adopt(app, check) {
    const { turn, snapshot } = await inspect(app, check);
    try {
        const result = turn.adopt({ apps: [{
            appId: snapshot.appId, instanceId: snapshot.instanceId,
            views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
            refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })),
            closeViewIds: snapshot.views.filter(view => view.canClose).map(view => view.id),
        }] });
        assert.equal(result.status, 'adopted', JSON.stringify(result));
        assert.deepEqual(result.cleanupIssues, []);
        return {
            turn, snapshot,
            request(name, args, viewId, refSlots) {
                const tool = snapshot.tools.find(value => value.name === name);
                assert.ok(tool, 'Expected tool ' + name);
                if (!viewId) {
                    const receivers = snapshot.views.filter(view => view.toolIds.includes(tool.id));
                    assert.equal(receivers.length, 1, 'Expected one receiving page for ' + name);
                    viewId = receivers[0].id;
                }
                return { kind: 'tool', appId: app.appId, invocationId: 'call-' + ++lastId,
                    toolId: tool.id, viewId, args, ...(refSlots ? { refSlots } : {}) };
            },
            close(viewId) { return turn.invoke({ kind: 'closeView', appId: app.appId, viewId, invocationId: 'close-' + ++lastId }); },
        };
    } finally { if (!turn.isCurrent) assert.deepEqual(turn.release(), []); }
}
function success(receipt) {
    assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
    assert.equal(receipt.admitted, true);
    assert.equal(receipt.result.success, true, JSON.stringify(receipt));
    return receipt.result.data;
}
function named(snapshot, name) {
    const found = snapshot.views.find(view => view.name === name);
    assert.ok(found, 'Expected page ' + name);
    return found;
}
async function install(installationId, folder, config) {
    const { metadata, modulePath } = await readAppManifest(folder);
    desktop.registerApp({ installationId, name: metadata.app_name, modulePath, config });
    assert.equal(desktop.listApps().find(entry => entry.installationId === installationId).status, 'registered');
    return desktop.openApp(installationId);
}
async function demo(id, config, check) {
    const app = await install(id, join(repository, 'demo-apps', id), config);
    try { facts.tests[id] = await check(app); }
    finally {
        const report = await app.beginClose().completion;
        assert.equal(report.ok, true, JSON.stringify(report));
        assert.equal(report.resourcesReleased, true);
    }
}
async function files(label, app, folder, refId, expectedArg) {
    try {
        const initial = await adopt(app);
        assert.equal(initial.snapshot.tools.some(tool => tool.name === 'edit'), false);
        success(await initial.turn.invoke(initial.request('open_file', { name: 'A.txt' })));
        success(await initial.turn.invoke(initial.request('open_file', { name: 'B.txt' })));
        const opened = await adopt(app);
        const a = named(opened.snapshot, 'A.txt'), b = named(opened.snapshot, 'B.txt');
        assert.equal(opened.snapshot.tools.filter(tool => tool.name === 'edit').length, 1);
        const original = app.appId + '.' + a.id + '.' + refId;
        const previousB = app.appId + '.' + b.id + '.' + refId;
        success(await opened.close(a.id));
        assert.deepEqual(opened.turn.inspectRef(original, 'value'), { status: 'ready', value: 'Source A' });
        const request = opened.request('edit', { text: original, ...(expectedArg ? { expected: previousB } : {}) }, b.id,
            ['text', ...(expectedArg ? ['expected'] : [])]);
        const receipt = await opened.turn.invoke(request);
        success(receipt);
        const duplicate = await opened.turn.invoke(request);
        assert.equal(duplicate.admitted, false);
        assert.equal(duplicate.issue.code, 'INVOCATION_ALREADY_ADMITTED');
        assert.deepEqual(await desktop.readReceipt({ appId: app.appId, instanceId: app.instanceId, turnId: opened.turn.id, invocationId: request.invocationId }), receipt);
        assert.equal(await readFile(join(folder, 'A.txt'), 'utf8'), 'Source A');
        assert.equal(await readFile(join(folder, 'B.txt'), 'utf8'), 'Source A');
        const stale = await opened.turn.invoke(opened.request('edit', { text: 'Forbidden', ...(expectedArg ? { expected: 'Source A' } : {}) }, a.id));
        assert.equal(stale.admitted, true, JSON.stringify(stale));
        assert.equal(stale.status, 'rejected');
        assert.equal(stale.issue.code, 'VIEW_INSTANCE_REVOKED');
        const next = await app.preview();
        assert.equal(next.status, 'previewed', JSON.stringify(next));
        assert.match(named(next, 'B.txt').body, /Source A/);
        facts.tests[label] = { opened: [a.id, b.id], copied: true, oldReceiver: stale.issue.code, receipt: receipt.status };
    } finally {
        const report = await app.beginClose().completion;
        assert.equal(report.ok, true, JSON.stringify(report));
        assert.equal(report.resourcesReleased, true);
    }
}

try {
    for (const label of ['node-files', 'python-files']) {
        const folder = join(root, label);
        await mkdir(folder);
        await writeFile(join(folder, 'A.txt'), 'Source A');
        await writeFile(join(folder, 'B.txt'), 'Source B');
        if (label === 'node-files') {
            const app = await install(label, join(runtimeDirectory, 'examples/files'), { folder });
            await files(label, app, folder, 'text', true);
        } else {
            desktop.registerApp({ installationId: label, name: 'python_files',
                command: ['python3', '-B', join(runtimeDirectory, 'examples/python-files.py')], config: { folder } });
            await files(label, await desktop.openApp(label), folder, 'content', false);
        }
    }

    const ideRoot = join(root, 'workspace');
    await mkdir(ideRoot);
    const sourceFile = join(ideRoot, 'entry.txt');
    await writeFile(sourceFile, 'Before');
    await demo('aotui-ide', { projectPath: ideRoot, AOTUI_DATA_DIR: join(root, 'ide-data') }, async app => {
        let plan = await adopt(app, snapshot => snapshot.tools.some(tool => tool.name === 'add_folder_to_workspace'));
        success(await plan.turn.invoke(plan.request('add_folder_to_workspace', { folderPath: ideRoot })));
        plan = await adopt(app, snapshot => snapshot.tools.some(tool => tool.name === 'multi_open_file'));
        success(await plan.turn.invoke(plan.request('multi_open_file', { filePaths: [sourceFile] })));
        plan = await adopt(app);
        const detail = plan.snapshot.views.find(view => view.type === 'FileDetail');
        assert.ok(detail);
        success(await plan.turn.invoke(plan.request('write_file', { content: 'After' }, detail.id)));
        assert.equal(await readFile(sourceFile, 'utf8'), 'After');
        const view = (await app.preview()).views.find(view => view.id === detail.id);
        assert.match(view.body, /After/);
        return 'file written';
    });

    await demo('planning-app', { planningDbPath: join(root, 'planning.sqlite') }, async app => {
        const plan = await adopt(app);
        assert.equal(plan.snapshot.views.find(view => view.id === 'root').static, true);
        success(await plan.turn.invoke(plan.request('create_plan', { title: 'Stage 4 acceptance' })));
        const view = await inspect(app, snapshot => snapshot.views.some(view => view.body.includes('Stage 4 acceptance')));
        assert.deepEqual(view.turn.release(), []);
        return 'plan saved';
    });

    await demo('terminal-app', { projectPath: ideRoot }, async app => {
        const plan = await adopt(app);
        success(await plan.turn.invoke(plan.request('new_terminal_and_send_command', { command: "printf 'aotui-stage-4\\n'" })));
        const output = await inspect(app, snapshot => snapshot.views.some(view => view.type === 'Terminal' && view.body.includes('aotui-stage-4')));
        assert.ok(output.snapshot.views.find(view => view.type === 'Terminal')?.canClose);
        assert.deepEqual(output.turn.release(), []);
        return 'real command output';
    });

    facts.passed = true;
} finally {
    const close = await runtime.beginClose().completion;
    facts.resourcesReleased = close.resourcesReleased;
    await writeFile(evidence, JSON.stringify(facts, null, 2) + '\n');
    await rm(root, { recursive: true, force: true });
    assert.equal(close.resourcesReleased, true, JSON.stringify(close));
}
