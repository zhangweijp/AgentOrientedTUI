import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { IDesktop, IKernel, RunningApp } from '../spi/runtime/kernel.interface.js';
import { authorSdk, hostedNodeFixture, observeOne } from '../e2e-test/__tests__/hosted-node-fixture.js';

const consumer = process.env.AOTUI_PACKAGE_CONSUMER_DIR;
const sdkEntry = consumer ? pathToFileURL(join(consumer, 'node_modules/@aotui/sdk/dist/index.js')).href : authorSdk;
const execute = promisify(execFile);

type RuntimeApi = Pick<typeof import('../index.js'), 'createRuntime' | 'createDesktopId'>;
let testRuntime: RuntimeApi & { runtimeEntry: string; remove?: () => Promise<void> };
beforeAll(async () => {
    if (!consumer) {
        testRuntime = await hostedNodeFixture();
        return;
    }
    const runtimeEntry = pathToFileURL(join(consumer, 'node_modules/@aotui/runtime/dist/index.js')).href;
    const { createRuntime, createDesktopId }: RuntimeApi = await import(runtimeEntry);
    testRuntime = { createRuntime, createDesktopId, runtimeEntry };
});
afterAll(async () => { await testRuntime?.remove?.(); });

async function fixture() {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-close-owner-'));
    const modulePath = join(folder, 'app.mjs');
    await writeFile(modulePath, `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { threadId } from 'node:worker_threads';
import { createApp, createView, defineViewType } from ${JSON.stringify(sdkEntry)};

export default createApp({
    app_name: 'close_fixture',
    initialize(app) {
        const { path, mode } = app.launchConfig;
        let last = '';
        const root = defineViewType({
            name: 'Root', id: 'root', multiplicity: 'single',
            tools: { set: {
                description: 'Save a value during App cleanup.',
                inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
                execute({ input }) { last = input.value; return { success: true, data: { threadId } }; },
            } },
        });
        app.defineViewTypes([root]);
        app.registerLifecycle({ async close() {
            appendFileSync(join(path, 'cleanup'), 'started\\n');
            if (mode === 'failed') throw new Error('Fixture cannot save the App');
            if (mode === 'held') {
                while (!existsSync(join(path, 'release'))) await setTimeout(10);
            }
            writeFileSync(join(path, 'saved'), last);
        } });
        const view = createView(root);
        const first = app.publish(() => [view.frame({ body: 'Close fixture' })]);
        if (!first.ok) throw new Error(first.issue.message);
    },
});
`);
    const { createRuntime, createDesktopId } = testRuntime;
    return { folder, modulePath, createRuntime, createDesktopId };
}

async function open(desktop: IDesktop, key: string, appModule: string, path: string, mode?: string) {
    desktop.registerApp({ installationId: key, name: 'close_fixture', modulePath: appModule, config: { path, ...(mode ? { mode } : {}) } });
    return desktop.openApp(key);
}

async function setValue(desktop: IDesktop, app: RunningApp, value: string): Promise<number> {
    const turn = desktop.beginTurn();
    try {
        const observed = await observeOne(turn, app);
        if (observed.status !== 'observed') throw new Error(JSON.stringify(observed));
        const snapshot = observed.observation;
        const adopted = turn.adopt({ apps: [{ appId: snapshot.appId, instanceId: snapshot.instanceId, viewIds: ['root'],
            toolIds: snapshot.tools.map(tool => tool.id), refs: [], closeViewIds: [] }] });
        if (adopted.status !== 'adopted') throw new Error(JSON.stringify(adopted));
        const result = await turn.invoke({ kind: 'tool', appId: app.appId, invocationId: 'set-' + value,
            toolId: snapshot.tools[0]!.id, input: { value } });
        if (result.status !== 'completed' || !result.result.success || typeof result.result.data?.threadId !== 'number')
            throw new Error(JSON.stringify(result));
        return result.result.data.threadId;
    } finally { expect(turn.release()).toEqual([]); }
}

async function dispose(runtime: IKernel, folder: string): Promise<void> {
    await runtime.beginClose().completion;
    await rm(folder, { recursive: true, force: true });
}

