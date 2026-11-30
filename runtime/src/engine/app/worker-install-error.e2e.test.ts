import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { defineRuntimeConfig } from '../../spi/config/index.js';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import { WorkerCapacity } from './worker-capacity.js';
import { authorSdk, executionHostFixture } from './__tests__/execution-host-fixture.js';

let engine: Awaited<ReturnType<typeof executionHostFixture>>;
const appId = createAppId('diagnostics');
const desktopId = createDesktopId('desk');

beforeAll(async () => { engine = await executionHostFixture(); });
afterAll(async () => { await engine?.remove(); });

async function register(source: string) {
    const app = await engine.app(source);
    const capacity = new WorkerCapacity(1);
    const manager = new engine.AppManager({ id: desktopId, emitSignal() {}, logSystem() {} }, {
        workerCapacity: capacity,
        runtimeConfig: defineRuntimeConfig({
            worker: { timeoutMs: 3_000 },
            executionBackends: { node: engine.nodeWorkerBackend },
        }),
    });
    manager.registerApp({
        installationId: 'fixture', name: appId, modulePath: app.modulePath,
        backend: 'node', config: { directory: app.folder },
    });
    return { manager, capacity, folder: app.folder };
}

function app(initialize: string) {
    return `
        import { createApp, createView, defineViewType } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'diagnostics', async initialize(app) {
            const Page = defineViewType({ name: 'Page', multiplicity: 'single' });
            app.defineViewTypes([Page]);
            const page = createView(Page);
            ${initialize}
        } });
    `;
}

it.each([
    ['INIT', 'E_INIT_FAILED', 'module-import-sentinel', "throw new SyntaxError('module-import-sentinel'); export default {};"],
    ['OPEN', 'E_OPEN_FAILED', 'initial-render-sentinel', app(`
        function render() { throw new TypeError('initial-render-sentinel'); }
        const output = render();
        app.publish(() => [page.frame(output)]);
    `)],
] as const)('preserves the first %s failure through AppManager and releases its actual Worker', async (phase, code, message, source) => {
    const { manager, capacity } = await register(source);
    const error: unknown = await manager.openApp('fixture').catch(failure => failure);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
        code: 'INSTALL_FAILED',
        cause: { code, phase, appId, message: expect.stringContaining(message) },
        closeReport: { state: 'settled', resourcesReleased: true, failures: [expect.objectContaining({ code, message })] },
    });
    expect(Object.getOwnPropertyDescriptor(error, 'cause')?.enumerable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(error, 'closeReport')?.enumerable).toBe(false);
    expect(JSON.stringify(error)).not.toContain(message);
    expect(manager.listApps()).toMatchObject([{ installationId: 'fixture', status: 'registered' }]);
    expect(manager.getOwner(appId)).toBeUndefined();
    expect(capacity.getReport().total).toBe(0);
});

it('preserves a completed App write and the original startup failure when cleanup also fails', async () => {
    const { manager, capacity, folder } = await register(app(`
        const { writeFile } = await import('node:fs/promises');
        const { join } = await import('node:path');
        app.registerLifecycle({ close() { throw Error('cleanup failure'); } });
        await writeFile(join(app.launchConfig.directory, 'draft.txt'), 'written during open', 'utf8');
        throw Object.assign(new TypeError('original open error'), { code: 'APP_AUTHORING_PROTOCOL_UNSUPPORTED' });
    `));
    await expect(manager.openApp('fixture')).rejects.toMatchObject({
        code: 'INSTALL_FAILED',
        cause: { code: 'E_OPEN_FAILED', phase: 'OPEN', message: expect.stringContaining('original open error') },
        closeReport: {
            state: 'settled', ok: false, resourcesReleased: true,
            appCleanup: [{ status: 'failed', issue: { code: 'APP_CLEANUP_FAILED' } }],
        },
    });
    await expect(readFile(join(folder, 'draft.txt'), 'utf8')).resolves.toBe('written during open');
    expect(capacity.getReport().total).toBe(0);
});

it('opens and closes a healthy real App and releases the registered route for a fresh instance', async () => {
    const { manager, capacity } = await register(app(`app.publish(() => [page.frame({ body: 'ready' })]);`));
    const owner = await manager.openApp('fixture');
    try {
        expect(owner.appId).toBe(appId);
        expect(manager.listApps()).toMatchObject([{ installationId: 'fixture', appId, status: 'running' }]);
        expect(await owner.preview()).toMatchObject({ status: 'previewed', views: [{ id: 'Page', body: 'ready' }] });
    } finally {
        await expect(owner.beginClose().completion).resolves.toMatchObject({ ok: true, resourcesReleased: true });
    }
    const next = await manager.openApp('fixture');
    try {
        expect(next.appId).toBe(appId);
        expect(next.appInstanceId).not.toBe(owner.appInstanceId);
        await expect(owner.start()).rejects.toMatchObject({ code: 'APP_STOPPED' });
    } finally {
        await expect(next.beginClose().completion).resolves.toMatchObject({ ok: true, resourcesReleased: true });
    }
    expect(capacity.getReport().total).toBe(0);
});
