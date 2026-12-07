import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { PresentationAdoption } from '@aotui/runtime/adapters';
import type { AppDiscoveryInfo, AppID, AppObservation, Issue, ObserveResult, TurnSelection } from '@aotui/runtime';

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

const vectors = JSON.parse(readFileSync(join(examples, 'stdio-v12-vectors.json'), 'utf8'));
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
            choice: { type: 'array', items: string, description: 'x'.repeat(65300) },
        }, required: ['choice'] }, execute() { return { success: false, error: { code: 'BAD', message: 'Not scheduled' } }; } },
    }, onClose: { execute() { return { success: true, data: { calls: ++calls } }; } } });
    app.defineViewTypes([Guide, Detail]);
    if (app.launchConfig?.holdClose) app.registerLifecycle({ async close() {
        writeFileSync(join(app.launchConfig.folder, 'cleanup-entered'), '');
        while (!existsSync(join(app.launchConfig.folder, 'cleanup-release'))) await setTimeout(5);
    } });
    const published = app.publish(() => [Guide.frame(), Detail.frame(({ ref }) => {
        ref('data', 'alpha', { schema: string });
        ref('limited', 'secret', { schema: string });
        ref('numbers', [1, 2], { schema: { type: 'array', items: number } });
        if (app.launchConfig?.large) ref('large', 'x'.repeat(2_100_000), { schema: string });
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

it('negotiates the current protocol and adopts exactly the selected native Tools, Ref and close actions', async () => {
    const folder = await mkdtemp(join(consumer ?? tmpdir(), 'aotui-stdio-v12-'));
    const client = bridge();
    const modulePath = join(folder, 'app.mjs');
    await writeFile(modulePath, source);
    try {
        expect(await client.request('initialize', { ...hello, majorVersion: vectors.unsupportedMajor }))
            .toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED', path: '$.majorVersion' } });
        expect(await client.request('initialize', { ...hello, capabilities: { required: ['example.mandatory-feature'] } }))
            .toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
        expect(await client.call('initialize', { ...hello, capabilities: { required: ['standard-presentation'] } }))
            .toEqual({ ...vectors.initialize.result, capabilities: ['standard-presentation'] });
        expect(await client.request(vectors.unknownMethod)).toMatchObject({ error: { code: 'METHOD_NOT_FOUND' } });
        expect(await client.request('registerApp', { installationId: 'files', name: 'narrow', modulePath, unexpected: true }))
            .toMatchObject({ error: { code: 'INVALID_REQUEST' } });
        expect(await client.call('registerApp', { installationId: 'files', name: 'narrow', modulePath })).toBe(null);
        const [registration] = await client.call<AppDiscoveryInfo[]>('listApps');
        expect(registration).toEqual({ installationId: 'files', registrationId: expect.any(String), name: 'narrow', status: 'registered' });
        const app = await client.call<App>('openApp', { installationId: 'files' });
        expect(app.app).toBe(app.instanceId);
        expect(await client.call('getRunningApp', { appId: app.appId, instanceId: app.instanceId }))
            .toEqual({ status: 'ready', ...app });
        expect(await client.call('preview', { app: app.app })).toMatchObject({ status: 'previewed',
            views: [{ id: 'guide', static: true }, { id: 'detail' }] });
        const firstTurnId = await begin(client);
        expect(await client.request('beginTurn')).toMatchObject({ error: { code: 'TURN_PREPARING_EXISTS' } });
        expect(await client.call('adoptTurn', { turnId: firstTurnId, selection: { turnId: firstTurnId, apps: [] } }))
            .toMatchObject({ status: 'rejected', issue: { code: 'TURN_OBSERVE_INCOMPLETE' } });
        const [first] = await observe(client, firstTurnId, app);
        expect(first).not.toHaveProperty('id');
        expect(first).not.toHaveProperty('release');
        expect(first).not.toHaveProperty('snapshotId');
        expect(first.refs.find(ref => ref.refId === 'limited')).not.toHaveProperty('value');
        expect(first.refs.find(ref => ref.refId === 'numbers')).toMatchObject({ valueSchema: { type: 'array', items: { type: 'number' } } });
        expect(first.refs.find(ref => ref.refId === 'numbers')).not.toHaveProperty('refType');
        expect(await client.request('observe', { turnId: firstTurnId, app: app.app })).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
        expect(await client.request('releaseTurn', { turn: firstTurnId })).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
        expect(await client.call('observe', { turnId: firstTurnId, apps: [] }))
            .toMatchObject({ status: 'rejected', issue: { code: 'TURN_ALREADY_OBSERVED' } });

        const selection = choose(first), { refs: _ignored, ...missingGrant } = selection;
        const adoptFirst = (appSelection: unknown) => client.call('adoptTurn', { turnId: firstTurnId, selection: { turnId: firstTurnId, apps: [appSelection] } });
        expect(await client.call('adoptTurn', { turnId: firstTurnId, selection: { apps: [selection] } }))
            .toMatchObject({ status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID', path: '$.selection.turnId' } });
        expect(await client.call('adoptTurn', { turnId: firstTurnId, selection: { turnId: 'foreign-turn', apps: [selection] } }))
            .toMatchObject({ status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID', path: '$.selection.turnId' } });
        expect(await client.call('adoptTurn', { turnId: firstTurnId, selection: { apps: [] } }))
            .toMatchObject({ status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID', path: '$.selection.turnId' } });
        expect(await adoptFirst(missingGrant)).toMatchObject({ status: 'rejected' });
        expect(await adoptFirst({ ...selection, refs: null })).toMatchObject({ status: 'rejected' });
        expect(await adoptFirst({ ...selection, unexpected: true })).toMatchObject({ status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID' } });
        expect(await adoptFirst(selection)).toEqual({ status: 'adopted', turnId: firstTurnId, cleanupIssues: [] });
        expect(await adoptFirst(selection)).toMatchObject({ status: 'rejected' });
        const read = first.tools.find(tool => tool.name === 'read')!.id;
        const bad = first.tools.find(tool => tool.name === 'bad')!.id;
        const address = app.appId + '.detail.data';
        const limited = app.appId + '.detail.limited';
        const invocation = { turnId: firstTurnId, kind: 'tool', appId: app.appId, viewId: 'detail', toolId: read, invocationId: 'read', args: { value: address }, refSlots: ['value'] };
        const receipt = await client.call('invoke', invocation);
        expect(receipt).toMatchObject({ status: 'completed', admitted: true, appId: app.appId, instanceId: app.instanceId,
            turnId: firstTurnId, invocationId: 'read', result: { success: true, data: { value: 'alpha', calls: 1 } } });
        expect(await client.call('invoke', invocation)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await client.call('invoke', { ...invocation, invocationId: 'view-null', viewId: null }))
            .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_INVALID' } });
        expect(await client.call('invoke', { ...invocation, invocationId: 'bad', toolId: bad, args: { choice: ['fast'] }, refSlots: [] }))
            .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TOOL_UNAVAILABLE' } });
        expect(await client.call('readRefs', { turnId: firstTurnId, addresses: [] })).toEqual({ status: 'ready', refs: [] });
        expect(await client.call('readRefs', { turnId: firstTurnId, addresses: [address, address] }))
            .toMatchObject({ status: 'ready', refs: [{ value: 'alpha' }] });
        expect(await client.call('readRefs', { turnId: firstTurnId, addresses: [limited] }))
            .toMatchObject({ status: 'ready', refs: [{ refId: 'limited' }] });
        expect(await client.call('inspectRef', { turnId: firstTurnId, address: limited, mode: 'schema' }))
            .toMatchObject({ status: 'ready', schema: { type: 'string' } });
        expect(await client.request('inspectRef', { turnId: firstTurnId, address, mode: 'value', extra: true }))
            .toMatchObject({ error: { code: 'INVALID_REQUEST' } });

        expect(await client.request('beginTurn')).toMatchObject({ error: { code: 'TURN_ACTIVE_EXISTS' } });
        expect(await client.call('releaseTurn', { turnId: firstTurnId })).toEqual({ cleanupIssues: [] });
        const secondTurnId = await begin(client);
        const [second] = await observe(client, secondTurnId, app);
        expect(second).toEqual(first);
        const mount = second.views.find(view => view.id === 'detail')!;
        const opening = { appId: app.appId, instanceId: app.instanceId };
        const plan = { turnId: secondTurnId, apps: [{ ...opening, views: [{ viewInstanceId: mount.viewInstanceId,
            kind: 'collapsed', note: 'hold <&>' }] }], catalog: [{ installationId: 'files', registrationId: registration.registrationId }], capabilities: ['closeView', 'inspectRef'] };
        expect(await client.request('presentTurn', { ...plan, apps: [{ ...plan.apps[0], unexpected: true }] }))
            .toMatchObject({ error: { code: 'TURN_SELECTION_INVALID', path: '$.apps[0].unexpected' } });
        expect(await client.request('presentTurn', { ...plan, apps: [{ ...opening, instanceId: 'different', views: [] }] }))
            .toMatchObject({ error: { code: 'TURN_SELECTION_INVALID' } });
        const collapsed = await client.call<Plan>('presentTurn', plan);
        expect(collapsed).toMatchObject({ status: 'ready', adoption: { turnId: secondTurnId, entrances: ['native'], apps: [{ ...opening, views: [{ viewId: 'guide', toolIds: [] }], refs: [], closeViewIds: ['detail'] }] } });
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
            .toMatchObject({ status: 'rejected', issue: { code: 'TURN_NOT_ACTIVE' } });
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
        expect(await client.call('invoke', close)).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(closed).toMatchObject({ turnId: close.turnId, invocationId: close.invocationId });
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
        expect(await client.call('adoptTurn', { turnId, selection: { turnId, apps: [choose(readSample), choose(writeSample)] } }))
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
        const forwarded = await client.call('invoke', { turnId, kind: 'tool', appId: receiver.appId, viewId: 'detail', toolId, invocationId: 'forward', args: { value: address }, refSlots: ['value'] });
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
        expect(await client.call('adoptTurn', { turnId, selection: { turnId, apps: picked } })).toEqual({ status: 'adopted', turnId, cleanupIssues: [] });
        const one = await client.call<{ status: string; refs: { value: string }[] }>('readRefs',
            { turnId, addresses: [addresses[0], addresses[0]] });
        expect(one.status).toBe('ready');
        expect(one.refs).toHaveLength(1);
        expect(one.refs[0]?.value).toHaveLength(2_100_000);
        for (const selection of [{}, { addresses }]) {
            const rejected = await client.call('readRefs', { turnId, ...selection });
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

it('returns bounded startup diagnostics and actual cleanup reports over stdio', async () => {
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

it('enforces LT-01 exact stdio request correlation (7/7/8, BOM, dup keys, C1 bounds) and LT-06 low-level inspectRef parity', async () => {
    const folder = await mkdtemp(join(consumer ?? tmpdir(), 'aotui-stdio-lt01-06-'));
    const child = spawn(process.execPath, [cli], { stdio: ['pipe', 'pipe', 'pipe'] });
    const output = createInterface({ input: child.stdout });
    const replies: Reply[] = [];
    const waiters: Array<() => void> = [];
    output.on('line', line => {
        replies.push(JSON.parse(line) as Reply);
        for (const wake of waiters.splice(0)) wake();
    });
    const nextMatch = async (pred: (r: Reply) => boolean): Promise<Reply> => {
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
            const idx = replies.findIndex(pred);
            if (idx >= 0) return replies.splice(idx, 1)[0]!;
            await new Promise<void>(resolve => { waiters.push(resolve); setTimeout(resolve, 15); });
        }
        throw new Error('Timed out waiting for stdio reply; buffered=' + JSON.stringify(replies));
    };
    const sendRaw = (raw: string | Buffer) => { child.stdin.write(typeof raw === 'string' ? raw + '\n' : raw); };

    const slowModule = join(folder, 'slow-c1.mjs');
    await writeFile(slowModule, `
import { createApp, defineViewType } from ${JSON.stringify(sdk)};
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
export default createApp({ app_name: 'c1app', initialize(app) {
    let calls = 0;
    const Page = defineViewType({ name: 'Page', id: 'page', multiplicity: 'single', tools: {
        echo: {
            description: 'Echo value',
            inputSchema: { type: 'object', properties: { value: {}, wait: { type: 'boolean' } }, required: ['value'] },
            async execute({ input }) {
                calls++;
                if (input.wait) {
                    writeFileSync(join(app.launchConfig.folder, 'entered'), '');
                    while (!existsSync(join(app.launchConfig.folder, 'release'))) await setTimeout(5);
                }
                return { success: true, data: { value: input.value, calls } };
            },
        },
    } });
    app.defineViewTypes([Page]);
    const r = app.publish(() => [Page.frame(({ ref }) => {
        ref('pub', 'hello', { schema: { type: 'string' } });
        return { body: 'Ready' };
    })]);
    if (!r.ok) throw new Error(r.issue.message);
} });
`);
    try {
        // Initialize with exact numeric id 1.0 (accepted -> 1) and 1e2 (accepted -> 100)
        sendRaw('{"id":1.0,"method":"initialize","params":{"protocol":"aotui-stdio","majorVersion":12}}');
        expect((await nextMatch(r => r.id === 1)).result).toEqual(vectors.initialize.result);
        sendRaw('{"id":1e2,"method":"desktop","params":{}}');
        expect((await nextMatch(r => r.id === 100)).result).toMatchObject({ id: expect.any(String) });

        // Reject leading UTF-8 BOM, non-exact numeric ids, duplicate top-level id -> id:null
        sendRaw(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"id":2,"method":"desktop"}\n')]));
        expect(await nextMatch(r => r.id === null)).toMatchObject({ id: null, error: { code: 'INVALID_JSON' } });
        for (const badId of ['1.0000000000000001', '1e-400', '9007199254740992']) {
            sendRaw(`{"id":${badId},"method":"desktop"}`);
            expect(await nextMatch(r => r.id === null)).toMatchObject({ id: null, error: { code: 'INVALID_REQUEST' } });
        }
        sendRaw('{"id":5,"\\u0069d":5,"method":"desktop"}');
        expect(await nextMatch(r => r.id === null)).toMatchObject({ id: null, error: { code: 'INVALID_REQUEST' } });

        // Register & open app, prepare and adopt active turn
        sendRaw(JSON.stringify({ id: 10, method: 'registerApp', params: { installationId: 'c1', name: 'c1app', modulePath: slowModule, config: { folder } } }));
        expect((await nextMatch(r => r.id === 10)).result).toBe(null);
        sendRaw(JSON.stringify({ id: 11, method: 'openApp', params: { installationId: 'c1' } }));
        const app = (await nextMatch(r => r.id === 11)).result as App;
        sendRaw(JSON.stringify({ id: 12, method: 'beginTurn', params: {} }));
        const turnId = ((await nextMatch(r => r.id === 12)).result as { turnId: string }).turnId;
        sendRaw(JSON.stringify({ id: 13, method: 'observe', params: { turnId, apps: [app.app] } }));
        const obs = (await nextMatch(r => r.id === 13)).result as ObserveResult;
        if (obs.status !== 'observed' || obs.apps[0]?.status !== 'observed') throw new Error('obs failed');
        const echoId = obs.apps[0].observation.tools[0]!.id;
        sendRaw(JSON.stringify({
            id: 14, method: 'adoptTurn',
            params: { turnId, selection: { turnId, apps: [{ appId: app.appId, instanceId: app.instanceId, views: [{ viewId: 'page', toolIds: [echoId] }], refs: [{ viewId: 'page', refId: 'pub' }], closeViewIds: [] }] } },
        }));
        expect((await nextMatch(r => r.id === 14)).result).toMatchObject({ status: 'adopted', turnId });

        // LT-01: trailing & escaped top-level id on bad C1 number / duplicate key -> correlated INVALID_DATA, zero handler calls, invocationId reusable!
        sendRaw(`{"method":"invoke","params":{"turnId":${JSON.stringify(turnId)},"kind":"tool","appId":${JSON.stringify(app.appId)},"toolId":${JSON.stringify(echoId)},"viewId":"page","invocationId":"reusable-1","args":{"value":9007199254740993}},"\\u0069d":20}`);
        expect(await nextMatch(r => r.id === 20)).toMatchObject({ id: 20, error: { code: 'INVALID_DATA' } });
        sendRaw(`{"method":"invoke","params":{"turnId":${JSON.stringify(turnId)},"kind":"tool","appId":${JSON.stringify(app.appId)},"toolId":${JSON.stringify(echoId)},"viewId":"page","invocationId":"reusable-1","args":{"\\u0076alue":1,"value":2}},"id":21}`);
        expect(await nextMatch(r => r.id === 21)).toMatchObject({ id: 21, error: { code: 'INVALID_DATA' } });
        // Same invocationId succeeds cleanly and calls === 1 (proving 0 handler entry on rejected requests!)
        sendRaw(JSON.stringify({
            id: 22, method: 'invoke',
            params: { turnId, kind: 'tool', appId: app.appId, viewId: 'page', toolId: echoId, invocationId: 'reusable-1', args: { value: '9007199254740993' } },
        }));
        expect((await nextMatch(r => r.id === 22)).result).toMatchObject({
            status: 'completed', result: { success: true, data: { value: '9007199254740993', calls: 1 } },
        });
        // Business rounding 1.0000000000000001 -> 1 and 1e-400 -> 0 accepted
        sendRaw(`{"id":23,"method":"invoke","params":{"turnId":${JSON.stringify(turnId)},"kind":"tool","appId":${JSON.stringify(app.appId)},"toolId":${JSON.stringify(echoId)},"viewId":"page","invocationId":"c1-round","args":{"value":[1.0000000000000001,1e-400,-0,9007199254740991,-9007199254740991]}}}`);
        expect((await nextMatch(r => r.id === 23)).result).toMatchObject({
            status: 'completed', result: { success: true, data: { value: [1, 0, 0, 9007199254740991, -9007199254740991], calls: 2 } },
        });

        // LT-01: Interleaved 7 / 7 / 8 in-flight concurrency!
        sendRaw(JSON.stringify({
            id: 7, method: 'invoke',
            params: { turnId, kind: 'tool', appId: app.appId, viewId: 'page', toolId: echoId, invocationId: 'hold-7', args: { value: 'held', wait: true } },
        }));
        await expect.poll(async () => (await readFile(join(folder, 'entered')).catch(() => null)) !== null).toBe(true);
        // Second 7 while 7 is in-flight -> id: null, REQUEST_ID_IN_USE; original 7 still held!
        sendRaw('{"id":7,"method":"desktop","params":{}}');
        expect(await nextMatch(r => r.id === null)).toMatchObject({ id: null, error: { code: 'REQUEST_ID_IN_USE' } });
        // Concurrent id 8 completes independently while 7 is still in-flight!
        sendRaw('{"id":8,"method":"desktop","params":{}}');
        expect((await nextMatch(r => r.id === 8)).result).toMatchObject({ id: expect.any(String) });
        // Release original 7 and verify it gets its own exact result!
        await writeFile(join(folder, 'release'), '');
        expect((await nextMatch(r => r.id === 7)).result).toMatchObject({
            status: 'completed', result: { success: true, data: { value: 'held', calls: 3 } },
        });

        // LT-01: Distinct capacity error (depth > 164 -> REQUEST_CAPACITY, id:null)
        sendRaw('{"id":30,"method":"desktop","params":' + '['.repeat(170) + '0' + ']'.repeat(170) + '}');
        expect(await nextMatch(r => r.id === null)).toMatchObject({ id: null, error: { code: 'REQUEST_CAPACITY' } });

        // LT-06: Low-level inspectRef parity on active & expired Turn vs protocol shape errors!
        // Bad envelope / shape -> INVALID_REQUEST
        sendRaw(JSON.stringify({ id: 40, method: 'inspectRef', params: { turnId, address: 123, mode: 'value' } }));
        expect(await nextMatch(r => r.id === 40)).toMatchObject({ id: 40, error: { code: 'INVALID_REQUEST', path: '$.address' } });
        // Active Turn + valid shape + bad address -> REF_INSPECTION_INVALID (same as TS low-level Turn!)
        sendRaw(JSON.stringify({ id: 41, method: 'inspectRef', params: { turnId, address: 'not-an-address', mode: 'value' } }));
        expect((await nextMatch(r => r.id === 41)).result).toMatchObject({ status: 'rejected', issue: { code: 'REF_INSPECTION_INVALID' } });
        // Active Turn + valid shape + invisible Ref -> REF_NOT_VISIBLE
        sendRaw(JSON.stringify({ id: 42, method: 'inspectRef', params: { turnId, address: `${app.appId}.page.missing`, mode: 'value' } }));
        expect((await nextMatch(r => r.id === 42)).result).toMatchObject({ status: 'rejected', issue: { code: 'REF_NOT_VISIBLE' } });
        // Release Turn -> expired Turn + valid shape + bad address -> TURN_NOT_ACTIVE (same order as TS Turn!)
        sendRaw(JSON.stringify({ id: 43, method: 'releaseTurn', params: { turnId } }));
        expect((await nextMatch(r => r.id === 43)).result).toEqual({ cleanupIssues: [] });
        sendRaw(JSON.stringify({ id: 44, method: 'inspectRef', params: { turnId, address: 'not-an-address', mode: 'value' } }));
        expect((await nextMatch(r => r.id === 44)).result).toMatchObject({ status: 'rejected', issue: { code: 'TURN_NOT_ACTIVE' } });

        sendRaw(JSON.stringify({ id: 99, method: 'shutdown', params: {} }));
        expect((await nextMatch(r => r.id === 99)).result).toMatchObject({ status: 'settled', report: { resourcesReleased: true } });
    } finally {
        await writeFile(join(folder, 'release'), '').catch(() => {});
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await new Promise<void>(resolve => child.once('close', () => resolve()));
        await rm(folder, { recursive: true, force: true });
    }
}, 15000);
