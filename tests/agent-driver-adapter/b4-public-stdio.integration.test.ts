import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { PresentationAdoption } from '@aotui/runtime/adapters';
import type { AppID, AppObservation, Issue, ObserveResult, TurnSelection } from '@aotui/runtime';

type Fields = Record<string, unknown>;
type Reply = { id: number | null; result?: unknown; error?: Issue };
type App = { app: string; appId: AppID; instanceId: string };
type Selection = TurnSelection['apps'][number];
type Plan = { status: string; adoption: PresentationAdoption & { turnId: string }; tools: (Fields & { name: string })[];
    views: { appId: AppID; instanceId: string; content: string; static?: true }[];
    desktop: string; issues: unknown[]; systemIssues: unknown[] };
const consumer = process.env.AOTUI_PACKAGE_CONSUMER_DIR;
const cli = resolve(consumer ?? '.', consumer ? 'node_modules/@aotui/runtime/dist/stdio.js' : 'runtime/dist/stdio.js');
const sdk = consumer ? '@aotui/sdk' : pathToFileURL(resolve('sdk/dist/index.js')).href;
const late = resolve('runtime/src/e2e-test/fixtures/neutral-raw.py');
const examples = resolve(consumer ?? '.', consumer ? 'node_modules/@aotui/runtime/examples' : 'runtime/examples');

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

const vectors = JSON.parse(readFileSync(join(examples, 'stdio-v6-vectors.json'), 'utf8'));
const hello: { protocol: string; majorVersion: number } = vectors.initialize.params;
const source = `
import { createApp, defineViewType } from ${JSON.stringify(sdk)};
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
    if (app.launchConfig?.holdClose) app.registerLifecycle({ async close() {
        writeFileSync(join(app.launchConfig.folder, 'cleanup-entered'), '');
        while (!existsSync(join(app.launchConfig.folder, 'cleanup-release'))) await setTimeout(5);
    } });
    const published = app.publish(() => [Guide.frame(), Detail.frame(({ ref }) => {
        ref('data', 'alpha', { scope: 'public', refType: 'Text', schema: string });
        ref('limited', 'secret', { scope: 'protected', schema: string });
        ref('numbers', [1, 2], { scope: 'public', itemType: 'Score', schema: { type: 'array', items: number } });
        if (app.launchConfig?.large) ref('large', 'x'.repeat(2_100_000), { scope: 'public', schema: string });
        return { body: 'Original <&> body' };
    })]);
    if (!published.ok) throw Error(published.issue.message);
} });
`;

async function begin(client: ReturnType<typeof bridge>) {
    return (await client.call<{ turnId: string }>('beginTurn')).turnId;
}

async function observe(client: ReturnType<typeof bridge>, turnId: string, ...apps: App[]): Promise<AppObservation[]> {
    const result = await client.call<ObserveResult>('observe', { turnId, apps: apps.map(app => app.app) });
    if (result.status !== 'observed') throw new Error(JSON.stringify(result));
    expect(result.apps).toHaveLength(apps.length);
    return result.apps.map((entry, index) => {
        if (entry.status !== 'observed') throw new Error(JSON.stringify(entry));
        expect(entry.observation).toMatchObject({ appId: apps[index].appId, instanceId: apps[index].instanceId });
        return entry.observation;
    });
}

function choose(sample: AppObservation): Selection {
    return {
        appId: sample.appId, instanceId: sample.instanceId,
        views: sample.views.map(view => ({ viewId: view.id, toolIds: view.toolIds.filter(id => sample.tools.some(tool => tool.id === id && tool.name === 'read')) })),
        refs: sample.refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [],
    };
}

