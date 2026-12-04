import assert from 'node:assert/strict';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { jsonSchema } from '@aotui/agent-driver-v2';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { createRuntime } from '@aotui/runtime';
import { projectDesktop, adoptPresentation } from '@aotui/runtime/adapters';
import { appName, setupFiles } from './batch-ten-delivery.mjs';
import { consoleBindings, fixtureProvider, installFixture, journal, modelCall, observeOne, watchUntil } from './batch-two-support.mjs';
import { claudeTurn, foundTool, REGEX_SEARCH, wireBlocks } from './claude-tool-search.mjs';
import { fileIO } from './dist/file-io.mjs';
import { fileUnavailable } from './dist/files.js';
import { localModel, sourceContext, userText, wireTools } from './provider-mode-local.mjs';

const actionName = operation => appName + '-' + (operation === 'edit' ? 'file' : 'directory') + '-' + operation;
const edit = actionName('edit');
const entry = 'dispatch_file';
const text = { type: 'string' };
const closed = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const readTool = { description: 'Read a file by name.', inputSchema: jsonSchema(closed({ path: text })) };
const editTool = { description: 'Replace the named file with exact text.', inputSchema: jsonSchema(closed({ path: text, text })) };
const dispatchTool = { description: 'Dispatch a current file operation described in this request.',
    inputSchema: jsonSchema(closed({ operation: { type: 'string', enum: ['open_file', 'edit'] }, target: text, text, refSlots: { type: 'array', items: text } })) };
const updates = ['first', 'second', 'third', 'fourth'].map(line => '\n' + line);
const moduleURL = new URL('./dist/provider-mode-files.js', import.meta.url).href;
const viewText = body => userText(body).flatMap(message => [...message.matchAll(/<view\b[^>]*>[\s\S]*?<\/view>/g)].map(match => match[0]));
const readDisk = async folder => ({ A: await readFile(join(folder, 'A.txt'), 'utf8'), B: await readFile(join(folder, 'B.txt'), 'utf8') });
const result = (toolName, toolCallId, data) => ({ toolName, toolCallId, outcomeStatus: 'succeeded', result: data });

async function signalBackgroundB(folder, running, token, previous) {
    const target = join(folder, 'background-b');
    await writeFile(target + '.next', token);
    await rename(target + '.next', target);
    return watchUntil(async () => {
        const next = (await running.preview()).views.find(view => view.name === 'B.txt');
        return next && next.viewInstanceId !== previous?.viewInstanceId && next;
    });
}

function assertWrite(run, id, data) {
    const executed = run.results.get(id);
    assert.equal(executed?.outcomeStatus, 'succeeded', JSON.stringify(executed));
    if (data) assert.deepEqual(executed.result, data);
    return executed;
}

/** Restrict only the experimental model-facing table, keeping the actual Runtime turn. */
function restrictContext(context, mode) {
    if (mode === 'native') return context;
    const tools = Object.fromEntries(Object.entries(context.tools).filter(([name]) => name.startsWith('system-')));
    const presentation = { ...context, tools };
    if (mode === 'console' && context.tools.run_code) tools.run_code = context.tools.run_code;
    if (mode === 'dispatch' && !context.managementOnly) {
        tools[entry] = dispatchTool;
        const available = ['open_file', 'edit'].filter(operation => context.tools[actionName(operation)]);
        presentation.messages = [...context.messages.map(message => message.region === 'projection' && typeof message.content === 'string'
            ? { ...message, content: message.content.replace(/\n\n<console_bindings>[\s\S]*?<\/console_bindings>/g, '') }
            : message),
            { role: 'user', region: 'projection', timestamp: Date.now(),
                content: '## Available fixed-dispatch operations\n' + available.map(operation => operation === 'open_file'
                    ? '- open_file. target is a file name from the directory, text is an empty string.'
                    : '- edit. target is the current XML view_id and text is the replacement.').join('\n') }];
        presentation.executeTool = async (name, input, id, budget, signal) => {
            if (name !== entry) return context.executeTool(name, input, id, budget, signal);
            const { operation, target, text, refSlots } = input;
            if (!available.includes(operation))
                return { toolName: entry, toolCallId: id, outcomeStatus: 'rejected',
                    error: { code: 'TOOL_NOT_AVAILABLE', message: 'Choose an operation in the current request.' } };
            const dispatched = await context.executeTool(actionName(operation),
                operation === 'edit' ? { view_id: target, args: { text }, refSlots } : { args: { name: target } }, id, budget, signal);
            return { ...dispatched, toolName: entry };
        };
    }
    if (context.fitModelBudget) presentation.fitModelBudget = async (measure, includeToolFeedback) => {
        const fit = await context.fitModelBudget((candidate, feedback) => measure(restrictContext(candidate, mode), feedback), includeToolFeedback);
        return fit.context ? { ...fit, context: restrictContext(fit.context, mode) } : fit;
    };
    return presentation;
}

