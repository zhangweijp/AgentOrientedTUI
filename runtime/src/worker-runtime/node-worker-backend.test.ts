import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WORKER_MESSAGE_LIMITS } from '../transport/worker-message-capture.js';
import { build } from 'esbuild';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createRuntime } from '../index.js';
import { createAppId, createDesktopId } from '../spi/core/id-factory.js';
import type { AppExecutionBackend, AppExecutionRequest } from '../spi/runtime/execution-backend.js';
import type { TransportEvent } from '../transport/execution-transport.js';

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
            'transport/node-worker-transport': join(runtime, 'src/transport/node-worker-transport.ts'),
        },
        outdir: temp, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    });
    const sdk = new URL('../../../sdk/dist/index.js', import.meta.url).href;
    await writeFile(join(temp, 'app.mjs'), `
        import { existsSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { setTimeout } from 'node:timers/promises';
        import { createApp, defineViewType } from ${JSON.stringify(sdk)};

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
                        enabled: ({ context }) => context.enabled,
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
                        enabled = true; opening++; return { success: publish().ok };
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
                    return { success: app.publish(() => [guide.frame()]).ok };
                } },
            });
            app.defineViewTypes([guide, detail]);
            let opening = 1;
            function publish() {
                return app.publish(() => [guide.frame(), detail.frame(({ ref }) => {
                    ref('entries', [version], {
                        schema: { type: 'array', items: { type: 'integer' } },
                    });
                    return { key: String(opening), body: 'detail ' + version, context: { version, enabled } };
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
    ({ nodeWorkerBackend: backend } = await import(pathToFileURL(join(temp, 'transport', 'node-worker-transport.js')).href));
});

afterAll(async () => {
    if (temp) await rm(temp, { recursive: true, force: true });
});

async function launch(options: { toolsEnabled?: boolean; leak?: boolean; failClose?: boolean; source?: string } = {}) {
    const directory = await mkdtemp(join(temp, 'instance-'));
    const modulePath = options.source === undefined ? join(temp, 'app.mjs') : join(directory, 'app.mjs');
    if (options.source !== undefined) await writeFile(modulePath, options.source);
    const events: TransportEvent[] = [];
    const handle = backend.start({
        ...identity, desktopId: createDesktopId('desk'), installationId: 'test',
        name: 'node_files', modulePath: pathToFileURL(modulePath).href,
        config: { directory, leak: options.leak ?? false, failClose: options.failClose ?? false },
        toolsEnabled: options.toolsEnabled ?? true, timeoutMs: 3_000,
    }, event => events.push(event));
    async function received<K extends TransportEvent['kind']>(kind: K, id?: string) {
        return vi.waitFor(() => {
            const event = events.find(candidate => candidate.kind === kind &&
                (id === undefined || ('id' in candidate && candidate.id === id)));
            expect(event, kind + ' ' + (id ?? '')).toBeDefined();
            return event as Extract<TransportEvent, { kind: K }>;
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
    function opening(observationId: string) {
        const reply = events.find(event => event.kind === 'reply' && event.id === observationId);
        if (reply?.kind !== 'reply' || reply.status !== 'done') throw Error('Missing observation');
        const page = reply.frame?.views.find(view => view.id === 'detail');
        if (!page || !('context' in page) || !page.context) throw Error('Missing original contextual page');
        return { viewId: page.id, viewInstanceId: page.viewInstanceId, viewType: page.type, context: page.context };
    }
    function invoke(id: string, observationId: string, name: string, input = {}) {
        return request({ kind: 'invoke', id, ...opening(observationId), operation: 'tool', tool: name, input });
    }
    function closeView(id: string, observationId: string) {
        return request({ kind: 'invoke', id, ...opening(observationId), operation: 'closeView' });
    }
    return { handle, directory, events, received, send, request, start, invoke, closeView, opening };
}

it('samples the real Worker only on request and binds old tools to their actual opening', async () => {
    const run = await launch();
    try {
        const open = await run.start();
        expect(open).toMatchObject({ status: 'done', viewTypes: expect.arrayContaining([
            { name: 'Guide', id: 'guide', staticText: '' },
        ]), frame: {
            sourceEpoch: 1, views: expect.arrayContaining([{ id: 'guide', type: 'Guide', viewInstanceId: expect.any(String) }]),
            refs: [{ viewId: 'detail', id: 'entries',
                valueSchema: { type: 'array', items: { type: 'integer' } }, value: [1] }],
        } });
        if (open.status !== 'done' || !open.frame) throw new Error('Expected the healthy opening frame');
        const firstDetail = open.frame.views.find(view => view.id === 'detail');
        expect(firstDetail).toBeDefined();
        expect(await run.request({ kind: 'observe', id: 'preview' })).not.toHaveProperty('viewTypes');
        expect(await run.request({ kind: 'observe', id: 'bad-observe', retain: true } as unknown as AppExecutionRequest))
            .toMatchObject({ status: 'failed', issue: { code: 'APP_PROTOCOL_INVALID' } });
        expect(await run.request({ kind: 'invoke', id: 'bad-legacy', ...run.opening('open'),
            operation: 'tool', tool: 'read', input: { n: 1 }, sampleId: 'legacy' } as unknown as AppExecutionRequest))
            .toMatchObject({ terminal: { status: 'rejected', issue: { code: 'E_INVALID_ARGS' } } });
        expect(await run.request({ kind: 'observe', id: 'retained' })).toMatchObject({
            status: 'done', frame: open.frame,
        });
        expect(await run.invoke('bad-type', 'retained', 'read', { n: 'invalid' })).toMatchObject({
            terminal: { status: 'rejected', issue: { code: 'E_INVALID_ARGS' } },
        });
        expect(await run.invoke('change', 'retained', 'change')).toMatchObject({
            terminal: { status: 'completed', result: { success: true } },
        });
        expect(await run.request({ kind: 'observe', id: 'changed' })).toMatchObject({ frame: { sourceEpoch: 2,
            views: expect.arrayContaining([{ ...firstDetail, body: 'detail 2', context: { version: 2, enabled: false }, tools: expect.not.arrayContaining(['read']) }]),
        } });
        expect(await run.invoke('fault', 'retained', 'fault')).toMatchObject({
            terminal: { status: 'completed', result: { success: true } },
        });
        expect(await run.request({ kind: 'observe', id: 'failed' })).toMatchObject({
            status: 'projection_failed', sourceEpoch: 2, issue: { code: 'SNAPSHOT_INVALID' },
        });
        await vi.waitFor(() => expect(run.events).toEqual(expect.arrayContaining([expect.objectContaining({
            kind: 'update', reason: 'projection_failed', sourceEpoch: 2, issue: expect.objectContaining({ code: 'SNAPSHOT_INVALID' }),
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
        const reopened = await run.request({ kind: 'observe', id: 'reopened' });
        if (reopened.status !== 'done' || !reopened.frame) throw new Error('Expected the new opening');
        expect(reopened.frame.sourceEpoch).toBe(3);
        const newDetail = reopened.frame.views.find(view => view.id === 'detail');
        expect(newDetail?.viewInstanceId).toEqual(expect.any(String));
        expect(newDetail?.viewInstanceId).not.toBe(firstDetail?.viewInstanceId);
        await vi.waitFor(() => expect(run.events).toEqual(expect.arrayContaining([expect.objectContaining({
            kind: 'update', reason: 'projection_recovered',
        })])));
        expect(await run.closeView('new-close', 'reopened')).toMatchObject({ terminal: { status: 'completed' } });
        expect(await run.request({ kind: 'observe', id: 'only-guide' })).toMatchObject({
            frame: { views: [{ id: 'guide', type: 'Guide', viewInstanceId: expect.any(String) }] },
        });
        await run.request({ kind: 'close', id: 'close' });
        await run.received('exited');
    } finally { await run.handle.terminate(); }
});

it.each([
    { status: 'projection_failed', issue: { code: 'SNAPSHOT_INVALID', message: 'Missing epoch' } },
    { status: 'failed', issue: false },
    { status: 'unrecognized' },
])('rejects a malformed $status open reply before a later success from the same Worker', async malformed => {
    const directory = await mkdtemp(join(temp, 'malformed-open-'));
    const modulePath = join(directory, 'app.mjs');
    await writeFile(modulePath, `
        export default { app_name: 'node_files', connect(send) {
            let identity;
            return packet => {
                const { type, id } = packet;
                if (type === 'hello') return send(packet);
                if (type === 'initialize') {
                    identity = { appId: packet.appId, instanceId: packet.instanceId };
                    return send({ type: 'reply', id, ...identity, status: 'ready' });
                }
                if (type === 'open') {
                    send({ type: 'reply', id, ...identity, ...${JSON.stringify(malformed)} });
                    return send({ type: 'reply', id, ...identity, status: 'done',
                        frame: { sourceEpoch: 1, views: [], refs: [] }, viewTypes: [] });
                }
                if (type === 'stop') return send({ type: 'reply', id, ...identity, status: 'done' });
                if (type === 'close') return send({ type: 'reply', id, ...identity, status: 'done',
                    cleanup: { status: 'not-required' } });
            };
        } };
    `);
    const runtime = createRuntime({ executionBackends: { fixture: {
        start(launch, emit) { return backend.start({ ...launch, modulePath: pathToFileURL(modulePath).href }, emit); },
    } }, worker: { timeoutMs: 3000 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'fixture', name: 'node_files', backend: 'fixture' });
        await expect(desktop.openApp('fixture')).rejects.toMatchObject({
            code: 'INSTALL_FAILED', cause: { code: 'APP_PROTOCOL_INVALID' }, closeReport: { resourcesReleased: true },
        });
        expect(desktop.listApps()).toMatchObject([{ status: 'registered' }]);
    } finally { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
});

it('applies the fixed toolsEnabled gate to both actual Worker operations', async () => {
    const run = await launch({ toolsEnabled: false });
    try {
        expect(await run.start()).toMatchObject({ status: 'done' });
        expect(await run.request({ kind: 'observe', id: 'sample' })).toMatchObject({
            status: 'done', frame: { refs: expect.arrayContaining([expect.objectContaining({ id: 'entries' })]) },
        });
        const denied = { terminal: { status: 'rejected', issue: { code: 'TOOL_EXECUTION_UNAVAILABLE' } } };
        expect(await run.invoke('tool', 'sample', 'held')).toMatchObject(denied);
        expect(await run.closeView('view-close', 'sample')).toMatchObject(denied);
        await run.request({ kind: 'close', id: 'close' });
        await run.received('exited');
    } finally { await run.handle.terminate(); }
});

it('admits data above the retired input quota and rejects a real Worker allocation overflow before dispatch', async () => {
    const run = await launch();
    try {
        expect(await run.start()).toHaveProperty('status', 'done');
        const length = 5 * 1024 * 1024;
        expect(await run.invoke('large-input', 'open', 'size', { text: 'x'.repeat(length) })).toMatchObject({
            terminal: { status: 'completed', result: { success: true, data: { length } } },
        });
        expect(await run.invoke('over-envelope', 'open', 'size', {
            text: 'x'.repeat(WORKER_MESSAGE_LIMITS.maxApproxBytes + 1),
        })).toMatchObject({ terminal: { status: 'rejected', issue: { code: 'REF_ARGUMENT_BUDGET_EXCEEDED' } } });
        await run.request({ kind: 'close', id: 'close' });
        await run.received('exited');
    } finally { await run.handle.terminate(); }
});

it('sends detached input and rejects an invalid outgoing context on the real Worker', async () => {
    const run = await launch();
    try {
        await run.start();
        const input = { text: '汉字\n' };
        const measuring = run.invoke('work', 'open', 'size', input);
        input.text = 'changed after send';
        expect(await measuring).toMatchObject({ terminal: { status: 'completed', result: { data: { length: 3 } } } });
        expect(await run.request({ kind: 'invoke', id: 'invalid-context', ...run.opening('open'),
            operation: 'tool', tool: 'size', input, context: [] } as unknown as AppExecutionRequest))
            .toMatchObject({ terminal: { status: 'rejected', issue: { code: 'E_INVALID_ARGS' } } });
        await run.request({ kind: 'close', id: 'close' });
        await run.received('exited');
    } finally { await run.handle.terminate(); }
});

it('reports a correlated reply delivery failure outside the App channel and accepts the later terminal', async () => {
    const run = await launch({ source: `
        import { existsSync } from 'node:fs';
        import { setTimeout } from 'node:timers/promises';
        import { join } from 'node:path';
        import app from ${JSON.stringify(pathToFileURL(join(temp, 'app.mjs')).href)};
        export default { app_name: app.app_name, connect(send) {
            let folder;
            const receive = app.connect(packet => {
                if (packet.type !== 'reply' || packet.status !== 'tool') return send(packet);
                send({ ...packet, oversized: 'x'.repeat(${WORKER_MESSAGE_LIMITS.maxApproxBytes + 1}) });
                void (async () => {
                    while (!existsSync(join(folder, 'deliver'))) await setTimeout(5);
                    send(packet);
                })();
            });
            return packet => {
                if (packet.type === 'initialize') folder = packet.config.directory;
                receive(packet);
            };
        }};
    ` });
    try {
        await run.start();
        await writeFile(join(run.directory, 'finish'), '');
        const business = run.invoke('held-delivery', 'open', 'held');
        const failed = await run.received('waitFailed', 'held-delivery');
        expect(failed).toMatchObject({ ...identity, issue: { code: 'TRANSPORT_MESSAGE_TOO_LARGE' } });
        await expect(readFile(join(run.directory, 'terminal'), 'utf8')).resolves.toBe('');
        expect(run.events.filter(event => event.kind === 'reply' && event.id === 'held-delivery')).toHaveLength(0);
        await writeFile(join(run.directory, 'deliver'), '');
        expect(await business).toMatchObject({ status: 'tool', terminal: { status: 'completed' } });
        await run.request({ kind: 'close', id: 'close' });
        await run.received('exited');
    } finally { await run.handle.terminate(); }
});

it('keeps entered work across stop and joins its terminal before cleanup and exit', async () => {
    const run = await launch();
    try {
        await run.start();
        await run.request({ kind: 'observe', id: 'held-sample' });
        const business = run.invoke('business', 'held-sample', 'held');
        await vi.waitFor(() => readFile(join(run.directory, 'entered')), { timeout: 3_000, interval: 5 });
        expect(await run.invoke('overlap', 'held-sample', 'held')).toMatchObject({
            terminal: { status: 'rejected', issue: { code: 'INVOCATION_BUSY' } },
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
    ["{ app_name: 'node_files', initialize() {} }", 'APP_INVALID_EXPORT'],
    ["{ app_name: 'node_files', connect() {} }", 'APP_INVALID_EXPORT'],
    ["{ app_name: 'different', connect() { throw Error('must not enter'); } }", 'APP_IDENTITY_MISMATCH'],
    ["{ app_name: 'node_files', connect(send) { return () => send({ type:'hello', protocol:'aotui-app', major:4 }); } }", 'PROTOCOL_UNSUPPORTED'],
    ["{ app_name: 'node_files', connect(send) { return () => send({ type:'hello', protocol:'aotui-app', major:5 }); } }", 'PROTOCOL_UNSUPPORTED'],
])('rejects an incompatible factory with %s and releases an uninitialized Worker', async (factory, code) => {
    const run = await launch({ source: 'export default ' + factory });
    try {
        run.send({ kind: 'initialize', id: 'init' });
        expect(await run.received('waitFailed', 'init')).toMatchObject({ error: { code } });
        expect(await run.request({ kind: 'close', id: 'close' })).toMatchObject({ status: 'done', cleanup: { status: 'not-required' } });
        await run.received('exited');
    } finally { await run.handle.terminate(); }
});

it('preserves the first startup failure and cleans up its partially initialized App', async () => {
    const run = await launch({ source: `
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { createApp } from ${JSON.stringify(new URL('../../../sdk/dist/index.js', import.meta.url).href)};
        export default createApp({
            app_name: 'node_files',
            initialize(context) {
                context.registerLifecycle({ close() {
                    writeFileSync(join(context.launchConfig.directory, 'partial-cleanup'), '');
                } });
                throw Object.assign(new Error('Workspace path missing'), { path: 'config.workspace' });
            },
        });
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

it.each([false, true])('settles a stop during startup with author entry %s', async entered => {
    const sdk = new URL('../../../sdk/dist/index.js', import.meta.url).href;
    const run = await launch({ source: `
        import { appendFileSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { createApp } from ${JSON.stringify(sdk)};
        export default createApp({ app_name: 'node_files', async initialize(app) {
            const dir = app.launchConfig.directory;
            writeFileSync(join(dir, 'entered'), '');
            await new Promise(resolve => app.signal.addEventListener('abort', resolve, {once: true}));
            app.registerLifecycle({close() { appendFileSync(join(dir, 'cleanup'), 'once'); }});
        }});
    ` });
    try {
        expect(await run.request({ kind: 'initialize', id: 'init' })).toHaveProperty('status', 'ready');
        if (entered) {
            run.send({ kind: 'open', id: 'opening' });
            await vi.waitFor(() => readFile(join(run.directory, 'entered')));
        }
        expect(await run.request({ kind: 'stop', id: 'stop' })).toHaveProperty('status', 'done');
        const result = entered ? await run.received('reply', 'opening') : await run.request({ kind: 'open', id: 'opening' });
        expect(result).toMatchObject({ status: 'failed', issue: { code: 'APP_STOPPED' } });
        expect(await run.request({ kind: 'close', id: 'close' })).toMatchObject({
            status: 'done', cleanup: { status: entered ? 'completed' : 'not-required' },
        });
        await run.received('exited');
        if (entered) expect(await readFile(join(run.directory, 'cleanup'), 'utf8')).toBe('once');
        else await expect(readFile(join(run.directory, 'entered'))).rejects.toHaveProperty('code', 'ENOENT');
    } finally { await run.handle.terminate(); }
});

it('frees observe slots immediately on Worker reply delivery failure and discards late replies for the failed ID', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-n1-worker-'));
    const appPath = join(folder, 'oversized-observe.mjs');
    await writeFile(appPath, `
        export default {
            app_name: 'raw_observe',
            connect(send) {
                let appId, instanceId;
                let observes = 0;
                const viewTypes = [{ name: 'Page', id: 'page', multiplicity: 'single', contextual: false, hasClose: false, tools: [] }];
                const frame = (epoch, body) => ({
                    sourceEpoch: epoch, refs: [],
                    views: [{ id: 'page', type: 'Page', viewInstanceId: 'm:1', name: 'Page', body, tools: [], canClose: false }],
                });
                return packet => {
                    if (packet.type === 'hello') return send({ type: 'hello', protocol: 'aotui-app', major: 8, capabilities: [], requires: [] });
                    if (packet.type === 'initialize') {
                        appId = packet.appId; instanceId = packet.instanceId;
                        return send({ type: 'reply', id: packet.id, appId, instanceId, status: 'ready' });
                    }
                    if (packet.type === 'open') {
                        return send({ type: 'reply', id: packet.id, appId, instanceId, status: 'done', frame: frame(1, 'initial'), viewTypes });
                    }
                    if (packet.type === 'observe') {
                        observes++;
                        if (observes <= 4) {
                            return send({ type: 'reply', id: packet.id, appId, instanceId, status: 'done',
                                frame: frame(observes + 1, 'x'.repeat(${WORKER_MESSAGE_LIMITS.maxApproxBytes + 1})) });
                        }
                        if (observes === 5) {
                            return send({ type: 'reply', id: packet.id, appId, instanceId, status: 'done', frame: frame(6, 'recovered-5') });
                        }
                        if (observes === 6) {
                            send({ type: 'reply', id: packet.id, appId, instanceId, status: 'done',
                                frame: frame(7, 'x'.repeat(${WORKER_MESSAGE_LIMITS.maxApproxBytes + 1})) });
                            // Deliberately send a late valid frame reusing the already-failed observe ID.
                            setTimeout(() => {
                                send({ type: 'reply', id: packet.id, appId, instanceId, status: 'done',
                                    frame: frame(99, 'stale-late-reply') });
                            }, 15);
                            return;
                        }
                        return send({ type: 'reply', id: packet.id, appId, instanceId, status: 'done', frame: frame(8, 'recovered-7') });
                    }
                    if (packet.type === 'stop') return send({ type: 'reply', id: packet.id, appId, instanceId, status: 'done' });
                    if (packet.type === 'close') return send({ type: 'reply', id: packet.id, appId, instanceId, status: 'done', cleanup: { status: 'completed' } });
                };
            },
        };
    `, 'utf8');
    const runtime = createRuntime({ worker: { timeoutMs: 1_000 }, executionBackends: { node: backend } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'raw', name: 'raw_observe', modulePath: appPath, backend: 'node' });
        const app = await desktop.openApp('raw');

        for (let i = 0; i < 4; i++) {
            const turn = desktop.beginTurn();
            try {
                const observed = await turn.observe([app]);
                expect(observed).toMatchObject({
                    status: 'observed',
                    apps: [{ status: 'rejected', issue: { code: 'TRANSPORT_MESSAGE_TOO_LARGE' } }],
                });
            } finally { expect(turn.release()).toEqual([]); }
        }

        // Wait past both the late reply (15ms) and the full worker.timeoutMs (1000ms) to confirm
        // no stale timedOut slot remains and the late reply for the 4th observe ID was discarded.
        await new Promise(resolve => setTimeout(resolve, 1_100));

        const fifthTurn = desktop.beginTurn();
        try {
            const observed = await fifthTurn.observe([app]);
            expect(observed).toMatchObject({
                status: 'observed',
                apps: [{ status: 'observed', observation: { views: [{ body: 'recovered-5' }] } }],
            });
        } finally { expect(fifthTurn.release()).toEqual([]); }

        // 6th observe fails with oversized reply and emits a late valid reply for that same ID;
        // the late reply must be discarded (never advancing epoch to 99 or installing stale-late-reply).
        expect(await app.preview()).toMatchObject({ status: 'rejected', issue: { code: 'TRANSPORT_MESSAGE_TOO_LARGE' } });
        await new Promise(resolve => setTimeout(resolve, 60));
        expect(await app.preview()).toMatchObject({ status: 'previewed', views: [{ body: 'recovered-7' }] });
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        await rm(folder, { recursive: true, force: true });
    }
}, 15_000);

