import { MessageChannel, Worker } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { AppLaunchConfig } from '@aotui/core';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import type { AppExecutionBackend, AppExecutionRequest } from '../../spi/runtime/execution-backend.js';
import { authorSdk, executionHostFixture } from './__tests__/execution-host-fixture.js';

let fixture: Awaited<ReturnType<typeof executionHostFixture>>;
const identity = { appId: createAppId('factory'), desktopId: createDesktopId('desk'), instanceId: 'factory-run' };

beforeAll(async () => { fixture = await executionHostFixture(); });
afterAll(async () => { await fixture?.remove(); });

async function startHost(source: string, launchConfig?: AppLaunchConfig) {
    const app = await fixture.app(source);
    const host = new fixture.AppWorkerHost({
        ...identity, installationId: 'fixture', name: 'factory', appModulePath: app.modulePath,
        config: { directory: app.folder, ...launchConfig }, backend: fixture.nodeWorkerBackend,
    });
    return { ...app, host };
}

it.each([
    { appId: 'invalid app' }, { instanceId: '' }, { name: 1 }, { modulePath: null }, { projectionLimits: {} },
])('rejects invalid Worker bootstrap data before importing the factory %j', async fields => {
    const { modulePath, folder } = await fixture.app(`
        import { writeFileSync } from 'node:fs';
        writeFileSync(new URL('./entered', import.meta.url), '');
    `);
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(fixture.workerFile, {
        workerData: { appId: identity.appId, instanceId: identity.instanceId, name: 'factory', modulePath,
            port: port2, ...fields },
        transferList: [port2],
    });
    const failed = new Promise(resolve => worker.once('error', resolve));
    const exited = new Promise(resolve => worker.once('exit', resolve));
    try {
        await expect(failed).resolves.toMatchObject({ message: expect.stringContaining('bound App execution port') });
        expect(await exited).not.toBe(0);
        await expect(readFile(join(folder, 'entered'))).rejects.toHaveProperty('code', 'ENOENT');
    } finally {
        port1.close();
        await worker.terminate();
    }
});

it.each([
    ['a callable default export', `export default Object.assign(() => ({ onOpen() {} }), { });`],
    ['a create factory', `export default { create() { return {}; } };`],
    ['an App instance', `export default { onOpen() {} };`],
    ['an incomplete factory', `export default { app_name: 'factory' };`],
    ['a named-only factory', `export const app = { app_name: 'factory', initialize() {} };`],
    ['an absent App name', `export default { initialize() {} };`],
    ['an empty App name', `export default { app_name: '', initialize() {} };`],
    ['a numeric App name', `export default { app_name: 1, initialize() {} };`],
])('rejects %s and releases the actual Worker', async (_label, source) => {
    const { host } = await startHost(source);
    await expect(host.start()).rejects.toMatchObject({ code: 'APP_INVALID_EXPORT' });
    await expect(host.beginClose().completion).resolves.toMatchObject({
        resourcesReleased: true, appCleanup: [{ status: 'not-required' }],
    });
});

it('checks the registered factory name before connecting', async () => {
    const { host } = await startHost("export default { app_name: 'other', connect() { throw Error('must not enter'); } };");
    await expect(host.start()).rejects.toMatchObject({ code: 'APP_IDENTITY_MISMATCH', path: 'factory.app_name' });
    await expect(host.beginClose().completion).resolves.toMatchObject({ resourcesReleased: true });
});

it('reads the connection as a data property without invoking an accessor', async () => {
    const { host, folder } = await startHost(`
        import { writeFileSync } from 'node:fs';
        export default { app_name: 'factory', get connect() {
            writeFileSync(new URL('./getter', import.meta.url), '');
            throw new Error('Getter must not run');
        } };
    `);
    await expect(host.start()).rejects.toMatchObject({ code: 'APP_INVALID_EXPORT' });
    await expect(host.beginClose().completion).resolves.toMatchObject({ resourcesReleased: true });
    await expect(readFile(join(folder, 'getter'))).rejects.toHaveProperty('code', 'ENOENT');
});

