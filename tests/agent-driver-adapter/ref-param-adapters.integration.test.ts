import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { AppObservation, RunningApp, Turn } from '@aotui/runtime';
import { inspectObservation, observationSelection, observeOne } from '../fixtures/batch-two-support.mjs';
import { localModel, sourceContext, userText, wireTools } from '../fixtures/provider-mode-local.mjs';
import { compileToolParameters } from '@aotui/core';
import { getTurnObservations } from '@aotui/core/host';
import { createRuntime, readAppManifest } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';

describe('Batch 1 refParam business contract and adapter projections', () => {
    it('delivers declared Ref values and arbitrary bounded JSON through Native and run_code in a Worker', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'aotui-ref-param-adapters-'));
        const appName = 'work_board';
        const workItem = { id: 'WI-42', title: 'Ship Batch 1', priority: 1 };
        const values = ['$balance', 3.25, false, null, [1, 'mixed', false, null, { leaf: '$raw' }],
            { 'arbitrary-key': { another: [true, null] }, price: '$same' }];
        const originals = ['$ref.x', '$$ref.x', '$$$ref.x', '正文 $ref.x'];
        const spellings = ['$$ref.x', '$$$ref.x', '$$$$ref.x', '正文 $ref.x'];
        const runtime = createRuntime({});
        let source: SemanticAOTUIDrivenSource | undefined;
        let current: Awaited<ReturnType<SemanticAOTUIDrivenSource['getContext']>> | undefined;

        try {
            const root = process.cwd();
            await mkdir(join(folder, 'node_modules', '@aotui'), { recursive: true });
            await symlink(resolve(root, 'node_modules/@aotui/core'), join(folder, 'node_modules/@aotui/core'));
            await symlink(resolve(root, 'node_modules/@aotui/sdk'), join(folder, 'node_modules/@aotui/sdk'));
            await symlink(realpathSync(resolve(root, 'sdk/node_modules/typebox')), join(folder, 'node_modules/typebox'));

            await writeFile(join(folder, 'package.json'), JSON.stringify({
                name: 'work-board-fixture',
                version: '1.0.0',
                aotui: { app_name: appName },
                private: true,
                type: 'module',
                main: './entry.mjs',
            }));
            const entryPath = join(folder, 'entry.mjs');
            await writeFile(entryPath, `import Type from 'typebox';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, createView, defineViewType, refParam } from '@aotui/sdk';

export const WorkItemSchema = Type.Object({
    id: Type.String(),
    title: Type.String(),
    priority: Type.Integer(),
}, { additionalProperties: false });
let arbitraryCalls = 0;
let refCalls = 0;
let writes = 0;
let choiceCalls = 0;

export const BoardType = defineViewType()({
    name: 'Board',
    multiplicity: 'multiple',
    tools: {
        assign: {
            description: 'Assign the selected WorkItem.',
            inputSchema: Type.Object({
                item: refParam('WorkItem', WorkItemSchema),
                note: Type.Optional(Type.String()),
            }, { additionalProperties: false }),
            execute({ input }) {
                return {
                    success: true,
                    data: {
                        received: input.item,
                        frozen: Object.isFrozen(input.item),
                        note: input.note ?? null,
                        calls: ++refCalls,
                    },
                };
            },
        },
        round_trip: {
            description: 'Report the actual JSON values received by this handler.',
            inputSchema: Type.Object({
                body: Type.Unknown(),
                values: Type.Array(Type.Unknown()),
                nested: Type.Object({ payload: Type.Unknown() }, { additionalProperties: false }),
            }),
            execute({ input }) {
                return { success: true, data: { received: input,
                    type: input.body === null ? 'null' : Array.isArray(input.body) ? 'array' : typeof input.body,
                    calls: ++arbitraryCalls } };
            },
        },
        choices: {
            description: 'Accept exactly the resolved array [fast].',
            inputSchema: {
                type: 'object', properties: {
                    choices: { type: 'array', items: { type: 'string' }, enum: [['fast']] },
                    literal: { type: 'string', default: '$ref.x' },
                    literal_const: { type: 'string', const: '$ref.x', default: '$ref.x' },
                    tuple: { type: 'array', items: false, minItems: 3, prefixItems: [
                        { type: 'string', const: '$ref.x' },
                        { type: 'string', enum: ['$$ref.x'] },
                        { type: 'string', const: '$$$ref.x' },
                    ] },
                    escaped: { type: 'array', items: { type: 'string' } },
                    nested: { type: 'object', properties: { literal: { type: 'string' } }, required: ['literal'], additionalProperties: false },
                }, required: ['choices'], additionalProperties: false,
            },
            execute({ input }) {
                return { success: true, data: { calls: ++choiceCalls, input, hasDefault: Object.hasOwn(input, 'literal') } };
            },
        },
        write_text: {
            description: 'Write exact text.',
            inputSchema: {
                type: 'object', properties: { value: { type: 'string', enum: ${JSON.stringify(originals)} } },
                required: ['value'],
            },
            async execute({ input, context }) {
                await writeFile(join(context.path, 'text-' + ++writes), input.value, 'utf8');
                return { success: true };
            },
        },
    },
});

export default createApp({
    app_name: 'work_board',
    initialize(app) {
        app.defineViewTypes([BoardType]);
        const { publish: publishAuthorFrame, readViewId } = app;
        const board = (() => { const handle = createView(BoardType, { idPrefix: 'board' }); const displayName = 'Work board'; return { handle, frame: () => handle.frame(({ ref }) => {
                    ref('work_item', ${JSON.stringify(workItem)}, {
                        scope: 'public',
                        refType: 'WorkItem',
                        schema: WorkItemSchema,
                    });
                    ref('fast', 'fast', { scope: 'public', schema: Type.String() });
                    ref('turbo', 'turbo', { scope: 'public', schema: Type.String() });
                    ref('wrong_value', 'text', { scope: 'protected', refType: 'WorkItem', schema: Type.String() });
                    return { name: displayName, body: 'Work item ready for selection.', context: { path: ${JSON.stringify(folder)} } };
                }) }; })();
        publishAuthorFrame(() => ([board]).map(page => page.frame()));
        if (readViewId(board.handle) !== 'board_1') throw new Error('Plain author did not receive the committed View ID');
    },
});
`);

            const { BoardType } = await import(pathToFileURL(entryPath).href);
            const exported = BoardType.tools.assign.inputSchema;
            const itemSchema = exported.properties.item;
            expect(itemSchema).toEqual({
                'x-aotui-ref-kind': 'WorkItem',
                'x-aotui-ref-value': {
                    type: 'object',
                    required: ['id', 'priority', 'title'],
                    properties: {
                        id: { type: 'string' },
                        title: { type: 'string' },
                        priority: { type: 'integer' },
                    },
                    additionalProperties: false,
                },
            });
            expect(itemSchema).not.toHaveProperty('type');
            expect(itemSchema).not.toHaveProperty('minLength');

            const compiled = compileToolParameters(exported);
            expect(compiled.ok).toBe(true);
            if (!compiled.ok) throw new Error('Expected WorkItem refParam schema to compile');

            const { buildAoappManifest, writeAoappManifest } = await import(
                pathToFileURL(resolve(root, 'sdk/bin/generate-aoapp.mjs')).href
            );
            await writeAoappManifest(folder, await buildAoappManifest(folder));

            const desktop = await runtime.createDesktop();
            const installationId = appName;
            const manifest = await readAppManifest(folder);
            desktop.registerApp({ installationId, name: manifest.metadata.app_name, modulePath: manifest.modulePath });
            const running = await desktop.openApp(installationId);
            const { appId } = running;

            source = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
            current = await source.getContext();
            await current.adopt!();

            const nativeTool = current.tools[appId + '-Board-assign'];
            expect(nativeTool).toBeDefined();
            const nativeSchema = nativeTool!.inputSchema as { jsonSchema: Record<string, any> };
            expect(nativeSchema.jsonSchema.properties.item).toEqual({
                type: 'string',
                description: expect.stringMatching(/WorkItem.*\$ref\.app_id\.view_id\.ref_id/),
            });

            expect(current.tools.run_code).toBeDefined();
            const bindings = current.messages.filter(message => message.role === 'user' && message.region === 'dynamic' &&
                typeof message.content === 'string' && message.content.startsWith('## Console bindings for this request'));
            expect(bindings).toHaveLength(1);
            const declaration = bindings[0]!.content;
            expect(declaration).toContain('readonly item: string');
            expect(declaration).toContain('"item" require a published "WorkItem" address.');
            expect(declaration).toContain('readonly body: JsonValue');
            expect(declaration).toContain('work_item');

            const rejectedNative = await current.executeTool!(appId + '-Board-assign', {
                view_id: 'board_1',
                item: 'literal-string-not-a-ref',
                note: 'bad-native',
            }, 'native-bad');
            expect(rejectedNative).toMatchObject({ outcomeStatus: 'rejected', error: { code: 'REF_TYPE_MISMATCH', message: expect.stringContaining('$.item') } });
            const wrongRef = await current.executeTool!(appId + '-Board-assign', {
                view_id: 'board_1', item: '$ref.' + appId + '.board_1.wrong_value',
            }, 'native-wrong-shape');
            expect(wrongRef).toMatchObject({ outcomeStatus: 'rejected',
                error: { code: 'REF_VALUE_UNSUPPORTED', message: expect.stringContaining('$.item') } });

            const nativeResult = await current.executeTool!(appId + '-Board-assign', {
                view_id: 'board_1',
                item: '$ref.' + appId + '.board_1.work_item',
                note: 'via-native',
            }, 'native-ok');
            expect(nativeResult).toMatchObject({
                outcomeStatus: 'succeeded',
                result: { received: workItem, frozen: true, note: 'via-native', calls: 1 },
            });

            const toolName = appId + '-Board-round_trip';
            const routed = current.tools[toolName]!.inputSchema as { jsonSchema: Record<string, any> };
            expect(routed.jsonSchema.properties.body).toEqual({});
            const parameters = (value: unknown) => ({ body: value, values: [value, null], nested: { payload: value } });
            const oversized = await current.executeTool!(toolName, { view_id: 'board_1', ...parameters(null), body: 'x'.repeat(17 * 1024 * 1024) }, 'native-too-large');
            expect(oversized).toMatchObject({ outcomeStatus: 'rejected',
                error: { code: 'INVOCATION_INVALID', message: expect.stringContaining('byte budget') } });
            const expected = values.map((value, index) => ({ received: parameters(value), calls: index + 1,
                type: value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value }));
            for (const [index, value] of values.entries()) {
                const result = await current.executeTool!(toolName, { view_id: 'board_1', ...parameters(value) }, 'native-json-' + index);
                expect(result).toMatchObject({ outcomeStatus: 'succeeded', result: expected[index] });
            }

            const consoleResult = await current.executeTool!('run_code', {
                code: `
let literalError, inlineError;
try {
    await tools[${JSON.stringify(appId + '-Board-assign')}]({ view_id: 'board_1', item: 'literal-string-not-a-ref', note: 'bad-console' });
} catch (error) {
    literalError = error?.code ?? String(error);
}
try {
    await tools[${JSON.stringify(appId + '-Board-assign')}]({ view_id: 'board_1', item: refs.${appId}.board_1.work_item, note: 'inline-console' });
} catch (error) {
    inlineError = error?.code ?? String(error);
}
const ok = await tools[${JSON.stringify(appId + '-Board-assign')}]({ view_id: 'board_1', item: ${JSON.stringify('$ref.' + appId + '.board_1.work_item')}, note: 'via-console' });
const roundTrips = [];
for (const body of ${JSON.stringify(values)}) {
    roundTrips.push(await tools[${JSON.stringify(toolName)}]({ view_id: 'board_1', body, values: [body, null], nested: { payload: body } }));
}
console.log(JSON.stringify({ literalError, inlineError, ok, roundTrips }));
`,
            }, 'console-ok');
            expect(consoleResult, JSON.stringify(consoleResult)).toMatchObject({ outcomeStatus: 'succeeded' });
            const parsedOutput = JSON.parse(String((consoleResult!.result as { output: string[] }).output[0]));
            expect(parsedOutput.literalError).toBe('REF_TYPE_MISMATCH');
            expect(parsedOutput.inlineError).toBe('REF_TYPE_MISMATCH');
            expect(parsedOutput.ok).toEqual({
                received: workItem,
                frozen: true,
                note: 'via-console',
                calls: 2,
            });
            expect(parsedOutput.roundTrips).toEqual(expected.map(result => ({ ...result, calls: result.calls + values.length })));
            const largeLiteral = { ...parameters(null), body: 'x'.repeat(130 * 1024) };
            expect(await current.executeTool!(toolName, { view_id: 'board_1', ...largeLiteral }, 'native-above-old-limit'))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { received: largeLiteral, calls: 2 * values.length + 1 } });

            // D5-A: generation accepts both addresses; only the original business enum authorizes the resolved array.
            const choiceName = appId + '-Board-choices';
            const fast = '$ref.' + appId + '.board_1.fast';
            const turbo = '$ref.' + appId + '.board_1.turbo';
            const choiceInput = (address: string) => ({ view_id: 'board_1', choices: [address] });
            const projected = (current.tools[choiceName]!.inputSchema as { jsonSchema: Record<string, unknown> }).jsonSchema;
            expect(projected).toMatchObject({ properties: { choices: { anyOf: [
                { type: 'array', items: { type: 'string' } }, { type: 'string', description: expect.stringContaining('$ref.') },
            ] } } });
            expect(BoardType.tools.choices.inputSchema.properties.choices.enum).toEqual([['fast']]);
            const rejectedChoice = await current.executeTool!(choiceName, choiceInput(turbo), 'choice-turbo');
            expect(rejectedChoice).toMatchObject({ outcomeStatus: 'rejected', error: {
                code: 'TOOL_INVALID_ARGS', message: expect.stringContaining('$.choices'),
            } });
            const validChoice = await current.executeTool!(choiceName, {
                ...choiceInput(fast), literal_const: spellings[0], tuple: spellings.slice(0, 3), escaped: spellings, nested: { literal: '$ref.x' },
            }, 'choice-fast');
            expect(validChoice).toMatchObject({ outcomeStatus: 'succeeded', result: {
                calls: 1, hasDefault: false, input: { choices: ['fast'], literal_const: originals[0], tuple: originals.slice(0, 3), escaped: originals, nested: { literal: '$ref.x' } },
            } });
            const consoleChoice = await current.executeTool!('run_code', { code: `
let rejected;
try { await tools[${JSON.stringify(choiceName)}](${JSON.stringify(choiceInput(turbo))}); }
catch (error) { rejected = { code: error.code, message: error.message }; }
const ok = await tools[${JSON.stringify(choiceName)}](${JSON.stringify({ ...choiceInput(fast), literal_const: spellings[0], tuple: spellings.slice(0, 3), escaped: spellings, nested: { literal: '$ref.x' } })});
console.log(JSON.stringify({ rejected, ok }));
` }, 'choice-console');
            expect(consoleChoice).toMatchObject({ outcomeStatus: 'succeeded' });
            expect(JSON.parse(String((consoleChoice!.result as { output: string[] }).output[0]))).toMatchObject({
                rejected: { code: 'TOOL_INVALID_ARGS', message: expect.stringContaining('$.choices') },
                ok: { calls: 2, input: { choices: ['fast'], literal_const: originals[0], tuple: originals.slice(0, 3), escaped: originals, nested: { literal: '$ref.x' } }, hasDefault: false },
            });

            const writeTool = appId + '-Board-write_text';
            const writeSchema = current.tools[writeTool]!.inputSchema as { jsonSchema: Record<string, any> };
            expect(writeSchema.jsonSchema.properties.value).toMatchObject({ anyOf: [
                { enum: spellings }, { type: 'string', description: expect.stringContaining('$ref.') },
            ] });
            expect(declaration).toContain(JSON.stringify(spellings[1]));
            const rejectedText = await current.executeTool!(writeTool, { view_id: 'board_1', value: 'turbo' }, 'native-bad-text');
            expect(rejectedText).toMatchObject({ outcomeStatus: 'rejected', error: { code: 'TOOL_INVALID_ARGS' } });
            for (const [index, value] of spellings.entries()) {
                expect(await current.executeTool!(writeTool, { view_id: 'board_1', value }, 'text-' + index))
                    .toMatchObject({ outcomeStatus: 'succeeded' });
            }
            const writeFromConsole = await current.executeTool!('run_code', { code: `
for (const value of ${JSON.stringify(spellings)}) {
    await tools[${JSON.stringify(writeTool)}]({ view_id: 'board_1', value });
}
` }, 'console-edit');
            expect(writeFromConsole, JSON.stringify(writeFromConsole)).toMatchObject({ outcomeStatus: 'succeeded' });
            for (const [index, expected] of [...originals, ...originals].entries())
                expect(await readFile(join(folder, 'text-' + (index + 1)))).toEqual(Buffer.from(expected));
            await expect(readFile(join(folder, 'text-9'))).rejects.toHaveProperty('code', 'ENOENT');
            await current.release?.();
            const firstInstance = running.instanceId;
            expect((await desktop.beginCloseApp(appId, firstInstance).completion).resourcesReleased).toBe(true);
            const nextInstance = await desktop.openApp(installationId);
            expect(nextInstance.appId).toBe(appId);
            expect(nextInstance.instanceId).not.toBe(firstInstance);
            current = await source.getContext();
            await current.adopt!();
            const assign = appId + '-Board-assign';
            const refusals = [
                ['malformed', '$ref.incomplete', 'TOOL_INVALID_ARGS'],
                ['wrong-kind', '$ref.' + appId + '.board_1.fast', 'REF_TYPE_MISMATCH'],
                ['absent-source', '$ref.absent.board_1.work_item', 'REF_NOT_VISIBLE'],
            ] as const;
            for (const [id, item, code] of refusals) {
                const refused = await current.executeTool!(assign, { view_id: 'board_1', item }, id);
                expect(refused, JSON.stringify({ id, refused })).toMatchObject({ outcomeStatus: 'rejected', error: { code } });
            }
            const denied = await current.executeTool!('run_code', { code:
                'const codes = []; for (const item of ' + JSON.stringify(refusals.map(entry => entry[1])) + ') {'
                + 'try { await tools[' + JSON.stringify(assign) + ']({ view_id: "board_1", item }); }'
                + 'catch (error) { codes.push(error.code); }} console.log(JSON.stringify(codes));' }, 'ref-checks');
            expect(denied).toMatchObject({ outcomeStatus: 'succeeded' });
            expect(JSON.parse(String((denied!.result as { output: string[] }).output[0]))).toEqual(refusals.map(entry => entry[2]));
            expect(await current.executeTool!(assign, { view_id: 'board_1', item: '$ref.' + appId + '.board_1.work_item' }, 'after-ref-checks'))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { calls: 1, received: workItem } });
        } finally {
            await current?.release?.();
            await source?.dispose();
            expect(await runtime.beginClose().completion).toMatchObject({ resourcesReleased: true });
            await rm(folder, { recursive: true, force: true });
        }
    }, 15_000);
});

