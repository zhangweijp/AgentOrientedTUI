import { expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AppInteractionPolicy } from '@aotui/runtime';
import { inspectObservation } from '../fixtures/batch-two-support.mjs';

const consumer = process.env.AOTUI_PACKAGE_CONSUMER_DIR;
const sdk = consumer ? '@aotui/sdk' : pathToFileURL(resolve('sdk/dist/index.js')).href;

async function fixture() {
    const folder = await mkdtemp(join(consumer ?? tmpdir(), 'aotui-public-app-'));
    if (consumer) {
        const entry = join(folder, 'entry.mjs');
        await writeFile(entry, "export * from '@aotui/runtime';\nexport { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';\n");
        return { folder, ...await import(pathToFileURL(entry).href) as
            typeof import('@aotui/runtime') & Pick<typeof import('@aotui/agent-driver-adapter'), 'SemanticAOTUIDrivenSource'> };
    }
    return { folder, ...await import('@aotui/runtime'), ...await import('@aotui/agent-driver-adapter') };
}

async function appManifest(folder: string, name: string, source: string) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'app.mjs'), source);
    await writeFile(join(folder, 'aoapp.json'), JSON.stringify({ app_name: name, version: '0.1.0',
        toolAuthoringProtocol: 'view-type-tools-v11', appLifecycleSupport: 'app-lifecycle-v4', entry: { main: './app.mjs' } }));
}

const author = (name: string) => `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isMainThread, threadId } from 'node:worker_threads';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp, createView, defineViewType, refParam } from ${JSON.stringify(sdk)};
export default createApp({ app_name: ${JSON.stringify(name)}, async initialize(app) {
    if (isMainThread || 'document' in globalThis) throw Error('Expected plain Node Worker');
    const launch = app.launchConfig;
    const path = file => join(launch.folder, file);
    if (launch.hold) {
        writeFileSync(path('initializing'), '');
        while (!existsSync(path('initialize-release'))) await delay(5);
    }
    let mode = 'open';
    const Text = { type: 'string' };
    const File = { type: 'object', properties: { name: Text }, required: ['name'] };
    const Index = defineViewType({ name: 'Index', id: 'index', multiplicity: 'single', tools: {
        mode: { description: 'Choose file visibility', inputSchema: { type: 'object', properties: { mode: {
                enum: ['open', 'disable', 'close', 'fault', 'repair'],
            } }, required: ['mode'] }, execute({ input }) {
                if (input.mode === 'repair') mode = 'open';
                else if (input.mode === 'open' && mode === 'close') { mode = 'open'; b.handle = createView(Detail, { idPrefix: 'B' }); }
                else mode = input.mode;
                const published = publish();
                return { success: true, data: { state: mode, ...(published.ok ? {} : { issue: published.issue.code }) } };
            } },
    } });
    const Guide = defineViewType({ name: 'Guide', staticText: '# File guide' });
    const Detail = defineViewType()({ name: 'Detail', multiplicity: 'multiple', tools: {
        edit: { description: 'Write text to the selected file', inputSchema: { type: 'object', properties: {
                selected: refParam('File', File), text: Text,
            }, required: ['selected', 'text'] }, enabled: context => context.write,
            execute({ input, context }) {
                if (input.selected.name !== context.name) return { success: false,
                    error: { code: 'WRONG_FILE', message: 'Choose this page’s File Ref' } };
                writeFileSync(path(context.name), input.text);
                const published = publish();
                return { success: published.ok, data: { name: context.name, threadId } };
            } },
    } });
    app.defineViewTypes([Guide, Index, Detail]);
    const guide = createView(Guide), index = createView(Index);
    const a = { name: 'A.txt', handle: createView(Detail, { idPrefix: 'A' }) };
    const b = { name: 'B.txt', handle: createView(Detail, { idPrefix: 'B' }) };
    function publish() {
        return app.publish(() => {
            if (mode === 'fault') throw Error('View projection failed');
            const entries = mode === 'close' ? [a] : [a, b];
            return [guide.frame(), index.frame({ body: 'File controls' }), ...entries.map(({ handle, name }) => handle.frame(({ ref }) => {
                const selection = ref('selection', { name }, { refType: 'File', schema: File, scope: 'public' });
                return { name, body: readFileSync(path(name), 'utf8') + '\\n' + selection.link('Selected file'),
                    context: { name, write: mode !== 'disable' || name === 'A.txt' } };
            }))];
        });
    }
    const published = publish();
    if (!published.ok) throw Error(published.issue.message);
} });
`;

