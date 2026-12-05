import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const artifacts = process.argv.slice(2).map(file => resolve(file));
assert.equal(artifacts.length, 3, 'Pass Core, SDK and Runtime tarballs from npm pack.');
const root = await mkdtemp(join(tmpdir(), 'aotui-turn-layouts-'));
const coreDir = folder => join(folder, 'node_modules', '@aotui', 'core');
const issue = (value, code) => assert.equal(value.issue?.code, code);

async function install(parent, side) {
    const folder = join(parent, side);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'package.json'), '{"private":true,"type":"module"}\n');
    execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
        '--no-package-lock', ...artifacts], { cwd: folder });
    await writeFile(join(folder, 'entries.mjs'), `
        export { createRuntime } from '@aotui/runtime';
        export * as adapter from '@aotui/runtime/adapters';
        export { canonicalJson, compileToolParameters } from '@aotui/core';
        export const core = import.meta.resolve('@aotui/core');
        export const runtime = import.meta.resolve('@aotui/runtime');
    `);
    return folder;
}

async function verifyPython(left, right, parent) {
    const folder = join(parent, 'python-files');
    await mkdir(folder);
    const a = join(folder, 'A.txt'), b = join(folder, 'B.txt');
    await writeFile(a, 'Original A');
    await writeFile(b, 'Original B');
    const program = fileURLToPath(new URL('../examples/python-files.py', left.runtime));
    const runtime = left.createRuntime();
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'files', name: 'files', command: ['python3', '-u', program], config: { folder } });
        const app = await desktop.openApp('files');
        const observe = async () => {
            const turn = desktop.beginTurn();
            const result = await turn.observe([app]);
            assert.equal(result.apps?.[0]?.status, 'observed', JSON.stringify(result));
            return { turn, observation: result.apps[0].observation };
        };
        const { turn: open, observation: directory } = await observe();
        const chooser = directory.tools.find(tool => tool.name === 'open_file');
        const receivers = directory.views.filter(view => view.toolIds.includes(chooser.id));
        assert.equal(receivers.length, 1);
        assert.equal(open.adopt({ apps: [{ appId: app.appId, instanceId: app.instanceId,
            views: directory.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), refs: [], closeViewIds: [] }] }).status, 'adopted');
        const complete = result => {
            assert.equal(result.status, 'completed', JSON.stringify(result));
            assert.equal(result.result.success, true);
            return result;
        };
        for (const file of ['A.txt', 'B.txt'])
            complete(await open.invoke({ kind: 'tool', appId: app.appId, toolId: chooser.id, viewId: receivers[0].id,
                invocationId: 'open-' + file, args: { name: file } }));
        open.release();
        const choose = async () => {
            const { turn, observation } = await observe();
            const source = observation.views.find(view => view.name === 'A.txt').id;
            const target = observation.views.find(view => view.name === 'B.txt').id;
            const catalog = desktop.listApps().map(app => ({ app }));
            const viewGrants = observation.views.map(view => ({ viewId: view.id, toolIds: view.toolIds }));
            const plan = right.adapter.projectDesktop({ turn, entrances: ['native', 'ptc'], apps: [{ appId: app.appId, instanceId: app.instanceId, viewGrants }], catalog, capabilities: [] });
            const bound = right.adapter.adoptPresentation(desktop, turn, plan);
            assert.equal(bound.status, 'adopted', JSON.stringify(bound));
            return { turn, bound, source: app.appId + '.' + source + '.content', target };
        };
        const name = app.appId + '-file-edit';
        const native = await choose();
        const nativeCall = () => native.bound.invokeNative(name, { view_id: native.target, args: { text: native.source }, refSlots: ['text'] }, 'copy');
        const copied = complete((await nativeCall()).result);
        issue((await nativeCall()).result, 'INVOCATION_ALREADY_ADMITTED');
        assert.deepEqual(await app.readReceipt({ turnId: native.turn.id, invocationId: copied.invocationId }), copied);
        assert.equal(await readFile(b, 'utf8'), 'Original A');
        native.turn.release();
        const ptc = await choose();
        const edited = complete((await ptc.bound.invokePtc(name, { view_id: ptc.target, args: { text: 'Written by PTC' } }, undefined, 'edit', 1)).result);
        assert.deepEqual(await app.readReceipt({ turnId: edited.turnId, invocationId: edited.invocationId }), edited);
        assert.equal(await readFile(a, 'utf8'), 'Original A');
        assert.equal(await readFile(b, 'utf8'), 'Written by PTC');
        assert.deepEqual(ptc.turn.release(), []);
        const close = await app.beginClose().completion;
        assert.equal(close.resourcesReleased, true);
        return { program, lowLevel: 'opened both files', native: copied.status, ptc: edited.status, resourcesReleased: true };
    } finally { assert.equal((await runtime.beginClose().completion).resourcesReleased, true); }
}

