import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { AppSnapshot, Invocation, InvokeResult, JsonObject, ToolResult } from '@aotui/core';
import type { AppInteractionPolicy, InvocationContext } from '@aotui/core/host';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import type { AppExecutionBackend, AppExecutionEvent, AppExecutionRequest } from '../../spi/runtime/execution-backend.js';
import { authorSdk, executionHostFixture } from './__tests__/execution-host-fixture.js';

type ToolRequest = Extract<AppExecutionRequest, { kind: 'invoke'; operation: 'tool' }>;
const good = { q: '😀', e: '1', items: ['a', 'b'] };
const appId = createAppId('invocation');
const desktopId = createDesktopId('desk');
let fixture: Awaited<ReturnType<typeof executionHostFixture>>;
const closing: Array<() => Promise<unknown>> = [];
let sequence = 0;

beforeAll(async () => { fixture = await executionHostFixture(); });
afterEach(async () => { for (const close of closing.splice(0)) await close(); });
afterAll(async () => { await fixture?.remove(); });

const appSource = `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { setTimeout } from 'node:timers/promises';
    import { createApp, createView, defineViewType, ref } from ${JSON.stringify(authorSdk)};

    export default createApp({ app_name: 'invocation', initialize(app) {
        const path = name => join(app.launchConfig.directory, name);
        const enters = (name, input, context) => {
            appendFileSync(path('entries'), JSON.stringify({ name, input, context,
                frozen: Object.isFrozen(input), nestedFrozen: !input.items || Object.isFrozen(input.items) }) + '\\n');
        };
        const Detail = defineViewType()({ name: 'Detail', multiplicity: 'multiple', tools: {
            find: {
                description: 'Record the original input and target',
                inputSchema: { type: 'object', properties: {
                    q: { type: 'string' }, e: { enum: ['1'] }, items: { type: 'array', items: { type: 'string' }, minItems: 2 },
                    n: { type: 'integer', minimum: 1, default: 1 }, payload: {},
                }, required: ['q','e','items'] },
                enabled: context => context.enabled,
                execute({ input, context }) {
                    enters('find', input, context);
                    return { success: true, data: { view: context.target, args: input } };
                },
            },
            flex: {
                description: 'Record an open object',
                inputSchema: { type: 'object', properties: {}, additionalProperties: true },
                execute({ input, context }) {
                    enters('flex', input, context);
                    return { success: true, data: { args: input } };
                },
            },
            flags: {
                description: 'Count business flags',
                inputSchema: { type: 'object', properties: { flags: { type: 'array', items: { type: 'boolean' } } }, required: ['flags'] },
                execute({ input, context }) {
                    enters('flags', input, context);
                    return { success: true, data: { count: input.flags.length, allTrue: input.flags.every(Boolean) } };
                },
            },
            zero: {
                description: 'Use a Tool with no arguments',
                execute({ input, context }) {
                    enters('zero', input, context); return { success: true };
                },
            },
            behavior: {
                description: 'Exercise real business and malformed outcomes',
                inputSchema: { type: 'object', properties: {
                    mode: { enum: ['business', 'throw', 'malformed', 'huge', 'hold'] },
                }, required: ['mode'] },
                async execute({ input, context }) {
                    enters('behavior', input, context);
                    switch (input.mode) {
                        case 'business': return { success: false, error: { code: 'E_HANDLER_ERROR', message: 'A business rule rejected the request' } };
                        case 'throw': throw new Error('business outcome not established');
                        case 'malformed': return { success: true, data: { unsupported: 5n } };
                        case 'huge': return { success: true, data: { text: 'x'.repeat(1024 * 1024) } };
                        case 'hold':
                            while (!existsSync(path('unlock'))) await setTimeout(5);
                            return { success: true, data: { settled: true } };
                    }
                },
            },
        }, onClose: { execute({ context }) {
            enters('close', {}, context);
            return { success: true };
        } } });
        app.defineViewTypes([Detail]);
        let first = createView(Detail, { idPrefix: 'first' });
        const second = createView(Detail, { idPrefix: 'second' });
        let enabled = true;
        let removed = false;
        let state = 'ready';
        function publish() {
            return app.publish(() => [
                ...(removed ? [] : [first.frame({ name: 'first', body: state, context: { enabled, target: 'first' },
                    refs: [ref('word', 'data', { scope: 'public', schema: { type: 'string' } })],
                })]),
                second.frame({ name: 'second', body: 'Second view', context: { enabled: true, target: 'second' } }),
            ]);
        }
        const interval = setInterval(() => {
            if (!existsSync(path('command'))) return;
            const command = readFileSync(path('command'), 'utf8');
            if (command === state) return;
            state = command;
            if (command === 'disable') enabled = false;
            if (command === 'rebind') first = createView(Detail, { idPrefix: 'first' });
            if (command === 'unmount') removed = true;
            const result = publish();
            writeFileSync(path('ack'), result.ok ? command : 'publish-failed');
        }, 5);
        app.registerLifecycle({ close() { clearInterval(interval); } });
        publish();
    } });
`;

