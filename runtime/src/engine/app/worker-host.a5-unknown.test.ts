import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { APP_PROTOCOL, APP_PROTOCOL_MAJOR, type AppObservation, type JsonObject, type Turn } from '@aotui/core';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import type { AppExecutionBackend, AppExecutionEvent, AppExecutionRequest, ExecutionReply } from '../../spi/runtime/execution-backend.js';
import { localCommandBackend } from '../../transport/local-command-backend.js';
import { observeOne, selection } from '../../e2e-test/__tests__/hosted-node-fixture.js';
import { authorSdk, executionHostFixture } from './__tests__/execution-host-fixture.js';

type ToolReply = Extract<ExecutionReply, { status: 'tool' }>;
type ToolRequest = Extract<AppExecutionRequest, { kind: 'invoke'; operation: 'tool' }>;

let fixture: Awaited<ReturnType<typeof executionHostFixture>>;
const cleanup: Array<() => Promise<void>> = [];
let seq = 0;

beforeAll(async () => { fixture = await executionHostFixture(); });
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
afterAll(async () => { await fixture?.remove(); });

const nodeAppSource = `
    import { appendFileSync, existsSync } from 'node:fs';
    import { join } from 'node:path';
    import { setTimeout } from 'node:timers/promises';
    import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};

    export default createApp({ app_name: 'a5_app', initialize(app) {
        const path = name => join(app.launchConfig.folder, name);
        const Page = defineViewType({ name: 'Page', id: 'page', multiplicity: 'single', tools: {
            write: {
                description: 'Append once to disk and optionally wait for unlock.',
                inputSchema: { type: 'object', properties: {
                    label: { type: 'string' },
                    hold: { type: 'boolean' },
                }, required: ['label'] },
                async execute({ input }) {
                    appendFileSync(path('writes.log'), input.label + '\\n');
                    if (input.hold) {
                        while (!existsSync(path('unlock'))) await setTimeout(5);
                    }
                    return { success: true, data: { label: input.label } };
                },
            },
        } });
        app.defineViewTypes([Page]);
        app.publish(() => [Page.frame({ body: 'A5 Page' })]);
        app.registerLifecycle({ async close() {
            while (existsSync(path('hold-close')) && !existsSync(path('release-close'))) await setTimeout(5);
        } });
    } });
`;

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

async function readWrites(folder: string): Promise<string[]> {
    try {
        const raw = await readFile(join(folder, 'writes.log'), 'utf8');
        return raw.trim().split('\n').filter(Boolean);
    } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return [];
        throw error;
    }
}

function toolInvoke(turn: Turn, snapshot: AppObservation, invocationId: string, args: JsonObject) {
    const tool = snapshot.tools[0]!;
    const view = snapshot.views[0]!;
    return turn.invoke({ kind: 'tool', appId: snapshot.appId, invocationId, toolId: tool.id, viewId: view.id, args });
}

async function startNodeApp(name = 'a5_app') {
    const app = await fixture.app(nodeAppSource);
    const id = ++seq;
    const appId = createAppId(name + '_' + id);
    const desktopId = createDesktopId('a5');
    let emitEvent!: (event: AppExecutionEvent | Record<string, unknown>) => void;
    let interceptToolReply: ((reply: ToolReply, emit: (event: AppExecutionEvent) => void) => void) | undefined;
    let interceptObserveReply: ((reply: ExecutionReply, emit: (event: AppExecutionEvent) => void) => void) | undefined;
    const toolRequests: ToolRequest[] = [];
    const rawEvents: AppExecutionEvent[] = [];

    const backend: AppExecutionBackend = {
        start(launch, emit) {
            emitEvent = event => emit(event as AppExecutionEvent);
            const actual = fixture.nodeWorkerBackend.start(launch, event => {
                rawEvents.push(event);
                if (event.kind === 'reply' && event.status === 'tool' && interceptToolReply) {
                    interceptToolReply(event, emit);
                    return;
                }
                if (event.kind === 'reply' && event.status !== 'tool' && interceptObserveReply) {
                    interceptObserveReply(event, emit);
                    return;
                }
                emit(event);
            });
            return {
                send(request) {
                    if (request.kind === 'invoke' && request.operation === 'tool') toolRequests.push(request);
                    actual.send(request);
                },
                terminate: () => actual.terminate(),
            };
        },
    };

    const host = new fixture.AppWorkerHost({
        appId, desktopId, instanceId: 'a5-node-' + id, installationId: 'a5-' + id, name: 'a5_app',
        appModulePath: app.modulePath, config: { folder: app.folder }, backend,
        runtimeConfig: { worker: { timeoutMs: 2_000, maxWorkers: Number.POSITIVE_INFINITY } },
    });
    const turns = fixture.createTurnCoordinator();
    cleanup.push(async () => {
        await writeFile(join(app.folder, 'unlock'), '').catch(() => {});
        await writeFile(join(app.folder, 'release-close'), '').catch(() => {});
        turns.close();
        await host.beginClose().completion;
    });
    await host.start();

    async function adopt() {
        const turn = turns.beginTurn();
        const observed = await observeOne(turn, host.interaction);
        if (observed.status !== 'observed') throw Error(JSON.stringify(observed));
        const snapshot = observed.observation;
        const adopted = turn.adopt({ apps: [selection(snapshot)] });
        if (adopted.status !== 'adopted') throw Error(JSON.stringify(adopted));
        return { turn, snapshot };
    }

    return {
        appId, folder: app.folder, host, turns, toolRequests, rawEvents, adopt,
        emit: (event: AppExecutionEvent | Record<string, unknown>) => emitEvent(event),
        setToolInterceptor: (fn: typeof interceptToolReply) => { interceptToolReply = fn; },
        setObserveInterceptor: (fn: typeof interceptObserveReply) => { interceptObserveReply = fn; },
        unlock: () => writeFile(join(app.folder, 'unlock'), ''),
        holdClose: () => writeFile(join(app.folder, 'hold-close'), ''),
        releaseClose: () => writeFile(join(app.folder, 'release-close'), ''),
    };
}

