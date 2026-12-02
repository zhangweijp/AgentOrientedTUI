import { expect, it } from 'vitest';
import type { PreparedAppSnapshotDraft } from '@aotui/core/producer';
import { bindAuthor } from '../../tests/fixtures/static-tool-cases.mjs';
import { createApp, defineViewType, type AppAuthorContext, type PublishResult } from '../index.js';

it('uses one opening sequence and preserves sampled operations across a recoverable capacity fault', async () => {
    let author!: AppAuthorContext, writes = 0, closes = 0;
    let failAfterWrite = false, writePublication: PublishResult | undefined;
    const File = defineViewType<{ payload: string }>()({
        name: 'File', multiplicity: 'multiple',
        tools: { edit: { description: 'Write', execute() {
            writes++;
            if (failAfterWrite) writePublication = author.publish(() => [frame(stable), frame(overflow, 'x'.repeat(96 * 1024 * 1024 + 1))]);
            return { success: true, data: { writes } };
        } } },
        onClose: { execute() { closes++; return { success: true }; } },
    });
    const stable = 'stable';
    const overflow = 'overflow';
    function frame(key: string, payload = '') {
        return File.frame(({ ref }) => {
            ref('value', writes, { scope: 'public', schema: { type: 'number' } });
            return { key, body: String(writes), context: { payload } };
        });
    }
    const run = bindAuthor({ instanceId: 'key-run' });
    function draft() {
        const published = run.sample();
        if ('failure' in published) throw Error(published.failure.issue.message);
        return published.draft as PreparedAppSnapshotDraft;
    }
    try {
        await run.open(createApp({ app_name: 'key_budget', initialize(app) {
            author = app;
            app.defineViewTypes([File]);
            expect(app.publish(() => [frame(stable)]).ok).toBe(true);
        } }));
        expect(author.publish(() => [frame(stable), frame('p'.repeat(48 * 1024 * 1024))])).toMatchObject({
            ok: false, issue: { code: 'SNAPSHOT_CAPACITY', path: '$.views[1].key' },
        });
        expect(author.readViewId(File, stable)).toBeUndefined();
        expect(author.publish(() => [frame(stable)]).ok).toBe(true);

        for (let i = 0; i < 1_000; i++) {
            const transient = 'p' + i + 'x'.repeat(100);
            const result = author.publish(() => [frame(stable), frame(transient)]);
            if (!result.ok) throw Error(result.issue.message);
            expect(result.viewId(File, transient)).toBe('File_' + (i + 2));
            expect(author.publish(() => [frame(stable)]).ok).toBe(true);
        }
        expect(author.readViewId(File, stable)).toBe('File_1');
        const before = draft(), view = before.views[0]!;
        const tool = before.tools[view.toolIds[0]!]!;
        const receiver = { viewId: view.id, viewInstanceId: view.viewInstanceId };
        {
            const invoke = () => run.invokeTool(tool, receiver, {}, before.viewContexts?.[view.id]);
            const close = () => run.closeView(view.type, receiver, before.viewContexts?.[view.id]);
            failAfterWrite = true;
            expect(await invoke()).toMatchObject({ status: 'completed', result: { success: true, data: { writes: 1 } } });
            expect(writePublication).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY' }, cause: { code: 'SNAPSHOT_CAPACITY' } });
            expect(run.sample()).toMatchObject({ failure: { issue: { code: 'SNAPSHOT_CAPACITY' } } });
            expect(author.readViewId(File, stable)).toBeUndefined();
            expect(author.readViewId(File, overflow)).toBeUndefined();
            expect(Object.values(before.refs)[0]?.target.payload).toBe(0);
            failAfterWrite = false;
            expect(await invoke()).toMatchObject({ status: 'completed', result: { success: true, data: { writes: 2 } } });
            expect(await close()).toMatchObject({ status: 'completed' });
            expect(closes).toBe(1);

            const repaired = author.publish(() => [frame(stable), frame(overflow)]);
            if (!repaired.ok) throw Error(repaired.issue.message);
            expect(repaired.viewId(File, overflow)).toBe('File_1002');
            expect(draft().views[0]).toMatchObject({ id: view.id, viewInstanceId: view.viewInstanceId });
            expect(await invoke()).toMatchObject({ status: 'completed', result: { success: true, data: { writes: 3 } } });
            expect(author.publish(() => [frame(overflow)]).ok).toBe(true);
            expect(author.publish(() => [frame(stable), frame(overflow)]).ok).toBe(true);
            expect(author.readViewId(File, stable)).toBe('File_1003');
            expect(await invoke()).toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect(await close()).toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect([writes, closes]).toEqual([3, 1]);
        }
    } finally { await run.close(); }
});
