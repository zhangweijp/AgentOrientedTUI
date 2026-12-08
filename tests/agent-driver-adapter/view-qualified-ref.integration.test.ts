import { expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRuntime } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';

it('selects same-name lists and elements by View through SDK, Worker and Source, preserving original data and Turn lifetime', async () => {
    const data = await mkdtemp(join(tmpdir(), 'aotui-view-refs-'));
    const runtime = createRuntime({ worker: { timeoutMs: 5000, maxWorkers: 1 } });
    let source: SemanticAOTUIDrivenSource | undefined;
    const contexts: Awaited<ReturnType<SemanticAOTUIDrivenSource['getContext']>>[] = [];
    let sequence = 0;
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'refviews', name: 'refviews',
            modulePath: new URL('../../sdk/tests/fixtures/view-qualified-ref-app.mjs', import.meta.url).href,
            config: { AOTUI_DATA_DIR: data } });
        const running = await desktop.openApp('refviews');
        const first = await running.preview();
        if (first.status !== 'previewed') throw new Error(first.issue.message);
        const a = first.views.find(view => view.name === 'plan_a')!.id;
        const b = first.views.find(view => view.name === 'plan_b')!.id;
        source = new SemanticAOTUIDrivenSource(desktop);
        const observe = async () => {
            await contexts.at(-1)?.release?.();
            const context = await source!.getContext(); contexts.push(context); await context.adopt!(); return context;
        };
        const call = (context: typeof contexts[number], type: string, name: string, input: Record<string, unknown>, refSlots: string[] = []) =>
            context.executeTool!(`refviews-${type}-${name}`, { ...(type === 'Guide' ? {} : { view_id: a }), args: input, refSlots }, 'viewrefs-' + sequence++);
        let current = await observe(); const original = current;
        const messages = current.messages.map(message => String(message.content)).join('\n');
        expect(messages).toContain('[Design A](completed_phases[0]:Phase)');
        expect(messages).toContain('[Design B](completed_phases[0]:Phase)');
        expect(messages).toContain('[Completed phases](completed_phases:Phase[])');
        expect(messages).not.toContain('Available references');
        expect(messages).not.toContain('(type PhaseList, element type Phase)');
        const address = 'refviews.' + a + '.completed_phases';
        expect(await current.executeTool!('system-inspect_ref', { address, mode: 'schema' }, 'describe-list')).toMatchObject({
            outcomeStatus: 'succeeded', result: { schema: { type: 'array', items: { required: ['owner', 'title'] } }, path: [] },
        });
        expect(await current.executeTool!('system-inspect_ref', { address, mode: 'value' }, 'read-list')).toMatchObject({
            outcomeStatus: 'succeeded', result: { value: [{ owner: 'A' }] },
        });
        for (const [view, owner] of [[a, 'A'], [b, 'B']]) {
            expect(await call(current, 'Phases', 'read_item', { phase: 'refviews.' + view + '.completed_phases[0]' }, ['phase']))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { owner, readonly: true } });
            expect(await call(current, 'Phases', 'read_list', { phases: 'refviews.' + view + '.completed_phases' }, ['phases']))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { owners: [owner], readonly: true } });
        }
        for (const [phase, code] of [['completed_phases[0]', 'TOOL_INVALID_ARGS'],
            ['refviews.' + b + '.Phase:completed_phases[0]', 'TOOL_INVALID_ARGS'],
            ['refviews.' + b + '.completed_phases[0]:Phase', 'TOOL_INVALID_ARGS']]) {
            expect(await call(current, 'Phases', 'read_item', { phase }, ['phase']))
                .toMatchObject({ outcomeStatus: 'rejected', error: { code } });
        }
        expect(await call(current, 'Phases', 'read_list', { phases: 'refviews.' + b + '.completed_phases:Phase[]' }, ['phases']))
            .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'TOOL_INVALID_ARGS' } });
        const unmarked = await call(current, 'Phases', 'read_item', { phase: 'refviews.' + a + '.completed_phases[0]' });
        expect(unmarked).toMatchObject({ outcomeStatus: 'rejected', error: {
            code: 'TOOL_INVALID_ARGS', message: expect.stringContaining('$.args.phase'),
        } });
        expect(unmarked?.error?.message).toContain('refSlots');
        expect(await call(current, 'Phases', 'read_item', { phase: 'refviews.' + b + '.completed_phases[0].owner' }, ['phase']))
            .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'REF_VALUE_UNSUPPORTED' } });
        for (const phase of ['refviews.missing.completed_phases[0]', 'refviews.Phases.completed_phases[0]']) {
            expect(await call(current, 'Phases', 'read_item', { phase }, ['phase']))
                .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'REF_NOT_VISIBLE' } });
        }
        expect(await call(current, 'Guide', 'update_b', {})).toMatchObject({ outcomeStatus: 'succeeded' });
        expect(await call(original, 'Phases', 'read_item', { phase: 'refviews.' + b + '.completed_phases[0]' }, ['phase']))
            .toMatchObject({ outcomeStatus: 'succeeded', result: { owner: 'B' } });
        current = await observe();
        expect(await call(original, 'Phases', 'read_item', { phase: 'refviews.' + b + '.completed_phases[0]' }, ['phase']))
            .toMatchObject({ outcomeStatus: 'rejected' });
        expect(await call(current, 'Phases', 'read_item', { phase: 'refviews.' + b + '.completed_phases[0]' }, ['phase']))
            .toMatchObject({ outcomeStatus: 'succeeded', result: { owner: 'B updated' } });
        expect(await call(current, 'Guide', 'close_b', {})).toMatchObject({ outcomeStatus: 'succeeded' });
        current = await observe();
        expect(current.tools['refviews-Phases-read_item']).toBeDefined();
        expect(await call(current, 'Phases', 'read_item', { phase: 'refviews.' + b + '.completed_phases[0]' }, ['phase']))
            .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'REF_NOT_VISIBLE' } });
        expect(await call(current, 'Phases', 'read_item', { phase: 'refviews.' + a + '.completed_phases[0]' }, ['phase']))
            .toMatchObject({ outcomeStatus: 'succeeded', result: { owner: 'A' } });
    } finally {
        for (const context of contexts) await context.release?.();
        await source?.dispose();
        const closed = await runtime.beginClose().completion;
        expect(closed).toMatchObject({ ok: true, resourcesReleased: true,
            unresolvedInvocations: [] });
        await rm(data, { recursive: true, force: true });
    }
}, 15000);