it.each([
    'oversized-tool',
    'malformed-tool',
    'wait-failed',
    'wrong-status-done',
    'wrong-status-failed',
    'wrong-status-projection',
] as const)('Node Worker settles unknown immediately on correlated %s, isolates sibling Apps, and releases on late legitimate completion without rewriting unknown', async faultKind => {
    const primary = await startNodeApp('primary');
    const sibling = await startNodeApp('sibling');
    const first = await primary.adopt();
    const other = await sibling.adopt();
    const heldReply = deferred<{ reply: ToolReply; emit: (event: AppExecutionEvent) => void }>();

    primary.setToolInterceptor((reply, emit) => {
        primary.setToolInterceptor(undefined);
        heldReply.resolve({ reply, emit });
    });

    const inFlight = toolInvoke(first.turn, first.snapshot, 'inv-1', { label: 'write-once' });
    const { reply, emit } = await heldReply.promise;
    expect(await readWrites(primary.folder)).toEqual(['write-once']);

    // Unrelated identity or obsolete request IDs must NEVER trigger unknown.
    for (const unrelated of [
        { ...reply, appId: createAppId('wrong_app') },
        { ...reply, instanceId: 'wrong-instance' },
        { ...reply, id: 'stale-request-id' },
        { kind: 'waitFailed', id: 'stale-request-id', appId: reply.appId, instanceId: reply.instanceId },
    ]) {
        primary.emit(unrelated);
    }
    expect(await primary.host.interaction.readReceipt({ turnId: first.turn.id, invocationId: 'inv-1' })).toMatchObject({ status: 'pending', admitted: true });

    // A failing control request (observe) must stay isolated from the active business invocation.
    primary.setObserveInterceptor((observeReply) => {
        primary.setObserveInterceptor(undefined);
        primary.emit({ kind: 'reply', id: observeReply.id, appId: reply.appId, instanceId: reply.instanceId, status: 'done', unexpected: true });
    });
    expect(await primary.host.preview()).toMatchObject({ status: 'rejected', issue: { code: 'APP_PROTOCOL_INVALID' } });
    expect(await primary.host.interaction.readReceipt({ turnId: first.turn.id, invocationId: 'inv-1' })).toMatchObject({ status: 'pending', admitted: true });

    // Deliver the correlated bad reply for the active business invocation.
    const badEvent: Record<string, unknown> = (() => {
        switch (faultKind) {
            case 'oversized-tool':
                return { ...reply, terminal: { status: 'completed', result: { success: true, data: { pad: 'x'.repeat(600 * 1024) } } } };
            case 'malformed-tool':
                return { ...reply, extra: true };
            case 'wait-failed':
                return { kind: 'waitFailed', id: reply.id, appId: reply.appId, instanceId: reply.instanceId };
            case 'wrong-status-done':
                return { kind: 'reply', id: reply.id, appId: reply.appId, instanceId: reply.instanceId, status: 'done' };
            case 'wrong-status-failed':
                return { kind: 'reply', id: reply.id, appId: reply.appId, instanceId: reply.instanceId, status: 'failed',
                    issue: { code: 'E_FAIL', message: 'Wrong kind for business request' } };
            case 'wrong-status-projection':
                return { kind: 'reply', id: reply.id, appId: reply.appId, instanceId: reply.instanceId, status: 'projection_failed',
                    sourceEpoch: 1, issue: { code: 'SNAPSHOT_INVALID', message: 'Wrong kind for business request' } };
        }
    })();
    primary.emit(badEvent);

    const receipt = await inFlight;
    expect(receipt).toMatchObject({ status: 'unknown', admitted: true, invocationId: 'inv-1', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });
    expect(await primary.host.interaction.readReceipt({ turnId: first.turn.id, invocationId: 'inv-1' })).toEqual(receipt);
    expect(await toolInvoke(first.turn, first.snapshot, 'inv-1', { label: 'write-once' })).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
    expect(await toolInvoke(first.turn, first.snapshot, 'blocked-while-held', { label: 'must-not-enter' }))
        .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_BUSY' } });

    // Sibling App remains completely usable while primary's slot is held.
    expect(await toolInvoke(other.turn, other.snapshot, 'sibling-ok', { label: 'sibling-write' }))
        .toMatchObject({ status: 'completed', admitted: true, result: { success: true, data: { label: 'sibling-write' } } });
    expect(await readWrites(sibling.folder)).toEqual(['sibling-write']);

    // Late legitimate completion on the healthy connection releases the slot WITHOUT rewriting the delivered unknown receipt.
    emit(reply);
    expect(await primary.host.interaction.readReceipt({ turnId: first.turn.id, invocationId: 'inv-1' })).toEqual(receipt);
    expect(await toolInvoke(first.turn, first.snapshot, 'inv-1', { label: 'write-once' })).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
    expect(await readWrites(primary.folder)).toEqual(['write-once']);

    expect(await toolInvoke(first.turn, first.snapshot, 'inv-2', { label: 'second-write' }))
        .toMatchObject({ status: 'completed', admitted: true, result: { success: true, data: { label: 'second-write' } } });
    expect(await readWrites(primary.folder)).toEqual(['write-once', 'second-write']);
});

