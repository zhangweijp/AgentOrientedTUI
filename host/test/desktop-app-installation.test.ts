import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { readAppManifest, type IDesktop, type RunningApp } from '@aotui/runtime';
import { adoptPresentation, projectDesktop } from '@aotui/runtime/adapters';
import { AppCatalog } from '../src/app-distribution/app-catalog.js';
import { DesktopManager } from '../src/core/desktop-manager.js';

const sdk = new URL('../../sdk/dist/index.js', import.meta.url).href;

async function fixture(root: string, name: string) {
    const directory = join(root, process.platform === 'win32' ? name + ' 中文 #% space' : name + ' 中文 #?% space');
    const modulePath = join(directory, 'entry #%.mjs');
    await fs.mkdir(directory);
    await fs.writeFile(join(directory, 'aoapp.json'), JSON.stringify({
        app_name: name, version: '1.0.0', entry: { main: './entry #%.mjs' },
    }));
    await fs.writeFile(modulePath, `
import { createApp, defineViewType } from ${JSON.stringify(sdk)};
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
export default createApp({ app_name: '${name}', initialize(app) {
    const Page = defineViewType({ name: 'File', id: 'file', multiplicity: 'single', tools: {
        edit: { description: 'Save a line.', inputSchema: { type: 'object', properties: { text: { type: 'string' } },
                required: ['text'], additionalProperties: false },
            execute({ input }) {
                appendFileSync(join(app.launchConfig.projectPath, '${name}.txt'), input.text + '\\n');
                return { success: true, data: { origin: import.meta.url } };
            },
        },
    } });
    app.defineViewTypes([Page]);
    const published = app.publish(() => [Page.frame({ name: '文件 ${name}', body: import.meta.url })]);
    if (!published.ok) throw Error(published.issue.message);
} });
`);
    return { directory, modulePath };
}

async function standard(desktop: IDesktop, apps: RunningApp[]) {
    const turn = desktop.beginTurn();
    const result = await turn.observe(apps);
    expect(result.status).toBe('observed');
    const chosen = projectDesktop({ turn, apps: apps.map(({ appId, instanceId }) => ({ appId, instanceId })),
        catalog: desktop.listApps().map(app => ({ app })), capabilities: [] });
    const binding = adoptPresentation(desktop, turn, chosen);
    if (binding.status !== 'adopted') throw new Error(JSON.stringify(binding.issue));
    return { binding, turn, chosen };
}

