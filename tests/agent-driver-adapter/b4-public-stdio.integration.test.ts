import { expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { AppSnapshot, Issue, TurnSelection } from '@aotui/runtime';

type Fields = Record<string, unknown>;
type Reply = { id: number | null; result?: unknown; error?: Issue };
type App = { app: string; appId: string; instanceId: string };
type Sample = Omit<AppSnapshot, 'release'>;
type Selection = Omit<TurnSelection['apps'][number], 'snapshot'> & { snapshotId: string };
type Plan = { status: string; apps: Selection[]; tools: (Fields & { name: string })[]; views: { content: string; static?: true }[];
    closeRoutes: { appId: string; viewId: string }[]; desktop: string; issues: unknown[]; systemIssues: unknown[] };
const consumer = process.env.AOTUI_PACKAGE_CONSUMER_DIR;
const cli = resolve(consumer ?? '.', consumer ? 'node_modules/@aotui/runtime/dist/stdio.js' : 'runtime/dist/stdio.js');
const sdk = pathToFileURL(resolve(consumer ?? '.', consumer ? 'node_modules/@aotui/sdk/dist/index.js' : 'sdk/dist/index.js')).href;
const late = resolve('runtime/src/e2e-test/fixtures/neutral-raw.py');

function bridge() {
    const child = spawn(process.execPath, [cli], { stdio: ['pipe', 'pipe', 'pipe'] });
    const waiting = new Map<number, { resolve: (reply: Reply) => void; reject: (error: Error) => void }>();
    const output = createInterface({ input: child.stdout });
    const replies: Reply[] = [];
    let stderr = '', id = 0;
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.stdin.on('error', () => { /* A broken input resolves through the process exit. */ });
    output.on('line', line => {
        const reply = JSON.parse(line) as Reply;
        replies.push(reply);
        if (reply.id === null) return;
        waiting.get(reply.id)?.resolve(reply);
        waiting.delete(reply.id);
    });
    const exited = new Promise<number | null>((done, fail) => {
        child.once('error', fail);
        child.once('close', code => {
            for (const waiter of waiting.values()) waiter.reject(new Error('Runtime exited before replying: ' + stderr));
            waiting.clear();
            done(code);
        });
    });
    function request(method: string, params: Fields = {}) {
        const requestId = ++id;
        return new Promise<Reply>((resolve, reject) => {
            waiting.set(requestId, { resolve, reject });
            child.stdin.write(JSON.stringify({ id: requestId, method, params }) + '\n');
        });
    }
    return {
        child, request, replies, exited,
        stderr: () => stderr,
        async call<T = unknown>(method: string, params: Fields = {}): Promise<T> {
            const reply = await request(method, params);
            if (reply.error) throw new Error(JSON.stringify(reply.error));
            return reply.result as T;
        },
        async dispose() {
            if (child.exitCode === null && child.signalCode === null) child.kill();
            await exited;
        },
    };
}

const hello = { protocol: 'aotui-stdio', majorVersion: 4 };
const source = `
import { createApp, createView, defineViewType, ref } from ${JSON.stringify(sdk)};
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
export default createApp({ app_name: 'narrow', initialize(app) {
    const Guide = defineViewType({ name: 'Guide', id: 'guide', staticText: 'Static instructions' });
    const number = { type: 'number' };
    const string = { type: 'string' };
    let calls = 0;
    const Detail = defineViewType({ name: 'Detail', id: 'detail', multiplicity: 'single', tools: {
        read: { description: 'Read', inputSchema: { type: 'object', properties: { value: string } },
            execute({ input }) { return { success: true, data: { value: input.value ?? '', calls: ++calls } }; } },
        bad: { description: 'Unsupported', inputSchema: { type: 'object', properties: {
            choice: { type: 'array', items: string, anyOf: [{ const: ['fast'] }] },
        }, required: ['choice'] }, execute() { return { success: false, error: { code: 'BAD', message: 'Not scheduled' } }; } },
    }, onClose: { execute() { return { success: true, data: { calls: ++calls } }; } } });
    app.defineViewTypes([Guide, Detail]);
    const refs = [ref('data', 'alpha', { scope: 'public', refType: 'Text', schema: string }),
        ref('limited', 'secret', { scope: 'protected', schema: string }),
        ref('numbers', [1, 2], { scope: 'public', itemType: 'Score', schema: { type: 'array', items: number } })];
    if (app.launchConfig?.large) refs.push(ref('large', 'x'.repeat(2_100_000), { scope: 'public', schema: string }));
    if (app.launchConfig?.holdClose) app.registerLifecycle({ async close() {
        writeFileSync(join(app.launchConfig.folder, 'cleanup-entered'), '');
        while (!existsSync(join(app.launchConfig.folder, 'cleanup-release'))) await setTimeout(5);
    } });
    const guide = createView(Guide), page = createView(Detail);
    const published = app.publish(() => [guide.frame(), page.frame({ body: 'Original <&> body', refs })]);
    if (!published.ok) throw Error(published.issue.message);
} });
`;

async function observe(client: ReturnType<typeof bridge>, app: App): Promise<Sample> {
    const observed = await client.call<{ status: string; snapshot: Sample }>('observe', { app: app.app });
    expect(observed.status).toBe('observed');
    return observed.snapshot;
}

function choose(sample: Sample): Selection {
    return {
        snapshotId: sample.id, viewIds: sample.views.map(view => view.id),
        toolIds: sample.tools.filter(tool => tool.name === 'read').map(tool => tool.id),
        refs: sample.refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [],
    };
}

it('switches directly to major 4 and adopts exactly the selected native Tools, Ref and close actions', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-stdio-v4-'));
    const client = bridge();
    const modulePath = join(folder, 'app.mjs');
    await writeFile(modulePath, source);
    try {
        for (const majorVersion of [1, 2, 3]) {
            expect(await client.request('initialize', { ...hello, majorVersion }))
                .toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED', path: '$.majorVersion' } });
        }
        expect(await client.call('initialize', hello)).toEqual({ ...hello, capabilities: [] });
        for (const method of ['beginCandidateScope', 'discardScope', 'getAppWindows', 'revokeWindowAccess', 'readDesktopReceipt', 'closeView'])
            expect(await client.request(method)).toMatchObject({ error: { code: 'METHOD_NOT_FOUND' } });
        expect(await client.request('registerApp', { installationId: 'legacy', localPath: folder }))
            .toMatchObject({ error: { code: 'INVALID_REQUEST' } });
        expect(await client.call('registerApp', { installationId: 'files', name: 'narrow', modulePath })).toBe(null);
        expect(await client.call('listApps')).toEqual([{ installationId: 'files', name: 'narrow', status: 'registered' }]);
        const app = await client.call<App>('openApp', { installationId: 'files' });
        expect(app.app).toBe(app.instanceId);
        expect(await client.call('getRunningApp', { appId: app.appId, instanceId: app.instanceId }))
            .toEqual({ status: 'ready', ...app });
        expect(await client.call('preview', { app: app.app })).toMatchObject({ status: 'previewed',
            views: [{ id: 'guide', static: true }, { id: 'detail' }] });
        const first = await observe(client, app), second = await observe(client, app);
        expect(first.id).not.toBe(second.id);
        expect(first).not.toHaveProperty('release');
        expect(first.refs.find(ref => ref.refId === 'limited')).not.toHaveProperty('value');
        expect(first.refs.find(ref => ref.refId === 'numbers')).toMatchObject({ itemType: 'Score' });
        expect(first.refs.find(ref => ref.refId === 'numbers')).not.toHaveProperty('refType');
        expect(await client.request('observe', { scopeId: 'old', app: app.app })).toMatchObject({ error: { code: 'INVALID_REQUEST' } });

        const selection = choose(first), { refs: _ignored, ...missingGrant } = selection;
        expect(await client.call('adoptTurn', { apps: [missingGrant] })).toMatchObject({ status: 'rejected' });
        expect(await client.call('adoptTurn', { apps: [{ ...selection, viewIds: [] }] })).toMatchObject({ status: 'rejected' });
        expect(await client.call('adoptTurn', { apps: [{ ...selection, refs: null }] })).toMatchObject({ status: 'rejected' });
        const original = await client.call<{ turn: string }>('adoptTurn', { apps: [selection] });
        expect(await client.call('releaseSample', { snapshotId: first.id })).toEqual({ cleanupIssues: [] });
        expect(await client.call('adoptTurn', { apps: [selection] })).toMatchObject({ status: 'rejected' });
        const read = first.tools.find(tool => tool.name === 'read')!.id;
        const bad = first.tools.find(tool => tool.name === 'bad')!.id;
        const address = '$ref.' + app.appId + '.detail.data';
        const limited = '$ref.' + app.appId + '.detail.limited';
        const invocation = { turn: original.turn, kind: 'tool', appId: app.appId, toolId: read, invocationId: 'read', input: { value: address } };
        const receipt = await client.call('invoke', invocation);
        expect(receipt).toMatchObject({ status: 'completed', admitted: true, appId: app.appId, instanceId: app.instanceId,
            invocationId: 'read', result: { success: true, data: { value: 'alpha', calls: 1 } } });
        expect(await client.call('invoke', invocation)).toEqual(receipt);
        expect(await client.call('invoke', { ...invocation, invocationId: 'view-null', viewId: null }))
            .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_INVALID' } });
        expect(await client.call('invoke', { ...invocation, invocationId: 'bad', toolId: bad, input: { choice: ['fast'] } }))
            .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TOOL_UNAVAILABLE' } });
        expect(await client.call('readReceipt', { app: app.app, invocationId: 'read' })).toEqual(receipt);
        expect(await client.call('readReceipt', { appId: app.appId, instanceId: app.instanceId, invocationId: 'read' })).toEqual(receipt);
        expect(await client.call('readPublicRefs', { turn: original.turn, addresses: [] })).toEqual({ status: 'ready', refs: [] });
        expect(await client.call('readPublicRefs', { turn: original.turn, addresses: [address, address] }))
            .toMatchObject({ status: 'ready', refs: [{ value: 'alpha' }] });
        expect(await client.call('readPublicRefs', { turn: original.turn, addresses: [limited] }))
            .toMatchObject({ status: 'rejected', issue: { code: 'REF_VALUE_PRIVATE' } });
        expect(await client.call('inspectRef', { turn: original.turn, address: limited, mode: 'schema' }))
            .toMatchObject({ status: 'ready', schema: { type: 'string' } });
        expect(await client.request('inspectRef', { turn: original.turn, address, mode: 'value', extra: true }))
            .toMatchObject({ error: { code: 'INVALID_SYSTEM_INPUT' } });

        const mount = second.views.find(view => view.id === 'detail')!;
        const plan = { apps: [{ snapshotId: second.id, views: [{ viewInstanceId: mount.viewInstanceId, kind: 'collapsed', note: 'hold <&>' }] }],
            catalog: ['files'], capabilities: ['closeView', 'inspectRef'] };
        const collapsed = await client.call<Plan>('presentTurn', plan);
        expect(collapsed).toMatchObject({ status: 'ready', apps: [{ snapshotId: second.id, viewIds: ['guide'],
            toolIds: [], refs: [], closeViewIds: ['detail'] }], closeRoutes: [{ appId: app.appId, viewId: 'detail' }] });
        expect(collapsed.views[0]).toMatchObject({ static: true, content: expect.stringContaining('Static instructions') });
        expect(collapsed.views[1].content).toContain('hold &lt;&amp;&gt;');
        const body = { ...plan, apps: [{ snapshotId: second.id, views: [] }] };
        const normal = await client.call<Plan>('presentTurn', body);
        expect(await client.call<Plan>('presentTurn', body)).toEqual(normal);
        expect(normal).toMatchObject({ status: 'ready', issues: [{ issue: { toolId: bad } }] });
        expect(normal.tools.find(tool => tool.toolId === read)).toMatchObject({ appId: app.appId, multiplicity: 'single' });
        expect(normal.views.map(view => view.content).join('\n')).not.toMatch(/region=|viewInstanceId=/);
        expect(normal.views[1].content).toContain('Score');
        // The trials never consume a sample or change the previous Turn's grant.
        expect(await client.call('inspectRef', { turn: original.turn, address, mode: 'value' }))
            .toEqual({ status: 'ready', value: 'alpha' });
        const adopted = await client.call<{ turn: string }>('adoptTurn', { apps: collapsed.apps });
        expect(await client.call('releaseTurn', { turn: original.turn })).toEqual({ cleanupIssues: [] });
        expect(await client.call('invoke', invocation)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TURN_NOT_ACTIVE' } });
        expect(await client.call('inspectRef', { turn: adopted.turn, address, mode: 'value' }))
            .toMatchObject({ status: 'rejected', issue: { code: 'REF_NOT_VISIBLE' } });
        const close = { turn: adopted.turn, kind: 'closeView', appId: app.appId, viewId: 'detail', invocationId: 'close-page' };
        const closed = await client.call('invoke', close);
        expect(closed).toMatchObject({ status: 'completed', admitted: true, result: { success: true, data: { calls: 2 } } });
        expect(await client.call('invoke', close)).toEqual(closed);
        expect(await client.call('preview', { app: app.app })).toMatchObject({ status: 'previewed', views: expect.arrayContaining([expect.objectContaining({
            id: 'detail', viewInstanceId: mount.viewInstanceId,
        })]) });
        expect(await client.call('shutdown')).toMatchObject({ status: 'settled', report: { resourcesReleased: true } });
        expect(await client.exited).toBe(0);
    } finally {
        await client.dispose();
        await rm(folder, { recursive: true, force: true });
    }
}, 15000);

it('keeps frozen cross-App data across close waits and the original physical exit', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-stdio-close-'));
    const client = bridge();
    const modulePath = join(folder, 'app.mjs');
    await writeFile(modulePath, source);
    try {
        await client.call('initialize', hello);
        await client.call('registerApp', { installationId: 'source', name: 'narrow', modulePath, config: { folder, holdClose: true } });
        await client.call('registerApp', { installationId: 'receiver', name: 'narrow', modulePath });
        const sourceApp = await client.call<App>('openApp', { installationId: 'source' });
        const receiver = await client.call<App>('openApp', { installationId: 'receiver' });
        const readSample = await observe(client, sourceApp), writeSample = await observe(client, receiver);
        const { turn } = await client.call<{ turn: string }>('adoptTurn', { apps: [choose(readSample), choose(writeSample)] });
        const where = { appId: sourceApp.appId, instanceId: sourceApp.instanceId };
        const pending = await client.call('closeApp', { ...where, timeoutMs: 0 });
        expect(pending).toMatchObject({ status: 'deadline', report: { resourcesReleased: false } });
        await expect.poll(async () => (await readFile(join(folder, 'cleanup-entered')).catch(() => null)) !== null).toBe(true);
        expect(await client.call('listApps')).toMatchObject([{ status: 'closing', ...where }, { status: 'running' }]);
        await writeFile(join(folder, 'cleanup-release'), '');
        const finished = await client.call('closeApp', where);
        expect(finished).toMatchObject({ status: 'settled', report: { ok: true, resourcesReleased: true } });
        const address = '$ref.' + sourceApp.appId + '.detail.data';
        expect(await client.call('inspectRef', { turn, address, mode: 'value' })).toEqual({ status: 'ready', value: 'alpha' });
        const toolId = choose(writeSample).toolIds[0]!;
        const forwarded = await client.call('invoke', { turn, kind: 'tool', appId: receiver.appId, toolId, invocationId: 'forward', input: { value: address } });
        expect(forwarded).toMatchObject({ status: 'completed', result: { data: { value: 'alpha' } } });
        const again = await client.call<App>('openApp', { installationId: 'source' });
        expect(again.instanceId).not.toBe(sourceApp.instanceId);
        expect(await client.request('closeApp', where)).toMatchObject({ error: { code: 'APP_INSTANCE_MISMATCH' } });
        expect(await client.call('shutdown')).toMatchObject({ status: 'settled', report: { resourcesReleased: true } });
        expect(await client.exited).toBe(0);
    } finally {
        await writeFile(join(folder, 'cleanup-release'), '').catch(() => {});
        await client.dispose();
        await rm(folder, { recursive: true, force: true });
    }
}, 15000);