const project: AppInteractionPolicy['project'] = ({ source }) => ({
    toolIds: Object.keys(source.tools), refs: Object.values(source.refs).map(ref => ({ viewId: ref.ownerViewId, refId: ref.id })),
    closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
});

async function start(options: { policy?: AppInteractionPolicy; toolsEnabled?: boolean; source?: string } = {}) {
    const app = await fixture.app(options.source ?? appSource);
    const sent: AppExecutionRequest[] = [];
    const delivered: AppExecutionEvent[] = [];
    const direct: AppExecutionEvent[] = [];
    const authorized: InvocationContext[] = [];
    const wire: {
        transport?: ReturnType<AppExecutionBackend['start']>;
        changeRequest?: (request: ToolRequest) => ToolRequest | undefined;
        changeReply?: (reply: AppExecutionEvent) => AppExecutionEvent;
    } = {};
    const backend: AppExecutionBackend = {
        start(launch, emit) {
            const actual = fixture.nodeWorkerBackend.start(launch, event => {
                direct.push(event);
                const delivery = wire.changeReply ? wire.changeReply(event) : event;
                delivered.push(delivery);
                emit(delivery);
            });
            wire.transport = actual;
            return {
                send(request) {
                    sent.push(request);
                    const outgoing = request.kind === 'invoke' && request.operation === 'tool' && wire.changeRequest
                        ? wire.changeRequest(request) : request;
                    if (outgoing) actual.send(outgoing);
                },
                terminate: () => actual.terminate(),
            };
        },
    };
    const host = new fixture.AppWorkerHost({
        appId, desktopId, instanceId: 'invoke-' + ++sequence, installationId: 'invoke', name: 'invocation',
        appModulePath: app.modulePath, config: { directory: app.folder }, toolsEnabled: options.toolsEnabled, backend,
        policy: options.policy ?? { project, authorize(context) { authorized.push(context); return true; }, canReadReceipt: () => true },
        runtimeConfig: { worker: { timeoutMs: 3_000, maxWorkers: Number.POSITIVE_INFINITY } },
    });
    const turns = fixture.createTurnCoordinator();
    closing.push(async () => {
        turns.close();
        return host.beginClose().completion;
    });
    await host.start();

    async function entries() {
        try {
            const contents = await readFile(join(app.folder, 'entries'), 'utf8');
            return contents.trim().split('\n').filter(line => line.length > 0).map(line => JSON.parse(line));
        } catch (error) {
            if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return [];
            throw error;
        }
    }
    async function change(command: 'disable' | 'rebind' | 'unmount') {
        await writeFile(join(app.folder, 'command.tmp'), command);
        await rename(join(app.folder, 'command.tmp'), join(app.folder, 'command'));
        await vi.waitFor(async () => expect(await readFile(join(app.folder, 'ack'), 'utf8')).toBe(command));
        expect(await host.preview()).toMatchObject({ status: 'previewed' });
    }
    async function sample() {
        const observed = await turns.observe(host.interaction);
        if (observed.status !== 'observed') throw new Error(observed.issue.code + ': ' + observed.issue.message);
        return observed.snapshot;
    }
    async function adopt() {
        const snapshot = await sample();
        try {
            const result = turns.adoptTurn({ apps: [{
                snapshot, viewIds: snapshot.views.map(view => view.id), toolIds: snapshot.tools.map(tool => tool.id),
                refs: snapshot.refs.map(ref => ({ viewId: ref.viewId, refId: ref.refId })),
                closeViewIds: snapshot.views.filter(view => view.canClose).map(view => view.id),
            }] });
            if (result.status !== 'adopted') throw new Error(result.issue.code + ': ' + result.issue.message);
            return { snapshot, turn: result.turn };
        } finally { snapshot.release(); }
    }
    function request(snapshot: AppSnapshot, invocationId: string, name = 'find', input: JsonObject = good, page = 'first'): Invocation {
        const viewId = snapshot.views.find(view => view.name === page)?.id;
        const toolId = snapshot.tools.find(tool => tool.name === name)?.id;
        if (!viewId || !toolId) throw new Error('Expected the sampled route for ' + name + ' on ' + page);
        return { kind: 'tool', appId, invocationId, viewId, toolId, input };
    }
    const posts = () => sent.filter((item): item is ToolRequest => item.kind === 'invoke' && item.operation === 'tool');
    return { host, wire, sent, direct, delivered, authorized, entries, change, sample, adopt, request, posts,
        unlock: () => writeFile(join(app.folder, 'unlock'), '') };
}

