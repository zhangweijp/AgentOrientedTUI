import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AppInteractionPolicy, AppObservation, InvocationContext, RegisterAppOptions, RunningApp, Turn } from '@aotui/runtime';
import { observeOne, observationSelection } from '../fixtures/batch-two-support.mjs';

const consumer = process.env.AOTUI_PACKAGE_CONSUMER_DIR;
const evidence = process.env.AOTUI_LIFECYCLE_EVIDENCE_DIR;
const facts: unknown[] = [];
let folder: string, modulePath: string;
let runtimePackage: typeof import('@aotui/runtime');
let adapterPackage: typeof import('@aotui/agent-driver-adapter');

beforeAll(async () => {
    if (consumer) {
        expect(isAbsolute(consumer)).toBe(true);
        const modules = join(await realpath(consumer), 'node_modules');
        for (const name of ['core', 'sdk', 'runtime', 'agent-driver-v2', 'agent-driver-adapter']) {
            const location = await realpath(join(modules, '@aotui', name));
            expect(location.startsWith(modules + sep)).toBe(true);
            facts.push({ package: name, location });
        }
    }
    folder = await mkdtemp(join(consumer ?? tmpdir(), 'aotui-runtime-lifecycle-'));
    if (consumer) {
        for (const [entry, packageName] of [['runtime', '@aotui/runtime'], ['adapter', '@aotui/agent-driver-adapter']] as const)
            await writeFile(join(folder, entry + '.mjs'), `export * from '${packageName}';`);
        runtimePackage = await import(pathToFileURL(join(folder, 'runtime.mjs')).href);
        adapterPackage = await import(pathToFileURL(join(folder, 'adapter.mjs')).href);
    } else {
        runtimePackage = await import('@aotui/runtime');
        adapterPackage = await import('@aotui/agent-driver-adapter');
    }
    const sdk = consumer ? '@aotui/sdk' : pathToFileURL(resolve('sdk/dist/index.js')).href;
    modulePath = join(folder, 'app.mjs');
    await writeFile(modulePath, `
import { appendFileSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';
import { createApp, defineViewType, refParam } from ${JSON.stringify(sdk)};
if (isMainThread) throw Error('App code was loaded by registration');
export default createApp({ app_name: 'interaction_example', initialize(app) {
    const text = { type: 'string' };
    const payload = { type: 'object', properties: { name: text }, required: ['name'] };
    const Guide = defineViewType({ name: 'Guide', staticText: '# File help' });
    const Detail = defineViewType()({ name: 'Detail', id: 'detail', multiplicity: 'single', tools: {
        write: { description: 'Change the file', inputSchema: { type: 'object', properties: { text }, required: ['text'] },
            execute({ input }) {
                if (app.launchConfig?.trace) appendFileSync(app.launchConfig.trace, input.text + '\\n');
                if (input.text === 'throw') throw Error('caller cannot inspect the App stack');
                if (input.text === 'declined') return { success: false, error: { code: 'E_HANDLER_ERROR', message: 'Business declined' } };
                value = input.text;
                const frame = render();
                return { success: frame.ok };
            } },
        choose: { description: 'Choose a typed file', inputSchema: { type: 'object', properties: { selected: refParam('File', payload) }, required: ['selected'] },
            execute({ input, context }) { return { success: true, data: { original: context.name, selected: input.selected.name } }; } },
    }, onClose: { execute() { return { success: true }; } } });
    app.defineViewTypes([Guide, Detail]);
    let value = 'original';
    function render() {
        return app.publish(() => [Guide.frame(), Detail.frame(({ ref }) => {
            ref('file', { name: value }, { refType: 'File', schema: payload, scope: 'public' });
            return { body: value, context: { name: value } };
        })]);
    }
    const first = render();
    if (!first.ok) throw Error(first.issue.message);
} });
`);
});

afterAll(async () => {
    if (evidence) await writeFile(join(evidence, 'b2-public-e2e.json'), JSON.stringify(facts, null, 2));
    if (folder) await rm(folder, { recursive: true, force: true });
});

const installation = (extra: Partial<Pick<RegisterAppOptions, 'toolsEnabled' | 'config'>> = {}) => ({
    installationId: 'files', name: 'interaction_example', modulePath, ...extra,
});
const address = (app: RunningApp) => app.appId + '.detail.file';

