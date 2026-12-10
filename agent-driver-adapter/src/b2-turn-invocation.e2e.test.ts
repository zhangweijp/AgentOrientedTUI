import { expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '@aotui/runtime';

// Exercise the emitted Adapter, the actual SDK/Worker, the real isolated Console
// child, and Presenter close selection under cancellation and one-shot admission.
const { SemanticAOTUIDrivenSource }: typeof import('./semantic-aotui-driven-source.js') =
    await import(new URL('../dist/semantic-aotui-driven-source.js', import.meta.url).href);
const sdk = new URL('../../sdk/dist/index.js', import.meta.url).href;

it('preserves pending status, one-shot admission, and real execution settlement for cancelled Native, Console and close calls', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aotui-b2-receipt-')), appPath = join(root, 'app.mjs');
    const runtime = createRuntime({ worker: { timeoutMs: 4000 } });
    let source: InstanceType<typeof SemanticAOTUIDrivenSource> | undefined;
    try {
        await writeFile(appPath, `
import { createApp, defineViewType } from ${JSON.stringify(sdk)};
import { existsSync, writeFileSync, appendFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { join } from 'node:path';
const folder = ${JSON.stringify(root)};
async function once(name) {
    const marker = join(folder, 'entered-' + name), release = join(folder, 'release-' + name);
    appendFileSync(join(folder, 'calls'), name + '\\n');
    writeFileSync(marker, 'entered');
    while (!existsSync(release)) await pause(10);
    writeFileSync(join(folder, 'done-' + name), 'done');
    return { success: true, data: { written: name } };
}
export default createApp({ app_name: 'b2receipt', initialize(app) {
    const Work = defineViewType({ name: 'Work', multiplicity: 'single', onClose: { async execute() {
        const value = await once('close');
        app.publish(() => []);
        return value;
    } }, tools: {
        write: { description: 'Write once', inputSchema: { type: 'object', properties: { name: { enum: ['native', 'console', 'close'] } }, required: ['name'] },
            execute: ({ input }) => once(input.name) },
        ping: { description: 'Check slot availability', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            execute: () => ({ success: true, data: { ok: true } }) }
    } });
    app.defineViewTypes([Work]);
    const first = app.publish(() => [Work.frame({ body: 'ready' })]);
    if (!first.ok) throw new Error(first.issue.message);
} });
`);
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'b2receipt', name: 'b2receipt', modulePath: appPath });
        const slowSource = fileURLToPath(new URL('../../runtime/src/e2e-test/fixtures/neutral-raw.py', import.meta.url));
        desktop.registerApp({ installationId: 'slow', name: 'slow', command: ['python3', '-B', slowSource, 'late-sample'],
            config: { folder: root } });
        const app = await desktop.openApp('b2receipt');
        await desktop.openApp('slow');
        source = new SemanticAOTUIDrivenSource(desktop);
        const preparation = new AbortController();
        const abandoned = source.getContext(undefined, preparation.signal);
        let ctx;
        try {
            const sampling = vi.waitFor(() => expect(existsSync(join(root, 'sample-held'))).toBe(true), { timeout: 2000 });
            await Promise.race([sampling, abandoned.then(() => { throw new Error('Expected a pending observation.'); })]);
            preparation.abort();
            source.setAppEnabled('slow', false);
            ctx = await source.getContext();
            await ctx.adopt!();
            expect(existsSync(join(root, 'sample-returned'))).toBe(false);
        } finally { await writeFile(join(root, 'release-sample'), 'released'); }
        expect(await abandoned).toEqual({ messages: [], tools: {} });
        const name = Object.keys(ctx.tools).find(n => n.endsWith('-write'));
        const pingName = Object.keys(ctx.tools).find(n => n.endsWith('-ping'));
        if (!name || !pingName) throw Error('Missing actual Tools');
        try {
            for (const kind of ['native', 'console', 'close'] as const) {
                const controller = new AbortController(), id = 'model-' + kind;
                const toolName = kind === 'native' ? name : kind === 'close' ? 'system-close_view' : 'run_code';
                const args = kind === 'native' ? { args: { name: kind } }
                    : kind === 'close' ? { app_id: app.appId, view_id: 'Work', retained_note: 'Closing Work after check' }
                        : { code: `await tools[${JSON.stringify(name)}]({args:{name:"console"}});` };
                const action = ctx.executeTool!(toolName, args, id, controller.signal);
                const entered = vi.waitFor(() => expect(existsSync(join(root, 'entered-' + kind))).toBe(true), { interval: 10, timeout: 2000 });
                const early = await Promise.race([entered.then(() => false), action.then(result => ({ result }))]);
                expect(early, `${kind} must enter its handler before its wait is cancelled`).toBe(false);
                controller.abort();
                const result = await action;
                expect(result).toBeDefined();
                expect(result).toMatchObject({ toolCallId: id });
                if (kind !== 'console') {
                    expect(result).toMatchObject({ outcomeStatus: 'accepted', error: { code: 'INVOCATION_PENDING' } });
                    expect(await ctx.executeTool!(toolName, args, id)).toMatchObject({
                        outcomeStatus: 'rejected', error: { code: 'INVOCATION_ALREADY_ADMITTED' },
                    });
                    expect(await ctx.executeTool!(toolName, args, id + '-busy')).toMatchObject({
                        outcomeStatus: 'rejected', error: { code: 'INVOCATION_BUSY' },
                    });
                } else {
                    expect(result).toMatchObject({
                        result: {
                            subcalls: expect.arrayContaining([expect.objectContaining({
                                invocationId: expect.any(String), status: 'pending', admitted: true,
                            })]),
                        },
                    });
                    expect(await ctx.executeTool!(toolName, args, id)).toMatchObject({
                        outcomeStatus: 'rejected', error: { code: 'CONSOLE_ALREADY_EXECUTED' },
                    });
                }
                await writeFile(join(root, 'release-' + kind), 'released');
                await vi.waitFor(() => expect(existsSync(join(root, 'done-' + kind))).toBe(true), { interval: 20, timeout: 3000 });
                if (kind !== 'close') {
                    // Confirm the real single-App execution slot settled and accepts fresh work before starting the next case.
                    let probe = 0;
                    await vi.waitFor(async () => {
                        expect(await ctx.executeTool!(pingName, { args: {} }, 'slot-free-' + kind + '-' + (++probe)))
                            .toMatchObject({ outcomeStatus: 'succeeded', result: { ok: true } });
                    }, { interval: 20, timeout: 3000 });
                }
            }
            expect(await readFile(join(root, 'calls'), 'utf8')).toBe('native\nconsole\nclose\n');
            await vi.waitFor(async () => {
                expect(await app.preview()).toMatchObject({ status: 'previewed', views: [] });
            }, { interval: 20, timeout: 3000 });
        } finally { await ctx.release?.(); }
    } finally {
        await writeFile(join(root, 'release-sample'), 'released');
        for (const n of ['native', 'console', 'close']) await writeFile(join(root, 'release-' + n), 'released');
        await source?.dispose();
        await runtime.beginClose().completion;
        await rm(root, { recursive: true, force: true });
    }
}, 20000);
