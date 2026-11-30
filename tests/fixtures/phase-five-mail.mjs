import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { threadId } from 'node:worker_threads';
import { createApp, createView, defineViewType } from '@aotui/sdk';

export default createApp({
    app_name: 'mail',
    initialize(app) {
        const folder = app.launchConfig.folder;
        const Control = defineViewType({ name: 'control', multiplicity: 'single', tools: {
            replace: { description: 'Open a new blank draft in place of the current one.', execute() {
                draft = createView(Draft);
                body = 'A new draft';
                return publish();
            } },
        } });
        const Draft = defineViewType({ name: 'draft', multiplicity: 'single', tools: {
            set_recipients: { description: 'Set the current draft recipients.',
                inputSchema: { type: 'object', additionalProperties: false,
                    properties: { to: { type: 'array', items: { type: 'string' } } }, required: ['to'] },
                async execute({ input, signal }) {
                    const entry = JSON.stringify({ to: input.to, threadId }) + '\n';
                    appendFileSync(join(folder, 'draft-handler.jsonl'), entry);
                    while (existsSync(join(folder, 'park-draft'))) await setTimeout(5, undefined, { signal });
                    body = 'To: ' + input.to.join(', ');
                    writeFileSync(join(folder, 'draft.json'), JSON.stringify({ to: input.to }));
                    appendFileSync(join(folder, 'draft-writes.jsonl'), entry);
                    return publish();
                },
            },
        } });
        const control = createView(Control);
        let draft = createView(Draft), body = 'Ready to choose recipients';
        app.defineViewTypes([Control, Draft]);
        function publish() {
            const result = app.publish(() => [control.frame({ body: 'Manage draft' }), draft.frame({ body })]);
            if (!result.ok) throw new Error(result.issue.message);
            return { success: true };
        }
        publish();
    },
});