it('edits real files across same-Desktop install, release, a partial uninstall and same-name reinstall', async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'aotui-desktop-installation-')));
    const configPath = join(root, 'config.json');
    const catalog = new AppCatalog({ configPath });
    const manager = new DesktopManager({ appCatalog: catalog });
    try {
        const a = await fixture(root, 'first'), b = await fixture(root, 'second');
        await manager.installApp(a.directory);
        const config = { projectPath: root, AOTUI_DATA_DIR: join(root, 'data') };
        const desktop = await manager.createDesktop(undefined, config);
        const original = desktop.listApps()[0]!;
        const access = desktop.getRunningApp(original.appId!, original.instanceId!);
        if (access.status !== 'ready') throw new Error(JSON.stringify(access.issue));
        const keep = access.app;
        const before = await standard(desktop, [keep]);

        const installed = await manager.installAppOnDesktop(desktop.id, b.directory, { autoStart: false });
        if (installed.registration.status !== 'registered') throw new Error(JSON.stringify(installed.registration));
        const { registrationId } = installed.registration;
        expect(await before.binding.invokeNative('system-open_app', { installation_id: 'second' }, 'unseen'))
            .toMatchObject({ kind: 'rejected', issue: { code: 'INVALID_APP_TARGET' } });
        expect(await before.binding.invokeNative('first-File-edit', { args: { text: 'before' } }, 'before'))
            .toMatchObject({ kind: 'invocation', result: { status: 'completed' } });
        expect(before.turn.release()).toEqual([]);
        const opening = await standard(desktop, [keep]);
        const started = await opening.binding.invokeNative('system-open_app', { installation_id: 'second' }, 'open');
        if (started.kind !== 'openApp') throw new Error(JSON.stringify(started));
        expect(opening.turn.release()).toEqual([]);
        const live = await standard(desktop, [keep, started.result]);
        expect(live.chosen.views.map(view => view.content)).toEqual(expect.arrayContaining([
            expect.stringContaining('view_name="文件 second"'),
        ]));
        const receipt = await live.binding.invokeNative('second-File-edit', { args: { text: 'written once' } }, 'edit');
        expect(receipt).toMatchObject({ kind: 'invocation', result: { status: 'completed', result: { data: {
            origin: pathToFileURL((await readAppManifest(b.directory)).modulePath).href,
        } } } });
        if (receipt.kind !== 'invocation' || receipt.result.status !== 'completed') throw new Error(JSON.stringify(receipt));
        expect(await live.binding.invokeNative('second-File-edit', { args: { text: 'written once' } }, 'edit'))
            .toMatchObject({ kind: 'invocation', result: { status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } } });
        expect(await manager.uninstallAppFromDesktop(desktop.id, 'second', registrationId))
            .toMatchObject({ status: 'failed', unregistered: false, issue: { code: 'LIFECYCLE_CONFLICT' } });
        const closed = await live.binding.invokeNative('system-close_app', { app_id: started.result.appId }, 'close');
        expect(closed).toMatchObject({ kind: 'closeApp', result: { report: { resourcesReleased: true } } });
        expect(live.turn.release()).toEqual([]);
        const idle = await standard(desktop, [keep]);
        const deny = vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(Error('test write denied'), { code: 'EACCES' }));
        try {
            expect(await manager.uninstallAppFromDesktop(desktop.id, 'second', registrationId))
                .toMatchObject({ status: 'failed', unregistered: true, issue: { code: 'CONFIG_WRITE_FAILED' } });
        } finally { deny.mockRestore(); }
        expect(await catalog.getEntry('second')).toBeDefined();
        expect(desktop.listApps()).toHaveLength(1);
        expect(await manager.uninstallAppFromDesktop(desktop.id, 'second', registrationId))
            .toMatchObject({ status: 'uninstalled', catalog: 'removed', files: 'local-source-retained' });
        expect(await fs.readFile(join(root, 'second.txt'), 'utf8')).toBe('written once\n');
        expect(await fs.stat(b.modulePath)).toBeDefined();

        const second = await manager.installAppOnDesktop(desktop.id, b.directory, { autoStart: false });
        expect(second.registration).toMatchObject({ status: 'registered', registrationId: expect.any(String) });
        expect(second.registration).not.toMatchObject({ registrationId });
        expect(await manager.uninstallAppFromDesktop(desktop.id, 'second', registrationId))
            .toMatchObject({ status: 'failed', unregistered: false });
        expect(await idle.binding.invokeNative('system-open_app', { installation_id: 'second' }, 'stale'))
            .toMatchObject({ kind: 'rejected', issue: { code: 'APP_STATE_CHANGED' } });
        expect(await idle.binding.invokeNative('first-File-edit', { args: { text: 'after' } }, 'keep'))
            .toMatchObject({ kind: 'invocation', result: { status: 'completed' } });
        expect(await fs.readFile(join(root, 'first.txt'), 'utf8')).toBe('before\nafter\n');
        expect(manager.getDesktop(desktop.id)).toBe(desktop);

        expect(idle.turn.release()).toEqual([]);
        const next = await standard(desktop, [keep]);
        expect(await next.binding.invokeNative('system-open_app', { installation_id: 'second' }, 'new'))
            .toMatchObject({ kind: 'openApp' });
        expect(next.turn.release()).toEqual([]);
        const modulePath = pathToFileURL((await readAppManifest(b.directory)).modulePath).href + '?edition=encoded#view';
        desktop.registerApp({ installationId: 'url', name: 'second', modulePath, config });
        const encoded = await desktop.openApp('url');
        expect(await encoded.preview()).toMatchObject({ status: 'previewed', views: [{ body: modulePath }] });
    } finally {
        expect((await manager.getKernel().beginClose().completion).resourcesReleased).toBe(true);
        await fs.rm(root, { recursive: true, force: true });
    }
}, 20_000);

