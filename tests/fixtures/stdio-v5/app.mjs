import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp, createView, defineViewType } from '@aotui/sdk';

const string = { type: 'string' };
const people = { type: 'array', items: {
    type: 'object', properties: { 'display.name': string }, required: ['display.name'], additionalProperties: false,
} };

export default createApp({ app_name: 'stdio_files', initialize(app) {
    const { folder } = app.launchConfig;
    const path = name => join(folder, name);
    const exists = name => existsSync(path(name));
    const mark = name => writeFileSync(path(name), '');
    async function waitFor(name) {
        const deadline = Date.now() + 8_000;
        while (!exists(name)) {
            if (Date.now() >= deadline) throw new Error('Fixture gate was never opened: ' + name);
            await delay(8);
        }
    }
    const Index = defineViewType({ name: 'Index', staticText: '# Files' });
    const File = defineViewType()({ name: 'File', multiplicity: 'multiple', tools: {
        edit: {
            description: 'Write exact text to the selected file.',
            inputSchema: { type: 'object', properties: { text: string, wait: { type: 'boolean' } }, required: ['text'] },
            async execute({ input, context: { name } }) {
                if (input.wait) {
                    mark('edit-entered');
                    await waitFor('edit-release');
                }
                writeFileSync(path(name), input.text);
                appendFileSync(path('writes.jsonl'), JSON.stringify({ name, text: input.text }) + '\n');
                const published = render();
                return { success: true, data: { saved: name, ...(published.ok ? {} : { projectionIssue: published.issue.code }) } };
            },
        },
        refresh: { description: 'Refresh the current files.', execute() {
            return { success: render().ok };
        } },
    }, onClose: { execute({ context: { name } }) {
        const keep = pages.filter(page => page.name !== name);
        const published = render(keep);
        if (published.ok) pages = keep;
        return published.ok ? { success: true, data: { closed: name } } :
            { success: false, error: { code: published.issue.code, message: published.issue.message } };
    } } });
    app.defineViewTypes([Index, File]);
    const index = createView(Index);
    let pages = ['A', 'B'].map(key => ({ name: key + '.txt', view: createView(File, { idPrefix: key }) }));
    function render(current = pages) {
        return app.publish(() => {
            if (exists('projection-fault')) throw Error('Test publication fault');
            return [index.frame(), ...current.map(({ name, view }) => view.frame(({ ref }) => {
                const data = readFileSync(path(name), 'utf8');
                ref('content', data, { schema: string, scope: 'public' });
                const list = ref('people', [{ 'display.name': '小梅 & Team' }], {
                    schema: people, scope: 'public', itemType: 'Person',
                });
                return { name, body: data + '\n' + list.link('小梅', 0), context: { name } };
            }))];
        });
    }
    const published = render();
    if (!published.ok) throw Error(published.issue.message);
    const watching = setInterval(() => {
        if (exists('attention') && !exists('attention-sent')) {
            app.requestAttention();
            mark('attention-sent');
        }
    }, 12);
    app.signal.addEventListener('abort', () => clearInterval(watching), { once: true });
    app.registerLifecycle({ async close() {
        if (exists('close-hold')) {
            mark('close-entered');
            await waitFor('close-release');
        }
        mark('close-finished');
    } });
} });
