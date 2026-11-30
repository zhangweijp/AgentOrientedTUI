import { expect, it } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { completed, fileDesktop, fileRef, filesApp, filesPreview, operations } from '../fixtures/phase-five-files.js';
import { journal, modelCall } from '../fixtures/batch-two-support.mjs';
import { INPUT, OUTPUT, wireCost } from '../fixtures/batch-four-support.mjs';
import { localModel, sourceContext, userText, wireTools } from '../fixtures/provider-mode-local.mjs';

it('validates the actual budgeted Provider request and permits operations only for its body-visible File', async () => {
    const original = 'B-ORIGINAL ' + 'b'.repeat(60_000);
    const f = await fileDesktop(original);
    const source = new f.SemanticAOTUIDrivenSource(f.desktop);
    const run = await localModel('openai', [sourceContext(source.name, source.getContext.bind(source))],
        { strict: false, inputBudget: () => ({ contextWindow: INPUT + OUTPUT, maxOutputTokens: OUTPUT }) });
    try {
        const running = await f.desktop.openApp('files');
        await run.step('Open both files', ['a.txt', 'b.txt'].map(name => modelCall(name, operations.open, { name })));
        const previews = await filesPreview(running);
        const a = previews.find(view => view.name === 'a.txt')!, b = previews.find(view => view.name === 'b.txt')!;
        const page = (wire: Parameters<typeof userText>[0], id: string) =>
            userText(wire).find((message: string) => message.startsWith('<view ') && message.includes('view_id="' + id + '"'));
        const call = (id: string, viewId: string, text: string) =>
            modelCall(id, operations.edit, { view_id: viewId, expected: fileRef({ id: viewId }), text });
        const action = (id: string, name: string, viewId: string, note?: string) =>
            modelCall(id, 'system-' + name, { app_id: filesApp, view_id: viewId, ...(note ? { note } : {}) });

        const edited = await run.step('Only a.txt is in the budget', [
            call('hidden-b', b.id, 'must never be written'), call('visible-a', a.id, 'A new text'),
            modelCall('inspect-hidden', 'system-inspect_ref', { address: fileRef(b), mode: 'value' }),
        ]);
        expect(page(edited.body, a.id)).toMatch(/Alpha[\s\S]*Available references/);
        expect(page(edited.body, b.id)).toContain('body does not fit');
        expect(page(edited.body, b.id)).not.toMatch(/B-ORIGINAL|Available references/);
        expect(wireTools(edited.body).filter(({ name }: { name: string }) => name === operations.edit)).toHaveLength(1);
        expect(run.results.get('hidden-b')).toMatchObject({ outcomeStatus: 'rejected', error: { code: 'TOOL_UNAVAILABLE' } });
        expect(run.results.get('inspect-hidden')).toMatchObject({ outcomeStatus: 'rejected', error: { code: 'REF_NOT_VISIBLE' } });
        expect(run.results.get('visible-a')).toMatchObject({ outcomeStatus: 'succeeded' });

        await run.step('Fold both pages using explicit notes', [
            action('fold-a', 'collapse_view', a.id, 'Return <a>'), action('fold-b', 'collapse_view', b.id, 'Return <b>'),
        ]);
        const restored = await run.step('Expand only the small page', [
            action('expand-a', 'expand_view', a.id),
            modelCall('not-yet-a', 'system-close_view', { app_id: filesApp, view_id: 'unknown' }),
        ]);
        expect(page(restored.body, a.id)).toContain('Return &lt;a&gt;');
        expect(page(restored.body, b.id)).toContain('Return &lt;b&gt;');
        expect(run.results.get('expand-a')).toMatchObject({ outcomeStatus: 'succeeded' });
        expect(run.results.get('not-yet-a')).toMatchObject({ error: { code: 'VIEW_CLOSE_NOT_GRANTED' } });

        const over = await run.step('The large expansion is rejected before changing its note', [
            action('expand-b', 'expand_view', b.id),
        ]);
        expect(page(over.body, a.id)).toMatch(/A new text[\s\S]*Available references/);
        expect(page(over.body, b.id)).toContain('Return &lt;b&gt;');
        expect(run.results.get('expand-b')).toMatchObject({ error: { code: 'WINDOW_EXPANSION_BUDGET_EXCEEDED' },
            result: { estimated: expect.any(Number), inputLimit: INPUT } });
        expect(run.results.get('expand-b').result.estimated).toBeGreaterThan(INPUT);
        expect((await filesPreview(running)).find(view => view.name === 'b.txt')).toMatchObject({ viewInstanceId: b.viewInstanceId });
        await run.step('Close the folded page independently', [action('close-b', 'close_view', b.id)]);
        expect(run.results.get('close-b')).toMatchObject({ outcomeStatus: 'succeeded', result: { removal: 'unconfirmed' } });
        expect((await filesPreview(running)).find(view => view.name === 'b.txt')).toBeUndefined();
        expect(await readFile(join(f.folder, 'b.txt'), 'utf8')).toBe(original);
        expect(await journal(f.folder, 'edits')).toEqual([{ name: 'a.txt', text: 'A new text' }]);
        for (const request of run.requests)
            expect(wireCost(request.body, INPUT, request.raw).estimated).toBeLessThanOrEqual(INPUT);
    } finally {
        await run.close();
        await source.dispose();
        expect(await f.close()).toMatchObject({ ok: true, resourcesReleased: true });
    }
}, 25_000);

it('rejects a real oversized submission before it can become an opened page or a model-budget hint', async () => {
    const f = await fileDesktop('initial');
    try {
        const running = await f.desktop.openApp('files');
        const original = await f.turn(running);
        await writeFile(join(f.folder, 'b.txt'), 'too large '.repeat(1024 * 1024));
        const rejected = await original.invoke(operations.open, 'oversized', { name: 'b.txt' });
        expect(rejected).toMatchObject({ status: 'completed', admitted: true,
            result: { success: false, error: { code: expect.stringMatching(/^SNAPSHOT_/) } } });
        expect(await running.preview()).toMatchObject({ status: 'rejected', issue: { code: expect.stringMatching(/^SNAPSHOT_/) } });
        expect(await original.invoke(operations.open, 'a', { name: 'a.txt' })).toMatchObject(completed);
        const after = await f.turn(running);
        expect(after.presentation.views).toHaveLength(2);
        expect(after.snapshot.views.map(view => view.name)).not.toContain('b.txt');
        expect(after.presentation.views.map(view => view.content).join('\n')).not.toContain('does not fit');
        expect(await journal(f.folder, 'edits')).toEqual([]);
    } finally {
        expect(await f.close()).toMatchObject({ ok: true, resourcesReleased: true });
    }
}, 15_000);