it('retains the four observe slots when Worker receive() throws on request delivery until late replies arrive', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-n1-req-'));
    const appPath = join(folder, 'throw-receive.mjs');
    await writeFile(appPath, `
        export default {
            app_name: 'throw_receive',
            connect(send) {
                let appId, instanceId;
                let observes = 0;
                const deferred = [];
                const viewTypes = [{ name: 'Page', id: 'page', multiplicity: 'single', contextual: false, hasClose: false, tools: [] }];
                const frame = (epoch, body) => ({
                    sourceEpoch: epoch, refs: [],
                    views: [{ id: 'page', type: 'Page', viewInstanceId: 'm:1', name: 'Page', body, tools: [], canClose: false }],
                });
                return packet => {
                    if (packet.type === 'hello') return send({ type: 'hello', protocol: 'aotui-app', major: 8, capabilities: [], requires: [] });
                    if (packet.type === 'initialize') {
                        appId = packet.appId; instanceId = packet.instanceId;
                        return send({ type: 'reply', id: packet.id, appId, instanceId, status: 'ready' });
                    }
                    if (packet.type === 'open') {
                        return send({ type: 'reply', id: packet.id, appId, instanceId, status: 'done', frame: frame(1, 'initial'), viewTypes });
                    }
                    if (packet.type === 'observe') {
                        observes++;
                        if (observes <= 4) {
                            deferred.push(packet.id);
                            if (observes === 4) {
                                setTimeout(() => {
                                    const id = deferred.shift();
                                    if (id) send({ type: 'reply', id, appId, instanceId, status: 'done', frame: frame(2, 'late-ignored') });
                                }, 120);
                            }
                            throw new Error('receive threw after queuing work');
                        }
                        return send({ type: 'reply', id: packet.id, appId, instanceId, status: 'done', frame: frame(3, 'fresh-5') });
                    }
                    if (packet.type === 'stop') return send({ type: 'reply', id: packet.id, appId, instanceId, status: 'done' });
                    if (packet.type === 'close') return send({ type: 'reply', id: packet.id, appId, instanceId, status: 'done', cleanup: { status: 'completed' } });
                };
            },
        };
    `, 'utf8');
    const runtime = createRuntime({ worker: { timeoutMs: 2_000 }, executionBackends: { node: backend } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'throw_req', name: 'throw_receive', modulePath: appPath, backend: 'node' });
        const app = await desktop.openApp('throw_req');

        for (let i = 0; i < 4; i++) {
            expect(await app.preview()).toMatchObject({ status: 'rejected', issue: { code: 'APP_REQUEST_DELIVERY_FAILED' } });
        }
        // All 4 observe slots are still conservatively occupied because request delivery was uncertain.
        expect(await app.preview()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });

        // Once one late reply arrives and frees a slot (without installing the abandoned frame), a fresh preview succeeds.
        await new Promise(resolve => setTimeout(resolve, 180));
        expect(await app.preview()).toMatchObject({ status: 'previewed', views: [{ body: 'fresh-5' }] });
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        await rm(folder, { recursive: true, force: true });
    }
}, 15_000);
