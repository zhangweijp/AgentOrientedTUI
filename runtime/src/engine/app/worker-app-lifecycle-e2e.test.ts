import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createRuntime, type AppObservation, type RunningApp } from '../../index.js';
import { observeOne } from '../../e2e-test/__tests__/hosted-node-fixture.js';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import { authorSdk, executionHostFixture } from './__tests__/execution-host-fixture.js';

let engine: Awaited<ReturnType<typeof executionHostFixture>>;
const appId = createAppId('lifecycle');
const desktopId = createDesktopId('desk');

beforeAll(async () => { engine = await executionHostFixture(); });
afterAll(async () => { await engine?.remove(); });

function runtime(maxWorkers = 1) {
    return createRuntime({ worker: { timeoutMs: 3_000, maxWorkers }, executionBackends: { node: engine.nodeWorkerBackend } });
}

function selection(source: AppObservation) {
    return { appId: source.appId, instanceId: source.instanceId,
        views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: [], closeViewIds: [] };
}

async function host(source: string) {
    const app = await engine.app(source);
    const owner = new engine.AppWorkerHost({
        appId, desktopId, instanceId: 'run', installationId: 'test', name: 'lifecycle',
        backend: engine.nodeWorkerBackend, appModulePath: app.modulePath, config: { directory: app.folder },
        runtimeConfig: { worker: { timeoutMs: 3_000, maxWorkers: 1 } },
    });
    return { owner, read: (file: string) => readFile(join(app.folder, file), 'utf8') };
}

it.each(['sync', 'async'] as const)('keeps the App write after a real SDK %s cleanup failure and cleans up once', async mode => {
    const { owner, read } = await host(`
        import { appendFileSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'lifecycle', initialize(app) {
            const path = name => join(app.launchConfig.directory, name);
            const Page = defineViewType({ name: 'Page', multiplicity: 'single', tools: {
                save: {
                    description: 'Save the current file',
                    inputSchema: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] },
                    execute({ input }) {
                        writeFileSync(path('value.json'), JSON.stringify({ value: input.value }));
                        return { success: true };
                    },
                },
            } });
            app.defineViewTypes([Page]);
            app.publish(() => [Page.frame({ body: 'App state' })]);
            app.registerLifecycle({ ${mode === 'async' ? 'async ' : ''}close() {
                ${mode === 'async' ? 'await Promise.resolve();' : ''}
                appendFileSync(path('cleanup'), app.signal.aborted ? 'aborted' : 'running');
                throw Error('private instance detail');
            } });
        } });
    `);
    const turns = engine.createTurnCoordinator();
    try {
        await owner.start();
        const turn = turns.beginTurn();
        const observed = await observeOne(turn, owner.interaction);
        if (observed.status !== 'observed') throw Error(observed.issue.code);
        const snapshot = observed.observation;
        const adopted = turn.adopt({ apps: [selection(snapshot)] });
        if (adopted.status !== 'adopted') throw Error(adopted.issue.code);
        await expect(turn.invoke({
            kind: 'tool', appId, toolId: snapshot.tools[0].id, viewId: snapshot.views[0].id, invocationId: 'save-once',
            args: { value: 7 },
        })).resolves.toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
        const close = owner.beginClose();
        expect(owner.beginClose()).toBe(close);
        const report = await close.completion;
        expect(report).toMatchObject({
            state: 'settled', resourcesReleased: true, ok: false, unresolvedInvocations: [],
            appCleanup: [{ appId, desktopId, instanceId: 'run', status: 'failed', issue: { code: 'APP_CLEANUP_FAILED' } }],
        });
        expect(JSON.stringify(report)).not.toContain('private instance detail');
        expect(owner.beginClose()).toBe(close);
        await expect(read('value.json')).resolves.toBe('{"value":7}');
        await expect(read('cleanup')).resolves.toBe('aborted');
    } finally {
        turns.close();
        await owner.beginClose().completion;
    }
});