it('joins two live Node Workers and preserves the actual value each App saved on close', async () => {
    const f = await fixture(), runtime = f.createRuntime({ worker: { maxWorkers: 2, timeoutMs: 1000 } });
    try {
        const places = [join(f.folder, 'north'), join(f.folder, 'south')];
        await Promise.all(places.map(path => mkdir(path)));
        const desktops = await Promise.all(places.map((_, index) => runtime.createDesktop({ id: f.createDesktopId('desk-' + index) })));
        const apps = await Promise.all(desktops.map((desktop, index) => open(desktop, 'files', f.modulePath, places[index]!)));
        const threads = await Promise.all(apps.map((app, index) => setValue(desktops[index]!, app, String(index))));
        expect(threads.every(thread => thread > 0)).toBe(true);
        expect(new Set(threads).size).toBe(2);
        const report = await runtime.beginClose().completion;
        expect(report).toMatchObject({ scope: 'runtime', resourcesReleased: true, ok: true, failures: [], unresolvedInvocations: [] });
        expect(report.appCleanup).toHaveLength(2);
        for (const [index, app] of apps.entries()) {
            expect(report.appCleanup).toContainEqual({ desktopId: desktops[index]!.id, appId: app.appId, instanceId: app.instanceId,
                status: 'completed' });
            expect(await readFile(join(places[index]!, 'saved'), 'utf8')).toBe(String(index));
            expect(await readFile(join(places[index]!, 'cleanup'), 'utf8')).toBe('started\n');
            expect(() => runtime.getDesktop(desktops[index]!.id)).toThrow(expect.objectContaining({ code: 'DESKTOP_NOT_FOUND' }));
        }
    } finally { await dispose(runtime, f.folder); }
}, 10_000);

it('enforces physical Worker capacity across Desktops and independently per Runtime', async () => {
    const f = await fixture();
    const shared = f.createRuntime({ worker: { maxWorkers: 1, timeoutMs: 1000 } });
    const independent = f.createRuntime({ worker: { maxWorkers: 1, timeoutMs: 1000 } });
    try {
        const places = [join(f.folder, 'first'), join(f.folder, 'queued'), join(f.folder, 'separate')];
        await Promise.all(places.map(path => mkdir(path)));
        const firstDesktop = await shared.createDesktop();
        const otherDesktop = await shared.createDesktop();
        const separateDesktop = await independent.createDesktop();
        const first = await open(firstDesktop, 'files', f.modulePath, places[0]!);
        const separate = await open(separateDesktop, 'files', f.modulePath, places[2]!);
        const [firstThread, separateThread] = await Promise.all([
            setValue(firstDesktop, first, 'first'), setValue(separateDesktop, separate, 'separate'),
        ]);
        expect(firstThread).toBeGreaterThan(0);
        expect(separateThread).toBeGreaterThan(0);
        expect(firstThread).not.toBe(separateThread);
        await expect(open(otherDesktop, 'files', f.modulePath, places[1]!)).rejects.toMatchObject({
            code: 'INSTALL_FAILED', cause: { code: 'WORKER_CAPACITY_EXCEEDED' }, closeReport: { resourcesReleased: true },
        });
        expect(otherDesktop.listApps()[0]).toMatchObject({ status: 'registered' });
        expect(existsSync(join(places[1]!, 'cleanup'))).toBe(false);
        expect((await first.beginClose().completion).resourcesReleased).toBe(true);
        const other = await otherDesktop.openApp('files');
        expect(await setValue(otherDesktop, other, 'same-runtime')).toBeGreaterThan(0);
        expect((await shared.beginClose().completion).ok).toBe(true);
        expect(await readFile(join(places[0]!, 'saved'), 'utf8')).toBe('first');
        expect(await readFile(join(places[1]!, 'saved'), 'utf8')).toBe('same-runtime');
        expect(await setValue(separateDesktop, separate, 'still-running')).toBe(separateThread);
        expect((await independent.beginClose().completion).ok).toBe(true);
        expect(await readFile(join(places[2]!, 'saved'), 'utf8')).toBe('still-running');
    } finally {
        await independent.beginClose().completion;
        await dispose(shared, f.folder);
    }
}, 10_000);