it('keeps Editor.save declaration stable through real mounts and Ref changes and isolates a compiler-only failure', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-stable-declaration-'));
    const runtime = createRuntime({});
    let source: SemanticAOTUIDrivenSource | undefined;
    let current: Awaited<ReturnType<SemanticAOTUIDrivenSource['getContext']>> | undefined;
    try {
        const root = process.cwd();
        await mkdir(join(folder, 'node_modules', '@aotui'), { recursive: true });
        for (const name of ['core', 'sdk']) await symlink(resolve(root, 'node_modules/@aotui', name), join(folder, 'node_modules/@aotui', name));
        const modulePath = join(folder, 'app.mjs');
        await writeFile(modulePath, `
import { createApp, createView, defineViewType } from '@aotui/sdk';
const inputSchema = { type: 'object', properties: { choice: { type: 'string', enum: ['fast', 'accurate'] } }, required: ['choice'], additionalProperties: false };
const Search = defineViewType({ name: 'Search', multiplicity: 'single', tools: {
    save: { description: 'Save the Search.', inputSchema, execute() { return { success: true }; } },
} });
export default createApp({ app_name: 'workspace', initialize(app) {
    let step = 0;
    const Editor = defineViewType({ name: 'Editor', multiplicity: 'multiple', tools: {
        save: { description: 'Save the selected Editor.', inputSchema, execute() {
            step++; publish(); return { success: true, data: { step } };
        } },
    } });
    app.defineViewTypes([Editor, Search]);
    const first = createView(Editor, { idPrefix: 'editor' });
    const second = createView(Editor, { idPrefix: 'editor' });
    const search = createView(Search);
    const commit = app.publish;
    function publish() {
        const views = [first.frame(({ ref }) => {
            if (step > 0) ref('choice', step < 4 ? (step === 1 ? 'fast' : 'accurate') : 7,
                { scope: step < 4 ? 'public' : step === 4 ? 'protected' : 'private', schema: { type: step < 4 ? 'string' : 'integer' } });
            return { body: 'Editor step ' + step };
        })];
        if (step >= 2 && step < 5) views.push(second.frame({ body: 'Second Editor' }));
        if (step >= 3 && step < 5) views.push(search.frame({ body: 'Search' }));
        commit(() => views);
    }
    publish();
} });
`);
        const badPath = join(folder, 'compiler-fault.mjs');
        await writeFile(badPath, `
import { createApp, createView, defineViewType } from '@aotui/sdk';
const Invalid = defineViewType({ name: 'Draft', multiplicity: 'single', tools: {
    revise: { description: 'A Core-valid declaration outside the model profile.', inputSchema: {
        type: 'object', properties: { choice: { type: 'array', items: { type: 'string' }, anyOf: [{ const: ['fast'] }] } }, required: ['choice'],
    }, execute() { throw Error('A compiler-excluded tool must not enter the handler'); } },
} });
export default createApp({ app_name: 'compiler_fault', initialize(app) {
    app.defineViewTypes([Invalid]);
    const draft = createView(Invalid);
    app.publish(() => [draft.frame({ body: 'Healthy business data' })]);
} });
`);
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ name: 'workspace', installationId: 'first', modulePath });
        const running = await desktop.openApp('first');
        source = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
        const name = running.appId + '-Editor-save';
        const schemas: unknown[] = [];
        const observe = async () => {
            await current?.release?.();
            current = await source!.getContext();
            return current;
        };
        for (let step = 0; step <= 5; step++) {
            const context = await observe();
            const tools = Object.keys(context.tools);
            expect(tools.filter(tool => tool === name)).toHaveLength(1);
            expect(tools.includes(running.appId + '-Search-save')).toBe(step >= 3 && step < 5);
            const schema = (context.tools[name]!.inputSchema as { jsonSchema: unknown }).jsonSchema;
            schemas.push(schema);
            expect(schema).toEqual(schemas[0]);
            expect(schema).toMatchObject({ required: ['view_id', 'choice'], properties: { view_id: { type: 'string' } } });
            const preview = await running.preview();
            if (preview.status !== 'previewed') throw Error(preview.issue.code);
            expect(preview.views.filter(view => view.type === 'Editor')).toHaveLength(step >= 2 && step < 5 ? 2 : 1);
            expect(preview.views.find(view => view.type === 'Editor')?.body).toContain('step ' + step);
            if (step < 5) {
                await context.adopt!();
                expect(await context.executeTool!(name, { view_id: 'editor_1', choice: 'fast' }, 'step-' + step))
                    .toMatchObject({ outcomeStatus: 'succeeded', result: { step: step + 1 } });
            }
        }
        desktop.registerApp({ name: 'workspace', installationId: 'second', modulePath });
        const other = await desktop.openApp('second');
        expect(other.appId).not.toBe(running.appId);
        desktop.registerApp({ name: 'compiler_fault', installationId: 'bad', modulePath: badPath });
        const bad = await desktop.openApp('bad');
        const before = await bad.preview();
        expect(before).toMatchObject({ status: 'previewed', views: [{ body: 'Healthy business data' }] });
        const context = await observe();
        expect(context.tools[name]).toBeDefined();
        expect(context.tools[other.appId + '-Editor-save']).toBeDefined();
        expect(Object.keys(context.tools).filter(name => name.startsWith(bad.appId + '-'))).toEqual([]);
        expect(JSON.stringify(context.messages)).toContain('MODEL_TOOL_SCHEMA_UNSUPPORTED');
        expect(JSON.stringify(context.messages)).toContain('$.properties.choice.anyOf');
        expect(JSON.stringify(context.messages)).toContain('Healthy business data');
        await context.adopt!();
        expect(await bad.preview()).toEqual(before);
        const direct = await inspectObservation(desktop, bad);
        expect(direct).toMatchObject({ status: 'observed' });
    } finally {
        await current?.release?.();
        source?.dispose();
        await runtime.beginClose().completion;
        await rm(folder, { recursive: true, force: true });
    }
}, 15_000);

