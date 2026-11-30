import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TOOL_REQUEST_LIMITS } from '@aotui/core/producer';
import { build } from 'esbuild';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createAppId, createDesktopId } from '../spi/core/id-factory.js';
import type { AppExecutionBackend, AppExecutionEvent, AppExecutionRequest } from '../spi/runtime/execution-backend.js';
import { captureWorkerRequest } from '../spi/worker-protocol/messages.js';

const runtime = fileURLToPath(new URL('../../', import.meta.url));
const identity = { appId: createAppId('node_files'), instanceId: 'first-run' };
let temp: string;
let backend: AppExecutionBackend;

beforeAll(async () => {
    temp = await mkdtemp(join(tmpdir(), 'aotui-node-execution-'));
    const modules = join(temp, 'node_modules', '@aotui');
    await mkdir(modules, { recursive: true });
    await symlink(join(runtime, '..', 'core'), join(modules, 'core'), 'dir');
    await writeFile(join(temp, 'package.json'), '{"type":"module"}');
    await build({
        entryPoints: {
            'worker-runtime/index': join(runtime, 'src/worker-runtime/index.ts'),
            'adapters/node-worker-transport': join(runtime, 'src/adapters/node-worker-transport.ts'),
        },
        outdir: temp, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    });
    const sdk = new URL('../../../sdk/dist/index.js', import.meta.url).href;
    await writeFile(join(temp, 'app.mjs'), `
        import { existsSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { setTimeout } from 'node:timers/promises';
        import { createApp, createView, defineViewType, ref } from ${JSON.stringify(sdk)};

        export default createApp({ app_name: 'node_files', initialize(app) {
            const path = name => join(app.launchConfig.directory, name);
            let enabled = true;
            let version = 1;
            const guide = defineViewType({ name: 'Guide', id: 'guide', staticText: '' });
            const detail = defineViewType()({ name: 'Detail', id: 'detail', multiplicity: 'single',
                tools: {
                    read: {
                        description: 'Read the frozen version',
                        inputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] },
                        enabled: context => context.enabled,
                        execute: ({ context }) => ({ success: true, data: { version: context.version } }),
                    },
                    change: { description: 'Disable reads on the current page', execute() {
                        enabled = false; version++; return { success: publish().ok };
                    } },
                    fault: { description: 'Cause a projection fault', execute() {
                        const result = app.publish(() => { throw new Error('test failure'); });
                        return { success: !result.ok };
                    } },
                    reopen: { description: 'Open a replacement page', execute() {
                        enabled = true; page = createView(detail); return { success: publish().ok };
                    } },
                    size: {
                        description: 'Measure a business input',
                        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
                        execute: ({ input }) => ({ success: true, data: { length: input.text.length } }),
                    },
                    held: { description: 'Hold a business callback', async execute() {
                        writeFileSync(path('entered'), '');
                        while (!existsSync(path('finish'))) await setTimeout(5);
                        writeFileSync(path('terminal'), '');
                        return { success: true, data: { outcome: 'settled' } };
                    } },
                },
                onClose: { execute() {
                    return { success: app.publish(() => [guidePage.frame()]).ok };
                } },
            });
            app.defineViewTypes([guide, detail]);
            const guidePage = createView(guide);
            let page = createView(detail);
            function publish() {
                return app.publish(() => [guidePage.frame(), page.frame({ body: 'detail ' + version,
                    context: { version, enabled },
                    refs: [ref('entries', [version], { scope: 'protected', refType: 'List', itemType: 'Number',
                        schema: { type: 'array', items: { type: 'integer' } },
                    })],
                })]);
            }
            app.signal.addEventListener('abort', () => writeFileSync(path('stopped'), ''), { once: true });
            app.registerLifecycle({ async close() {
                await setTimeout(1);
                writeFileSync(path('cleaned'), existsSync(path('terminal')) ? 'after-terminal' : 'cleaned');
                if (app.launchConfig.failClose) throw new Error('private cleanup details');
            } });
            if (app.launchConfig.leak) setInterval(() => {}, 60_000);
            publish();
        } });
    `);
    ({ nodeWorkerBackend: backend } = await import(pathToFileURL(join(temp, 'adapters', 'node-worker-transport.js')).href));
});