it('a short wait ends while a real App cleanup is still held and the same handle then completes', async () => {
    const f = await fixture(), runtime = f.createRuntime({ worker: { timeoutMs: 2000 } });
    try {
        const desktop = await runtime.createDesktop();
        const app = await open(desktop, 'files', f.modulePath, f.folder, 'held');
        await setValue(desktop, app, 'preserve');
        const closing = app.beginClose();
        await vi.waitFor(() => expect(existsSync(join(f.folder, 'cleanup'))).toBe(true));
        expect(await closing.wait({ timeoutMs: 1 })).toMatchObject({ status: 'deadline', report: { resourcesReleased: false,
            appCleanup: [{ status: 'pending' }], failures: [] } });
        expect(app.beginClose()).toBe(closing);
        expect(desktop.listApps()[0]).toMatchObject({ status: 'closing', instanceId: app.instanceId });
        expect(existsSync(join(f.folder, 'saved'))).toBe(false);
        await writeFile(join(f.folder, 'release'), '');
        expect(await closing.completion).toMatchObject({ ok: true, resourcesReleased: true, appCleanup: [{ status: 'completed' }] });
        expect(await readFile(join(f.folder, 'saved'), 'utf8')).toBe('preserve');
        expect(await readFile(join(f.folder, 'cleanup'), 'utf8')).toBe('started\n');
    } finally {
        await writeFile(join(f.folder, 'release'), '');
        await dispose(runtime, f.folder);
    }
}, 10_000);

it('grace terminates a held Node Worker and late release permits explicitly reopening the same registration', async () => {
    const f = await fixture(), runtime = f.createRuntime({ worker: { maxWorkers: 1, timeoutMs: 1000 } });
    try {
        const desktop = await runtime.createDesktop(), app = await open(desktop, 'files', f.modulePath, f.folder, 'held');
        await setValue(desktop, app, 'unsaved');
        const handle = app.beginClose();
        await vi.waitFor(() => expect(existsSync(join(f.folder, 'cleanup'))).toBe(true));
        expect((await handle.wait({ timeoutMs: 1 })).status).toBe('deadline');
        const beforeExit = await handle.completion;
        expect(beforeExit).toMatchObject({ ok: false, failures: expect.arrayContaining([
            expect.objectContaining({ code: 'APP_CLOSE_DEADLINE_EXCEEDED', instanceId: app.instanceId }),
        ]) });
        await vi.waitFor(() => expect(desktop.listApps()[0]).toMatchObject({ status: 'registered' }), { timeout: 2500 });
        expect(handle.inspect()).toBe(beforeExit);
        expect(existsSync(join(f.folder, 'saved'))).toBe(false);
        await writeFile(join(f.folder, 'release'), '');
        const successor = await desktop.openApp('files');
        expect(successor.instanceId).not.toBe(app.instanceId);
        expect(successor.appId).toBe(app.appId);
        expect((await successor.beginClose().completion).resourcesReleased).toBe(true);
    } finally {
        await writeFile(join(f.folder, 'release'), '');
        await dispose(runtime, f.folder);
    }
}, 10_000);

it('preserves a failed App callback after confirmed Worker release', async () => {
    const f = await fixture(), runtime = f.createRuntime({ worker: { maxWorkers: 1, timeoutMs: 1000 } });
    try {
        const desktop = await runtime.createDesktop(), original = await open(desktop, 'files', f.modulePath, f.folder, 'failed');
        const closed = await original.beginClose().completion;
        expect(closed).toMatchObject({ ok: false, resourcesReleased: true,
            appCleanup: [{ status: 'failed', issue: { code: 'APP_CLEANUP_FAILED' } }] });
        expect(desktop.listApps()[0]).toMatchObject({ status: 'registered' });
        expect((await desktop.openApp('files')).instanceId).not.toBe(original.instanceId);
        expect(original.beginClose().inspect()).toBe(closed);
    } finally { await dispose(runtime, f.folder); }
}, 10_000);

it('the emitted runtime closes its real Node Worker and the test-owned Node process exits naturally', async () => {
    const f = await fixture();
    try {
        const script = join(f.folder, 'consumer.mjs');
        await writeFile(script, `
import { createRuntime } from ${JSON.stringify(testRuntime.runtimeEntry)};
const runtime = createRuntime();
const desktop = await runtime.createDesktop();
desktop.registerApp({ installationId: 'files', name: 'close_fixture', modulePath: process.argv[2],
    config: { path: process.argv[3] } });
await desktop.openApp('files');
const report = await runtime.beginClose().completion;
console.log(JSON.stringify(report));
`);
        const { stdout } = await execute(process.execPath, [script, f.modulePath, f.folder], { timeout: 5000 });
        const report = JSON.parse(stdout.trim().split('\n').at(-1)!);
        expect(report).toMatchObject({ ok: true, resourcesReleased: true, appCleanup: [{ status: 'completed' }] });
        expect(await readFile(join(f.folder, 'cleanup'), 'utf8')).toBe('started\n');
    } finally { await rm(f.folder, { recursive: true, force: true }); }
}, 10_000);