it('rechecks the catalog before a creating Desktop registers a manifest read before removal', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'aotui-desktop-install-race-'));
    const catalog = new AppCatalog({ configPath: join(root, 'config.json') });
    const manager = new DesktopManager({ appCatalog: catalog });
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    try {
        const app = await fixture(root, 'race');
        const resident = await manager.createDesktop(undefined, { projectPath: root });
        const installed = await manager.installAppOnDesktop(resident.id, app.directory, { autoStart: false });
        if (installed.registration.status !== 'registered') throw new Error(JSON.stringify(installed.registration));
        const read = catalog.getConfig.bind(catalog);
        const held = vi.spyOn(catalog, 'getConfig').mockImplementationOnce(async () => {
            const data = await read();
            entered.resolve();
            await resume.promise;
            return data;
        });
        const creating = manager.createDesktop(undefined, { projectPath: root });
        try {
            await Promise.race([entered.promise, creating.then(() => { throw Error('Catalog read did not pause.'); })]);
            expect(await manager.uninstallAppFromDesktop(resident.id, 'race', installed.registration.registrationId))
                .toMatchObject({ status: 'uninstalled' });
        } finally {
            resume.resolve();
            held.mockRestore();
        }
        const neighbor = await creating;
        expect(neighbor.listApps()).toEqual([]);
        expect(await fs.stat(app.modulePath)).toBeDefined();
    } finally {
        resume.resolve();
        await manager.getKernel().beginClose().completion;
        await fs.rm(root, { recursive: true, force: true });
    }
}, 15_000);

it('keeps a same-path replacement made after an uninstall lost its config write', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'aotui-desktop-install-retry-'));
    const configPath = join(root, 'config.json');
    const catalog = new AppCatalog({ configPath });
    const manager = new DesktopManager({ appCatalog: catalog });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(123_456);
    try {
        const app = await fixture(root, 'replace');
        const desktop = await manager.createDesktop();
        const first = await manager.installAppOnDesktop(desktop.id, app.directory, { autoStart: false });
        if (first.registration.status !== 'registered') throw new Error(JSON.stringify(first.registration));
        const original = await catalog.getEntry('replace');
        const { registrationId } = first.registration;
        const deny = vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(Error('test write denied'), { code: 'EACCES' }));
        try {
            expect(await manager.uninstallAppFromDesktop(desktop.id, 'replace', registrationId))
                .toMatchObject({ status: 'failed', unregistered: true, issue: { code: 'CONFIG_WRITE_FAILED' } });
        } finally { deny.mockRestore(); }

        await new AppCatalog({ configPath }).install(app.directory, { force: true });
        const replacement = await catalog.getEntry('replace');
        expect(replacement).toMatchObject({ source: original.source, installedAt: original.installedAt });
        expect(replacement.catalogRevision).not.toBe(original.catalogRevision);
        expect(await manager.uninstallAppFromDesktop(desktop.id, 'replace', registrationId))
            .toMatchObject({ status: 'failed', unregistered: true, issue: { code: 'CONFIG_CONFLICT' } });
        expect(await catalog.getEntry('replace')).toEqual(replacement);
        expect(await catalog.installAll(desktop, { name: 'replace' }))
            .toMatchObject([{ status: 'registered', registrationId: expect.any(String) }]);
        expect(desktop.listApps()[0]?.registrationId).not.toBe(registrationId);
    } finally {
        vi.useRealTimers();
        await manager.getKernel().beginClose().completion;
        await fs.rm(root, { recursive: true, force: true });
    }
});