export async function traditionalFiles(folder, long) {
    await setupFiles(folder);
    const io = fileIO(folder);
    const run = await localModel('openai', [sourceContext('traditional files', async () => ({
        messages: [], tools: { read: readTool, edit: editTool }, preserveTools: true,
        async executeTool(name, input, id) {
            if (name === 'read') {
                const file = io.read(input.path);
                if (file !== undefined) return result(name, id, { text: file.text });
            } else {
                const file = io.read(input.path);
                const saved = file && io.write(input.path, file.version, input.text);
                if (saved && typeof saved !== 'string') return result(name, id, { saved: true });
            }
            return { toolName: name, toolCallId: id, outcomeStatus: 'failed', error: fileUnavailable.error };
        },
    }))]);
    try {
        const steps = long ? updates : [''];
        for (const [index, suffix] of steps.entries()) {
            const read = 'read-' + index, write = 'edit-' + index;
            await run.step(read, [modelCall(read, 'read', { path: long ? 'B.txt' : 'A.txt' })]);
            const prior = assertWrite(run, read).result.text;
            const editRequest = await run.step(write, [modelCall(write, 'edit', { path: 'B.txt', text: prior + suffix })]);
            const seenRead = editRequest.body.messages.find(message => message.role === 'tool' && message.tool_call_id === read);
            assert.ok(seenRead?.content.includes(prior.replaceAll('\n', '\\n')), JSON.stringify(seenRead));
            assertWrite(run, write, { saved: true });
        }
        const final = await run.step('finish');
        assert.equal(viewText(final.body).length, 0);
        const historyReads = final.body.messages.filter(message => message.role === 'tool' && message.tool_call_id.startsWith('read-'));
        assert.equal(historyReads.length, steps.length);
        const disk = await readDisk(folder);
        assert.deepEqual(disk, { A: 'Original A', B: long ? 'Original B' + updates.join('') : 'Original A' });
        const writes = await journal(folder, 'writes');
        assert.equal(writes.length, steps.length);
        assert.ok(writes.every(write => write.name === 'B.txt' && write.threadId === 0));
        assert.ok(run.requests.every(request => JSON.stringify(request.body.tools) === JSON.stringify(final.body.tools)));
        return { disk, writes, requests: run.requests, results: Object.fromEntries(run.results) };
    } finally { await run.close(); }
}