it.each([
    ['', false],
    ['context.publish(() => []);', true],
    ['context.publish(() => []); context.publish(() => { throw Error("bad frame"); });', false],
    ['context.publish(() => { throw Error("bad frame"); }); context.publish(() => []);', true],
] as const)('requires a healthy final local Frame before OPEN %s', async (publish, healthy) => {
    const { host } = await startHost(`
        import { createApp } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'factory', initialize(context) {
            context.registerLifecycle({ close() {} });
            context.defineViewTypes([]);
            ${publish}
        } });
    `);
    try {
        if (healthy) {
            await expect(host.start()).resolves.toBeUndefined();
            expect(await host.preview()).toMatchObject({ status: 'previewed', views: [] });
        } else await expect(host.start()).rejects.toThrow();
    } finally {
        await expect(host.beginClose().completion).resolves.toMatchObject({
            resourcesReleased: true, appCleanup: [{ status: 'completed' }],
        });
    }
});

it('reports an invalid initializer return and runs only the registered cleanup', async () => {
    const { host, folder } = await startHost(`
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { createApp } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'factory', initialize(context) {
            const directory = context.launchConfig.directory;
            context.registerLifecycle({ close() { writeFileSync(join(directory, 'registered'), 'closed'); } });
            context.defineViewTypes([]);
            context.publish(() => []);
            return { close() { writeFileSync(join(directory, 'retired'), 'wrong'); } };
        } });
    `);
    await expect(host.start()).rejects.toMatchObject({ code: 'APP_INVALID_INSTANCE', message: expect.stringContaining('return void') });
    await expect(host.beginClose().completion).resolves.toMatchObject({
        resourcesReleased: true, appCleanup: [{ status: 'completed' }],
    });
    await expect(readFile(join(folder, 'registered'), 'utf8')).resolves.toBe('closed');
    await expect(readFile(join(folder, 'retired'))).rejects.toHaveProperty('code', 'ENOENT');
});

it('captures the Host configuration and supplies the native and current author ports', async () => {
    const { host } = await startHost(`
        import { createApp } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'factory', initialize(context) {
            const { launchConfig, signal } = context;
            if (!Object.isFrozen(launchConfig) || !Object.isFrozen(launchConfig.nested) ||
                launchConfig.nested.value !== 'explicit' || !(signal instanceof AbortSignal) ||
                'persistence' in context || 'projectionLimits' in context || '__AOTUI_APP_CONFIG__' in globalThis)
                throw new Error('Unexpected execution Context');
            context.defineViewTypes([]);
            context.publish(() => []);
        } });
    `, { nested: { value: 'explicit' } });
    try { await expect(host.start()).resolves.toBeUndefined(); }
    finally { await expect(host.beginClose().completion).resolves.toMatchObject({ resourcesReleased: true }); }
});

it.each(['initialize', 'open'] as const)('a real Worker %s reply cannot revive the owner when close starts in its delivery', async phase => {
    const app = await fixture.app(`
        import { writeFileSync } from 'node:fs';
        import { createApp } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'factory', initialize(context) {
            context.registerLifecycle({ close() { writeFileSync(new URL('./cleanup', import.meta.url), 'closed'); } });
            context.defineViewTypes([]);
            context.publish(() => []);
        } });
    `);
    const requests: AppExecutionRequest[] = [];
    const backend: AppExecutionBackend = {
        start(launch, deliver) {
            const actual = fixture.nodeWorkerBackend.start(launch, event => {
                deliver(event);
                if (event.kind === 'reply' && requests.some(request => request.kind === phase && request.id === event.id))
                    host.beginClose();
            });
            return {
                send(request) { requests.push(request); actual.send(request); },
                terminate() { return actual.terminate(); },
            };
        },
    };
    const host = new fixture.AppWorkerHost({ ...identity, installationId: 'fixture', name: 'factory',
        appModulePath: app.modulePath, backend });
    try {
        await expect(host.start()).rejects.toMatchObject({ code: 'APP_STOPPED' });
        await expect(host.preview()).resolves.toMatchObject({ status: 'rejected', issue: { code: 'APP_STOPPED' } });
        expect(requests.filter(request => request.kind === 'open')).toHaveLength(phase === 'open' ? 1 : 0);
        await expect(host.beginClose().completion).resolves.toMatchObject({
            resourcesReleased: true, appCleanup: [{ status: phase === 'open' ? 'completed' : 'not-required' }],
        });
        const cleanup = readFile(join(app.folder, 'cleanup'), 'utf8');
        if (phase === 'open') await expect(cleanup).resolves.toBe('closed');
        else await expect(cleanup).rejects.toHaveProperty('code', 'ENOENT');
    } finally { await host.beginClose().completion; }
});