function business(result: InvokeResult): ToolResult {
    if (result.status !== 'completed') throw new Error('Expected completed invocation: ' + JSON.stringify(result));
    expect(result.admitted).toBe(true);
    return result.result;
}
function receiptIssue(code: string, admitted: boolean) {
    return { status: 'rejected', admitted, issue: { code } };
}
function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(finish => { resolve = finish; });
    return { promise, resolve };
}

it('carries the original validated business input from authorization into the actual handler', async () => {
    const run = await start();
    const { snapshot, turn } = await run.adopt();
    const result = business(await turn.invoke(run.request(snapshot, 'find')));
    expect(result).toEqual({ success: true, data: { view: 'first', args: good } });
    expect(run.authorized[0]).toMatchObject({ rawInput: good, effectiveInput: good });
    expect(run.posts()[0]).toMatchObject({ tool: { name: 'find', viewType: 'Detail' }, input: good });
    expect(await run.entries()).toEqual([{
        name: 'find', context: { enabled: true, target: 'first' }, input: good, frozen: true, nestedFrozen: true,
    }]);
    expect(result.data?.args).not.toHaveProperty('n');
});

it.each(['enum', 'type', 'size', 'range', 'null', 'missing', 'extra', 'getter', 'bytes'] as const)(
    'rejects invalid %s before authorization, dispatch or entry', async invalid => {
        const run = await start();
        const { snapshot, turn } = await run.adopt();
        const input: Record<string, JsonObject[string]> = { ...good };
        const getter = vi.fn(() => '1');
        switch (invalid) {
            case 'enum': input.e = 1; break;
            case 'type': input.items = [1, 'a']; break;
            case 'size': input.items = ['a']; break;
            case 'range': input.n = 0; break;
            case 'null': input.e = null; break;
            case 'missing': delete input.q; break;
            case 'extra': input.EXTRA_PRIVATE = 'PRIVATE_INPUT'; break;
            case 'getter': Object.defineProperty(input, 'e', { enumerable: true, get: getter }); break;
            case 'bytes': input.payload = { text: 'x'.repeat(128 * 1024) }; break;
        }
        expect(await turn.invoke(run.request(snapshot, 'invalid', 'find', input))).toMatchObject({
            status: 'rejected', admitted: false,
        });
        expect(run.authorized).toHaveLength(0);
        expect(run.posts()).toHaveLength(0);
        expect(await run.entries()).toHaveLength(0);
        expect(getter).not.toHaveBeenCalled();
    });

it('keeps the shared raw input node boundary before dispatch', async () => {
    const run = await start();
    const { snapshot, turn } = await run.adopt();
    const input = { flags: Array<boolean>(9_998).fill(true) };
    expect(business(await turn.invoke(run.request(snapshot, 'under', 'flags', input))).data)
        .toEqual({ count: 9_998, allTrue: true });
    expect(await turn.invoke(run.request(snapshot, 'over', 'flags', { flags: Array<boolean>(9_999).fill(true) })))
        .toMatchObject(receiptIssue('INVOCATION_INVALID', false));
    expect(run.authorized).toHaveLength(1);
    expect(run.posts()).toHaveLength(1);
    expect(await run.entries()).toHaveLength(1);
});

it('keeps valid own JSON names and enforces the empty default schema', async () => {
    const run = await start();
    const { snapshot, turn } = await run.adopt();
    const input: JsonObject = JSON.parse('{"extra":true,"__proto__":{"key":"value"},"constructor":{"x":5}}');
    expect(business(await turn.invoke(run.request(snapshot, 'flex', 'flex', input))).data?.args).toEqual(input);
    expect(business(await turn.invoke(run.request(snapshot, 'zero', 'zero', {}))).success).toBe(true);
    expect(await turn.invoke(run.request(snapshot, 'bad-zero', 'zero', { extra: true }))).toMatchObject({
        status: 'rejected', admitted: false,
    });
    expect(run.posts()).toHaveLength(2);
    expect(await run.entries()).toHaveLength(2);
});

