import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';
import Type from 'typebox';
import { createApp, createView, defineViewType, type ToolResult } from '@aotui/sdk';

export default createApp({
    app_name: 'reference_draft',
    initialize(app) {
        const folder = app.launchConfig?.folder;
        if (typeof folder !== 'string') throw new Error('A fixture folder is required');
        const dataPath = join(folder, 'ref-draft.json');
        const writesPath = join(folder, 'ref-writes.jsonl');
        let content = 'Untouched draft';
        const Options = defineViewType({ name: 'options', multiplicity: 'single' });
        const Draft = defineViewType({
            name: 'draft', multiplicity: 'single',
            tools: {
                set_count: { description: 'Save an integer count.',
                    inputSchema: Type.Object({ count: Type.Integer() }, { additionalProperties: false }),
                    execute: ({ input }) => save('count', input.count) },
                set_mode: { description: 'Choose fast or accurate.',
                    inputSchema: Type.Object({ mode: Type.String({ enum: ['fast', 'accurate'] }) }, { additionalProperties: false }),
                    execute: ({ input }) => save('mode', input.mode) },
                set_exact: { description: 'Save the fast mode.',
                    inputSchema: Type.Object({ exact: Type.Literal('fast') }, { additionalProperties: false }),
                    execute: ({ input }) => save('exact', input.exact) },
                set_recipients: { description: 'Set the recipients on this draft.',
                    inputSchema: Type.Object({ to: Type.Array(Type.String()) }, { additionalProperties: false }),
                    execute: ({ input }) => save('to', input.to) },
                set_text: { description: 'Store the exact text.',
                    inputSchema: Type.Object({ text: Type.String() }, { additionalProperties: false }),
                    execute: ({ input }) => save('text', input.text) },
            },
        });
        app.defineViewTypes([Options, Draft]);
        const options = createView(Options);
        const draft = createView(Draft);
        const modeSchema = Type.String();
        function publish() {
            const result = app.publish(() => [
                options.frame(({ ref }) => {
                    const mode = ref('mode', 'fast', { scope: 'protected', schema: modeSchema });
                    return { body: 'Preferred mode: ' + mode.link('fast') };
                }),
                draft.frame({ body: content }),
            ]);
            if (!result.ok) throw new Error(result.issue.message);
        }
        function save(field: string, value: unknown): ToolResult {
            content = JSON.stringify({ field, value });
            writeFileSync(dataPath, content);
            appendFileSync(writesPath, JSON.stringify({ field, value, threadId }) + '\n');
            publish();
            return { success: true };
        }
        publish();
    },
});