it('releases the late real Command sample after the stdio input has ended', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-stdio-eof-'));
    const client = bridge();
    try {
        await client.call('initialize', { ...hello, capabilities: { required: ['command-apps'] } });
        await client.call('registerApp', { installationId: 'late', name: 'late', command: ['python3', '-B', late, 'late-sample'], config: { folder } });
        const app = await client.call<App>('openApp', { installationId: 'late' });
        const observing = client.call('observe', { app: app.app });
        await expect.poll(async () => (await readFile(join(folder, 'sample-held')).catch(() => null)) !== null).toBe(true);
        client.child.stdin.end();
        await expect(observing).resolves.toMatchObject({ status: 'rejected' });
        await writeFile(join(folder, 'release-sample'), '');
        await expect.poll(async () => (await readFile(join(folder, 'sample-returned')).catch(() => null)) !== null).toBe(true);
        const pid = Number(await readFile(join(folder, 'command-pid'), 'utf8'));
        expect(pid).toBeGreaterThan(0);
        expect(await client.exited).toBe(0);
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    } finally {
        await writeFile(join(folder, 'release-sample'), '').catch(() => {});
        await client.dispose();
        await rm(folder, { recursive: true, force: true });
    }
}, 15000);

it('bounds the complete public Ref result while retaining each selected source', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-stdio-ref-bytes-'));
    const client = bridge();
    const modulePath = join(folder, 'app.mjs');
    await writeFile(modulePath, source);
    try {
        await client.call('initialize', hello);
        const picked: Selection[] = [], addresses: string[] = [];
        for (const installationId of ['left', 'right']) {
            await client.call('registerApp', { installationId, name: 'narrow', modulePath, config: { large: true } });
            const app = await client.call<App>('openApp', { installationId });
            const sample = await observe(client, app);
            picked.push({ ...choose(sample), toolIds: [], refs: [{ viewId: 'detail', refId: 'large' }] });
            addresses.push('$ref.' + app.appId + '.detail.large');
        }
        const { turn } = await client.call<{ turn: string }>('adoptTurn', { apps: picked });
        const one = await client.call<{ status: string; refs: { value: string }[] }>('readPublicRefs',
            { turn, addresses: [addresses[0], addresses[0]] });
        expect(one.status).toBe('ready');
        expect(one.refs).toHaveLength(1);
        expect(one.refs[0]?.value).toHaveLength(2_100_000);
        for (const selection of [{}, { addresses }]) {
            const rejected = await client.call('readPublicRefs', { turn, ...selection });
            expect(rejected).toMatchObject({ status: 'rejected', issue: { code: 'REF_READ_CAPACITY' } });
            expect(rejected).not.toHaveProperty('refs');
        }
        expect(await client.call('shutdown')).toMatchObject({ status: 'settled', report: { resourcesReleased: true } });
        expect(await client.exited).toBe(0);
    } finally {
        await client.dispose();
        await rm(folder, { recursive: true, force: true });
    }
}, 15000);