afterAll(async () => {
    if (temp) await rm(temp, { recursive: true, force: true });
});

async function launch(options: { toolsEnabled?: boolean; leak?: boolean; failClose?: boolean; source?: string } = {}) {
    const directory = await mkdtemp(join(temp, 'instance-'));
    const modulePath = options.source === undefined ? join(temp, 'app.mjs') : join(directory, 'app.mjs');
    if (options.source !== undefined) await writeFile(modulePath, options.source);
    const events: AppExecutionEvent[] = [];
    const handle = backend.start({
        ...identity, desktopId: createDesktopId('desk'), installationId: 'test',
        name: 'node_files', modulePath: pathToFileURL(modulePath).href,
        config: { directory, leak: options.leak ?? false, failClose: options.failClose ?? false },
        toolsEnabled: options.toolsEnabled ?? true, timeoutMs: 3_000,
    }, event => events.push(event));
    async function received<K extends AppExecutionEvent['kind']>(kind: K, id?: string) {
        return vi.waitFor(() => {
            const event = events.find(candidate => candidate.kind === kind &&
                (id === undefined || ('id' in candidate && candidate.id === id)));
            expect(event, kind + ' ' + (id ?? '')).toBeDefined();
            return event as Extract<AppExecutionEvent, { kind: K }>;
        }, { timeout: 3_000, interval: 5 });
    }
    function send(request: AppExecutionRequest) { handle.send(request); }
    async function request(request: AppExecutionRequest) {
        send(request);
        return received('reply', request.id);
    }
    async function start() {
        expect(await request({ kind: 'initialize', id: 'init' })).toMatchObject({
            ...identity, status: 'ready',
        });
        return request({ kind: 'open', id: 'open' });
    }
    function invoke(id: string, sampleId: string, name: string, input = {}) {
        return request({ kind: 'invoke', id, sampleId, viewId: 'detail', operation: 'tool',
            tool: { viewType: 'Detail', name }, input });
    }
    function closeView(id: string, sampleId: string) {
        return request({ kind: 'invoke', id, sampleId, viewId: 'detail', operation: 'closeView' });
    }
    return { handle, directory, events, received, send, request, start, invoke, closeView };
}

