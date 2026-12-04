import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { createRuntime, type RunningApp } from '@aotui/runtime';

function appSource(): string {
    return `import { createApp, defineViewType } from '@aotui/sdk';
        export default createApp({ app_name: 'empty_app', initialize(app) {
            const Empty = defineViewType()({ multiplicity: 'multiple', name: 'EmptyType', tools: {
                ping: {
                    description: 'Ping the empty View type.',
                    execute: () => ({ success: true, data: { pong: true } }),
                },
                set_body: {
                    description: 'Update one View body.',
                    inputSchema: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] },
                    execute({ input, context }) {
                        pages[context.slot].body = input.body;
                        const result = publish();
                        if (!result.ok) throw new Error(result.issue.message);
                        return { success: true };
                    },
                },
            } });
            const Healthy = defineViewType({ multiplicity: 'single', name: 'HealthyType', id: 'healthy_view' });
            app.defineViewTypes([Healthy, Empty]);
            const pages = [
                ['no_children', ''], ['whitespace', '  \\n  '], ['conditional', ''],
            ].map(([name, body]) => ({ name, body }));
            function publish() {
                return app.publish(() => [
                    Healthy.frame({ body: 'HEALTHY_SIBLING_BODY' }),
                    ...pages.map(({ name, body }, slot) => Empty.frame({ key: name, name, body, context: { slot } })),
                ]);
            }
            const first = publish();
            if (!first.ok) throw new Error(first.issue.message);
        } });
    `;
}

async function writeApp(directory: string): Promise<string> {
    const modules = join(directory, 'node_modules');
    await mkdir(join(modules, '@aotui'), { recursive: true });
    await symlink(fileURLToPath(new URL('../../sdk/', import.meta.url)), join(modules, '@aotui/sdk'), 'dir');
    const app = join(directory, 'app.mjs');
    await writeFile(app, appSource(), 'utf8');
    return app;
}

async function preview(app: RunningApp) {
    const result = await app.preview();
    if (result.status !== 'previewed') throw new Error(result.issue.message);
    return result;
}

function viewBlocks(context: Awaited<ReturnType<SemanticAOTUIDrivenSource['getContext']>>): string[] {
    return context.messages.flatMap(item =>
        typeof item.content === 'string' ? [...item.content.matchAll(/<view\b[^>]*>[\s\S]*?<\/view>/g)].map(match => match[0]) : []);
}

function viewMessage(context: Awaited<ReturnType<SemanticAOTUIDrivenSource['getContext']>>, id: string): string {
    const message = viewBlocks(context).find(block => block.startsWith(`<view view_id="${id}"`));
    if (!message) throw new Error(`Missing View message ${id}`);
    return message;
}

function viewBodyFromMessage(markup: string): string {
    const open = markup.indexOf('>\n');
    const close = markup.lastIndexOf('\n</view>');
    if (open < 0 || close < open) throw new Error('View message has no complete outer envelope');
    return markup.slice(open + 2, close);
}

describe('empty View projection in a real Worker and Semantic Source', () => {
    it('keeps empty and whitespace-only Views, their Tools and subsequent body updates', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'aotui-empty-view-'));
        const runtime = createRuntime();
        let source: SemanticAOTUIDrivenSource | undefined;
        let context: Awaited<ReturnType<SemanticAOTUIDrivenSource['getContext']>> | undefined;
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'empty', modulePath: await writeApp(directory), name: 'empty_app' });
            const app = await desktop.openApp('empty');
            source = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
            const observe = async () => {
                context = await source!.getContext();
                await context.adopt!();
                return context;
            };
            const result = async (name: string, input: Record<string, unknown>, callId: string) => {
                const current = context!;
                const value = await current.executeTool!(name, input, callId);
                expect(value).toMatchObject({ outcomeStatus: 'succeeded' });
                await current.release?.();
                context = undefined;
                return value;
            };

            let current = await observe();
            expect(Object.keys(current.tools)).toEqual(expect.arrayContaining([
                'empty_app-EmptyType-ping', 'empty_app-EmptyType-set_body',
            ]));
            expect(viewBlocks(current)).toHaveLength(4);
            expect(viewMessage(current, 'healthy_view')).toContain('HEALTHY_SIBLING_BODY');
            const initialViews = (await preview(app)).views;
            expect(initialViews.find(view => view.id === 'healthy_view')?.body).toContain('HEALTHY_SIBLING_BODY');
            for (const [name, value] of Object.entries({ no_children: '', whitespace: '  \n  ', conditional: '' })) {
                const page = initialViews.find(view => view.name === name)!;
                expect(viewBodyFromMessage(viewMessage(current, page.id))).toBe(value);
                expect(page.body).toBe(value);
            }
            const initialPage = initialViews.find(view => view.name === 'no_children')!;

            await result('empty_app-EmptyType-ping', { view_id: initialPage.id, args: {} }, 'empty-ping');
            for (const [index, body] of ['EMPTY_VIEW_BODY_ONE', '', 'EMPTY_VIEW_BODY_TWO'].entries()) {
                current = await observe();
                expect(current.tools['empty_app-EmptyType-ping']).toBeDefined();
                expect(current.tools['empty_app-EmptyType-set_body']).toBeDefined();
                await result('empty_app-EmptyType-set_body', { view_id: initialPage.id, args: { body } }, `set-body-${index}`);
                current = await observe();
                const snapshot = await preview(app);
                expect(snapshot.views.find(view => view.id === initialPage.id)).toMatchObject({
                    body, viewInstanceId: initialPage.viewInstanceId,
                });
                expect(current.tools['empty_app-EmptyType-ping']).toBeDefined();
                expect(viewBodyFromMessage(viewMessage(current, initialPage.id))).toBe(body);
                expect(viewMessage(current, 'healthy_view')).toContain('HEALTHY_SIBLING_BODY');
                await current.release?.();
                context = undefined;
            }
            await source.dispose();
            source = undefined;
            expect(await app.beginClose().completion).toMatchObject({
                state: 'settled', resourcesReleased: true, unresolvedInvocations: [],
                appCleanup: [{ status: 'not-required' }],
            });
        } finally {
            await context?.release?.();
            await source?.dispose();
            await runtime.beginClose().completion;
            await rm(directory, { recursive: true, force: true });
        }
    }, 25_000);
});