it('applies actual authorization denial before dispatch', async () => {
    const run = await start({ policy: { project, authorize: () => false, canReadReceipt: () => true } });
    const { snapshot, turn } = await run.adopt();
    expect(await turn.invoke(run.request(snapshot, 'denied'))).toMatchObject(receiptIssue('INVOCATION_PERMISSION_DENIED', false));
    expect(run.posts()).toHaveLength(0);
    expect(await run.entries()).toHaveLength(0);
});

it.each(['disable', 'rebind', 'unmount'] as const)(
    'uses the original sampled behavior and the actual opening after authorization overlaps %s', async action => {
        const entered = deferred<void>();
        const decision = deferred<boolean>();
        const run = await start({ policy: {
            project, authorize() { entered.resolve(); return decision.promise; }, canReadReceipt: () => true,
        } });
        const { snapshot, turn } = await run.adopt();
        const result = turn.invoke(run.request(snapshot, 'authorized'));
        await entered.promise;
        await run.change(action);
        decision.resolve(true);
        if (action === 'disable') {
            expect(business(await result).data).toMatchObject({ view: 'first' });
            expect(await run.entries()).toHaveLength(1);
        } else {
            expect(await result).toMatchObject(receiptIssue('VIEW_INSTANCE_REVOKED', true));
            expect(await run.entries()).toHaveLength(0);
        }
        expect(run.posts()).toHaveLength(1);
    });

it('refuses admission when the original App closes during authorization', async () => {
    const entered = deferred<void>();
    const decision = deferred<boolean>();
    let signal: InvocationContext['signal'] | undefined;
    const run = await start({ policy: {
        project, authorize(context) {
            signal = context.signal;
            entered.resolve();
            return decision.promise;
        }, canReadReceipt: () => true,
    } });
    const { snapshot, turn } = await run.adopt();
    const result = turn.invoke(run.request(snapshot, 'closing-authorization'));
    await entered.promise;
    const close = run.host.beginClose();
    try {
        await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    } finally { decision.resolve(true); }
    expect(await result).toMatchObject(receiptIssue('APP_INTERACTION_UNAVAILABLE', false));
    expect(run.posts()).toHaveLength(0);
    expect(await run.entries()).toHaveLength(0);
    await expect(close.completion).resolves.toMatchObject({ resourcesReleased: true });
});

it('rejects at actual Worker entry after the admitted transport request outlives its opening', async () => {
    const run = await start();
    const { snapshot, turn } = await run.adopt();
    const held = deferred<ToolRequest>();
    run.wire.changeRequest = request => { held.resolve(request); return undefined; };
    const result = turn.invoke(run.request(snapshot, 'held-transport'));
    const transportRequest = await held.promise;
    await run.change('rebind');
    run.wire.transport!.send(transportRequest);
    expect(await result).toMatchObject(receiptIssue('VIEW_INSTANCE_REVOKED', true));
    expect(await run.entries()).toHaveLength(0);
});

it('revalidates business parameters in the Worker after actual dispatch', async () => {
    const run = await start();
    const { snapshot, turn } = await run.adopt();
    run.wire.changeRequest = request => ({ ...request, input: { q: [], e: '1', items: ['a', 'b'] } });
    expect(await turn.invoke(run.request(snapshot, 'worker-revalidate'))).toMatchObject(receiptIssue('E_INVALID_ARGS', true));
    expect(run.authorized).toHaveLength(1);
    expect(await run.entries()).toHaveLength(0);
});

it.each(['business', 'throw', 'malformed', 'huge'] as const)('keeps the real admitted outcome after %s handler output', async mode => {
    const run = await start();
    const { snapshot, turn } = await run.adopt();
    const result = await turn.invoke(run.request(snapshot, 'outcome', 'behavior', { mode }));
    if (mode === 'business') expect(business(result)).toEqual({
        success: false, error: { code: 'E_HANDLER_ERROR', message: 'A business rule rejected the request' },
    });
    else expect(result).toMatchObject({ status: 'unknown', admitted: true, issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });
    expect(await run.entries()).toHaveLength(1);
    expect(business(await turn.invoke(run.request(snapshot, 'next'))).success).toBe(true);
});

it('uses the admitted record for a same-ID replay and protects explicit receipt reads', async () => {
    let canRead = true;
    const policy = { project: vi.fn(project), authorize: vi.fn(() => true), canReadReceipt: vi.fn(() => canRead) };
    const run = await start({ policy });
    const { snapshot, turn } = await run.adopt();
    const request = run.request(snapshot, 'replay');
    const first = await turn.invoke(request);
    expect(business(first)).toMatchObject({ success: true });
    expect(await turn.invoke(request)).toEqual(first);
    expect(await turn.invoke(run.request(snapshot, 'replay', 'find', good, 'second')))
        .toMatchObject(receiptIssue('INVOCATION_ID_CONFLICT', false));
    expect(run.posts()).toHaveLength(1);
    expect(await run.entries()).toHaveLength(1);
    expect(await run.host.interaction.readReceipt('replay')).toEqual(first);
    canRead = false;
    expect(await run.host.interaction.readReceipt('replay')).toMatchObject({ status: 'unavailable' });
    for (const callback of Object.values(policy)) expect(callback.mock.contexts.every(context => context === policy)).toBe(true);
});