async function verify(layout) {
    const parent = join(root, layout);
    const leftDir = await install(parent, 'left'), rightDir = await install(parent, 'right');
    if (layout === 'shared') {
        await mkdir(join(parent, 'node_modules', '@aotui'), { recursive: true });
        await rename(coreDir(leftDir), coreDir(parent));
        await rm(coreDir(rightDir), { recursive: true });
    }
    const entries = dir => import(pathToFileURL(join(dir, 'entries.mjs')).href);
    const [left, right] = await Promise.all([entries(leftDir), entries(rightDir)]);
    assert.notEqual(await realpath(new URL(left.runtime)), await realpath(new URL(right.runtime)));
    assert.equal(await realpath(new URL(left.core)) === await realpath(new URL(right.core)), layout === 'shared');

    const a = join(parent, 'A.txt'), b = join(parent, 'B.txt'), module = join(leftDir, 'files.mjs');
    await writeFile(a, 'Original A');
    await writeFile(b, '');
    await writeFile(module, `
        import { appendFileSync, readFileSync } from 'node:fs';
        import { createApp, defineViewType } from '@aotui/sdk';
        export default createApp({ app_name: 'files', initialize(app) {
            const text = { type: 'string' };
            const Page = defineViewType({ name: 'Page', id: 'page', multiplicity: 'single', tools: {
                write: { description: 'Append to B.txt', inputSchema: {
                    type: 'object', properties: { text }, required: ['text'], additionalProperties: false,
                }, execute({ input }) {
                    appendFileSync(app.launchConfig.b, input.text + '\\n');
                    return { success: true };
                } },
            } });
            app.defineViewTypes([Page]);
            const result = app.publish(() => [Page.frame(({ ref }) => {
                const value = ref('text', readFileSync(app.launchConfig.a, 'utf8'), { schema: text });
                return { body: value.link('A.txt') };
            })]);
            if (!result.ok) throw result.cause ?? Error(result.issue.message);
        } });
    `);
    const runtime = left.createRuntime();
    const otherRuntime = right.createRuntime();
    try {
        const desktop = await runtime.createDesktop();
        const other = await otherRuntime.createDesktop();
        desktop.registerApp({ installationId: 'files', name: 'files', modulePath: pathToFileURL(module).href, config: { a, b } });
        const app = await desktop.openApp('files');
        const turn = desktop.beginTurn();
        const observed = await turn.observe([app]);
        assert.equal(observed.status, 'observed');
        const [entry] = observed.apps;
        assert.equal(entry.status, 'observed');
        const [tool] = entry.observation.tools;
        const schema = left.compileToolParameters(tool.inputSchema).contract;
        const { getCapturedToolParameters, compileCapturedToolParameters } = await import(new URL('./tool/tool-parameters.js', right.core));
        assert.equal(getCapturedToolParameters(schema.schema) === schema, layout === 'shared');
        const checked = compileCapturedToolParameters(schema.schema, right.canonicalJson(schema.schema), schema.schema);
        for (const args of [{ text: 'value' }, { text: false }, { extra: 'value' }])
            assert.deepEqual(checked.validateResolvedInput(args), schema.validateResolvedInput(args));

        const viewGrants = entry.observation.views.map(view => ({ viewId: view.id, toolIds: view.toolIds }));
        const projection = { turn, entrances: ['native', 'ptc'], apps: [{ appId: app.appId, instanceId: app.instanceId, viewGrants }], catalog: desktop.listApps().map(app => ({ app })), capabilities: [] };
        const plan = right.adapter.projectDesktop(projection);
        const copy = { ...turn };
        assert.throws(() => right.adapter.projectDesktop({ ...projection, turn: copy }), { code: 'TURN_NOT_ACTIVE' });
        issue(right.adapter.adoptPresentation(other, turn, plan), 'TURN_SELECTION_INVALID');
        issue(right.adapter.adoptPresentation(Object.create(desktop), turn, plan), 'TURN_SELECTION_INVALID');
        issue(right.adapter.adoptPresentation(desktop, copy, { ...plan, turn: copy }), 'TURN_SELECTION_INVALID');
        await other.beginClose().completion;
        let bound;
        const outer = right.adapter.adoptPresentation(desktop, turn, plan, { allowApp: () => {
            bound = right.adapter.adoptPresentation(desktop, turn, plan);
            return true;
        } });
        assert.equal(bound?.status, 'adopted', JSON.stringify(outer));
        issue(outer, 'TURN_NOT_ACTIVE');
        assert.equal(bound.turnId, turn.id);
        issue(left.adapter.adoptPresentation(desktop, turn, plan), 'TURN_NOT_ACTIVE');
        const name = app.appId + '-Page-write';
        const source = app.appId + '.page.text';
        assert.deepEqual(turn.inspectRef(source, 'value'), { status: 'ready', value: 'Original A' });
        const call = () => bound.invokeNative(name, { args: { text: source }, refSlots: ['text'] }, 'copy');
        const native = await call();
        assert.equal(native.result?.status, 'completed', JSON.stringify(native));
        issue((await call()).result, 'INVOCATION_ALREADY_ADMITTED');
        assert.equal(native.result.invocationId, bound.deriveInvocationId('copy'));
        issue(await turn.invoke({ kind: 'tool', invocationId: native.result.invocationId, appId: app.appId,
            toolId: tool.id, viewId: entry.observation.views[0].id, args: { text: source }, refSlots: ['text'] }), 'INVOCATION_ALREADY_ADMITTED');
        assert.deepEqual(await app.readReceipt({ turnId: native.result.turnId, invocationId: native.result.invocationId }), native.result);
        const ptc = slot => bound.invokePtc(name, { args: { text: 'Slot ' + slot } }, undefined, 'compose', slot);
        const one = await ptc(1), two = await ptc(2);
        assert.equal(one.result?.status, 'completed', JSON.stringify(one));
        assert.equal(two.result?.status, 'completed', JSON.stringify(two));
        assert.notEqual(one.result.invocationId, two.result.invocationId);
        issue((await ptc(1)).result, 'INVOCATION_ALREADY_ADMITTED');
        assert.deepEqual(await app.readReceipt({ turnId: turn.id, invocationId: one.result.invocationId }), one.result);
        assert.equal(await readFile(a, 'utf8'), 'Original A');
        assert.equal(await readFile(b, 'utf8'), 'Original A\nSlot 1\nSlot 2\n');
        assert.deepEqual(turn.release(), []);
        issue(await call(), 'TURN_NOT_ACTIVE');
        const closed = await runtime.beginClose().completion;
        assert.equal(closed.resourcesReleased, true);
        const python = await verifyPython(left, right, parent);
        return { layout, leftRuntime: left.runtime, rightRuntime: right.runtime, leftCore: left.core, rightCore: right.core,
            writes: 3, resourcesReleased: true, python };
    } finally { await Promise.all([runtime.beginClose().completion, otherRuntime.beginClose().completion]); }
}

try {
    for (const layout of ['shared', 'independent']) console.log(JSON.stringify(await verify(layout)));
} finally { await rm(root, { recursive: true, force: true }); }