function adopt(turn: Turn<RunningApp>, observation: AppObservation) {
    const acquired = turn.adopt({ apps: [observationSelection(observation)] });
    if (acquired.status !== 'adopted') throw new Error(acquired.issue.message);
    expect(acquired.cleanupIssues).toEqual([]);
}

const grants: AppInteractionPolicy['project'] = ({ source }) => ({
    refs: Object.values(source.refs).map(({ ownerViewId: viewId, id: refId }) => ({ viewId, refId })),
    views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
});
function gate() {
    let release!: () => void;
    const open = new Promise<void>(resolve => { release = resolve; });
    return { open, release };
}

it.each([undefined, true, false])('preserves the fixed Host execution gate %s over real native presentation', async (toolsEnabled) => {
    const runtime = runtimePackage.createRuntime();
    const desktop = await runtime.createDesktop();
    const source = new adapterPackage.SemanticAOTUIDrivenSource(desktop);
    const authorized: InvocationContext[] = [];
    try {
        const options = { ...(toolsEnabled === undefined ? {} : { toolsEnabled }), config: { toolsEnabled: true } };
        expect(desktop.registerApp(installation(options))).toBeUndefined();
        expect(desktop.listApps()).toEqual([{ status: 'registered', installationId: 'files', name: 'interaction_example', registrationId: expect.any(String) }]);
        const app = await desktop.openApp('files', { policy: {
            project: grants, authorize(context) { authorized.push(context); return true; }, canReadReceipt: () => true,
        } });
        expect(desktop.getRunningApp(app.appId, app.instanceId)).toEqual({ status: 'ready', app });
        const preview = await app.preview();
        expect(preview).toMatchObject({ status: 'previewed', views: [{ id: 'Guide', static: true }, { id: 'detail' }] });
        expect(preview).not.toHaveProperty('tools');
        const turn = desktop.beginTurn();
        const observed = await observeOne(turn, app);
        if (observed.status !== 'observed') throw new Error(observed.issue.message);
        const snapshot: AppObservation = observed.observation;
        const declared = snapshot.tools.map(tool => tool.name).sort();
        expect(declared).toEqual(toolsEnabled === false ? [] : ['choose', 'write']);
        expect(snapshot.views.find(view => view.id === 'detail')?.canClose).toBe(toolsEnabled !== false);
        adopt(turn, snapshot);
        expect(turn.inspectRef(address(app), 'value')).toEqual({ status: 'ready', value: { name: 'original' } });
        expect(turn.release()).toEqual([]);

        const context = await source.getContext();
        try {
            await context.adopt?.();
            const select = app.appId + '-Detail-choose';
            const write = app.appId + '-Detail-write';
            expect(context.messages.some(message => String(message.content).includes('view_id="detail"'))).toBe(true);
            expect(Boolean(context.tools[select])).toBe(toolsEnabled !== false);
            if (toolsEnabled !== false) {
                expect(await context.executeTool?.(select, { args: { selected: '$ref.' + address(app) } }, 'typed'))
                    .toMatchObject({ outcomeStatus: 'succeeded', result: { original: 'original', selected: 'original' } });
                expect(await context.executeTool?.(write, { args: { text: 'declined' } }, 'declined'))
                    .toMatchObject({ outcomeStatus: 'failed', error: { code: 'E_HANDLER_ERROR', message: 'Business declined' } });
                expect(await context.executeTool?.(write, { args: { text: 'throw' } }, 'throw'))
                    .toMatchObject({ outcomeStatus: 'unknown' });
                expect(authorized).toMatchObject([
                    { source: { tool: { name: 'choose' } }, rawArgs: { selected: address(app) } },
                    { source: { tool: { name: 'write' } }, rawArgs: { text: 'declined' } },
                    { source: { tool: { name: 'write' } }, rawArgs: { text: 'throw' } },
                ]);
                const [, declined, thrown] = authorized;
                expect(await app.readReceipt(declined!.invocationId))
                    .toMatchObject({ status: 'completed', result: { success: false, error: { code: 'E_HANDLER_ERROR' } } });
                expect(await app.readReceipt(thrown!.invocationId)).toMatchObject({ status: 'unknown', admitted: true });
            } else {
                expect(authorized).toEqual([]);
            }
            facts.push({ toolsEnabled, declared, previewHasGuide: true });
        } finally { await context.release?.(); }
    } finally {
        await source.dispose();
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
    }
});