it('preserves bounded startup diagnostics and actual cleanup reports over major 4', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-stdio-startup-'));
    const client = bridge();
    try {
        await client.call('initialize', hello);
        for (const [index, path, message] of [[0, 'open.resource', '界'.repeat(2049)], [1, 'a'.repeat(513), 'short message']] as const) {
            const modulePath = join(folder, 'startup-' + index + '.mjs');
            await writeFile(modulePath, `
import { createApp } from ${JSON.stringify(sdk)};
export default createApp({ app_name: 'startup', initialize(app) {
    app.defineViewTypes([]);
    app.registerLifecycle({ close() { throw Error('cleanup failed'); } });
    throw Object.assign(Error(${JSON.stringify(message)}), { code: 'PROTOCOL_UNSUPPORTED', path: ${JSON.stringify(path)} });
} });
`);
            const installationId = 'startup-' + index;
            await client.call('registerApp', { installationId, name: 'startup', modulePath });
            const failed = await client.request('openApp', { installationId });
            expect(failed.error).toMatchObject({ code: 'INSTALL_FAILED', startup: { phase: 'OPEN', code: 'E_OPEN_FAILED',
                message: message.slice(0, 2048) },
                closeReport: { state: 'settled', resourcesReleased: true, ok: false,
                    appCleanup: [{ status: 'failed', issue: { code: 'APP_CLEANUP_FAILED' } }] } });
            if (index === 0) expect(failed.error).toHaveProperty('startup.path', path);
            else expect(failed.error).not.toHaveProperty('startup.path');
            const { code: _code, message: _message, path: _path, ...extension } = failed.error!;
            expect(Buffer.byteLength(JSON.stringify(extension))).toBeLessThanOrEqual(16 * 1024);
        }
        expect(await client.call('shutdown')).toMatchObject({ status: 'settled', report: { resourcesReleased: true } });
        expect(await client.exited).toBe(0);
    } finally {
        await client.dispose();
        await rm(folder, { recursive: true, force: true });
    }
}, 15000);