it('samples the real Worker only on request and binds old tools to their actual opening', async () => {
    const run = await launch();
    try {
        const open = await run.start();
        expect(open).toMatchObject({ status: 'done', viewTypes: expect.arrayContaining([
            { name: 'Guide', id: 'guide', staticText: '' },
        ]), frame: {
            sourceEpoch: 1, views: expect.arrayContaining([{ id: 'guide', type: 'Guide', viewInstanceId: expect.any(String) }]),
            refs: [{ viewId: 'detail', id: 'entries', scope: 'protected', refType: 'List', itemType: 'Number',
                valueSchema: { type: 'array', items: { type: 'integer' } }, value: [1] }],
        } });
        if (open.status !== 'done' || !open.frame) throw new Error('Expected the healthy opening frame');
        const firstDetail = open.frame.views.find(view => view.id === 'detail');
        expect(firstDetail).toBeDefined();
        const missingSample = { terminal: { status: 'rejected', issue: { code: 'SNAPSHOT_UNAVAILABLE' } } };
        expect(await run.invoke('not-opening-sample', 'open', 'read', { n: 1 })).toMatchObject(missingSample);
        expect(await run.request({ kind: 'observe', retain: false, id: 'preview' })).not.toHaveProperty('viewTypes');
        expect(await run.invoke('not-preview-sample', 'preview', 'read', { n: 1 })).toMatchObject(missingSample);
        expect(await run.request({ kind: 'observe', retain: true, id: 'retained' })).toMatchObject({
            status: 'done', frame: open.frame,
        });
        expect(await run.invoke('bad-type', 'retained', 'read', { n: 'invalid' })).toMatchObject({
            terminal: { status: 'rejected', issue: { code: 'E_INVALID_ARGS' } },
        });
        expect(await run.invoke('change', 'retained', 'change')).toMatchObject({
            terminal: { status: 'completed', result: { success: true } },
        });
        expect(await run.request({ kind: 'observe', retain: false, id: 'changed' })).toMatchObject({ frame: { sourceEpoch: 2,
            views: expect.arrayContaining([{ ...firstDetail, body: 'detail 2', tools: expect.not.arrayContaining(['read']) }]),
        } });
        expect(await run.invoke('fault', 'retained', 'fault')).toMatchObject({
            terminal: { status: 'completed', result: { success: true } },
        });
        expect(await run.request({ kind: 'observe', retain: true, id: 'failed' })).toMatchObject({
            status: 'failed', issue: { code: 'SNAPSHOT_INVALID' },
        });
        await vi.waitFor(() => expect(run.events).toEqual(expect.arrayContaining([expect.objectContaining({
            kind: 'update', reason: 'projection_failed', issue: expect.objectContaining({ code: 'SNAPSHOT_INVALID' }),
        })])));
        expect(await run.invoke('original', 'retained', 'read', { n: 1 })).toMatchObject({
            terminal: { status: 'completed', result: { success: true, data: { version: 1 } } },
        });
        expect(await run.invoke('reopen', 'retained', 'reopen')).toMatchObject({
            terminal: { status: 'completed', result: { success: true } },
        });
        expect(await run.invoke('old-opening', 'retained', 'read', { n: 1 })).toMatchObject({
            terminal: { status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } },
        });
        expect(await run.closeView('old-close', 'retained')).toMatchObject({
            terminal: { status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } },
        });
        const reopened = await run.request({ kind: 'observe', retain: true, id: 'reopened' });
        if (reopened.status !== 'done' || !reopened.frame) throw new Error('Expected the new opening');
        expect(reopened.frame.sourceEpoch).toBe(3);
        const newDetail = reopened.frame.views.find(view => view.id === 'detail');
        expect(newDetail?.viewInstanceId).toEqual(expect.any(String));
        expect(newDetail?.viewInstanceId).not.toBe(firstDetail?.viewInstanceId);
        await vi.waitFor(() => expect(run.events).toEqual(expect.arrayContaining([expect.objectContaining({
            kind: 'update', reason: 'projection_recovered',
        })])));
        expect(await run.closeView('new-close', 'reopened')).toMatchObject({ terminal: { status: 'completed' } });
        expect(await run.request({ kind: 'observe', retain: false, id: 'only-guide' })).toMatchObject({
            frame: { views: [{ id: 'guide', type: 'Guide', viewInstanceId: expect.any(String) }] },
        });
        await run.request({ kind: 'close', id: 'close' });
        await run.received('exited');
    } finally { await run.handle.terminate(); }
});

it('applies the fixed toolsEnabled gate to both actual Worker operations', async () => {
    const run = await launch({ toolsEnabled: false });
    try {
        expect(await run.start()).toMatchObject({ status: 'done' });
        expect(await run.request({ kind: 'observe', retain: true, id: 'sample' })).toMatchObject({
            status: 'done', frame: { refs: expect.arrayContaining([expect.objectContaining({ id: 'entries' })]) },
        });
        const denied = { terminal: { status: 'rejected', issue: { code: 'TOOL_EXECUTION_UNAVAILABLE' } } };
        expect(await run.invoke('tool', 'sample', 'held')).toMatchObject(denied);
        expect(await run.closeView('view-close', 'sample')).toMatchObject(denied);
        await run.request({ kind: 'close', id: 'close' });
        await run.received('exited');
    } finally { await run.handle.terminate(); }
});

