import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

const [mode, folder] = process.argv.slice(2);
assert.ok(mode === 'pure' || mode === 'standard');
if (mode === 'pure') registerHooks({ resolve(specifier, context, next) {
    const result = next(specifier, context);
    assert.ok(!result.url.includes('/@aotui/runtime/dist/adapters/'), result.url);
    return result;
} });
const stdout = process.stdout.write;
const exitCode = process.exitCode;
const signals = ['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal));
const { createRuntime } = await import('@aotui/runtime');
const { runStdio } = await import('@aotui/runtime/stdio');
const serve = mode === 'pure' ? runStdio : (await import('@aotui/runtime/adapters')).runStandardStdio;

const viewName = '同名 <& " [file]\n\u001b';
const valueSchema = { type: 'string' };
const declarations = [{ name: 'File', id: 'file', multiplicity: 'single', contextual: false, hasClose: false,
    tools: [{ name: 'edit', description: 'Edit file.', inputSchema: { type: 'object',
        properties: { text: valueSchema }, required: ['text'], additionalProperties: false } }] }];

function instance(key) {
    const file = join(folder, key + '-' + mode + '.txt');
    let opens = 0, exits = 0, closes = 0;
    const backend = { start(launch, emit) {
        ++opens;
        const { appId, instanceId } = launch;
        let body = key, epoch = 1;
        const frame = () => ({ sourceEpoch: epoch,
            views: [{ id: 'file', type: 'File', viewInstanceId: 'm:1', name: viewName, body, tools: ['edit'], canClose: false }],
            refs: [{ viewId: 'file', id: 'text', scope: 'public', valueSchema, value: body }],
        });
        return { send(request) {
            const reply = result => emit({ kind: 'reply', id: request.id, appId, instanceId, ...result });
            switch (request.kind) {
                case 'initialize': return reply({ status: 'ready' });
                case 'open': return reply({ status: 'done', frame: frame(), viewTypes: declarations });
                case 'observe': return reply({ status: 'done', frame: frame() });
                case 'invoke':
                    assert.equal(request.viewInstanceId, 'm:1');
                    body = request.input.text;
                    ++epoch;
                    appendFileSync(file, body + '\n');
                    return reply({ status: 'tool', terminal: { status: 'completed', result: { success: true, data: { body } } } });
                case 'stop': return reply({ status: 'done' });
                case 'close': return reply({ status: 'done', cleanup: { status: 'completed' } });
                default: assert.fail(request.kind);
            }
        }, terminate() {
            ++exits;
            emit({ kind: 'exited' });
        } };
    } };
    const runtime = createRuntime({ executionBackends: { writer: backend } });
    const input = new PassThrough(), output = new PassThrough();
    const streamErrors = [];
    output.on('error', error => streamErrors.push(error.message));
    const completion = serve({
        runtime: { createDesktop: runtime.createDesktop.bind(runtime), getDesktop: runtime.getDesktop.bind(runtime),
            beginClose: () => { ++closes; return runtime.beginClose(); } },
        input, output,
    });
    const pending = new Map();
    const reader = createInterface({ input: output });
    reader.on('line', line => {
        const reply = JSON.parse(line);
        assert.ok(pending.has(reply.id), line);
        pending.get(reply.id)(reply);
        pending.delete(reply.id);
    });
    let id = 0;
    function request(method, params = {}) {
        const requestId = ++id;
        return new Promise(resolve => {
            pending.set(requestId, resolve);
            input.write(JSON.stringify({ id: requestId, method, params }) + '\n');
        });
    }
    return { input, output, reader, completion, streamErrors, file, request, counts: () => ({ opens, exits, closes }),
        async call(method, params) {
            const reply = await request(method, params);
            assert.ok(!reply.error, JSON.stringify(reply));
            return reply.result;
        },
    };
}

const hello = { protocol: 'aotui-stdio', majorVersion: 8 };
async function exercise(client, text) {
    if (mode === 'pure') {
        const unsupported = await client.request('initialize', { ...hello, capabilities: { required: ['standard-presentation'] } });
        assert.equal(unsupported.error.code, 'PROTOCOL_UNSUPPORTED');
    }
    const helloReply = await client.call('initialize', { ...hello, capabilities: { optional: ['standard-presentation'] } });
    assert.deepEqual(helloReply.capabilities, mode === 'pure' ? [] : ['standard-presentation']);
    await client.call('registerApp', { installationId: 'writer', name: 'writer', backend: 'writer' });
    const [entry] = await client.call('listApps');
    const app = await client.call('openApp', { installationId: entry.installationId, registrationId: entry.registrationId });
    const { turnId } = await client.call('beginTurn');
    const sampled = await client.call('observe', { turnId, apps: [app.app] });
    assert.equal(sampled.apps[0].status, 'observed');
    const { tools, views } = sampled.apps[0].observation;
    const [{ id: viewId, viewInstanceId, name }] = views;
    assert.equal(name, viewName);
    const { appId, instanceId } = app;
    if (mode === 'pure') {
        for (const [method, params] of [
            ['presentTurn', { turnId }], ['adoptTurn', { turnId, presentation: {} }], ['invokeNative', { turnId }],
        ]) assert.equal((await client.request(method, params)).error.code, 'PROTOCOL_UNSUPPORTED');
        const selected = { appId, instanceId, views: [{ viewId, toolIds: [tools[0].id] }], refs: [{ viewId, refId: 'text' }], closeViewIds: [] };
        assert.equal((await client.call('adoptTurn', { turnId, selection: { apps: [selected] } })).status, 'adopted');
    } else {
        const catalog = [{ installationId: entry.installationId, registrationId: entry.registrationId }];
        const apps = [{ appId, instanceId, views: [{ viewInstanceId, kind: 'omitted' }] }];
        const omitted = await client.call('presentTurn', { turnId, apps, catalog, capabilities: [] });
        assert.deepEqual(omitted.views, []);
        assert.ok(omitted.desktop.includes('view_name: "同名 &lt;&amp; &quot; &#91;file&#93;&#10;'));
        assert.ok(!omitted.tools.some(tool => tool.toolId));
        const ready = await client.call('presentTurn', { turnId, apps: [{ appId, instanceId, views: [] }], catalog, capabilities: [] });
        assert.ok(ready.views[0].content.includes('view_name="同名 &lt;&amp; &quot; [file]&#10;'));
        assert.ok(!ready.desktop.includes(entry.registrationId));
        assert.equal((await client.call('adoptTurn', { turnId, presentation: ready.adoption })).status, 'adopted');
    }
    const address = appId + '.' + viewId + '.text';
    assert.deepEqual(await client.call('inspectRef', { turnId, address, mode: 'schema' }),
        { status: 'ready', schema: valueSchema, path: [] });
    const receipt = mode === 'pure'
        ? await client.call('invoke', { turnId, kind: 'tool', appId, viewId, toolId: tools[0].id, invocationId: 'write', args: { text } })
        : (await client.call('invokeNative', { turnId, name: appId + '-File-edit', callId: 'write', args: { args: { text } } })).result;
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.result.data.body, text);
    assert.equal(readFileSync(client.file, 'utf8'), text + '\n');
    assert.deepEqual(await client.call('releaseTurn', { turnId }), { cleanupIssues: [] });
}

const first = instance('first'), second = instance('second');
await exercise(first, 'written on first');
first.reader.close();
first.output.destroy(new Error('test output failure'));
first.input.end();
assert.equal((await first.completion).resourcesReleased, true);
assert.deepEqual(first.counts(), { opens: 1, exits: 1, closes: 1 });
assert.deepEqual(first.streamErrors, ['test output failure']);
assert.equal(first.input.listenerCount('data'), 0);
assert.equal(first.output.listenerCount('error'), 1);
await exercise(second, 'written on second');
const shutdown = await second.call('shutdown');
assert.equal(shutdown.status, 'settled');
assert.deepEqual(await second.completion, shutdown.report);
assert.deepEqual(second.counts(), { opens: 1, exits: 1, closes: 1 });
assert.equal(second.output.destroyed, false);
assert.equal(second.input.destroyed, false);
assert.equal(process.stdout.write, stdout);
assert.equal(process.exitCode, exitCode);
assert.deepEqual(['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal)), signals);
second.reader.close();
console.log(JSON.stringify({ mode, first: first.counts(), second: second.counts(), closeReport: shutdown.report }));