it.each(['project', 'authorize'] as const)('joins in-flight %s before physical ownership is reported released', async mode => {
    const runtime = runtimePackage.createRuntime({ worker: { timeoutMs: 3_000 } });
    const desktop = await runtime.createDesktop();
    const started = gate(), held = gate();
    const trace = join(folder, mode + '.trace');
    try {
        desktop.registerApp(installation({ config: { trace } }));
        const policy: AppInteractionPolicy = {
            project: async context => {
                if (mode === 'project') { started.release(); await held.open; }
                return grants(context);
            },
            authorize: async () => {
                if (mode === 'authorize') { started.release(); await held.open; }
                return true;
            },
            canReadReceipt: () => true,
        };
        const app = await desktop.openApp('files', { policy });
        const turn = desktop.beginTurn();
        const operation = mode === 'project' ? observeOne(turn, app) : (async () => {
            try {
                const observed = await observeOne(turn, app);
                if (observed.status !== 'observed') throw new Error(observed.issue.message);
                const snapshot: AppObservation = observed.observation;
                adopt(turn, snapshot);
                return await turn.invoke({ kind: 'tool', appId: app.appId, invocationId: 'during-policy',
                    viewId: 'detail', toolId: snapshot.tools.find(tool => tool.name === 'write')!.id, args: { text: 'must not run' } });
            } finally { expect(turn.release()).toEqual([]); }
        })();
        await started.open;
        const close = mode === 'project' ? app.beginClose() : runtime.beginClose();
        expect(await close.wait({ timeoutMs: 0 })).toMatchObject({ status: 'deadline', report: { resourcesReleased: false } });
        held.release();
        const outcome = await operation;
        expect(outcome).toMatchObject({ status: 'rejected' });
        if (mode === 'authorize') expect(outcome).toMatchObject({ admitted: false });
        else expect(turn.release()).toEqual([]);
        expect(await close.completion).toMatchObject({ resourcesReleased: true });
        await expect(readFile(trace)).rejects.toMatchObject({ code: 'ENOENT' });
        facts.push({ mode, pendingClose: true, noHandlerEntry: true });
    } finally {
        held.release();
        await runtime.beginClose().completion;
    }
}, 10_000);

it('binds the fixed system tool directory to the original App instance across close and reopen', async () => {
    const runtime = runtimePackage.createRuntime();
    const desktop = await runtime.createDesktop();
    const source = new adapterPackage.SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
    const prepare = async () => {
        const context = await source.getContext();
        await context.adopt?.();
        return context;
    };
    const schema = (context: Awaited<ReturnType<typeof prepare>>, name: string) => context.tools[name]?.inputSchema;
    try {
        const empty = await prepare();
        const fixed = ['system-open_app', 'system-close_app'];
        for (const name of fixed) expect(schema(empty, name)).toBeDefined();
        expect(await empty.executeTool?.('system-open_app', { installation_id: 'files' }, 'missing'))
            .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'INVALID_APP_TARGET' } });
        await empty.release?.();

        desktop.registerApp(installation());
        const registered = await prepare();
        expect(await registered.executeTool?.('system-open_app', { installation_id: 'files' }, 'open'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        await registered.release?.();
        const first = await prepare();
        for (const name of fixed) expect(schema(first, name)).toEqual(schema(empty, name));
        const running = desktop.listApps()[0]!;
        if (running.status !== 'running') throw new Error('First App did not start.');
        const { appId, instanceId } = running;
        expect(JSON.stringify(first.messages)).not.toContain(instanceId);
        expect((await desktop.beginCloseApp(appId, instanceId).completion).resourcesReleased).toBe(true);
        const next = await desktop.openApp('files');
        expect(next.appId).toBe(appId);
        expect(next.instanceId).not.toBe(instanceId);
        expect(await first.executeTool?.('system-close_app', { app_id: appId }, 'stale-close'))
            .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'APP_INSTANCE_CHANGED' } });
        expect(desktop.listApps()).toMatchObject([{ status: 'running', instanceId: next.instanceId }]);
        await first.release?.();
        const successor = await prepare();
        expect(await successor.executeTool?.('system-close_app', { app_id: appId }, 'close-current'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        expect(desktop.listApps()).toMatchObject([{ status: 'registered' }]);
        await successor.release?.();
        facts.push({ case: 'fixed-system-tools', staleInstance: instanceId, currentInstance: next.instanceId });
    } finally {
        await source.dispose();
        await runtime.beginClose().completion;
    }
});