it('a Desktop joins actual App initialization and waits for one late-registered cleanup', async () => {
    const { modulePath, folder } = await engine.app(`
        import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { setTimeout } from 'node:timers/promises';
        import { createApp } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'lifecycle', async initialize(app) {
            const path = name => join(app.launchConfig.directory, name);
            await new Promise(resolve => {
                app.signal.addEventListener('abort', () => {
                    appendFileSync(path('stopped'), 'aborted');
                    resolve();
                }, { once: true });
                writeFileSync(path('started'), 'entered');
            });
            app.registerLifecycle({ async close() {
                appendFileSync(path('cleanup'), 'late-registration');
                while (!existsSync(path('release'))) await setTimeout(5);
                writeFileSync(path('cleaned'), 'done');
            } });
        } });
    `);
    const system = runtime();
    try {
        const desktop = await system.createDesktop({ id: desktopId });
        desktop.registerApp({ installationId: 'initializing', name: appId, modulePath, backend: 'node', config: { directory: folder } });
        const opening = desktop.openApp('initializing').catch(error => error);
        await vi.waitFor(async () => expect(await readFile(join(folder, 'started'), 'utf8')).toBe('entered'));
        const starting = desktop.listApps()[0];
        expect(starting).toMatchObject({ appId, status: 'starting' });
        const close = desktop.beginClose();
        expect(desktop.beginClose()).toBe(close);
        await vi.waitFor(async () => expect(await readFile(join(folder, 'cleanup'), 'utf8')).toBe('late-registration'));
        expect(close.inspect()).toMatchObject({ state: 'closing', resourcesReleased: false,
            appCleanup: [{ appId, instanceId: starting.instanceId, status: 'pending' }] });
        await expect(desktop.openApp('initializing')).rejects.toMatchObject({ code: 'DESKTOP_DISPOSED' });
        await writeFile(join(folder, 'release'), '');
        expect(await opening).toMatchObject({ code: 'INSTALL_FAILED', cause: { code: 'APP_STOPPED', phase: 'OPEN' } });
        await expect(close.completion).resolves.toMatchObject({
            state: 'settled', resourcesReleased: true, ok: true,
            appCleanup: [{ appId, desktopId, instanceId: starting.instanceId, status: 'completed' }],
        });
        await expect(readFile(join(folder, 'cleanup'), 'utf8')).resolves.toBe('late-registration');
        await expect(readFile(join(folder, 'stopped'), 'utf8')).resolves.toBe('aborted');
        await expect(readFile(join(folder, 'cleaned'), 'utf8')).resolves.toBe('done');
    } finally {
        await writeFile(join(folder, 'release'), '');
        await system.beginClose().completion;
    }
});

it('shares the Tool across two pages, isolates App instances, and preserves receipts for failed writes without entering again', async () => {
    const { modulePath, folder } = await engine.app(`
        import { appendFileSync } from 'node:fs';
        import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'lifecycle', initialize(app) {
            const File = defineViewType()({ name: 'File', multiplicity: 'multiple', tools: {
                save: {
                    description: 'Write the selected file',
                    inputSchema: { type: 'object', properties: {
                        mode: { enum: ['complete', 'failed', 'throw'] },
                    }, required: ['mode'] },
                    execute({ input, context }) {
                        appendFileSync(app.launchConfig.journal, context.file + '\\n');
                        if (input.mode === 'throw') throw Error('private failure after write');
                        if (input.mode === 'failed') return { success: false,
                            error: { code: 'POST_WRITE_FAILED', message: 'Saved the file but could not refresh.' },
                            data: { saved: true },
                        };
                        return { success: true, data: { file: context.file } };
                    },
                },
            } });
            app.defineViewTypes([File]);
            const files = ['Alpha.txt', 'Beta.txt'];
            app.publish(() => files.map(file => File.frame({ key: file, body: file, context: { file } })));
        } });
    `);
    const system = runtime(2);
    try {
        const desktop = await system.createDesktop();
        const apps: RunningApp[] = [];
        for (const installationId of ['first', 'second']) {
            desktop.registerApp({ installationId, name: appId, modulePath, backend: 'node',
                config: { journal: join(folder, installationId) } });
            apps.push(await desktop.openApp(installationId));
        }
        const turn = desktop.beginTurn();
        const observed = await turn.observe(apps);
        if (observed.status !== 'observed') throw Error(observed.issue.code);
        const sources = observed.apps.map(result => {
            if (result.status !== 'observed') throw Error(result.issue.code);
            return result.observation;
        });
        const [first, second] = sources;
        expect(first.instanceId).not.toBe(second.instanceId);
        expect(first.appId).not.toBe(second.appId);
        for (const source of sources) {
            expect(source.tools).toHaveLength(1);
            expect(source.views.map(view => view.body)).toEqual(['Alpha.txt', 'Beta.txt']);
            expect(new Set(source.views.map(view => view.viewInstanceId)).size).toBe(2);
            expect(source.views.map(view => view.toolIds)).toEqual([[source.tools[0].id], [source.tools[0].id]]);
        }
        const adopted = turn.adopt({ apps: sources.map(selection) });
        if (adopted.status !== 'adopted') throw Error(adopted.issue.code);
        const save = { kind: 'tool' as const, appId: first.appId, toolId: first.tools[0].id,
            invocationId: 'save', viewId: first.views[0].id, args: { mode: 'failed' } };
        await expect(turn.invoke({ ...save, appId: second.appId })).resolves.toMatchObject({ status: 'rejected', admitted: false });
        const failed = await turn.invoke(save);
        expect(failed).toMatchObject({ status: 'completed', admitted: true, result: { success: false,
            error: { code: 'POST_WRITE_FAILED' }, data: { saved: true } } });
        expect(await turn.invoke(save)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await apps[0]!.readReceipt({ turnId: turn.id, invocationId: save.invocationId })).toEqual(failed);
        const throws = { ...save, invocationId: 'throw', viewId: first.views[1].id, args: { mode: 'throw' } };
        const unknown = await turn.invoke(throws);
        expect(unknown).toMatchObject({ status: 'unknown', admitted: true });
        expect(JSON.stringify(unknown)).not.toContain('private failure');
        expect(await turn.invoke(throws)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await apps[0]!.readReceipt({ turnId: turn.id, invocationId: throws.invocationId })).toEqual(unknown);
        await expect(turn.invoke({ ...save, appId: second.appId, toolId: second.tools[0].id, viewId: second.views[1].id,
            args: { mode: 'complete' } })).resolves.toMatchObject({ status: 'completed', admitted: true,
                result: { success: true, data: { file: 'Beta.txt' } } });
        await expect(readFile(join(folder, 'first'), 'utf8')).resolves.toBe('Alpha.txt\nBeta.txt\n');
        await expect(readFile(join(folder, 'second'), 'utf8')).resolves.toBe('Beta.txt\n');
    } finally {
        await system.beginClose().completion;
    }
});

