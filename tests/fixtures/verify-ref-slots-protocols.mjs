import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [oldInstall, newInstall] = process.argv.slice(2).map(path => resolve(path));
assert.ok(oldInstall && newInstall, 'Pass the old and new offline Host consumer directories.');
const installs = { old: oldInstall, new: newInstall };
const installed = (version, name, path) => join(installs[version], 'node_modules', '@aotui', name, path);
const source = (version, name, path) => pathToFileURL(installed(version, name, path)).href;
const versions = ['old', 'new'];
const scratch = await mkdtemp(join(tmpdir(), 'aotui-ref-protocols-'));
const results = {};

function compatible(host, app) { return host === app; }

function exited(pid) {
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

function protocolUnsupported(error) {
    for (let current = error; current; current = current.cause) {
        if (current.code === 'PROTOCOL_UNSUPPORTED') return true;
    }
    return false;
}

async function invoke(desktop, app, name, args, viewName, refSlots = []) {
    const turn = desktop.beginTurn();
    try {
        const observed = await turn.observe([app]);
        const observation = observed.apps[0].observation;
        const entry = observation.tools.find(tool => tool.name === name);
        const view = observation.views.find(view => view.name === viewName && view.toolIds.includes(entry.id));
        assert.ok(view, JSON.stringify({ name, viewName }));
        assert.equal(turn.adopt({ apps: [{ appId: app.appId, instanceId: app.instanceId,
            views: observation.views.map(({ id, toolIds }) => ({ viewId: id, toolIds })),
            refs: observation.refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [],
        }] }).status, 'adopted');
        const receipt = await turn.invoke({ kind: 'tool', appId: app.appId, viewId: view.id, toolId: entry.id,
            invocationId: name + '-' + (args.name ?? viewName), args, refSlots });
        assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
        assert.equal(receipt.result.success, true, JSON.stringify(receipt));
        if (name === 'open_file') return (await app.preview()).views.find(view => view.name === args.name).id;
        return receipt.result.data;
    } finally { turn.release(); }
}

async function appMatrix(hostVersion, appVersion, transport) {
    const key = [hostVersion, appVersion, transport].join('-');
    const folder = join(scratch, key);
    await mkdir(folder);
    const log = join(folder, 'handler.log');
    const pidFile = join(folder, 'pid');
    const { createRuntime } = await import(source(hostVersion, 'runtime', 'dist/index.js'));
    const runtime = createRuntime();
    const desktop = await runtime.createDesktop();
    try {
        const config = { folder };
        if (transport === 'worker') {
            const entry = join(folder, 'fixture.mjs');
            await writeFile(entry, `
import { appendFileSync } from 'node:fs';
import { createApp, defineViewType } from ${JSON.stringify(source(appVersion, 'sdk', 'dist/index.js'))};
export default createApp({app_name:'version_probe',initialize(app) {
    const type = defineViewType({name:'Page',id:'page',multiplicity:'single',tools:{
        read:{description:'Read a previous observation.',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']},
            execute({input}) {
                appendFileSync(${JSON.stringify(log)}, 'invoke\\n');
                return {success:true,data:{text:input.text}};
            }},
    }});
    app.defineViewTypes([type]);
    const published=app.publish(()=>[type.frame(({ref})=>({
        name:'page',body:ref('text','Frozen value',{schema:{type:'string'},${appVersion === 'old' ? "scope:'public'" : ''}}).link('Text')
    }))]);
    if(!published.ok)throw Error(published.issue.message);
}});`);
            desktop.registerApp({ installationId: 'probe', name: 'version_probe', modulePath: entry, config });
        } else {
            await writeFile(join(folder, 'A.txt'), 'Alpha');
            await writeFile(join(folder, 'B.txt'), 'Bravo');
            const entry = join(folder, 'probe.py');
            await writeFile(entry, `
from pathlib import Path
from os import getpid
from runpy import run_path
Path(${JSON.stringify(pidFile)}).write_text(str(getpid()))
app = run_path(${JSON.stringify(installed(appVersion, 'runtime', 'examples/python-files.py'))})
class Files(app["FilesApp"]):
    def invoke(self, request):
        with Path(${JSON.stringify(log)}).open("a") as log:
            log.write(request.get("tool", "close") + "\\n")
        return super().invoke(request)
app["run"](app_type=Files)
`);
            desktop.registerApp({ installationId: 'probe', name: 'python_files', command: ['python3', '-u', entry], config });
        }

        if (compatible(hostVersion, appVersion)) {
            const app = await desktop.openApp('probe');
            if (transport === 'worker') {
                const receipt = await invoke(desktop, app, 'read', { text: app.appId + '.page.text' },
                    'page', hostVersion === 'old' ? [{ param: 'text' }] : ['text']);
                assert.equal(receipt.text, 'Frozen value');
            } else {
                const a = await invoke(desktop, app, 'open_file', { name: 'A.txt' }, 'directory');
                await invoke(desktop, app, 'open_file', { name: 'B.txt' }, 'directory');
                await invoke(desktop, app, 'disable_a', {}, 'directory');
                const turn = desktop.beginTurn();
                try {
                    const observation = (await turn.observe([app])).apps[0].observation;
                    assert.ok(!observation.views.find(view => view.id === a).toolIds.some(id => id.includes('"edit"')));
                    assert.equal(turn.adopt({ apps: [{ appId: app.appId, instanceId: app.instanceId,
                        views: observation.views.map(({ id }) => ({ viewId: id, toolIds: [] })),
                        refs: [{ viewId: a, refId: 'content' }], closeViewIds: [],
                    }] }).status, 'adopted');
                    if (hostVersion === 'new') assert.deepEqual(turn.inspectRef(app.appId + '.' + a + '.content', 'value'), { status: 'ready', value: 'Alpha' });
                } finally { turn.release(); }
                if (hostVersion === 'old') {
                    // The old App still edits B after A becomes read-only.
                    await invoke(desktop, app, 'edit', { text: 'Alpha' }, 'B.txt');
                } else {
                    await invoke(desktop, app, 'edit', { text: app.appId + '.' + a + '.content' }, 'B.txt', ['text']);
                }
                assert.equal(await readFile(join(folder, 'A.txt'), 'utf8'), 'Alpha');
                assert.equal(await readFile(join(folder, 'B.txt'), 'utf8'), 'Alpha');
            }
        } else {
            await assert.rejects(desktop.openApp('probe'), protocolUnsupported);
        }

        const calls = await readFile(log, 'utf8').then(text => text.trim().split('\n'), error => {
            assert.equal(error.code, 'ENOENT');
            return [];
        });
        assert.equal(calls.length, compatible(hostVersion, appVersion) ? transport === 'worker' ? 1 : 4 : 0);
        results[key] = { handlerEntries: calls.length };
    } finally {
        const close = await runtime.beginClose().completion;
        assert.equal(close.resourcesReleased, true, JSON.stringify(close));
        if (transport === 'command') exited(Number(await readFile(pidFile, 'utf8')));
    }
}

async function consoleMatrix(parent, child) {
    const key = [parent, child, 'console'].join('-');
    const folder = join(scratch, key);
    await mkdir(folder);
    await writeFile(join(folder, 'package.json'), '{"type":"module"}');
    for (const name of ['node-process.js', 'program-wire.js']) {
        await copyFile(installed(parent, 'agent-driver-adapter', 'dist/console/' + name), join(folder, name));
    }
    await copyFile(installed(child, 'agent-driver-adapter', 'dist/console/program-child.mjs'), join(folder, 'program-child.mjs'));
    const { createNodeScopedConsoleExecutor } = await import(pathToFileURL(join(folder, 'node-process.js')).href);
    const executor = createNodeScopedConsoleExecutor();
    const calls = [];
    let result;
    try {
        const nested = parent === 'new';
        const code = nested
            ? 'inspect(await tools.edit({args:{person:{name:refs.origin.page.name}}}));'
            : 'inspect(await tools.edit({args:{name:ref("origin.page.name")}}));';
        result = await executor({ code, names: ['edit'], inputs: nested ? { status: 'ready', refs: { origin: { page: { name: 'original value' } } } }
            : { status: 'ready', refs: {}, paths: [] },
            signal: new AbortController().signal, recheck() {},
            async invoke(name, args, id, signal, refSlots) {
                calls.push({ name, args, refSlots });
                return { result: 'ok' };
            },
        });
        if (compatible(parent, child)) {
            assert.equal(result.error, undefined, JSON.stringify(result));
            assert.deepEqual(calls, nested
                ? [{ name: 'edit', args: { args: { person: { name: 'original value' } } }, refSlots: undefined }]
                : [{ name: 'edit', args: { args: { name: 'origin.page.name' } }, refSlots: [{ param: 'name' }] }]);
        } else {
            assert.equal(result.error?.code, 'CONSOLE_ENVIRONMENT_UNAVAILABLE', JSON.stringify(result));
            assert.deepEqual(calls, []);
        }
    } finally {
        await executor.dispose();
        exited(result.environmentPid ?? result.process?.pid);
    }
    results[key] = { handlerEntries: calls.length, processExited: true };
}

async function snapshotMatrix(host, app) {
    const key = [host, app, 'snapshot'].join('-');
    const { createSnapshotCore, SNAPSHOT_SCHEMA_VERSION } = await import(source(host, 'core', 'dist/host.js'));
    const version = (await import(source(app, 'core', 'dist/host.js'))).SNAPSHOT_SCHEMA_VERSION;
    const identity = { appId: 'probe', instanceId: 'opening' };
    const core = createSnapshotCore(identity);
    try {
        const frame = { ...identity, schemaVersion: version, sourceEpoch: 1, views: [], refs: {}, tools: {} };
        const result = core.committer.accept(frame, []);
        if (compatible(host, app)) assert.equal(result.status, 'published', JSON.stringify(result));
        else {
            assert.equal(result.status, 'rejected');
            assert.equal(result.issue.path, '$.schemaVersion');
            const recovered = core.committer.accept({ ...frame, sourceEpoch: 2, schemaVersion: SNAPSHOT_SCHEMA_VERSION }, []);
            assert.equal(recovered.status, 'published', JSON.stringify(recovered));
        }
        results[key] = { result: result.status, producerVersion: version, consumerVersion: SNAPSHOT_SCHEMA_VERSION };
    } finally { core.lifecycle.dispose(); }
}

try {
    for (const host of versions) for (const app of versions) {
        await appMatrix(host, app, 'worker');
        await appMatrix(host, app, 'command');
        await consoleMatrix(host, app);
        await snapshotMatrix(host, app);
    }
    console.log(JSON.stringify(results, null, 2));
} finally { await rm(scratch, { recursive: true, force: true }); }
