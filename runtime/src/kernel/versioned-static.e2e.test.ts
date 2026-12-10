import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { adopt, authorSdk, hostedNodeFixture, invoke } from '../e2e-test/__tests__/hosted-node-fixture.js';

let fixture: Awaited<ReturnType<typeof hostedNodeFixture>>;
beforeAll(async () => { fixture = await hostedNodeFixture(); });
afterAll(async () => { await fixture?.remove(); });

const appCode = `
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
export default createApp({ app_name: 'static_app', capabilities: ['versioned-static-view'], requires: ['versioned-static-view'],
    initialize(app) {
        const dir = app.launchConfig.folder;
        const publish = (label, side) => {
            const views = [page.frame(() => ({ body: label, context: {} }))];
            const result = app.publish(() => side === undefined ? views : { views, vstatic: side });
            if (!result.ok) throw Error(result.issue.message);
            writeFileSync(join(dir, 'epoch'), String(result.sourceEpoch));
        };
        const key = (version, content) => ({ key: 'note', version, content });
        const side = (snapshotRevision, ...entries) => ({ snapshotRevision, entries });
        const page = defineViewType()({ name: 'Page', id: 'page', multiplicity: 'single',
            tools: { change: { description: 'Publish a changed snapshot.', inputSchema: { type: 'object', properties: {} },
                execute() {
                    publish('intermediate', side(2, key(2, 'second')));
                    publish('coalesced');
                    return { success: true };
                } }, remove: { description: 'Clear Static.', inputSchema: { type: 'object', properties: {} },
                execute() { publish('clear', side(3)); publish('after clear'); return { success: true }; } } },
        });
        app.defineViewTypes([page]);
        writeFileSync(join(dir, 'caps'), JSON.stringify(app.capabilities));
        publish('initial', existsSync(join(dir, 'repaired')) ? side(4, key(4, 'reopened')) : side(1, key(1, 'first')));
    }
});
`;

it('exposes the same accepted source epoch and complete coalesced Static through Turn and read-only Worker preview', async () => {
    const source = await fixture.app(appCode);
    const runtime = fixture.createRuntime();
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'static', name: 'static_app', modulePath: source.modulePath,
            config: { folder: source.folder }, requires: ['versioned-static-view'] });
        const app = await desktop.openApp('static');
        const epoch = async () => Number(await readFile(join(source.folder, 'epoch'), 'utf8'));
        expect(JSON.parse(await readFile(join(source.folder, 'caps'), 'utf8'))).toEqual(['versioned-static-view']);
        const { turn, snapshot } = await adopt(desktop, app);
        expect(snapshot.sample?.sourceEpoch).toBe(await epoch());
        expect(snapshot.vstatic?.entries[0]?.content).toBe('first');
        await invoke(turn, snapshot, 'change', 'call1');
        const preview = await app.preview();
        expect(preview).toMatchObject({ status: 'previewed', sample: { sourceEpoch: await epoch() },
            views: [{ body: 'coalesced' }], vstatic: { snapshotRevision: 2, entries: [{ version: 2, content: 'second' }] } });
        if (preview.status !== 'previewed') throw Error(preview.issue.message);
        expect(preview.views[0]).not.toHaveProperty('toolIds');
        expect(app.isSampleCurrent?.(preview.sample!)).toBe(true);
        expect(app.isSampleCurrent?.(snapshot.sample!)).toBe(false);
        turn.release();
        const next = await adopt(desktop, app);
        expect(next.snapshot).toMatchObject({ sample: preview.sample, vstatic: preview.vstatic });
        await invoke(next.turn, next.snapshot, 'remove', 'call2');
        expect(await app.preview()).toMatchObject({ status: 'previewed', sample: { sourceEpoch: await epoch() },
            views: [{ body: 'after clear' }], vstatic: { snapshotRevision: 3, entries: [] } });
        expect(snapshot.vstatic?.entries[0]?.content).toBe('first');
        next.turn.release();
        expect((await app.beginClose().waitForResourcesReleased()).status).toBe('released');
        await expect(desktop.openApp('static')).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
        await writeFile(join(source.folder, 'repaired'), '');
        const reopened = await desktop.openApp('static');
        expect(reopened.instanceId).not.toBe(app.instanceId);
        expect(await reopened.preview()).toMatchObject({ status: 'previewed', vstatic: { snapshotRevision: 4 } });
    } finally { await runtime.beginClose().waitForResourcesReleased(); }
});

it('refuses a required selection before initializing a legacy Worker and still accepts a default registration', async () => {
    const source = await fixture.app(`
        import { writeFileSync } from 'node:fs';
        import { createApp } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'legacy', initialize(app) {
            writeFileSync(app.launchConfig.marker, 'yes');
            app.defineViewTypes([]); app.publish(() => []);
        } });
    `);
    const runtime = fixture.createRuntime();
    try {
        const desktop = await runtime.createDesktop();
        const marker = join(source.folder, 'entered');
        const options = { installationId: 'legacy', name: 'legacy', modulePath: source.modulePath, config: { marker } };
        desktop.registerApp({ ...options, requires: ['versioned-static-view'] });
        await expect(desktop.openApp('legacy')).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
        expect(existsSync(marker)).toBe(false);
        desktop.unregisterApp('legacy');
        desktop.registerApp(options);
        const app = await desktop.openApp('legacy');
        expect(await app.preview()).toMatchObject({ status: 'previewed', sample: { sourceEpoch: 1 }, views: [] });
        expect(existsSync(marker)).toBe(true);
    } finally { await runtime.beginClose().waitForResourcesReleased(); }
});


it('keeps cancelled preview slots owned by their actual command until late replies drain', async () => {
    const source = await fixture.app('');
    const command = fileURLToPath(new URL('../e2e-test/fixtures/neutral-raw.py', import.meta.url));
    const runtime = fixture.createRuntime({ worker: { timeoutMs: 3000 } });
    const marker = join(source.folder, 'release-sample');
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'slow', name: 'slow', command: ['python3', '-B', command, 'late-sample'], config: { folder: source.folder } });
        const app = await desktop.openApp('slow');
        const controllers = Array.from({length: 4}, () => new AbortController());
        const waiting = controllers.map(controller => app.preview({signal:controller.signal}));
        await vi.waitFor(() => expect(existsSync(join(source.folder, 'sample-held'))).toBe(true));
        for (const controller of controllers) controller.abort();
        for (const result of await Promise.all(waiting)) expect(result.status).toBe('rejected');
        expect(await app.preview()).toMatchObject({ status: 'rejected', issue: {code:'SNAPSHOT_CAPACITY'} });
        await writeFile(marker, '');
        await vi.waitFor(async () => expect(await app.preview()).toMatchObject({status:'previewed', sample:{sourceEpoch:1}}));
    } finally { await writeFile(marker, ''); await runtime.beginClose().waitForResourcesReleased(); }
});