it('keeps a settled business failure separate from release and a new App instance', async () => {
    const original = await start();
    const first = await original.adopt();
    const before = original.request(first.snapshot, 'write', 'behavior', { mode: 'business' });
    expect(business(await first.turn.invoke(before)).success).toBe(false);
    await expect(original.host.beginClose().completion).resolves.toMatchObject({ ok: true, resourcesReleased: true });
    const replacement = await start();
    const next = await replacement.adopt();
    expect(first.snapshot.instanceId).not.toBe(next.snapshot.instanceId);
    expect(business(await next.turn.invoke(replacement.request(next.snapshot, 'write'))).success).toBe(true);
    expect(await first.turn.invoke(before)).toMatchObject({ status: 'rejected', admitted: false });
    expect(await original.entries()).toHaveLength(1);
    expect(await replacement.entries()).toHaveLength(1);
});

it('keeps admitted work pending across an invalid terminal until the actual Worker exits', async () => {
    const run = await start();
    const first = await run.adopt();
    const work = first.turn.invoke(run.request(first.snapshot, 'held', 'behavior', { mode: 'hold' }), { timeoutMs: 200 });
    try {
        await vi.waitFor(async () => expect(await run.entries()).toHaveLength(1));
        expect(await first.turn.invoke(run.request(first.snapshot, 'busy', 'zero', {})))
            .toMatchObject(receiptIssue('INVOCATION_BUSY', false));
        const next = await run.adopt();
        expect(await next.turn.invoke(run.request(next.snapshot, 'busy-next', 'zero', {})))
            .toMatchObject(receiptIssue('INVOCATION_BUSY', false));
        run.wire.changeReply = event => event.kind === 'reply' && event.status === 'tool'
            ? Object.assign({}, event, { unexpected: true }) : event;
        await run.unlock();
        await vi.waitFor(() => expect(run.delivered.some(event => Object.hasOwn(event, 'unexpected'))).toBe(true));
        expect(await work).toMatchObject({ status: 'pending', admitted: true, invocationId: 'held' });
        expect(await run.host.interaction.readReceipt('held')).toMatchObject({ status: 'pending', admitted: true });
        expect(await next.turn.invoke(run.request(next.snapshot, 'still-busy', 'zero', {})))
            .toMatchObject(receiptIssue('INVOCATION_BUSY', false));
        expect(run.posts()).toHaveLength(1);
        expect(await run.entries()).toHaveLength(1);
        const closed = await run.host.beginClose().completion;
        expect(closed).toMatchObject({ resourcesReleased: true, unresolvedInvocations: [
            { invocationId: 'held', status: 'unknown' },
        ] });
        expect(run.direct.some(event => event.kind === 'exited')).toBe(true);
    } finally { await run.unlock(); }
});

it('exposes read-only snapshots while the backend gate denies both direct operations', async () => {
    const run = await start({ toolsEnabled: false });
    const snapshot = await run.sample();
    try {
        expect(snapshot.views).toHaveLength(2);
        expect(snapshot.tools).toEqual([]);
        expect(snapshot.refs).toMatchObject([{ refId: 'word', scope: 'public' }]);
        const operation = run.sent.findLast(item => item.kind === 'observe' && item.retain);
        const viewId = snapshot.views[0].id;
        expect(operation?.id).toBeDefined();
        const audit = { kind: 'invoke', sampleId: operation!.id, viewId } as const;
        run.wire.transport!.send({ ...audit, id: 'tools-off', operation: 'tool', tool: { name: 'find', viewType: 'Detail' }, input: good });
        run.wire.transport!.send({ ...audit, id: 'close-off', operation: 'closeView' });
        for (const id of ['tools-off', 'close-off']) {
            await vi.waitFor(() => expect(run.direct.find(event => 'id' in event && event.id === id)).toMatchObject({
                status: 'tool', terminal: { status: 'rejected', issue: { code: 'TOOL_EXECUTION_UNAVAILABLE' } },
            }));
        }
        expect(await run.entries()).toHaveLength(0);
    } finally { snapshot.release(); }
});