export async function independentFiles(folder) {
    await setupFiles(folder);
    const runtime = createRuntime(), desktop = await runtime.createDesktop();
    const { running } = await installFixture(desktop, appName, appName, moduleURL, folder);
    const provider = await fixtureProvider();
    let turn;
    async function request(label, calls) {
        const preparing = desktop.beginTurn();
        let projected, binding;
        try {
            const sample = await observeOne(preparing, running);
            assert.equal(sample.status, 'observed', JSON.stringify(sample));
            projected = projectDesktop({ turn: preparing, apps: [{ appId: running.appId, instanceId: running.instanceId }],
                catalog: desktop.listApps().map(app => ({ app })),
                capabilities: ['closeView', 'inspectRef'] });
            assert.equal(projected.status, 'ready');
            const next = adoptPresentation(desktop, preparing, projected);
            binding = next;
            assert.equal(next.status, 'adopted', JSON.stringify(next));
            assert.deepEqual(next.cleanupIssues, []);
            turn = preparing;
        } finally { if (!preparing.isCurrent) assert.deepEqual(preparing.release(), []); }

        provider.replyNext({ label, calls });
        const response = await fetch(provider.url + '/chat/completions', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'manual-host', stream: false,
                messages: projected.views.map(view => ({ role: 'user', content: view.content })),
                tools: projected.tools.map(({ name, description, inputSchema }) =>
                    ({ type: 'function', function: { name, description, parameters: inputSchema } })),
            }),
        });
        assert.equal(response.ok, true, await response.clone().text());
        assert.deepEqual(provider.failures, []);
        const result = (await response.json()).choices[0].message;
        const receipts = [];
        for (const call of result.tool_calls ?? []) {
            const called = await binding.invokeNative(call.function.name, JSON.parse(call.function.arguments), call.id);
            assert.equal(called.kind, 'invocation', JSON.stringify(called));
            const receipt = called.result;
            assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
            assert.equal(receipt.result.success, true, JSON.stringify(receipt));
            assert.deepEqual(await running.readReceipt(binding.deriveInvocationId(call.id)), receipt);
            receipts.push(receipt);
        }
        return { projected, receipts };
    }
    try {
        const first = await request('open both', ['A.txt', 'B.txt'].map((name, index) =>
            modelCall('open-' + index, actionName('open_file'), { args: { name } })));
        assert.ok(first.projected.tools.every(tool => tool.name !== edit));
        const views = (await running.preview()).views;
        const a = views.find(view => view.name === 'A.txt');
        const b = views.find(view => view.name === 'B.txt');
        assert.ok(a && b && a.id !== b.id);
        const from = appName + '.' + a.id + '.content';
        const edits = await request('copy A to B', [modelCall('copy', edit, { view_id: b.id, args: { text: from }, refSlots: ['text'] })]);
        assert.equal(edits.projected.tools.filter(tool => tool.name === edit).length, 1);
        assert.equal(edits.projected.views.filter(view => view.viewId === a.id || view.viewId === b.id).length, 2);
        assert.deepEqual(turn.inspectRef(from, 'value'), { status: 'ready', value: 'Original A' });
        await request('finish', []);
        const disk = await readDisk(folder), writes = await journal(folder, 'writes');
        assert.deepEqual(disk, { A: 'Original A', B: 'Original A' });
        assert.equal(writes.length, 1);
        assert.ok(writes[0].threadId > 0);
        return { disk, writes, requests: provider.requests, finalSchema: edits.projected.tools.find(tool => tool.name === edit).inputSchema };
    } finally {
        if (turn) assert.deepEqual(turn.release(), []);
        await provider.close();
        const shutdown = await runtime.beginClose().completion;
        assert.equal(shutdown.resourcesReleased, true);
        await writeFile(join(folder, 'shutdown.json'), JSON.stringify(shutdown, null, 2));
    }
}

