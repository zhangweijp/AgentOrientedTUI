import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { createRuntime } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';

it('imports frozen JSON once, passes literal values across Apps and runs, and expires only Tool bindings', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-console-ref-'));
    const runtime = createRuntime();
    const desktop = await runtime.createDesktop();
    const source = new SemanticAOTUIDrivenSource(desktop);
    const entry = join(folder, 'notes.mjs'), sinkEntry = join(folder, 'sink.mjs');
    try {
        const fixture = `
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
        ref('object', {visible: 'leaf', sibling: 'not imported'}, {schema: {
            type: 'object', properties: {visible: schema, sibling: schema}, required: ['visible', 'sibling']
        }});
        return {body: 'Choose text, secret, large, list or object.'};
    })]);
    if (!frame.ok) throw Error(frame.issue.message);
} });
`;
        await writeFile(entry, fixture);
        await writeFile(sinkEntry, fixture.replace("app_name: 'notes'", "app_name: 'sink'"));
        desktop.registerApp({ installationId: 'notes', name: 'notes', modulePath: entry });
        desktop.registerApp({ installationId: 'sink', name: 'sink', modulePath: sinkEntry });
        const notes = await desktop.openApp('notes');
        await desktop.openApp('sink');
        let context = await source.getContext();
        try {
            await context.adopt!();
            let next = 0;
            const run = (code: string, imports?: string[], reset?: boolean) => context.executeTool!('run_code',
                { code, ...(imports ? { imports } : {}), ...(reset ? { reset } : {}) }, 'console-' + ++next);
            // Native slot encoding remains unchanged.
            expect(await context.executeTool!('notes-Page-receive', { args: { value: 'notes.Page.text' }, refSlots: ['value'] }, 'native'))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { value: '$ref.notes.Page.secret' } });
            expect(await run('inspect(typeof ref); inspect(Object.keys(refs).length);'))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { output: ['undefined', '0'], subcalls: [] } });
            expect(await run('inspect("must not run")', ['notes.Page.large']))
                .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'CONSOLE_INPUT_CAPACITY' } });
            // The retired helper cannot bypass the import or literal argument limits.
            expect(await run('await tools["sink-Page-receive"]({args:{value:ref("notes.Page.large")}})'))
                .toMatchObject({ outcomeStatus: 'failed', error: { code: 'CONSOLE_PROGRAM_FAILED' }, result: { subcalls: [] } });
            const first = await run(`
const send = tools["sink-Page-receive"];
const saved = refs.notes.Page.text;
const savedList = refs.notes.Page.list;
const savedObject = refs.notes.Page.object;
const savedSecret = refs.notes.Page.secret;
const array = [savedList[0], "$$ref.example", savedList[1]].reverse();
inspect(Object.isFrozen(savedList));
inspect(typeof savedObject.sibling);
for (const value of [saved, savedSecret, array, savedObject, "notes.Page.secret"]) {
    const received = await send({args:{value}});
    inspect(JSON.stringify((await send({args:{value:received.value}})).value));
}
inspect(JSON.stringify((await send({args:{value:{nested:savedSecret,matrix:[[savedSecret],["literal",savedSecret]]}}})).value));
`, ['notes.Page.text', 'notes.Page.secret', 'notes.Page.list', 'notes.Page.object.visible']);
            expect(first).toMatchObject({ outcomeStatus: 'succeeded', result: { output: [
                'true', 'undefined', '"$ref.notes.Page.secret"', '"Hello"', '["b","$$ref.example","a"]',
                '{"visible":"leaf"}', '"notes.Page.secret"', '{"nested":"Hello","matrix":[["Hello"],["literal","Hello"]]}',
            ] } });
            const later = await run(`
try { await send({args:{value:saved}}); } catch (err) { inspect(err.code); }
inspect(Object.keys(refs).length);
inspect((await tools["sink-Page-receive"]({args:{value:saved}})).value);
try { await tools["sink-Page-receive"]({args:{value:"notes.Page.secret"}, refSlots:["value"]}); }
catch (err) { inspect(err.code); inspect(err.message.includes('At $.refSlots.')); }
`);
            expect(later).toMatchObject({ outcomeStatus: 'succeeded', result: { output: [
                'CONSOLE_TOOL_SCOPE_ENDED', '0', '$ref.notes.Page.secret', 'TOOL_INVALID_ARGS', 'true',
            ], subcalls: [{ status: 'completed' }, { status: 'rejected', admitted: false }] } });
            await context.release!();
            expect((await desktop.beginCloseApp(notes.appId, notes.instanceId).completion).resourcesReleased).toBe(true);
            context = await source.getContext();
            await context.adopt!();
            expect(await run('inspect("must not run")', ['notes.Page.secret']))
                .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'REF_NOT_VISIBLE' } });
            expect(await run(`
inspect(typeof tools["notes-Page-receive"]);
inspect((await tools["sink-Page-receive"]({args:{value:savedSecret}})).value);
inspect(JSON.stringify((await tools["sink-Page-receive"]({args:{value:savedList}})).value));
inspect(JSON.stringify((await tools["sink-Page-receive"]({args:{value:savedObject}})).value));
`)).toMatchObject({ outcomeStatus: 'succeeded', result: { output: ['undefined', 'Hello', '["a","b"]', '{"visible":"leaf"}'] } });
            expect(await run('inspect(typeof savedSecret); inspect(typeof ref);', [], true))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { output: ['undefined', 'undefined'] } });
        } finally { await context.release!(); }
    } finally {
        await source.dispose();
        expect(await runtime.beginClose().completion).toMatchObject({ resourcesReleased: true });
        await rm(folder, { recursive: true, force: true });
    }
}, 20_000);