it('switches directly to major 6 and adopts exactly the selected native Tools, Ref and close actions', async () => {
    const folder = await mkdtemp(join(consumer ?? tmpdir(), 'aotui-stdio-v6-'));
    const client = bridge();
    const modulePath = join(folder, 'app.mjs');
    await writeFile(modulePath, source);
    try {
        for (const majorVersion of [1, 2, 3, vectors.unsupportedMajor]) {
            expect(await client.request('initialize', { ...hello, majorVersion }))
                .toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED', path: '$.majorVersion' } });
        }
        expect(await client.call('initialize', hello)).toEqual(vectors.initialize.result);
        for (const method of [...vectors.retiredMethods, 'beginCandidateScope', 'discardScope', 'getAppWindows',
            'revokeWindowAccess', 'readDesktopReceipt', 'closeView'])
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
        const firstTurnId = await begin(client);
        expect(await client.request('beginTurn')).toMatchObject({ error: { code: 'TURN_PREPARING_EXISTS' } });
        expect(await client.call('adoptTurn', { turnId: firstTurnId, selection: { apps: [] } }))
            .toMatchObject({ status: 'rejected', issue: { code: 'TURN_OBSERVE_INCOMPLETE' } });
        const [first] = await observe(client, firstTurnId, app);
        expect(first).not.toHaveProperty('id');
        expect(first).not.toHaveProperty('release');
        expect(first).not.toHaveProperty('snapshotId');
        expect(first.refs.find(ref => ref.refId === 'limited')).not.toHaveProperty('value');
        expect(first.refs.find(ref => ref.refId === 'numbers')).toMatchObject({ itemType: 'Score' });
        expect(first.refs.find(ref => ref.refId === 'numbers')).not.toHaveProperty('refType');
        expect(await client.request('observe', { turnId: firstTurnId, app: app.app })).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
        expect(await client.request('releaseTurn', { turn: firstTurnId })).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
        expect(await client.call('observe', { turnId: firstTurnId, apps: [] }))
            .toMatchObject({ status: 'rejected', issue: { code: 'TURN_ALREADY_OBSERVED' } });

        const selection = choose(first), { refs: _ignored, ...missingGrant } = selection;
        const adoptFirst = (appSelection: unknown) => client.call('adoptTurn', { turnId: firstTurnId, selection: { apps: [appSelection] } });
        expect(await adoptFirst(missingGrant)).toMatchObject({ status: 'rejected' });
        expect(await adoptFirst({ ...selection, viewIds: [] })).toMatchObject({ status: 'rejected' });
        expect(await adoptFirst({ ...selection, refs: null })).toMatchObject({ status: 'rejected' });
        expect(await adoptFirst({ ...selection, snapshotId: 'old' })).toMatchObject({ status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID' } });
        expect(await adoptFirst(selection)).toEqual({ status: 'adopted', turnId: firstTurnId, cleanupIssues: [] });
        expect(await adoptFirst(selection)).toMatchObject({ status: 'rejected' });
        const read = first.tools.find(tool => tool.name === 'read')!.id;
        const bad = first.tools.find(tool => tool.name === 'bad')!.id;
        const address = app.appId + '.detail.data';
        const limited = app.appId + '.detail.limited';
        const invocation = { turnId: firstTurnId, kind: 'tool', appId: app.appId, toolId: read, invocationId: 'read', args: { value: address }, refSlots: [{ param: 'value' }] };
        const receipt = await client.call('invoke', invocation);
        expect(receipt).toMatchObject({ status: 'completed', admitted: true, appId: app.appId, instanceId: app.instanceId,
            invocationId: 'read', result: { success: true, data: { value: 'alpha', calls: 1 } } });
        expect(await client.call('invoke', invocation)).toEqual(receipt);
        expect(await client.call('invoke', { ...invocation, invocationId: 'view-null', viewId: null }))
            .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_INVALID' } });
        expect(await client.call('invoke', { ...invocation, invocationId: 'bad', toolId: bad, args: { choice: ['fast'] }, refSlots: [] }))
            .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TOOL_UNAVAILABLE' } });
        expect(await client.call('readReceipt', { app: app.app, invocationId: 'read' })).toEqual(receipt);
        expect(await client.call('readReceipt', { appId: app.appId, instanceId: app.instanceId, invocationId: 'read' })).toEqual(receipt);
        expect(await client.call('readPublicRefs', { turnId: firstTurnId, addresses: [] })).toEqual({ status: 'ready', refs: [] });
        expect(await client.call('readPublicRefs', { turnId: firstTurnId, addresses: [address, address] }))
            .toMatchObject({ status: 'ready', refs: [{ value: 'alpha' }] });
        expect(await client.call('readPublicRefs', { turnId: firstTurnId, addresses: [limited] }))
            .toMatchObject({ status: 'rejected', issue: { code: 'REF_VALUE_PRIVATE' } });
        expect(await client.call('inspectRef', { turnId: firstTurnId, address: limited, mode: 'schema' }))
            .toMatchObject({ status: 'ready', schema: { type: 'string' } });
        expect(await client.request('inspectRef', { turnId: firstTurnId, address, mode: 'value', extra: true }))
            .toMatchObject({ error: { code: 'INVALID_SYSTEM_INPUT' } });

        const secondTurnId = await begin(client);
        const [second] = await observe(client, secondTurnId, app);
        expect(second).toEqual(first);
        const mount = second.views.find(view => view.id === 'detail')!;
        const opening = { appId: app.appId, instanceId: app.instanceId };
        const plan = { turnId: secondTurnId, apps: [{ ...opening, views: [{ viewInstanceId: mount.viewInstanceId,
            kind: 'collapsed', note: 'hold <&>' }] }], catalog: [{installationId:'files'}], capabilities: ['closeView', 'inspectRef'] };
        expect(await client.request('presentTurn', { ...plan, apps: [{ snapshotId: 'old', views: [] }] }))
            .toMatchObject({ error: { code: 'INVALID_REQUEST' } });
        expect(await client.request('presentTurn', { ...plan, apps: [{ ...opening, instanceId: 'different', views: [] }] }))
            .toMatchObject({ error: { code: 'TURN_SELECTION_INVALID' } });
        const collapsed = await client.call<Plan>('presentTurn', plan);
        expect(collapsed).toMatchObject({ status: 'ready', adoption: { turnId: secondTurnId, apps: [{ ...opening, views: [{viewId:'guide', nativeToolIds:[], ptcToolIds:[]}], refs: [], closeViewIds: ['detail'] }] } });
        expect(collapsed.views[0]).toMatchObject({ static: true, content: expect.stringContaining('Static instructions') });
        expect(collapsed.views[1].content).toContain('hold &lt;&amp;&gt;');
        const body = { ...plan, apps: [{ ...opening, views: [] }] };
        const normal = await client.call<Plan>('presentTurn', body);
        expect(await client.call<Plan>('presentTurn', body)).toEqual(normal);
        expect(normal).toMatchObject({ status: 'ready', issues: [{ issue: { toolId: bad } }] });
        expect(normal.tools.find(tool => tool.toolId === read)).toMatchObject({ appId: app.appId, multiplicity: 'single' });
        expect(normal.views.map(view => view.content).join('\n')).not.toMatch(/region=|viewInstanceId=/);
        expect(normal.views[1].content).toContain('Original &lt;&amp;&gt; body');
        expect(normal.views[1].content).not.toContain('Available references');
        expect(normal.views[1].content).not.toContain('Score');
        expect(normal.adoption.apps[0].refs).toContainEqual({ viewId: 'detail', refId: 'numbers' });
        expect(await client.call('inspectRef', { turnId: firstTurnId, address, mode: 'value' }))
            .toEqual({ status: 'ready', value: 'alpha' });
        expect(await client.call('releaseTurn', { turnId: secondTurnId })).toEqual({ cleanupIssues: [] });
        const thirdTurnId = await begin(client);
        expect(thirdTurnId).not.toBe(secondTurnId);
        expect(await observe(client, thirdTurnId, app)).toEqual([second]);
        expect(await client.call('adoptTurn', { turnId: thirdTurnId, presentation: collapsed.adoption }))
            .toMatchObject({ status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID', path: '$.presentation.turnId' } });
        expect(await client.call('releaseTurn', { turnId: secondTurnId })).toEqual({ cleanupIssues: [] });
        const finalPlan = await client.call<Plan>('presentTurn', { ...plan, turnId: thirdTurnId });
        expect(await client.call('adoptTurn', { turnId: thirdTurnId, presentation: finalPlan.adoption }))
            .toEqual({ status: 'adopted', turnId: thirdTurnId, cleanupIssues: [] });
        expect(await client.call('releaseTurn', { turnId: firstTurnId })).toEqual({ cleanupIssues: [] });
        expect(await client.call('invoke', invocation)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TURN_NOT_ACTIVE' } });
        expect(await client.call('inspectRef', { turnId: thirdTurnId, address, mode: 'value' }))
            .toMatchObject({ status: 'rejected', issue: { code: 'REF_NOT_VISIBLE' } });
        const close = { turnId: thirdTurnId, kind: 'closeView', appId: app.appId, viewId: 'detail', invocationId: 'close-page' };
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
    const folder = await mkdtemp(join(consumer ?? tmpdir(), 'aotui-stdio-close-'));
    const client = bridge();
    const modulePath = join(folder, 'app.mjs');
    await writeFile(modulePath, source);
    try {
        await client.call('initialize', hello);
        await client.call('registerApp', { installationId: 'source', name: 'narrow', modulePath, config: { folder, holdClose: true } });
        await client.call('registerApp', { installationId: 'receiver', name: 'narrow', modulePath });
        const sourceApp = await client.call<App>('openApp', { installationId: 'source' });
        const receiver = await client.call<App>('openApp', { installationId: 'receiver' });
        const turnId = await begin(client);
        const [readSample, writeSample] = await observe(client, turnId, sourceApp, receiver);
        expect(await client.call('adoptTurn', { turnId, selection: { apps: [choose(readSample), choose(writeSample)] } }))
            .toEqual({ status: 'adopted', turnId, cleanupIssues: [] });
        const where = { appId: sourceApp.appId, instanceId: sourceApp.instanceId };
        const pending = await client.call('closeApp', { ...where, timeoutMs: 0 });
        expect(pending).toMatchObject({ status: 'deadline', report: { resourcesReleased: false } });
        await expect.poll(async () => (await readFile(join(folder, 'cleanup-entered')).catch(() => null)) !== null).toBe(true);
        expect(await client.call('listApps')).toMatchObject([{ status: 'closing', ...where }, { status: 'running' }]);
        await writeFile(join(folder, 'cleanup-release'), '');
        const finished = await client.call('closeApp', where);
        expect(finished).toMatchObject({ status: 'settled', report: { ok: true, resourcesReleased: true } });
        const address = sourceApp.appId + '.detail.data';
        expect(await client.call('inspectRef', { turnId, address, mode: 'value' })).toEqual({ status: 'ready', value: 'alpha' });
        const toolId = choose(writeSample).views.flatMap(view => view.toolIds)[0]!;
        const forwarded = await client.call('invoke', { turnId, kind: 'tool', appId: receiver.appId, toolId, invocationId: 'forward', args: { value: address }, refSlots:[{param:'value'}] });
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

it('releases the Preparing Turn after the stdio input ends during a real Command observation', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-stdio-eof-'));
    const client = bridge();
    try {
        await client.call('initialize', { ...hello, capabilities: { required: ['command-apps'] } });
        await client.call('registerApp', { installationId: 'late', name: 'late', command: ['python3', '-B', late, 'late-sample'], config: { folder } });
        const app = await client.call<App>('openApp', { installationId: 'late' });
        const turnId = await begin(client);
        const observing = client.call('observe', { turnId, apps: [app.app] });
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
    const folder = await mkdtemp(join(consumer ?? tmpdir(), 'aotui-stdio-ref-bytes-'));
    const client = bridge();
    const modulePath = join(folder, 'app.mjs');
    await writeFile(modulePath, source);
    try {
        await client.call('initialize', hello);
        const apps: App[] = [], addresses: string[] = [];
        for (const installationId of ['left', 'right']) {
            await client.call('registerApp', { installationId, name: 'narrow', modulePath, config: { large: true } });
            const app = await client.call<App>('openApp', { installationId });
            apps.push(app);
            addresses.push(app.appId + '.detail.large');
        }
        const turnId = await begin(client);
        const observations = await observe(client, turnId, ...apps);
        const picked: Selection[] = observations.map(item => ({ ...choose(item), views: item.views.map(view => ({viewId:view.id,toolIds:[]})), refs: [{ viewId: 'detail', refId: 'large' }] }));
        expect(await client.call('adoptTurn', { turnId, selection: { apps: picked } })).toEqual({ status: 'adopted', turnId, cleanupIssues: [] });
        const one = await client.call<{ status: string; refs: { value: string }[] }>('readPublicRefs',
            { turnId, addresses: [addresses[0], addresses[0]] });
        expect(one.status).toBe('ready');
        expect(one.refs).toHaveLength(1);
        expect(one.refs[0]?.value).toHaveLength(2_100_000);
        for (const selection of [{}, { addresses }]) {
            const rejected = await client.call('readPublicRefs', { turnId, ...selection });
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

it('preserves bounded startup diagnostics and actual cleanup reports over major 6', async () => {
    const folder = await mkdtemp(join(consumer ?? tmpdir(), 'aotui-stdio-startup-'));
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