export async function runtimeFiles(folder, provider, mode, task = 'lifecycle') {
    await setupFiles(folder);
    const runtime = createRuntime();
    const desktop = await runtime.createDesktop();
    const { running } = await installFixture(desktop, appName, appName, moduleURL, folder);
    const source = new SemanticAOTUIDrivenSource(desktop);
    // Console has optional imports/reset. Keep the strict Native run independent
    // and select the non-strict Provider mode explicitly for Console requests.
    const run = await localModel(provider, [sourceContext(source.name, async policy => restrictContext(await source.getContext(policy), mode))],
        { strict: mode !== 'console' });
    const program = (id, code, imports = []) => modelCall(id, 'run_code', { code, imports, reset: false });
    const wrap = (operation, args) => operation === 'edit'
        ? { view_id: args.view_id, args: { text: args.text } } : { args };
    const statement = (operation, args) => 'await tools[' + JSON.stringify(actionName(operation)) + '](' + JSON.stringify(wrap(operation, args)) + ')';
    const action = (id, name, args, options = {}) => mode === 'console' ? program(id, statement(name, args))
        : mode === 'dispatch' ? modelCall(id, entry, { operation: name, target: args.view_id ?? args.name, text: args.text ?? '', refSlots: options.refSlots ?? [] })
            : modelCall(id, actionName(name), { ...wrap(name, args), refSlots: options.refSlots ?? [] });
    const close = (id, view) => modelCall(id, 'system-close_view', { app_id: appName, view_id: view.id });
    const page = async name => (await running.preview()).views.find(view => view.name === name);
    const background = (token, previous) => signalBackgroundB(folder, running, token, previous);
    const available = request => mode === 'native' ? wireTools(request.body).filter(tool => tool.name === edit).length
        : mode === 'dispatch' ? Number(userText(request.body).some(message => message.includes('\n- edit. target is')))
            : Number(consoleBindings(request.body).includes(JSON.stringify(edit)));
    const writeReason = id => {
        const value = run.results.get(id);
        return value?.result?.subcalls?.[0]?.code ?? value?.error?.code;
    };

    try {
        const first = await run.step('workspace', [action('open-a', 'open_file', { name: 'A.txt' })]);
        if (mode === 'native' && !wireTools(first.body).some(tool => tool.name === 'run_code'))
            assert.ok(userText(first.body).some(message => message.includes('MODEL_TOOL_SCHEMA_UNSUPPORTED') && message.includes('run_code')));
        const a = await page('A.txt');
        assert.ok(a);
        const one = await run.step('only A open', [action('open-b', 'open_file', { name: 'B.txt' })]);
        const b = await page('B.txt');
        assert.ok(b && b.id !== a.id);
        let mounts;
        if (task === 'short') {
            const ref = appName + '.' + a.id + '.content';
            const copy = mode === 'console' ? program('copy', 'await tools[' + JSON.stringify(edit) + ']({ view_id: ' +
                JSON.stringify(b.id) + ', args: { text: refs.' + appName + '.' + a.id + '.content } });', [ref])
                : action('copy', 'edit', { view_id: b.id, text: ref }, { refSlots: ['text'] });
            const request = await run.step('copy A to B', [copy]);
            assert.ok(viewText(request.body).some(body => body.includes('view_id="' + a.id + '"') &&
                body.includes('[Content](content)')));
            assert.ok(viewText(request.body).every(body => !body.includes('Available references')));
            assertWrite(run, 'copy');
            await run.step('finish');
        } else if (task === 'long') {
            let next = 'Original B';
            if (mode === 'console') {
                const ref = 'refs.' + appName + '.' + b.id + '.content';
                await run.step('apply four edits to B', [program('loop-edits',
                    'let body = ' + ref + '; for (const suffix of ' + JSON.stringify(updates) + ') { body += suffix; await tools[' +
                        JSON.stringify(edit) + ']({ view_id: ' + JSON.stringify(b.id) + ', args: { text: body } }); }', [ref.slice(5)])]);
                const attempted = run.results.get('loop-edits');
                assert.equal(attempted?.outcomeStatus, 'failed');
                assert.deepEqual(attempted.result.subcalls.map(call => [call.status, call.admitted, call.code]), [
                    ['completed', true, undefined], ['completed', true, 'FILE_CHANGED'],
                ]);
                assert.deepEqual(await readDisk(folder), { A: 'Original A', B: 'Original B' + updates[0] });
                assert.equal((await journal(folder, 'writes')).length, 1);
                for (const [index, suffix] of updates.slice(1).entries()) {
                    const id = 'append-after-resample-' + index;
                    await run.step(id, [program(id, 'await tools[' + JSON.stringify(edit) + ']({ view_id: ' +
                        JSON.stringify(b.id) + ', args: { text: ' + ref + ' + ' + JSON.stringify(suffix) + ' } });', [ref.slice(5)])]);
                    assertWrite(run, id);
                }
            } else {
                for (const [index, suffix] of updates.entries()) {
                    const prior = next;
                    next += suffix;
                    const id = 'append-' + index;
                    const request = await run.step(id, [action(id, 'edit', { view_id: b.id, text: next })]);
                    assert.ok(viewText(request.body).some(body => body.includes('\n' + prior + '\n')), id);
                    assertWrite(run, id);
                }
            }
            await run.step('finish');
        } else {
            const calls = [close('close-a', a)];
            if (mode === 'console') calls.push(program('check-closed-a-and-edit-b',
                'try { ' + statement('edit', { view_id: a.id, text: 'must not write A' }) +
                ' } catch (error) { inspect(error.code); } ' + statement('edit', { view_id: b.id, text: 'Original A' })));
            else calls.push(action('closed-a', 'edit', { view_id: a.id, text: 'must not write A' }),
                action('copy-to-b', 'edit', { view_id: b.id, text: 'Original A' }));
            const both = await run.step('both files open, close A and copy its captured text to B', calls);
            assert.deepEqual(viewText(both.body).filter(body => body.includes('view_type="file"')).length, 2);
            assert.ok(viewText(both.body).some(body => body.includes('Original A')));
            assert.deepEqual([first, one, both].map(available), [0, 1, 1]);
            assertWrite(run, 'close-a');
            const closedA = mode === 'console' ? assertWrite(run, 'check-closed-a-and-edit-b').result.subcalls[0].code
                : writeReason('closed-a');
            assert.equal(closedA, 'VIEW_INSTANCE_REVOKED');
            if (mode === 'console') assert.deepEqual(run.results.get('check-closed-a-and-edit-b').result.subcalls.map(call => [call.status, call.admitted]),
                [['rejected', true], ['completed', true]]);
            else assertWrite(run, 'copy-to-b');
            assert.ok(!(await page('A.txt')));
            assert.equal((await page('B.txt')).viewInstanceId, b.viewInstanceId);
            await run.step('close the last file', [close('close-b', b)]);
            const vacant = await run.step('last edit route withdrawn');
            assert.equal(available(vacant), 0);
            const previousResults = run.results.size;
            const newlyOpened = await background('open B without a tool result', b);
            const observedBackground = await run.step('background page entered the next observation');
            assert.equal(previousResults, run.results.size);
            assert.equal(available(observedBackground), 1);
            assert.ok(viewText(observedBackground.body).some(body => body.includes('view_id="' + newlyOpened.id + '"') &&
                body.includes('Original A')));
            let replacement;
            await run.step('submit captured view_id after another background remount',
                [action('old-mount', 'edit', { view_id: newlyOpened.id, text: 'must not write the new B' })],
                async () => { replacement = await background('replace B after adoption', newlyOpened); });
            assert.equal(writeReason('old-mount'), 'VIEW_INSTANCE_REVOKED');
            const current = await run.step('show only the replacement');
            assert.ok(viewText(current.body).some(body => body.includes('view_id="' + replacement.id + '"')));
            assert.equal(replacement.name, newlyOpened.name);
            assert.notEqual(replacement.viewInstanceId, newlyOpened.viewInstanceId);
            mounts = { firstA: a, firstB: b, openedInBackground: newlyOpened, replacement, closedA,
                staleB: writeReason('old-mount'), writesWhileStale: (await journal(folder, 'writes')).length - 1 };
        }
        const tables = run.requests.map(({ label, body }) => ({ label, tools: wireTools(body) }));
        const initialTools = tables[0].tools;
        const controls = tables.map(({ tools }) => tools.filter(tool => tool.name.startsWith('system-')));
        for (const [index, { tools }] of tables.entries()) {
            const actual = controls[index];
            for (const before of controls.slice(0, index)) {
                assert.deepEqual(actual.filter(tool => before.some(control => control.name === tool.name)),
                    before.filter(tool => actual.some(control => control.name === tool.name)));
            }
            for (const name of ['system-open_app', 'system-close_app', mode === 'dispatch' ? entry : 'run_code'])
                assert.deepEqual(tools.find(tool => tool.name === name), initialTools.find(tool => tool.name === name), name);
        }
        const disk = await readDisk(folder);
        assert.deepEqual(disk, { A: 'Original A', B: task === 'long' ? 'Original B' + updates.join('') : 'Original A' });
        const writes = await journal(folder, 'writes');
        assert.equal(writes.length, task === 'long' ? updates.length : 1);
        assert.ok(writes.every(write => write.name === 'B.txt' && write.threadId > 0));
        return { disk, writes, mounts, tables, requests: run.requests, results: Object.fromEntries(run.results) };
    } finally {
        await run.close();
        await source.dispose();
        const shutdown = await runtime.beginClose().completion;
        assert.equal(shutdown.resourcesReleased, true);
        await writeFile(join(folder, 'shutdown.json'), JSON.stringify(shutdown, null, 2));
    }
}

