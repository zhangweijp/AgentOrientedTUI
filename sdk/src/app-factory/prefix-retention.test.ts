import { expect, it } from 'vitest';
import * as producer from '@aotui/core/producer';
import { bindAuthor } from '../../tests/fixtures/static-tool-cases.mjs';
import { createApp, createView, defineViewType, ref, type AppAuthorContext, type PublishResult } from '../index.js';

it('uses one opening sequence and preserves sampled operations across a recoverable capacity fault', async () => {
    let author!: AppAuthorContext, writes = 0, closes = 0;
    let failAfterWrite = false, writePublication: PublishResult | undefined;
    const File = defineViewType<{ payload: string }>()({
        name: 'File', multiplicity: 'multiple',
        tools: { edit: { description: 'Write', execute() {
            writes++;
            if (failAfterWrite) writePublication = author.publish(() => [frame(stable), frame(overflow, 'x'.repeat(4096))]);
            return { success: true, data: { writes } };
        } } },
        onClose: { execute() { closes++; return { success: true }; } },
    });
    const stable = createView(File, { idPrefix: 'stable' });
    const overflow = createView(File, { idPrefix: 'overflow' });
    function frame(handle: typeof stable, payload = '') {
        return handle.frame({
            body: String(writes), refs: [ref('value', writes, { scope: 'public', schema: { type: 'number' } })],
            context: { payload },
        });
    }
    const run = bindAuthor(producer, { instanceId: 'prefix-run', maxRetainedBytes: 2048 });
    function draft() {
        const published = run.projection.nextPublication();
        if ('failure' in published) throw Error(published.failure.issue.message);
        return published.draft;
    }
    try {
        await createApp({ app_name: 'prefix_budget', initialize(app) {
            author = app;
            app.defineViewTypes([File]);
            expect(app.publish(() => [frame(stable)]).ok).toBe(true);
        } }).initialize(run.context);

        for (let i = 0; i < 1_000; i++) {
            const prefix = 'p' + i + 'x'.repeat(100);
            const transient = createView(File, { idPrefix: prefix });
            const result = author.publish(() => [frame(stable), frame(transient)]);
            if (!result.ok) throw Error(result.issue.message);
            expect(result.viewId(transient)).toBe(prefix + '_' + (i + 2));
            expect(author.publish(() => [frame(stable)]).ok).toBe(true);
        }
        expect(author.readViewId(stable)).toBe('stable_1');
        const before = draft(), view = before.views[0]!;
        const tool = before.tools[view.toolIds[0]!]!;
        const receiver = { viewId: view.id, viewInstanceId: view.viewInstanceId };
        const retained = run.registry.retainExecution();
        try {
            const invoke = () => retained.invokeTypeTool(tool, receiver, {});
            const close = () => retained.closeView(view.id, view.viewInstanceId);
            failAfterWrite = true;
            expect(await invoke()).toMatchObject({ status: 'completed', result: { success: true, data: { writes: 1 } } });
            expect(writePublication).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY' }, cause: { code: 'TOOL_CAPACITY' } });
            expect(run.projection.nextPublication()).toMatchObject({ failure: { issue: { code: 'SNAPSHOT_CAPACITY' } } });
            expect(run.projection.healthy).toBe(false);
            expect(author.readViewId(stable)).toBeUndefined();
            expect(author.readViewId(overflow)).toBeUndefined();
            expect(Object.values(before.refs)[0]?.target.payload).toBe(0);
            failAfterWrite = false;
            expect(await invoke()).toMatchObject({ status: 'completed', result: { success: true, data: { writes: 2 } } });
            expect(await close()).toMatchObject({ status: 'completed' });
            expect(closes).toBe(1);

            const repaired = author.publish(() => [frame(stable), frame(overflow)]);
            if (!repaired.ok) throw Error(repaired.issue.message);
            expect(repaired.viewId(overflow)).toBe('overflow_1002');
            expect(draft().views[0]).toMatchObject({ id: view.id, viewInstanceId: view.viewInstanceId });
            expect(await invoke()).toMatchObject({ status: 'completed', result: { success: true, data: { writes: 3 } } });
            expect(author.publish(() => [frame(overflow)]).ok).toBe(true);
            expect(author.publish(() => [frame(stable), frame(overflow)]).ok).toBe(true);
            expect(author.readViewId(stable)).toBe('stable_1003');
            expect(await invoke()).toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect(await close()).toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect([writes, closes]).toEqual([3, 1]);
        } finally { retained.release(); }
    } finally { await run.close(); }
});