it('a held real Tool can honor the App abort signal and report its outcome before cleanup', async () => {
    const { modulePath, folder } = await engine.app(`
        import { appendFileSync, existsSync } from 'node:fs';
        import { join } from 'node:path';
        import { setTimeout } from 'node:timers/promises';
        import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'lifecycle', initialize(app) {
            const file = name => join(app.launchConfig.directory, name);
            const mark = event => appendFileSync(file('order'), event + '\\n');
            const Page = defineViewType({ name: 'Page', multiplicity: 'single', tools: {
                save: { description: 'Wait for a business decision', async execute() {
                    await new Promise(resolve => {
                        app.signal.addEventListener('abort', resolve, { once: true });
                        mark('entered');
                    });
                    mark('aborted');
                    return { success: false, error: { code: 'CANCELLED_BY_APP', message: 'Stopped before writing.' } };
                } },
            } });
            app.defineViewTypes([Page]);
            app.publish(() => [Page.frame({ body: 'Ready to save' })]);
            app.registerLifecycle({ async close() {
                mark('cleanup');
                while (!existsSync(file('release'))) await setTimeout(5);
            } });
        } });
    `);
    const system = runtime();
    const order = () => readFile(join(folder, 'order'), 'utf8');
    try {
        const desktop = await system.createDesktop();
        desktop.registerApp({ installationId: 'held', name: appId, modulePath, backend: 'node', config: { directory: folder } });
        const running = await desktop.openApp('held');
        const turn = desktop.beginTurn();
        const observed = await observeOne(turn, running);
        if (observed.status !== 'observed') throw Error(observed.issue.code);
        const source = observed.observation;
        const adopted = turn.adopt({ apps: [selection(source)] });
        if (adopted.status !== 'adopted') throw Error(adopted.issue.code);
        const inFlight = turn.invoke({ kind: 'tool', appId, toolId: source.tools[0].id, viewId: source.views[0].id, invocationId: 'held', args: {} });
        await vi.waitFor(async () => expect(await order()).toBe('entered\n'));
        const closing = running.beginClose();
        await expect(inFlight).resolves.toMatchObject({ status: 'completed', admitted: true, result: { success: false,
            error: { code: 'CANCELLED_BY_APP' } } });
        await vi.waitFor(async () => expect(await order()).toBe('entered\naborted\ncleanup\n'));
        expect(await closing.wait({ timeoutMs: 0 })).toMatchObject({ status: 'deadline', report: { resourcesReleased: false } });
        await writeFile(join(folder, 'release'), '');
        await expect(closing.completion).resolves.toMatchObject({ ok: true, resourcesReleased: true, unresolvedInvocations: [],
            appCleanup: [{ status: 'completed' }] });
    } finally {
        await writeFile(join(folder, 'release'), '');
        await system.beginClose().completion;
    }
});