export async function claudeBackgroundFiles(folder) {
    await setupFiles(folder);
    const runtime = createRuntime();
    const desktop = await runtime.createDesktop();
    const authorizations = [];
    const { running } = await installFixture(desktop, appName, appName, moduleURL, folder, {
        project: ({ source }) => ({ views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
            refs: Object.values(source.refs).map(({ ownerViewId: viewId, id: refId }) => ({ viewId, refId })),
            closeViewIds: source.views.filter(view => view.canClose).map(view => view.id) }),
        authorize(invocation) { authorizations.push(invocation); return true; },
        canReadReceipt: () => true,
    });
    const source = new SemanticAOTUIDrivenSource(desktop);
    const require = createRequire(import.meta.url);
    const { anthropic } = createRequire(require.resolve('@aotui/agent-driver-v2'))('@ai-sdk/anthropic');
    const searchTool = anthropic.tools.toolSearchRegex_20251119({});
    const beginTurn = desktop.beginTurn.bind(desktop);
    let preparing;
    desktop.beginTurn = () => {
        preparing = beginTurn();
        return preparing;
    };

    function withSearch(context) {
        const liveEdit = context.tools[edit];
        const tools = { ...context.tools, [REGEX_SEARCH]: searchTool,
            ...(liveEdit ? { [edit]: { ...liveEdit, providerOptions: { anthropic: { deferLoading: true } } } } : {}) };
        const turn = preparing;
        const observed = turn?.readObservations()?.find(result => result.status === 'observed' &&
            result.observation.instanceId === running.instanceId)?.observation;
        const fit = context.fitModelBudget;
        return { ...context, tools, ...(context.adopt ? { async adopt() {
            await context.adopt();
            adopted = turn?.isCurrent ? observed : undefined;
        } } : {}), ...(fit ? { async fitModelBudget(measure, withFeedback) {
            const plan = await fit((candidate, feedback) => measure(withSearch(candidate), feedback), withFeedback);
            return plan.context ? { ...plan, context: withSearch(plan.context) } : plan;
        } } : {}) };
    }
    let adopted;
    const run = await localModel('anthropic', [sourceContext(source.name, async policy => withSearch(await source.getContext(policy)))],
        { strict: false });
    const writes = () => journal(folder, 'writes');
    const searchId = 'srvtoolu_background_b', staleId = 'toolu_old_background_b';
    const findEdit = body => body.tools.find(tool => tool.name === edit);
    try {
        const vacant = await run.step('Inspect workspace before background open');
        assert.equal(findEdit(vacant.body), undefined);
        assert.equal(viewText(vacant.body).length, 1, 'only the directory View is open');
        const firstB = await signalBackgroundB(folder, running, 'Open B in the App background');
        const beforeDiscovery = { requests: run.requests.length, results: run.results.size,
            toolMessages: run.history.filter(message => message.role === 'tool').length, writes: (await writes()).length };
        assert.deepEqual(beforeDiscovery, { requests: 1, results: 0, toolMessages: 0, writes: 0 });

        const label = 'Find the editing tool for the newly visible B page';
        const search = await run.step(label, [], undefined, claudeTurn(label, foundTool(searchId, edit)).frames);
        assert.ok(viewText(search.body).some(page => page.includes('view_id="' + firstB.id + '"') && page.includes('Original B')));
        const definition = findEdit(search.body);
        assert.equal(definition?.defer_loading, true);
        assert.deepEqual(definition.input_schema.required, ['view_id', 'args', 'refSlots']);
        assert.deepEqual(definition.input_schema.properties.args.required, ['text']);
        assert.ok(search.body.tools.some(tool => tool.type === 'tool_search_tool_regex_20251119'));
        assert.equal(run.results.size, 0);
        assert.ok(run.history.every(message => message.role !== 'tool'));
        assert.ok(run.history.some(message => message.role === 'assistant' && Array.isArray(message.content) &&
            message.content.some(part => part.type === 'tool-call' && part.toolCallId === searchId && part.providerExecuted)));

        let replacement;
        const stale = await run.step('Try the captured B route after background replacement',
            [modelCall(staleId, edit, { view_id: firstB.id, args: { text: 'This must never be written' } })], async body => {
                assert.deepEqual(findEdit(body), definition);
                assert.ok(adopted?.views.some(view => view.id === firstB.id && view.viewInstanceId === firstB.viewInstanceId));
                replacement = await signalBackgroundB(folder, running, 'Replace B during the model request', firstB);
            });
        const replay = wireBlocks(stale.body);
        assert.deepEqual(replay.filter(block => block.type === 'server_tool_use').map(block => block.id), [searchId]);
        assert.deepEqual(replay.filter(block => block.type === 'tool_search_tool_result').map(block => [block.tool_use_id, block.content.tool_references]),
            [[searchId, [{ type: 'tool_reference', tool_name: edit }]]]);
        assert.ok(replay.every(block => block.type !== 'tool_result'));
        const rejected = run.results.get(staleId);
        assert.equal(rejected?.error?.code, 'VIEW_INSTANCE_REVOKED');
        assert.equal(rejected.toolCallId, staleId);
        assert.equal(run.results.size, 1);
        assert.equal(authorizations.length, 1);
        const [{ invocationId, source: binding }] = authorizations;
        assert.equal(binding.appId, running.appId);
        assert.equal(binding.instanceId, running.instanceId);
        assert.equal(binding.receiver.viewInstanceId, firstB.viewInstanceId);
        assert.notEqual(invocationId, staleId);
        assert.equal((await running.readReceipt(staleId)).status, 'unavailable');
        const original = await running.readReceipt(invocationId);
        assert.equal(original.status, 'rejected', JSON.stringify(original));
        assert.equal(original.admitted, true);
        assert.equal(original.invocationId, invocationId);
        assert.equal(original.issue.code, 'VIEW_INSTANCE_REVOKED');
        assert.equal(replacement.name, firstB.name);
        assert.notEqual(replacement.viewInstanceId, firstB.viewInstanceId);

        const latest = await run.step('Observe B after the rejected stale edit');
        const liveFiles = viewText(latest.body).filter(page => page.includes('view_type="file"'));
        assert.equal(liveFiles.length, 1);
        assert.ok(liveFiles[0].includes('view_id="' + replacement.id + '"'));
        const results = wireBlocks(latest.body).filter(block => block.type === 'tool_result');
        assert.deepEqual(results.map(block => block.tool_use_id), [staleId]);
        assert.match(JSON.stringify(results[0]), /VIEW_INSTANCE_REVOKED/);
        assert.ok(!JSON.stringify(results[0]).includes(invocationId));
        const disk = await readDisk(folder);
        assert.deepEqual(disk, { A: 'Original A', B: 'Original B' });
        const journal = await writes();
        assert.equal(journal.length, 0);
        return { requests: run.requests, beforeDiscovery, discovery: { searchId, definition },
            firstB, replacement, rejected, original, disk, writes: journal, history: run.history };
    } finally {
        await run.close();
        await source.dispose();
        const shutdown = await runtime.beginClose().completion;
        assert.equal(shutdown.resourcesReleased, true);
        await writeFile(join(folder, 'shutdown.json'), JSON.stringify(shutdown, null, 2));
    }
}