it.each(['unknown-before-close', 'close-before-unknown'] as const)(
    'Node Worker preserves unresolved unknown in CloseReport when late legitimate completion arrives during grace (%s)', async order => {
        const run = await startNodeApp('close_order');
        const { turn, snapshot } = await run.adopt();
        await run.holdClose();

        const heldReply = deferred<{ reply: ToolReply; emit: (event: AppExecutionEvent) => void }>();
        run.setToolInterceptor((reply, emit) => {
            run.setToolInterceptor(undefined);
            heldReply.resolve({ reply, emit });
        });

        const inFlight = toolInvoke(turn, snapshot, 'inv-order', { label: 'once', hold: true });
        await vi.waitFor(async () => expect(await readWrites(run.folder)).toEqual(['once']));

        let closeHandle: ReturnType<typeof run.host.beginClose>;
        if (order === 'unknown-before-close') {
            await run.unlock();
            const { reply, emit } = await heldReply.promise;
            run.emit({ ...reply, unexpected: true });
            expect(await inFlight).toMatchObject({ status: 'unknown', admitted: true, invocationId: 'inv-order' });
            closeHandle = run.host.beginClose();
            emit(reply);
        } else {
            closeHandle = run.host.beginClose();
            await run.unlock();
            const { reply, emit } = await heldReply.promise;
            run.emit({ ...reply, unexpected: true });
            expect(await inFlight).toMatchObject({ status: 'unknown', admitted: true, invocationId: 'inv-order' });
            emit(reply);
        }

        await run.releaseClose();
        const report = await closeHandle.completion;
        expect(report).toMatchObject({
            state: 'settled',
            resourcesReleased: true,
            ok: false,
            unresolvedInvocations: [{ invocationId: 'inv-order', status: 'unknown' }],
        });
        expect(report.failures.some(item => item.code === 'APP_PROTOCOL_INVALID')).toBe(true);
        expect(await readWrites(run.folder)).toEqual(['once']);
    });

