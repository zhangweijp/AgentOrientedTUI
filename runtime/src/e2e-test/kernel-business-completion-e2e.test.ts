import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { adopt, authorSdk, hostedNodeFixture, invoke } from './__tests__/hosted-node-fixture.js';

let fixture: Awaited<ReturnType<typeof hostedNodeFixture>>;
beforeAll(async () => { fixture = await hostedNodeFixture(); });
afterAll(async () => { await fixture?.remove(); });

async function start() {
    const { folder, modulePath } = await fixture.app(`
        import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { setTimeout } from 'node:timers/promises';
        import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'completion', initialize(author) {
            const path = name => join(author.launchConfig.folder, name);
            let value = 'before';
            const result = { success: true, data: { phase: 'before-cleanup' } };
            async function enteredWork({ context }) {
                appendFileSync(path('entered'), context.value + '\\n');
                while (!existsSync(path('proceed'))) await setTimeout(5);
                writeFileSync(path('finished'), context.value);
                return result;
            }
            const type = defineViewType()({ name: 'Root', multiplicity: 'single', onClose: { execute: enteredWork }, tools: {
                advance: { description: 'Update the healthy projection', execute() {
                    value = 'after';
                    return { success: publish().ok };
                } },
                save: { description: 'Write from the original Context', execute({ context }) {
                    appendFileSync(path('saved'), context.value + '\\n');
                    value = context.value + ' saved';
                    const projection = author.publish(() => { throw new Error('Projection builder failed after writing'); });
                    if (projection.ok) throw new Error('Expected publication to fail');
                    return { success: true, data: { saved: context.value, projection: projection.issue.code } };
                } },
                repair: { description: 'Repair the projection', execute() { return { success: publish().ok }; } },
                work: { description: 'Wait for a real business operation', execute: enteredWork },
            } });
            function publish() {
                return author.publish(() => [type.frame({ body: value, context: { value } })]);
            }
            author.signal.addEventListener('abort', () => writeFileSync(path('stopped'), ''), { once: true });
            author.registerLifecycle({ close() {
                result.data.phase = 'after-cleanup';
                writeFileSync(path('cleaned'), existsSync(path('finished')) ? 'after-work' : 'idle');
            } });
            author.defineViewTypes([type]);
            publish();
        } });
    `);
    const runtime = fixture.createRuntime({ worker: { timeoutMs: 3000 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'completion', name: 'completion', modulePath, config: { folder } });
        const app = await desktop.openApp('completion');
        return { runtime, desktop, app, folder };
    } catch (error) {
        await runtime.beginClose().completion;
        throw error;
    }
}

it('preserves a real write and its receipt when synchronous projection fails, then repairs publication', async () => {
    const { runtime, desktop, app, folder } = await start();
    try {
        const { turn, snapshot } = await adopt(desktop, app);
        expect(await invoke(turn, snapshot, 'advance', 'advance')).toMatchObject({ status: 'completed', result: { success: true } });
        expect(await app.preview()).toMatchObject({ status: 'previewed', views: [{ body: 'after' }] });

        const saved = await invoke(turn, snapshot, 'save', 'write-once');
        expect(saved).toMatchObject({ status: 'completed', admitted: true, result: {
            success: true, data: { saved: 'before', projection: 'SNAPSHOT_INVALID' },
        } });
        const projection = { status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } };
        expect(await app.preview()).toMatchObject(projection);
        expect(await app.readReceipt({ turnId: turn.id, invocationId: 'write-once' })).toEqual(saved);
        expect(await invoke(turn, snapshot, 'save', 'write-once')).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await readFile(join(folder, 'saved'), 'utf8')).toBe('before\n');

        expect(await invoke(turn, snapshot, 'repair', 'repair')).toMatchObject({ status: 'completed', result: { success: true } });
        expect(await app.preview()).toMatchObject({ status: 'previewed', views: [{ body: 'before saved' }] });
        expect(await app.readReceipt({ turnId: turn.id, invocationId: 'write-once' })).toEqual(saved);
        expect(turn.release()).toEqual([]);
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
    }
});

it.each(['tool', 'closeView'] as const)('joins an entered %s before cleanup and preserves its original terminal', async operation => {
    const { runtime, desktop, app, folder } = await start();
    const proceed = join(folder, 'proceed');
    try {
        const { turn, snapshot } = await adopt(desktop, app);
        const business = operation === 'tool' ? invoke(turn, snapshot, 'work', 'entered') :
            turn.invoke({ kind: 'closeView', appId: app.appId, invocationId: 'entered', viewId: 'Root' });
        await expect.poll(() => readFile(join(folder, 'entered'), 'utf8').catch(() => '')).toBe('before\n');
        expect(await invoke(turn, snapshot, 'work', 'overlap')).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'INVOCATION_BUSY' },
        });
        expect(await app.readReceipt({ turnId: turn.id, invocationId: 'entered' }, { timeoutMs: 30 })).toMatchObject({ status: 'pending', admitted: true });

        const closing = app.beginClose();
        expect(app.beginClose()).toBe(closing);
        await expect.poll(() => readFile(join(folder, 'stopped')).then(() => true, () => false)).toBe(true);
        expect(await closing.wait({ timeoutMs: 30 })).toMatchObject({
            status: 'deadline', report: { state: 'closing', resourcesReleased: false,
                unresolvedInvocations: [{ status: 'pending', turnId: turn.id, invocationId: 'entered' }],
            },
        });
        expect(await invoke(turn, snapshot, 'work', 'after-stop')).toMatchObject({ status: 'rejected', admitted: false });
        await expect(readFile(join(folder, 'cleaned'))).rejects.toHaveProperty('code', 'ENOENT');

        await writeFile(proceed, '');
        expect(await business).toMatchObject({ status: 'completed', admitted: true, result: {
            success: true, data: { phase: 'before-cleanup' },
        } });
        expect(await closing.completion).toMatchObject({ ok: true, resourcesReleased: true,
            appCleanup: [{ status: 'completed' }], unresolvedInvocations: [],
        });
        expect(await readFile(join(folder, 'finished'), 'utf8')).toBe('before');
        expect(await readFile(join(folder, 'cleaned'), 'utf8')).toBe('after-work');
        expect(await readFile(join(folder, 'entered'), 'utf8')).toBe('before\n');
        expect(turn.release()).toEqual([]);
    } finally {
        await writeFile(proceed, '');
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
    }
});
