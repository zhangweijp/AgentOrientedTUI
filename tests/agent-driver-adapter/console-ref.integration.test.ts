import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { createRuntime } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';

it('keeps values literal, resolves only marked slots, and expires markers across scoped runs', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-console-ref-'));
    const runtime = createRuntime();
    const desktop = await runtime.createDesktop();
    const source = new SemanticAOTUIDrivenSource(desktop);
    const entry = join(folder, 'notes.mjs');
    try {
        await writeFile(entry, `
import { createApp, defineViewType } from ${JSON.stringify(pathToFileURL(resolve('sdk/dist/index.js')).href)};
export default createApp({ app_name: 'notes', initialize(app) {
    const Page = defineViewType({ name: 'Page', multiplicity: 'single', tools: {
        receive: { description: 'Record the supplied JSON.', inputSchema: {
            type: 'object', properties: { value: {} }, required: ['value'], additionalProperties: false
        }, execute: ({input}) => ({success: true, data: {value: typeof input.value === 'string' && input.value.length > 100
            ? input.value.length : input.value}}) }
    } });
    app.defineViewTypes([Page]);
    const frame = app.publish(() => [Page.frame(({ref}) => {
        const schema = {type: 'string'};
        ref('text', '$ref.notes.Page.secret', {schema});
        ref('secret', 'Hello', {schema});
        ref('large', 'z'.repeat(140 * 1024), {schema});
        ref('list', ['a', 'b'], {schema: {type:'array', items:schema}});
        return {body: 'Choose text, secret, large or list.'};
    })]);
    if (!frame.ok) throw Error(frame.issue.message);
} });
`);
        desktop.registerApp({ installationId: 'notes', name: 'notes', modulePath: entry });
        await desktop.openApp('notes');
        const context = await source.getContext();
        try {
            await context.adopt!();
            let next = 0;
            const run = (code: string, imports?: string[]) => context.executeTool!('run_code',
                { code, ...(imports ? { imports } : {}) }, 'console-' + ++next);
            const call = 'notes-Page-receive';
            expect(await context.executeTool!(call, { args: { value: 'notes.Page.text' }, refSlots: ['value'] }, 'native'))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { value: '$ref.notes.Page.secret' } });
            expect(await run('inspect(Object.keys(refs).length); inspect((await tools["notes-Page-receive"]({args:{value:ref("notes.Page.large")}})).value)'))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { output: ['0', String(140 * 1024)] } });
            expect(await run('inspect("should not run")', ['notes.Page.large']))
                .toMatchObject({ error: { code: 'CONSOLE_INPUT_CAPACITY' } });
            expect(await run('inspect(refs.notes.Page.secret)', ['notes.Page.secret']))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { output: ['Hello'] } });
            const first = await run(`
const send = tools["notes-Page-receive"];
const saved = refs.notes.Page.text;
const marker = ref("notes.Page.secret");
const array = [ref("notes.Page.list[0]"), "$$ref.example", ref("notes.Page.list[1]")].reverse();
for (const value of [saved, ref("notes.Page.text"), marker, array]) {
    const received = await send({args:{value}});
    inspect(JSON.stringify((await send({args:{value:received.value}})).value));
}
inspect(JSON.stringify((await send({args:{value:{nested:marker,matrix:[[marker],["literal",marker]]}}})).value));
`, ['notes.Page.text']);
            expect(first).toMatchObject({ outcomeStatus: 'succeeded', result: { output: [
                '"$ref.notes.Page.secret"', '"$ref.notes.Page.secret"', '"Hello"', '["b","$$ref.example","a"]',
                '{"nested":"Hello","matrix":[["Hello"],["literal","Hello"]]}',
            ] } });
            const later = await run(`
try { await send({args:{value:saved}}); } catch (err) { inspect(err.code); }
try { await tools["notes-Page-receive"]({args:{value:marker}}); } catch (err) { inspect(err.message); }
inspect((await tools["notes-Page-receive"]({args:{value:saved}})).value);
`);
            expect(later).toMatchObject({ outcomeStatus: 'succeeded', result: { output: [
                'CONSOLE_TOOL_SCOPE_ENDED', expect.stringContaining('ended run'), '$ref.notes.Page.secret',
            ] } });
        } finally { await context.release!(); }
    } finally {
        await source.dispose();
        expect(await runtime.beginClose().completion).toMatchObject({ resourcesReleased: true });
        await rm(folder, { recursive: true, force: true });
    }
}, 20_000);
