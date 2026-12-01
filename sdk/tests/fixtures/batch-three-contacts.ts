import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';
import Type from 'typebox';
import { createApp, createView, defineViewType, type ToolResult } from '@aotui/sdk';

const Contact = Type.Object({ email: Type.String(), 'display.name': Type.String() }, { additionalProperties: false });
const People = Type.Array(Contact);
const Text = Type.String();
const SaveInput = Type.Object({ text: Text }, { additionalProperties: false });
type Directory = { revision: string; people: Type.Static<typeof People>; withdrawn?: boolean; privateScore?: boolean;
    score?: number; emails?: string[]; numbers?: number[] };

export default createApp({
    app_name: 'contacts',
    initialize(app) {
        const folder = app.launchConfig?.folder;
        if (typeof folder !== 'string') throw new Error('Missing contacts folder');
        const file = join(folder, 'people.json');
        const lifecycle = join(folder, 'contacts-lifecycle.jsonl');
        const writes = join(folder, 'contacts-writes.jsonl');
        const commits = join(folder, 'contacts-commits.jsonl');
        let published = '', opened = true;
        let directory: Directory;

        function store(view: string, text: string): ToolResult {
            appendFileSync(writes, JSON.stringify({ view, text, threadId }) + '\n');
            return { success: true };
        }
        const List = defineViewType({ name: 'list', multiplicity: 'single', tools: {
            store_here: { description: 'Store a text selection from this request.', inputSchema: SaveInput,
                execute: ({ input }) => store('list', input.text) },
        }, onClose: { execute() { opened = false; publish(); return { success: true }; } } });
        const Team = defineViewType({ name: 'team', multiplicity: 'single', tools: {
            store_team: { description: 'Store a text selection in the team.', inputSchema: SaveInput,
                execute: ({ input }) => store('team', input.text) },
        } });
        app.defineViewTypes([List, Team]);
        const list = createView(List), team = createView(Team);

        function publish() {
            const result = app.publish(() => {
                const teamPage = team.frame({ body: '# Team notes' });
                if (!opened) return [teamPage];
                return [list.frame(({ ref }) => {
                    if (!directory.withdrawn) {
                        ref('people', directory.people, { scope: 'public', itemType: 'Contact', schema: People });
                        ref('secret', 'only-on-list', { scope: 'private', schema: Text });
                        ref('team', 'inside-contacts', { scope: 'protected', schema: Text });
                        ref('empty', [], { scope: 'protected', itemType: 'Contact', schema: People });
                        ref('score', directory.score ?? 7, { scope: directory.privateScore ? 'private' : 'public', schema: Type.Integer() });
                        if (directory.emails) ref('emails', directory.emails, { scope: 'public', schema: Type.Array(Text) });
                        if (directory.numbers) ref('numbers', directory.numbers, { scope: 'public', schema: Type.Array(Type.Integer()) });
                    }
                    return { body: '# Contacts\nDirectory version ' + directory.revision };
                }), teamPage];
            });
            if (!result.ok) throw new Error(result.issue.message);
        }

        function refresh() {
            const current = readFileSync(file, 'utf8');
            if (current === published) return;
            directory = JSON.parse(current) as Directory;
            publish();
            appendFileSync(commits, JSON.stringify({ revision: directory.revision }) + '\n');
            published = current;
        }
        refresh();
        appendFileSync(lifecycle, JSON.stringify({ event: 'start', threadId }) + '\n');
        const watcher = setInterval(refresh, 15);
        app.signal.addEventListener('abort', () => clearInterval(watcher), { once: true });
        app.registerLifecycle({ close: () => {
            clearInterval(watcher);
            appendFileSync(lifecycle, JSON.stringify({ event: 'stop', threadId }) + '\n');
        } });
    },
});
