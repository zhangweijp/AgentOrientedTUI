import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { IDesktop, Invocation, RunningApp } from '../index.js';
import { authorSdk, hostedNodeFixture, observeOne } from '../e2e-test/__tests__/hosted-node-fixture.js';

const consumer = process.env.AOTUI_PACKAGE_CONSUMER_DIR;
const sdkEntry = consumer ? pathToFileURL(join(consumer, 'node_modules/@aotui/sdk/dist/index.js')).href : authorSdk;
let testRuntime: Pick<typeof import('../index.js'), 'createRuntime'> & { remove?: () => Promise<void> };
beforeAll(async () => {
    testRuntime = consumer ? await import(pathToFileURL(join(consumer, 'node_modules/@aotui/runtime/dist/index.js')).href)
        : await hostedNodeFixture();
});
afterAll(async () => { await testRuntime?.remove?.(); });

async function fixture() {
    const runtime = testRuntime.createRuntime({ worker: { timeoutMs: 2000 } });
    const folder = await mkdtemp(join(tmpdir(), 'aotui-invocation-'));
    const modulePath = join(folder, 'app.mjs'), entered = join(folder, 'entered'), release = join(folder, 'release');
    async function dispose() {
        await writeFile(release, '');
        await runtime.beginClose().completion;
        await rm(folder, { recursive: true, force: true });
    }
    try {
        await writeFile(modulePath, `
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { createApp, defineViewType } from ${JSON.stringify(sdkEntry)};

export default createApp({
    app_name: 'invocation_fixture',
    initialize(app) {
        let label = 'A';
        const order = [];
        const detail = defineViewType()({
            name: 'Detail', id: 'detail', multiplicity: 'single',
            tools: {
                change: {
                    description: 'Change the current page or replace its opening.',
                    inputSchema: { type: 'object', properties: { replace: { type: 'boolean' } }, required: ['replace'] },
                    execute({ input }) {
                        label = 'B';
                        if (input.replace) opening++;
                        publish();
                        return { success: true };
                    },
                },
                work: {
                    description: 'Carry out one operation, optionally held by the test.',
                    inputSchema: { type: 'object', properties: { action: { enum: ['A', 'C'] } }, required: ['action'] },
                    async execute({ input }) {
                        order.push(input.action);
                        if (input.action === 'A') {
                            writeFileSync(${JSON.stringify(entered)}, '');
                            while (!existsSync(${JSON.stringify(release)})) await setTimeout(5);
                        }
                        return { success: true, data: { order: [...order] } };
                    },
                },
            },
            onClose: { execute({ context }) {
                order.push('B');
                page = false;
                publish();
                return { success: true, data: { label: context.label, order: [...order] } };
            } },
        });
        app.defineViewTypes([detail]);
        let page = true, opening = 1;
        function publish() {
            const result = app.publish(() => page ? [detail.frame({ key: String(opening), body: label, context: { label } })] : []);
            if (!result.ok) throw new Error(result.issue.message);
        }
        publish();
    },
});
`);
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'detail', name: 'invocation_fixture', modulePath });
        const app = await desktop.openApp('detail');
        return { app, desktop, entered, release, dispose };
    } catch (error) {
        await dispose();
        throw error;
    }
}

async function adopt(desktop: IDesktop, app: RunningApp, closeOnly = false) {
    const turn = desktop.beginTurn();
    try {
        const observed = await observeOne(turn, app);
        if (observed.status !== 'observed') throw new Error(JSON.stringify(observed));
        const snapshot = observed.observation;
        const selection = turn.adopt({ apps: [{ appId: snapshot.appId, instanceId: snapshot.instanceId,
            views: closeOnly ? [] : snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), refs: [],
            closeViewIds: snapshot.views.filter(view => view.canClose).map(view => view.id) }] });
        if (selection.status !== 'adopted') throw new Error(JSON.stringify(selection));
        const change = (replace: boolean): Invocation => ({
            kind: 'tool', appId: app.appId, invocationId: 'change', viewId: 'detail', args: { replace },
            toolId: snapshot.tools.find(tool => tool.name === 'change')!.id,
        });
        const work = (action: 'A' | 'C'): Invocation => ({
            kind: 'tool', appId: app.appId, invocationId: action, viewId: 'detail', args: { action },
            toolId: snapshot.tools.find(tool => tool.name === 'work')!.id,
        });
        const close = (invocationId: string): Invocation => ({
            kind: 'closeView', appId: app.appId, viewId: 'detail', invocationId,
        });
        return { snapshot, turn, change, work, close };
    } finally { if (!turn.isCurrent) expect(turn.release()).toEqual([]); }
}

const success = { status: 'completed', admitted: true, result: { success: true } };
const revoked = { status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } };
const busy = { status: 'rejected', admitted: false, issue: { code: 'INVOCATION_BUSY' } };

