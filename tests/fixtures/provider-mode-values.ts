import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';
import { createApp, defineViewType, type ToolResult } from '@aotui/sdk';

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
                    inputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false } as const,
                    execute: ({ input }) => save('count', input.count) },
                set_mode: { description: 'Choose fast or accurate.',
                    inputSchema: { type: 'object', properties: { mode: { type: 'string', enum: ['fast', 'accurate'] } }, required: ['mode'], additionalProperties: false } as const,
                    execute: ({ input }) => save('mode', input.mode) },
                set_exact: { description: 'Save the fast mode.',
                    inputSchema: { type: 'object', properties: { exact: { type: 'string', const: 'fast' } }, required: ['exact'], additionalProperties: false } as const,
                    execute: ({ input }) => save('exact', input.exact) },
                set_recipients: { description: 'Set the recipients on this draft.',
                    inputSchema: { type: 'object', properties: { to: { type: 'array', items: { type: 'string' } } }, required: ['to'], additionalProperties: false } as const,
                    execute: ({ input }) => save('to', input.to) },
                set_text: { description: 'Store the exact text.',
                    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } as const,
                    execute: ({ input }) => save('text', input.text) },
            },
        });
        app.defineViewTypes([Options, Draft]);
        const modeSchema = { type: 'string' } as const;
        function publish() {
            const result = app.publish(() => [
                Options.frame(({ ref }) => {
                    const mode = ref('mode', 'fast', { scope: 'protected', schema: modeSchema });
                    return { body: 'Preferred mode: ' + mode.link('fast') };
                }),
                Draft.frame({ body: content }),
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
