import { threadId } from 'node:worker_threads';
import { createApp, createView, defineViewType } from '@aotui/sdk';

const Integer = { type: 'integer' };
const String = { type: 'string' };
export default createApp({ app_name: 'contract', initialize(app) {
    const Page = defineViewType({ name: 'page', multiplicity: 'single', tools: {
        echo: { description: 'Return the selected integer.',
            inputSchema: { type: 'object', properties: { value: Integer }, required: ['value'] },
            execute: ({ input }) => ({ success: true, data: { value: input.value, frozen: Object.isFrozen(input), threadId } }) },
    } });
    app.defineViewTypes([Page]);
    const page = createView(Page);
    const published = app.publish(() => [page.frame(({ ref }) => {
        if (app.launchConfig.compatible) ref('label', 7, { schema: Integer, scope: 'public' });
        else ref('label', 'seven', { schema: String, scope: 'public' });
        return { body: 'Reference value' };
    })]);
    if (!published.ok) throw Error(published.issue.message);
} });
