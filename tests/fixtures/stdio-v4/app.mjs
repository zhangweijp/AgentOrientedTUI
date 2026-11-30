import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { arrayRef, createApp, createView, defineViewType, formatRef, ref } from '@aotui/sdk';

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
            return [index.frame(), ...current.map(({ name, view }) => {
                const data = readFileSync(path(name), 'utf8');
                const list = arrayRef('people', [{ 'display.name': '小梅 & Team' }], {
                    schema: people, scope: 'public', itemType: 'Person',
                });
                const refs = [ref('content', data, { schema: string, scope: 'public' }), list];
                return view.frame({ name, body: data + '\n' + formatRef('小梅', list, 0), refs, context: { name } });
            })];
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