it('keeps the logical business input limit independent of the Worker envelope', async () => {
    const run = await launch();
    try {
        expect(await run.start()).toHaveProperty('status', 'done');
        expect(await run.request({ kind: 'observe', retain: true, id: 'sample' })).toHaveProperty('status', 'done');
        const maxInputBytes = 4 * 1024 * 1024;
        const length = maxInputBytes - Buffer.byteLength('{"text":""}');
        expect(await run.invoke('full-input', 'sample', 'size', { text: 'x'.repeat(length) })).toMatchObject({
            terminal: { status: 'completed', result: { success: true, data: { length } } },
        });
        expect(await run.invoke('one-byte-over', 'sample', 'size', { text: 'x'.repeat(length + 1) })).toMatchObject({
            terminal: { status: 'rejected', issue: { code: 'E_INVALID_ARGS' } },
        });
        expect(await run.invoke('over-envelope', 'sample', 'size', {
            text: 'x'.repeat(TOOL_REQUEST_LIMITS.maxCanonicalBytes),
        })).toMatchObject({ terminal: { status: 'rejected', issue: { code: 'REF_ARGUMENT_BUDGET_EXCEEDED' } } });
        await run.request({ kind: 'close', id: 'close' });
        await run.received('exited');
    } finally { await run.handle.terminate(); }
});

it('freezes the detached Worker request and validates the actual encoded input', () => {
    const sender = {
        ...identity, kind: 'invoke', id: 'work', sampleId: 'retained', viewId: 'detail', operation: 'tool',
        tool: { viewType: 'Detail', name: 'size' }, input: { lines: [{ text: '汉字\n' }] },
    };
    const received = structuredClone(sender);
    expect(captureWorkerRequest(received)).toBe(received);
    expect(Object.isFrozen(received.input.lines[0])).toBe(true);
    expect(Object.isFrozen(sender.input.lines[0])).toBe(false);
    expect(captureWorkerRequest({ ...sender, effectiveArgs: sender.input })).toBeUndefined();
    expect(captureWorkerRequest({ ...sender, kind: 'VIEW_TOOL_INVOKE' })).toBeUndefined();

    // Each newline occupies two UTF-8 bytes in the JSON envelope.
    const available = TOOL_REQUEST_LIMITS.maxCanonicalBytes - Buffer.byteLength(JSON.stringify({
        ...sender, input: { text: '' },
    }));
    const text = '\n'.repeat(Math.floor(available / 2)) + 'x'.repeat(available % 2);
    expect(captureWorkerRequest({ ...sender, input: { text } })).toBeDefined();
    expect(captureWorkerRequest({ ...sender, input: { text: text + 'x' } })).toBeUndefined();
});

it('keeps entered work after releaseSample and joins its terminal before cleanup and exit', async () => {
    const run = await launch();
    try {
        await run.start();
        await run.request({ kind: 'observe', retain: true, id: 'held-sample' });
        const business = run.invoke('business', 'held-sample', 'held');
        await vi.waitFor(() => readFile(join(run.directory, 'entered')), { timeout: 3_000, interval: 5 });
        expect(await run.invoke('overlap', 'held-sample', 'held')).toMatchObject({
            terminal: { status: 'rejected', issue: { code: 'INVOCATION_BUSY' } },
        });
        run.send({ kind: 'releaseSample', id: 'held-sample' });
        run.send({ kind: 'releaseSample', id: 'held-sample' });
        expect(await run.invoke('released', 'held-sample', 'held')).toMatchObject({
            terminal: { status: 'rejected', issue: { code: 'SNAPSHOT_UNAVAILABLE' } },
        });
        expect(await run.request({ kind: 'stop', id: 'stop' })).toMatchObject({ status: 'done' });
        await expect(readFile(join(run.directory, 'stopped'))).resolves.toBeDefined();
        run.send({ kind: 'close', id: 'close' });
        await expect(readFile(join(run.directory, 'cleaned'))).rejects.toHaveProperty('code', 'ENOENT');
        await writeFile(join(run.directory, 'finish'), '');
        expect(await business).toMatchObject({ terminal: { status: 'completed',
            result: { success: true, data: { outcome: 'settled' } } } });
        expect(await run.received('reply', 'close')).toMatchObject({ status: 'done', cleanup: { status: 'completed' } });
        await expect(readFile(join(run.directory, 'cleaned'), 'utf8')).resolves.toBe('after-terminal');
        await run.received('exited');
        expect(run.events.filter(event => event.kind === 'channelEnded' || event.kind === 'exited').map(event => event.kind))
            .toEqual(['channelEnded', 'exited']);
    } finally { await run.handle.terminate(); }
});