it.each(['late-release', 'exit-only'] as const)(
    'Command subprocess backend settles unknown immediately on correlated oversized/malformed tool reply (%s)', async mode => {
        const folder = await mkdtemp(join(tmpdir(), 'aotui-a5-cmd-'));
        const script = join(folder, 'cmd-app.mjs');
        const writesPath = join(folder, 'writes.log');
        const scriptCode = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const protocol = ${JSON.stringify(APP_PROTOCOL)};
const major = ${APP_PROTOCOL_MAJOR};
const writesPath = ${JSON.stringify(writesPath)};
const mode = ${JSON.stringify(mode)};
let appId = '', instanceId = '', pendingReply = null;

function send(packet) {
    process.stdout.write(JSON.stringify(packet) + '\\n');
}

const viewTypes = [{
    name: 'Page', id: 'page', multiplicity: 'single', contextual: false, hasClose: false,
    tools: [{ name: 'write', description: 'Append once', inputSchema: {
        type: 'object', properties: { label: { type: 'string' }, corrupt: { type: 'boolean' } }, required: ['label'], additionalProperties: false,
    } }],
}];
const frame = {
    sourceEpoch: 1,
    views: [{ id: 'page', type: 'Page', viewInstanceId: 'm:1', name: 'Page', body: 'Cmd Page', tools: ['write'], canClose: false }],
    refs: [],
};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
        send({ type: 'hello', protocol, major, capabilities: [], requires: [] });
        return;
    }
    if (msg.type === 'initialize') {
        appId = msg.appId; instanceId = msg.instanceId;
        send({ type: 'reply', id: msg.id, appId, instanceId, status: 'ready' });
        return;
    }
    if (msg.type === 'open') {
        send({ type: 'reply', id: msg.id, appId, instanceId, status: 'done', frame, viewTypes });
        return;
    }
    if (msg.type === 'observe') {
        send({ type: 'reply', id: msg.id, appId, instanceId, status: 'done', frame });
        return;
    }
    if (msg.type === 'invoke') {
        appendFileSync(writesPath, msg.input.label + '\\n');
        const validReply = { type: 'reply', id: msg.id, appId, instanceId, status: 'tool',
            terminal: { status: 'completed', result: { success: true, data: { label: msg.input.label } } } };
        if (msg.input.corrupt) {
            // Send oversized (>520 KiB, <16 MiB line limit) correlated tool reply first.
            send({ type: 'reply', id: msg.id, appId, instanceId, status: 'tool',
                terminal: { status: 'completed', result: { success: true, data: { pad: 'z'.repeat(600 * 1024) } } } });
            if (mode === 'late-release') {
                pendingReply = validReply;
                setTimeout(() => { if (pendingReply) { const r = pendingReply; pendingReply = null; send(r); } }, 80);
            }
            return;
        }
        send(validReply);
        return;
    }
    if (msg.type === 'stop') {
        send({ type: 'reply', id: msg.id, appId, instanceId, status: 'done' });
        return;
    }
    if (msg.type === 'close') {
        send({ type: 'reply', id: msg.id, appId, instanceId, status: 'done', cleanup: { status: 'not-required' } });
        return;
    }
});
`;
        await writeFile(script, scriptCode, 'utf8');
        const id = ++seq;
        const appId = createAppId('cmd_a5_' + id);
        const host = new fixture.AppWorkerHost({
            appId, desktopId: createDesktopId('a5cmd'), instanceId: 'cmd-' + id, installationId: 'cmd-' + id, name: 'cmd_a5',
            command: [process.execPath, script], backend: localCommandBackend(),
            runtimeConfig: { worker: { timeoutMs: 2_000, maxWorkers: Number.POSITIVE_INFINITY } },
        });
        const turns = fixture.createTurnCoordinator();
        cleanup.push(async () => {
            turns.close();
            await host.beginClose().completion;
            await rm(folder, { recursive: true, force: true });
        });
        await host.start();
        const turn = turns.beginTurn();
        const observed = await observeOne(turn, host.interaction);
        if (observed.status !== 'observed') throw Error(JSON.stringify(observed));
        const snapshot = observed.observation;
        const adopted = turn.adopt({ apps: [selection(snapshot)] });
        if (adopted.status !== 'adopted') throw Error(JSON.stringify(adopted));

        const first = await toolInvoke(turn, snapshot, 'cmd-1', { label: 'cmd-once', corrupt: true });
        expect(first).toMatchObject({ status: 'unknown', admitted: true, invocationId: 'cmd-1', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });
        expect(await host.interaction.readReceipt({ turnId: turn.id, invocationId: 'cmd-1' })).toEqual(first);
        expect(await toolInvoke(turn, snapshot, 'cmd-busy', { label: 'blocked', corrupt: false }))
            .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_BUSY' } });
        expect(await readWrites(folder)).toEqual(['cmd-once']);

        if (mode === 'late-release') {
            await vi.waitFor(async () => {
                const retry = await toolInvoke(turn, snapshot, 'cmd-after-' + Date.now(), { label: 'after-late', corrupt: false });
                expect(retry).toMatchObject({ status: 'completed', admitted: true, result: { success: true, data: { label: 'after-late' } } });
            }, { timeout: 2_000 });
            expect(await host.interaction.readReceipt({ turnId: turn.id, invocationId: 'cmd-1' })).toEqual(first);
            expect(await readWrites(folder)).toEqual(['cmd-once', 'after-late']);
        } else {
            const report = await host.beginClose().completion;
            expect(report).toMatchObject({
                state: 'settled',
                resourcesReleased: true,
                ok: false,
                unresolvedInvocations: [{ invocationId: 'cmd-1', status: 'unknown' }],
            });
            expect(await readWrites(folder)).toEqual(['cmd-once']);
        }
    });

it('Custom backend settles unknown on correlated bad reply, waits for physical exit after channelEnded, and never leaks capacity early', async () => {
    const id = ++seq;
    const appId = createAppId('custom_a5_' + id);
    const instanceId = 'custom-' + id;
    let emitEvent!: (event: AppExecutionEvent) => void;
    let lastBusinessId = '';
    let terminated = false;

    const viewTypes = [{
        name: 'Page', id: 'page', multiplicity: 'single' as const, contextual: false, hasClose: false,
        tools: [{ name: 'act', description: 'Act once', inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false } }],
    }];
    const frame = {
        sourceEpoch: 1,
        views: [{ id: 'page', type: 'Page', viewInstanceId: 'm:1', name: 'Page', body: 'Custom', tools: ['act'], canClose: false }],
        refs: [],
    };

    const backend: AppExecutionBackend = {
        start(_launch, emit) {
            emitEvent = emit;
            return {
                send(request) {
                    if (request.kind === 'initialize') {
                        queueMicrotask(() => emit({ kind: 'reply', id: request.id, appId, instanceId, status: 'ready' }));
                    } else if (request.kind === 'open') {
                        queueMicrotask(() => emit({ kind: 'reply', id: request.id, appId, instanceId, status: 'done', frame, viewTypes }));
                    } else if (request.kind === 'observe') {
                        queueMicrotask(() => emit({ kind: 'reply', id: request.id, appId, instanceId, status: 'done', frame }));
                    } else if (request.kind === 'invoke') {
                        lastBusinessId = request.id;
                    }
                },
                terminate() { terminated = true; },
            };
        },
    };

    const host = new fixture.AppWorkerHost({
        appId, desktopId: createDesktopId('a5custom'), instanceId, installationId: 'custom-' + id, name: 'custom_a5',
        backend, runtimeConfig: { worker: { timeoutMs: 2_000, maxWorkers: Number.POSITIVE_INFINITY } },
    });
    const turns = fixture.createTurnCoordinator();
    cleanup.push(async () => {
        turns.close();
        emitEvent?.({ kind: 'exited' });
        await host.beginClose().completion;
    });
    await host.start();
    const turn = turns.beginTurn();
    const observed = await observeOne(turn, host.interaction);
    if (observed.status !== 'observed') throw Error(JSON.stringify(observed));
    const snapshot = observed.observation;
    const adopted = turn.adopt({ apps: [selection(snapshot)] });
    if (adopted.status !== 'adopted') throw Error(JSON.stringify(adopted));

    const inFlight = toolInvoke(turn, snapshot, 'custom-1', {});
    await vi.waitFor(() => expect(lastBusinessId).not.toBe(''));

    // Correlated wrong-status reply settles unknown immediately while slot stays held.
    emitEvent({ kind: 'reply', id: lastBusinessId, appId, instanceId, status: 'done' });
    expect(await inFlight).toMatchObject({ status: 'unknown', admitted: true, invocationId: 'custom-1', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });
    expect(await toolInvoke(turn, snapshot, 'custom-busy', {}))
        .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_BUSY' } });

    // Channel ends without physical exit -> resources MUST stay held until exited arrives.
    emitEvent({ kind: 'channelEnded', issue: { code: 'PIPE_BROKEN', message: 'Channel closed.' } });
    const closing = host.beginClose();
    expect(await closing.wait({ timeoutMs: 30 })).toMatchObject({
        status: 'deadline',
        report: { state: 'closing', resourcesReleased: false, unresolvedInvocations: [{ invocationId: 'custom-1', status: 'unknown' }] },
    });

    expect(terminated).toBe(true);
    // Physical exit arrives after the immediate termination request.
    emitEvent({ kind: 'exited' });
    const settled = await closing.completion;
    expect(settled).toMatchObject({
        state: 'settled',
        resourcesReleased: true,
        ok: false,
        unresolvedInvocations: [{ invocationId: 'custom-1', status: 'unknown' }],
    });
});