it('uses the frozen close Context across a normal page update and replays the original receipt after removal', async () => {
    const f = await fixture();
    try {
        const original = await adopt(f.desktop, f.app);
        const id = original.snapshot.views[0]!.viewInstanceId;
        expect(await original.turn.invoke(original.change(false))).toMatchObject(success);
        expect(await f.app.preview()).toMatchObject({ status: 'previewed', views: [{ id: 'detail', viewInstanceId: id, body: 'B' }] });
        const close = original.close('close-once');
        const first = await original.turn.invoke(close);
        expect(first).toMatchObject({ ...success, appId: f.app.appId, instanceId: f.app.instanceId, turnId: original.turn.id, invocationId: 'close-once',
            result: { success: true, data: { label: 'A', order: ['B'] } } });
        expect(await f.app.preview()).toMatchObject({ status: 'previewed', views: [] });
        expect(await original.turn.invoke(close)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await original.turn.invoke(original.close('new-close'))).toMatchObject(revoked);
        expect(original.turn.release()).toEqual([]);
        const retired = await adopt(f.desktop, f.app);
        expect(original.turn.isCurrent).toBe(false);
        expect(retired.snapshot.views).toEqual([]);
        expect(await f.app.readReceipt({ turnId: original.turn.id, invocationId: 'close-once' })).toEqual(first);
        expect(await f.desktop.readReceipt({ appId: f.app.appId, instanceId: f.app.instanceId, turnId: original.turn.id, invocationId: 'close-once' })).toEqual(first);
    } finally { await f.dispose(); }
}, 10_000);

it('rejects the original close after a replacement with the same single public ID', async () => {
    const f = await fixture();
    try {
        const original = await adopt(f.desktop, f.app);
        expect(await original.turn.invoke(original.change(true))).toMatchObject(success);
        const preview = await f.app.preview();
        if (preview.status !== 'previewed') throw new Error(JSON.stringify(preview));
        expect(preview.views).toMatchObject([{ id: 'detail', body: 'B' }]);
        expect(preview.views[0]!.viewInstanceId).not.toBe(original.snapshot.views[0]!.viewInstanceId);
        expect(await original.turn.invoke(original.close('old-opening'))).toMatchObject(revoked);
        expect(await f.app.preview()).toEqual(preview);
        expect(original.turn.release()).toEqual([]);
        const replacement = await adopt(f.desktop, f.app, true);
        expect(await original.turn.invoke(original.close('retired-turn'))).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'TURN_NOT_ACTIVE' },
        });
        expect(await replacement.turn.invoke(replacement.change(false))).toMatchObject({ status: 'rejected', admitted: false });
        expect(await replacement.turn.invoke(replacement.close('new-opening'))).toMatchObject({
            ...success, result: { success: true, data: { label: 'B', order: ['B'] } },
        });
    } finally { await f.dispose(); }
}, 10_000);

it('preserves one real invocation across wait cancellation, a new Turn and a late receipt', async () => {
    const f = await fixture();
    try {
        const original = await adopt(f.desktop, f.app);
        const abort = new AbortController(), work = original.work('A');
        const wait = original.turn.invoke(work, { signal: abort.signal });
        await vi.waitFor(() => expect(existsSync(f.entered)).toBe(true), { timeout: 3000 });
        const close = original.close('close-while-busy'), other = original.work('C');
        const duplicate = original.turn.invoke(work, { timeoutMs: 20 });
        abort.abort();
        expect(await wait).toMatchObject({ status: 'pending', admitted: true, invocationId: 'A' });
        expect(await f.app.readReceipt({ turnId: original.turn.id, invocationId: 'A' })).toMatchObject({ status: 'pending', admitted: true });
        expect(await original.turn.invoke(close)).toMatchObject(busy);
        expect(await original.turn.invoke(other)).toMatchObject(busy);
        expect(await duplicate).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(original.turn.release()).toEqual([]);
        const next = await adopt(f.desktop, f.app);
        expect(original.turn.isCurrent).toBe(false);
        expect(await original.turn.invoke(work)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TURN_NOT_ACTIVE' } });
        expect(await next.turn.invoke(next.work('A'))).toMatchObject(busy);
        expect(await next.turn.invoke(other)).toMatchObject(busy);
        await writeFile(f.release, '');
        const locator = { appId: f.app.appId, instanceId: f.app.instanceId, turnId: original.turn.id, invocationId: 'A' };
        await vi.waitFor(async () =>
            expect(await f.desktop.readReceipt(locator)).toMatchObject({ ...success, result: { success: true, data: { order: ['A'] } } }));
        const receipt = await f.desktop.readReceipt(locator);
        expect(await f.desktop.readReceipt(locator)).toEqual(receipt);
        const second = await next.turn.invoke(next.work('A'));
        expect(second).toMatchObject({ ...success, turnId: next.turn.id, invocationId: 'A', result: { data: { order: ['A', 'A'] } } });
        expect(await f.app.readReceipt({ turnId: next.turn.id, invocationId: 'A' })).toEqual(second);
        expect(await next.turn.invoke(other)).toMatchObject({ ...success,
            result: { success: true, data: { order: ['A', 'A', 'C'] } } });
        expect(await next.turn.invoke(close)).toMatchObject({ ...success,
            result: { success: true, data: { order: ['A', 'A', 'C', 'B'] } } });
        expect(await f.app.readReceipt({ turnId: original.turn.id, invocationId: 'A' })).toEqual(receipt);
    } finally { await f.dispose(); }
}, 10_000);
