import { expect, it } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Window } from 'happy-dom';
import type { InvocationContext } from '@aotui/runtime';
import { AUTHOR_TABLE, DIAGRAM, FILES, RAW_PARTS } from '../../sdk/tests/fixtures/batch-five-content.js';
import { completed, fileAddress, fileDesktop, filesPreview, operations } from '../fixtures/phase-five-files.js';
import { journal, modelCall, observeOne } from '../fixtures/batch-two-support.mjs';
import { localModel, sourceContext, userText, wireTools } from '../fixtures/provider-mode-local.mjs';

it('preserves authored Markdown and visibly escapes control characters on the actual model wire', async () => {
    const file = AUTHOR_TABLE + RAW_PARTS.join('') + '\n[stock list](<' + FILES.spacedTarget +
        '>)\n\n```mermaid\n' + DIAGRAM + '\n```\n';
    const edits: InvocationContext[] = [];
    const f = await fileDesktop(file, { policyForApp: () => ({
        project: ({ source }) => ({
            refs: Object.values(source.refs).map(({ ownerViewId: viewId, id: refId }) => ({ viewId, refId })),
            views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
        }),
        authorize(context) {
            if (context.source.kind === 'tool' && context.source.tool.name === 'edit') edits.push(context);
            return true;
        },
        canReadReceipt: () => true,
    }) });
    const source = new f.SemanticAOTUIDrivenSource(f.desktop);
    const run = await localModel('openai', [sourceContext(source.name, source.getContext.bind(source))], { strict: false });
    const window = new Window();
    try {
        const running = await f.desktop.openApp('files');
        await run.step('Open Markdown file', [modelCall('open', operations.open, { args: { name: 'b.txt' } })]);
        const selected = (await filesPreview(running)).find(view => view.name === 'b.txt')!;
        const pageText = (wire: Parameters<typeof userText>[0]) =>
            userText(wire).flatMap((text: string) => [...text.matchAll(/<view\b[^>]*>[\s\S]*?<\/view>/g)].map(match => match[0]))
                .find((block: string) => block.includes('view_id="' + selected.id + '"'));
        const literal = String.raw`literal \u{001b}`;
        const invalid = 'raw control ' + String.fromCodePoint(0x1b) + ' and ' + literal;
        const input = { view_id: selected.id, args: { expected: fileAddress(selected), text: invalid }, refSlots: ['expected'] };

        const candidate = f.desktop.beginTurn();
        let independent;
        try {
            const sample = await observeOne(candidate, running);
            if (sample.status === 'rejected') throw new Error(sample.issue.message);
            independent = f.projectDesktop({ turn: candidate, apps: [{ appId: running.appId, instanceId: running.instanceId }],
                catalog: f.desktop.listApps().map(app => ({ app })),
                capabilities: ['closeView', 'inspectRef'] }).views.find(view => view.viewId === selected.id)!;
        } finally { expect(candidate.release()).toEqual([]); }

        const shown = await run.step('Read the exact author markup, then save the raw value',
            [modelCall('save-original', operations.edit, input)]);
        expect(pageText(shown.body)).toBe(independent.content);
        expect(wireTools(shown.body)).toContainEqual(expect.objectContaining({ name: 'run_code' }));
        const decoded = new window.DOMParser().parseFromString(pageText(shown.body)!, 'text/xml');
        expect(decoded.querySelectorAll('view')).toHaveLength(1);
        expect(decoded.documentElement.getAttributeNames()).toEqual(['view_id', 'view_type', 'view_name', 'app_id', 'app_name', 'tools']);
        expect(decoded.documentElement.getAttribute('view_name')).toBe('b.txt');
        expect(decoded.documentElement.textContent).toContain('# b.txt\n\n' + file);
        expect(decoded.documentElement.textContent).toContain('[Current text](text)');
        expect(decoded.documentElement.textContent).not.toContain('Available references');

        expect(run.results.get('save-original')).toMatchObject({ outcomeStatus: 'succeeded' });
        expect(run.history.flatMap(({ role, content }: { role: string; content: unknown }) => role === 'tool' ? [content] : [])).toContainEqual(
            expect.arrayContaining([expect.objectContaining({ toolCallId: 'save-original', output: { type: 'json', value: { success: true } } })]));
        expect(edits).toMatchObject([{ source: { receiver: { viewId: selected.id, viewInstanceId: selected.viewInstanceId } },
            rawArgs: { expected: fileAddress(selected), text: invalid } }]);
        const { invocationId } = edits[0]!;
        expect(invocationId).not.toBe('save-original');
        const original = await running.readReceipt(invocationId);
        expect(original).toMatchObject(completed);
        expect(await readFile(join(f.folder, 'b.txt'), 'utf8')).toBe(invalid);
        expect((await filesPreview(running)).find(view => view.id === selected.id)?.body).toContain(invalid);
        const escaped = await run.step('Read the visibly escaped text and the exact data reference', [
            modelCall('inspect-exact', 'system-inspect_ref', { address: fileAddress(selected), mode: 'value' }),
        ]);
        const escapedMarkup = pageText(escaped.body)!;
        expect(escapedMarkup).toContain(String.raw`raw control \u{001b} and ` + literal);
        expect(escapedMarkup).not.toContain(String.fromCodePoint(0x1b));
        expect(run.results.get('inspect-exact')).toMatchObject({ outcomeStatus: 'succeeded', result: { value: invalid } });

        const repaired = 'Markdown recovery\r\n\r\n' + AUTHOR_TABLE;
        await writeFile(join(f.folder, 'b.txt'), repaired);
        const recovery = await f.turn(running, new Map([[selected.viewInstanceId, { kind: 'omitted' }]]));
        expect(await recovery.invoke(operations.open, 'refresh-external', { args: { name: 'b.txt' } })).toMatchObject(completed);
        const after = await run.step('Read the current repaired Markdown');
        expect(pageText(after.body)).toContain('Markdown recovery&#13;');
        expect(pageText(after.body)).not.toContain('raw control');
        expect((await filesPreview(running)).find(view => view.id === selected.id)?.viewInstanceId).toBe(selected.viewInstanceId);
        expect(await running.readReceipt(invocationId)).toEqual(original);
        expect(await journal(f.folder, 'edits')).toEqual([{ name: 'b.txt', text: invalid }]);
    } finally {
        await window.happyDOM.close();
        await run.close();
        await source.dispose();
        expect(await f.close()).toMatchObject({ ok: true, resourcesReleased: true });
    }
}, 20_000);