it('reports a cleanup failure and a drained channel while a Worker still keeps a real resource', async () => {
    const run = await launch({ leak: true, failClose: true });
    try {
        expect(await run.start()).toHaveProperty('status', 'done');
        expect(await run.request({ kind: 'close', id: 'close' })).toMatchObject({
            status: 'failed', cleanup: { status: 'failed', issue: { code: 'APP_CLEANUP_FAILED' } },
        });
        await run.received('channelEnded');
        expect(run.events.some(event => event.kind === 'exited')).toBe(false);
        await run.handle.terminate();
        await run.received('exited');
    } finally { await run.handle.terminate(); }
});

it.each([
    { factory: { initialize: null }, code: 'APP_INVALID_EXPORT' },
    { factory: { toolAuthoringProtocol: 'view-type-tools-v9', appLifecycleSupport: 'app-lifecycle-v4' }, code: 'APP_AUTHORING_PROTOCOL_UNSUPPORTED' },
    { factory: { toolAuthoringProtocol: 'view-type-tools-v10', appLifecycleSupport: 'app-lifecycle-v3' }, code: 'APP_LIFECYCLE_UNSUPPORTED' },
    { factory: { toolAuthoringProtocol: 'view-type-tools-v10', appLifecycleSupport: 'app-lifecycle-v4', app_name: 'different' }, code: 'APP_IDENTITY_MISMATCH' },
])('rejects an incompatible factory with $code and releases an uninitialized Worker', async ({ factory, code }) => {
    const run = await launch({ source: `
        export default { app_name: 'node_files', initialize() { throw new Error('must not run'); }, ...${JSON.stringify(factory)} };
    ` });
    try {
        expect(await run.request({ kind: 'initialize', id: 'init' })).toMatchObject({ status: 'failed', issue: { code } });
        expect(await run.request({ kind: 'close', id: 'close' })).toMatchObject({ status: 'done', cleanup: { status: 'not-required' } });
        await run.received('exited');
    } finally { await run.handle.terminate(); }
});

it('preserves the first startup failure and cleans up its partially initialized App', async () => {
    const run = await launch({ source: `
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        export default {
            app_name: 'node_files', appLifecycleSupport: 'app-lifecycle-v4', toolAuthoringProtocol: 'view-type-tools-v10',
            initialize(context) {
                context.appLifecycle.register({ close() {
                    writeFileSync(join(context.launchConfig.directory, 'partial-cleanup'), '');
                } });
                throw Object.assign(new Error('Workspace path missing'), { path: 'config.workspace' });
            },
        };
    ` });
    try {
        const failure = await run.start();
        expect(failure).toMatchObject({ status: 'failed', issue: {
            code: 'E_OPEN_FAILED', message: expect.stringContaining('Workspace path missing'), path: 'config.workspace',
        } });
        expect(await run.request({ kind: 'close', id: 'close' })).toMatchObject({ status: 'done', cleanup: { status: 'completed' } });
        await expect(readFile(join(run.directory, 'partial-cleanup'))).resolves.toBeDefined();
        await run.received('exited');
    } finally { await run.handle.terminate(); }
});