it.each(['ordinary', 'all-filtered', 'receiver-closed'])('adopts one actual Worker sample with exactly the Provider wire grants (%s)', async mode => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-sample-qualification-'));
    const runtime = createRuntime();
    const desktop = await runtime.createDesktop();
    const source = new SemanticAOTUIDrivenSource(desktop);
    const getContext = source.getContext.bind(source);
    let modelContext: Awaited<ReturnType<typeof getContext>> | undefined;
    let afterObservation: (() => Promise<void>) | undefined;
    const run = await localModel('openai', [sourceContext(source.name, async (policy, signal) => {
        const context = await getContext(policy, signal);
        try {
            const update = afterObservation;
            afterObservation = undefined;
            await update?.();
            return modelContext = context;
        } catch (error) { await context.release?.(); throw error; }
    })],
        { strict: false });
    try {
        const sdk = pathToFileURL(resolve('sdk/dist/index.js')).href;
        const entry = join(folder, 'app.mjs');
        await writeFile(entry, `
import {createApp,createView,defineViewType} from ${JSON.stringify(sdk)};
const mode = ${JSON.stringify(mode)};
const unsupported = {type:'object',properties:{choice:{type:'array',items:{type:'string'},anyOf:[{const:['fast']}]}},required:['choice']};
const readInput = {type:'object',properties:{number:{type:'integer'}},required:['number']};
const empty = {type:'object',properties:{},additionalProperties:false};
export default createApp({app_name:'narrow',initialize(app){
    let version=1;
    const detail = defineViewType()({name:'Detail',id:'detail',multiplicity:'single',tools:{
        advance:{description:'Advance the current page',inputSchema:mode==='all-filtered'?unsupported:empty,
            execute(){version++;show();return {success:true,data:{version}};}},
        read:{description:'Read from the captured page context',inputSchema:mode==='all-filtered'?unsupported:readInput,
            enabled:context=>context.version===1,execute:({input,context})=>({success:true,data:{number:input.number,version:context.version}})},
        excluded:{description:'Incompatible model declaration',inputSchema:unsupported,
            execute:()=>{throw Error('Must not dispatch an excluded Tool');}},
    },onClose:{execute:()=>({success:true,data:{closeCalled:true}})}});
    app.defineViewTypes([detail]);
    const page=createView(detail);
    function show() {
        const result=app.publish(()=>mode==='receiver-closed'&&version===2?[]:[page.frame(({ ref }) => {
            ref('value',version,{
                scope:version===1?'public':'private',refType:'Number',schema:{type:'integer'}
            });
            return {body:'version-'+version,context:{version}};
        })]);
        if(!result.ok)throw Error(JSON.stringify(result));
    }
    show();
}});
`);
        desktop.registerApp({ installationId: 'narrow', name: 'narrow', modulePath: entry });
        const running = await desktop.openApp('narrow');
        const initial = desktop.beginTurn();
        const first = await observeOne(initial, running);
        if (first.status === 'rejected') throw new Error(first.issue.message);
        const selection = initial.adopt({ apps: [observationSelection(first.observation)] });
        if (selection.status === 'rejected') throw new Error(selection.issue.message);
        const advance = first.observation.tools.find(tool => tool.name === 'advance')!;
        const begin = vi.spyOn(desktop, 'beginTurn');
        let turn: Turn<RunningApp> | undefined;
        let sampled: AppObservation | undefined;
        afterObservation = async () => {
            turn = begin.mock.results[0]!.value;
            const original = getTurnObservations(turn!)!;
            expect(original).toHaveLength(1);
            if (original[0]?.status !== 'observed') throw new Error('Expected the original observation');
            sampled = original[0].observation;
            expect(sampled.views[0]?.body).toBe('version-1');
            expect(initial.isCurrent).toBe(true);
            expect(await initial.invoke({ kind: 'tool', appId: running.appId, invocationId: 'advance-external', toolId: advance.id,
                input: mode === 'all-filtered' ? { choice: ['fast'] } : {} }))
                .toMatchObject({ status: 'completed', admitted: true, result: { success: true, data: { version: 2 } } });
            expect(await running.preview()).toMatchObject({ status: 'previewed', views: mode === 'receiver-closed' ? [] : [{ body: 'version-2' }] });
        };
        try {
            await run.step('Use the sampled View', [], async body => {
                expect(sampled?.instanceId).toBe(running.instanceId);
                expect(initial.isCurrent).toBe(false);
                const captured = turn!;
                expect(captured.isCurrent).toBe(true);
                const business = wireTools(body).map(({ name }: { name: string }) => name).filter((name: string) => name.startsWith('narrow-'));
                expect(business).toEqual(mode === 'all-filtered' ? [] : ['narrow-Detail-advance', 'narrow-Detail-read']);
                const text = userText(body).join('\n');
                expect(text).toContain('version-1');
                expect(text).not.toContain('version-2');
                expect(text).toContain('MODEL_TOOL_SCHEMA_UNSUPPORTED');
                const ref = '$ref.narrow.detail.value';
                expect(captured.inspectRef(ref, 'value')).toEqual({ status: 'ready', value: 1 });
                for (const denied of sampled!.tools.filter(tool => !business.includes('narrow-Detail-' + tool.name))) {
                    const name = 'narrow-Detail-' + denied.name;
                    expect(business).not.toContain(name);
                    expect(modelContext!.tools[name]).toBeUndefined();
                    expect(await captured.invoke({ kind: 'tool', appId: running.appId, toolId: denied.id,
                        invocationId: 'denied-' + denied.id, input: {} })).toMatchObject({
                        status: 'rejected', admitted: false, issue: { code: 'TOOL_UNAVAILABLE' },
                    });
                }
                const close = await captured.invoke({ kind: 'closeView', appId: running.appId, viewId: 'detail', invocationId: 'close-original' });
                expect(close).toMatchObject(mode === 'receiver-closed'
                    ? { status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } }
                    : { status: 'completed', admitted: true, result: { success: true, data: { closeCalled: true } } });
                if (mode === 'all-filtered') return;
                const result = await modelContext!.executeTool!('narrow-Detail-read', { number: ref }, 'native-frozen');
                if (mode === 'receiver-closed') {
                    expect(result).toMatchObject({ error: { code: 'VIEW_INSTANCE_REVOKED' } });
                    return;
                }
                expect(result).toMatchObject({ outcomeStatus: 'succeeded', result: { number: 1, version: 1 } });
                const console = await modelContext!.executeTool!('run_code', {
                    code: 'inspect(typeof tools["narrow-Detail-excluded"]); inspect((await tools["narrow-Detail-read"]({ number: "$ref.narrow.detail.value" })).version);',
                }, 'console-frozen');
                expect(console, JSON.stringify(console)).toMatchObject({ outcomeStatus: 'succeeded',
                    result: { output: ['undefined', '1'], scope: 'retained',
                        subcalls: [{ toolName: 'narrow-Detail-read', status: 'completed', admitted: true }] } });
            });
            expect(begin).toHaveBeenCalledTimes(1);
            expect(turn!.isCurrent).toBe(false);
        } finally { begin.mockRestore(); }
    } finally {
        await run.close();
        await source.dispose();
        expect(await runtime.beginClose().completion).toMatchObject({ resourcesReleased: true });
        await rm(folder, { recursive: true, force: true });
    }
}, 20_000);