const openTargets = (content: unknown) => String(content).startsWith('<view ');
const grants: AppInteractionPolicy['project'] = ({ source }) => ({
    toolIds: Object.keys(source.tools), refs: Object.values(source.refs).map(({ ownerViewId: viewId, id: refId }) => ({ viewId, refId })),
    closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
});

it('uses a packed SDK factory and stable native alias when the original receiver selection changes', async () => {
    const setup = await fixture();
    const runtime = setup.createRuntime();
    const desktop = await runtime.createDesktop();
    const source = new setup.SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
    try {
        await appManifest(setup.folder, 'alias_selection', author('alias_selection'));
        await writeFile(join(setup.folder, 'A.txt'), 'Original A');
        await writeFile(join(setup.folder, 'B.txt'), 'Original B');
        const { metadata, modulePath } = await setup.readAppManifest(setup.folder);
        desktop.registerApp({ installationId: 'files', name: metadata.app_name, modulePath, config: { folder: setup.folder } });
        const running = await desktop.openApp('files', { policy: { project: grants, authorize: () => true, canReadReceipt: () => true } });
        const metadataView = await running.preview();
        if (metadataView.status !== 'previewed') throw new Error(metadataView.issue.message);
        const a = metadataView.views.find(view => view.name === 'A.txt')!;
        const b = metadataView.views.find(view => view.name === 'B.txt')!;
        const edit = running.appId + '-Detail-edit';
        const route = (viewId: string, text: string) => ({ view_id: viewId, selected: '$ref.' + running.appId + '.' + viewId + '.selection', text });
        const prepare = async () => {
            const context = await source.getContext();
            await context.adopt?.();
            return context;
        };
        const original = await prepare();
        const schema = original.tools[edit]!.inputSchema;
        expect(schema).toMatchObject({ jsonSchema: { required: ['view_id', 'selected', 'text'],
            properties: { view_id: { type: 'string' }, selected: { type: 'string' } } } });
        const rendered = original.messages.filter(item => openTargets(item.content)).map(item => String(item.content));
        expect(rendered.some(item => item.includes('# File guide'))).toBe(true);
        expect(rendered.join('\n')).not.toContain(a.viewInstanceId);
        expect(rendered.join('\n')).not.toContain('region=');
        expect(await original.executeTool?.(edit, route(b.id, 'Changed B'), 'write-b'))
            .toMatchObject({ outcomeStatus: 'succeeded', result: { name: 'B.txt', threadId: expect.any(Number) } });
        expect(await readFile(join(setup.folder, 'A.txt'), 'utf8')).toBe('Original A');
        expect(await readFile(join(setup.folder, 'B.txt'), 'utf8')).toBe('Changed B');
        expect(await original.executeTool?.('system-collapse_view', { app_id: running.appId, view_id: a.id, note: 'Retain this note' }, 'fold-a'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        expect(await original.executeTool?.(edit, route(a.id, 'Original turn still owns A'), 'old-a'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        await original.release?.();

        const folded = await prepare();
        expect(folded.tools[edit]!.inputSchema).toEqual(schema);
        expect(folded.messages.some(message => String(message.content).includes('Retain this note'))).toBe(true);
        expect(await folded.executeTool?.(edit, route(a.id, 'Not granted'), 'new-a')).toMatchObject({ outcomeStatus: 'rejected' });
        expect(await folded.executeTool?.('system-expand_view', { app_id: running.appId, view_id: a.id }, 'expand-a'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        expect(await folded.executeTool?.(edit, route(a.id, 'Still not granted'), 'not-yet-a')).toMatchObject({ outcomeStatus: 'rejected' });
        expect(await folded.executeTool?.(running.appId + '-Index-mode', { mode: 'disable' }, 'disable-b'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        await folded.release?.();

        const disabled = await prepare();
        expect(disabled.tools[edit]!.inputSchema).toEqual(schema);
        expect(disabled.messages.some(message => String(message.content).includes('Changed B'))).toBe(true);
        expect(await disabled.executeTool?.(edit, route(b.id, 'Forbidden B'), 'disabled-b')).toMatchObject({ outcomeStatus: 'rejected' });
        expect(await disabled.executeTool?.(edit, route(a.id, 'A works'), 'current-a')).toMatchObject({ outcomeStatus: 'succeeded' });
        expect(await readFile(join(setup.folder, 'B.txt'), 'utf8')).toBe('Changed B');
        await disabled.release?.();
    } finally {
        await source.dispose();
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        await rm(setup.folder, { recursive: true, force: true });
    }
});

it('keeps an actual starting owner in the catalog and preserves the healthy peer during a projection fault', async () => {
    const setup = await fixture();
    const runtime = setup.createRuntime({ worker: { timeoutMs: 5_000 } });
    const desktop = await runtime.createDesktop();
    const source = new setup.SemanticAOTUIDrivenSource(desktop);
    const good = join(setup.folder, 'good'), slow = join(setup.folder, 'slow');
    const ready = join(slow, 'initialize-release');
    try {
        for (const [location, name] of [[good, 'healthy'], [slow, 'startup']] as const) {
            await appManifest(location, name, author(name));
            await writeFile(join(location, 'A.txt'), name + ' A');
            await writeFile(join(location, 'B.txt'), name + ' B');
            const { modulePath } = await setup.readAppManifest(location);
            desktop.registerApp({ installationId: name, name, modulePath, config: { folder: location, hold: name === 'startup' } });
        }
        expect(existsSync(join(slow, 'initializing'))).toBe(false);
        await desktop.openApp('healthy');
        const opening = desktop.openApp('startup');
        await vi.waitFor(() => expect(existsSync(join(slow, 'initializing'))).toBe(true));
        expect(desktop.listApps()).toMatchObject([{ status: 'running' }, { status: 'starting', appId: 'startup' }]);
        const during = await source.getContext();
        expect(during.tools['startup-Detail-edit']).toBeUndefined();
        expect(during.tools['healthy-Detail-edit']).toBeDefined();
        expect(during.messages.some(message => String(message.content).includes('Status: starting'))).toBe(true);
        await during.release?.();
        await writeFile(ready, '');
        const app = await opening;
        const initial = await source.getContext();
        await initial.adopt?.();
        expect(initial.tools['startup-Detail-edit']).toBeDefined();
        const run = (mode: string) => initial.executeTool?.(app.appId + '-Index-mode', { mode }, mode);
        expect(await run('fault')).toMatchObject({ outcomeStatus: 'succeeded', result: { issue: 'SNAPSHOT_INVALID' } });
        expect(await inspectObservation(desktop, app)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
        const degraded = await source.getContext();
        expect(degraded.tools['startup-Detail-edit']).toBeUndefined();
        expect(degraded.tools['healthy-Detail-edit']).toBeDefined();
        expect(degraded.messages.some(message => String(message.content).includes('SNAPSHOT_INVALID'))).toBe(true);
        await degraded.release?.();
        expect(await run('repair')).toMatchObject({ outcomeStatus: 'succeeded' });
        await initial.release?.();
        const repaired = await source.getContext();
        expect(repaired.tools['startup-Detail-edit']).toBeDefined();
        expect(repaired.messages.some(message => String(message.content).includes('SNAPSHOT_INVALID'))).toBe(false);
        await repaired.release?.();
    } finally {
        await writeFile(ready, '').catch(() => {});
        await source.dispose();
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(setup.folder, { recursive: true, force: true });
    }
}, 15_000);

it.each(['shared', 'independent'] as const)('checks ViewType ownership through a %s installed SDK dependency', async mode => {
    const setup = await fixture();
    const runtime = setup.createRuntime();
    try {
        const indexed = join(setup.folder, 'node_modules', '@aotui');
        const source = consumer ? await realpath(join(consumer, 'node_modules', '@aotui', 'sdk')) : resolve('sdk');
        const library = join(setup.folder, 'node_modules', 'shared-view-fixture');
        const sdkName = mode === 'independent' ? '@aotui/sdk-copy' : '@aotui/sdk';
        await mkdir(library, { recursive: true });
        if (mode === 'independent') {
            const duplicate = join(indexed, 'sdk-copy');
            await mkdir(duplicate, { recursive: true });
            await cp(join(source, 'package.json'), join(duplicate, 'package.json'));
            await cp(join(source, 'dist'), join(duplicate, 'dist'), { recursive: true });
            if (!consumer) await symlink(resolve('core'), join(indexed, 'core'));
        } else if (!consumer) {
            await mkdir(indexed, { recursive: true });
            await symlink(source, join(indexed, 'sdk'));
        }
        await writeFile(join(library, 'package.json'), JSON.stringify({
            name: 'shared-view-fixture', type: 'module', exports: './index.mjs',
            peerDependencies: { '@aotui/sdk': '*' },
        }));
        await writeFile(join(library, 'index.mjs'), `
import { defineViewType } from ${JSON.stringify(sdkName)};
export const Guideline = defineViewType({ name: 'Guide', staticText: '# Shared declaration' });
export function selectionLink(ref) {
    return ref('item', 'Shared value', { schema: { type: 'string' }, scope: 'public' }).link('Shared item');
}
`);
        const sideEffect = join(setup.folder, 'registered');
        await appManifest(setup.folder, 'cross_sdk', `
import { writeFileSync } from 'node:fs';
import { createApp, createView, defineViewType } from ${JSON.stringify(sdk)};
import { Guideline, selectionLink } from 'shared-view-fixture';
export default createApp({ app_name: 'cross_sdk', initialize(app) {
    const Selection = defineViewType({ name: 'Selection', multiplicity: 'single' });
    app.defineViewTypes([Guideline, Selection]);
    writeFileSync(${JSON.stringify(sideEffect)}, 'registered');
    const guide = createView(Guideline), page = createView(Selection);
    const first = app.publish(() => [guide.frame(), page.frame(({ ref }) => ({ body: selectionLink(ref) }))]);
    if (!first.ok) throw Error(first.issue.message);
} });
`);
        const desktop = await runtime.createDesktop();
        const { modulePath } = await setup.readAppManifest(setup.folder);
        desktop.registerApp({ installationId: 'copy', name: 'cross_sdk', modulePath });
        if (mode === 'independent') {
            await expect(desktop.openApp('copy')).rejects.toMatchObject({
                cause: { code: 'VIEW_TYPE_INVALID', message: expect.stringContaining('same SDK instance') },
                closeReport: { resourcesReleased: true },
            });
            await expect(readFile(sideEffect)).rejects.toHaveProperty('code', 'ENOENT');
        } else {
            const app = await desktop.openApp('copy');
            expect(await readFile(sideEffect, 'utf8')).toBe('registered');
            expect(await app.preview()).toMatchObject({ status: 'previewed', views: [
                { id: 'Guide', static: true, body: '# Shared declaration' },
                { id: 'Selection', body: '[Shared item](item)' },
            ] });
            expect(await inspectObservation(desktop, app)).toMatchObject({ status: 'observed', observation: {
                refs: [{ viewId: 'Selection', refId: 'item', scope: 'public' }],
            } });
        }
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        await rm(setup.folder, { recursive: true, force: true });
    }
});
