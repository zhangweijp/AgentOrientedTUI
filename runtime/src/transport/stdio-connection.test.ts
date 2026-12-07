import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createStdioConnection, stdioLimits, type StdioLimits } from './stdio-connection.js';
import { createCloseHandle, snapshotClose } from '../engine/core/close-handle.js';
import { createRuntime, type AppID, type IDesktop, type IKernel, type UpdateSignal } from '../index.js';
import { runStdioConnection } from '../stdio-bridge.js';
import { executionHostFixture } from '../engine/app/__tests__/execution-host-fixture.js';

class Sink extends EventEmitter {
    writableEnded = false;
    destroyed = false;
    ready = false;
    readonly writes: Array<{ value: Record<string, unknown>; done: (cause?: Error) => void }> = [];

    write(line: string, done: (cause?: Error) => void): boolean {
        this.writes.push({ value: JSON.parse(line), done });
        return this.ready;
    }
}

const packet = (id: number, method: string) => JSON.stringify({ id, method }) + '\n';
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

it('retains separate request slots until output delivery and keeps a later control behind a blocked line', async () => {
    const input = new PassThrough(), output = new Sink();
    const requests: number[] = [];
    const first = Promise.withResolvers<{ result: null }>();
    const connection = createStdioConnection({ input, output }, async value => {
        const { id } = value as { id: number };
        requests.push(id);
        return id === 1 ? first.promise : { result: null };
    }, { ...stdioLimits, ordinary: 1, refused: 1, control: 1 });
    connection.start();
    input.write(Buffer.from(packet(1, 'desktop') + packet(2, 'desktop') + packet(3, 'releaseTurn') +
        packet(4, 'desktop') + packet(5, 'shutdown')));
    await tick();
    expect(requests).toEqual([1, 3]);
    expect(output.writes.map(write => write.value)).toEqual([{ id: 2, error: expect.objectContaining({ code: 'REQUEST_CAPACITY' }) }]);

    output.writes[0]!.done();
    await tick();
    expect(output.writes).toHaveLength(1);
    expect(requests).toEqual([1, 3]);
    output.emit('drain');
    await tick();
    expect(output.writes[1]?.value).toEqual({ id: 3, result: null });
    output.emit('drain');
    await tick();
    expect(output.writes).toHaveLength(2);
    output.writes[1]!.done();
    await tick();
    expect(requests).toEqual([1, 3, 5]);
    expect(output.writes[2]?.value).toEqual({ id: 4, error: expect.objectContaining({ code: 'REQUEST_CAPACITY' }) });

    first.resolve({ result: null });
    input.end();
    await tick();
    output.writes[2]!.done();
    for (const index of [3, 4]) {
        output.emit('drain');
        await tick();
        output.writes[index]!.done();
    }
    await connection.closed;
    expect(output.writes.map(write => write.value.id)).toEqual([2, 3, 4, 5, 1]);
    expect(connection.signal.aborted).toBe(false);
});

it.each(['preview', 'invoke'])('applies the output byte ceiling to escaped %s results', async method => {
    const input = new PassThrough(), output = new Sink();
    output.ready = true;
    const respond = vi.fn(async () => ({ result: '汉\u0001'.repeat(80) }));
    const connection = createStdioConnection({ input, output }, respond, { ...stdioLimits, outputBytes: 512 });
    connection.start();
    input.end(Buffer.from(packet(8, method).trimEnd()));
    await tick();
    expect(respond).toHaveBeenCalledTimes(1);
    if (method === 'preview') {
        expect(output.writes[0]?.value).toEqual({ id: 8, error: expect.objectContaining({ code: 'RESPONSE_CAPACITY' }) });
        output.writes[0]!.done();
    } else {
        expect(output.writes).toEqual([]);
        expect(connection.signal.aborted).toBe(true);
    }
    await connection.closed;
});

it.each([true, false])('abandons a blocked writer returning %s and removes its listeners', async ready => {
    vi.useFakeTimers();
    try {
        const input = new PassThrough(), output = new Sink();
        output.ready = ready;
        const connection = createStdioConnection({ input, output }, async () => ({ result: null }),
            { ...stdioLimits, progressMs: 20 });
        connection.start();
        input.write(Buffer.from(packet(1, 'desktop')));
        await vi.advanceTimersByTimeAsync(0);
        expect(output.writes).toHaveLength(1);
        if (!ready) output.writes[0]!.done();
        await vi.advanceTimersByTimeAsync(20);
        await connection.closed;
        expect(connection.signal.aborted).toBe(true);
        expect(input.listenerCount('data')).toBe(0);
        expect(output.listenerCount('drain')).toBe(0);
        output.writes[0]!.done();
        expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
});

it('does not extend the EOF deadline when earlier frames keep draining', async () => {
    vi.useFakeTimers();
    try {
        const input = new PassThrough(), output = new Sink();
        const connection = createStdioConnection({ input, output }, async () => ({ result: null }),
            { ...stdioLimits, progressMs: 20, finalMs: 25 });
        connection.start();
        input.end(Buffer.from(packet(1, 'desktop') + packet(2, 'desktop') + packet(3, 'desktop')));
        await vi.advanceTimersByTimeAsync(10);
        output.writes[0]!.done();
        output.emit('drain');
        await vi.advanceTimersByTimeAsync(10);
        output.writes[1]!.done();
        output.emit('drain');
        await vi.advanceTimersByTimeAsync(5);
        await connection.closed;
        expect(output.writes).toHaveLength(3);
        expect(connection.signal.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
});

it('checks an unprocessed suffix before copying and parses bounded fragments in a second connection', async () => {
    const limits: StdioLimits = { ...stdioLimits, ordinary: 1, refused: 1, inputBytes: 1024 };
    const input = new PassThrough(), output = new Sink();
    const respond = vi.fn(async () => ({ result: null }));
    const connection = createStdioConnection({ input, output }, respond, limits);
    connection.start();
    input.write(Buffer.from(packet(1, 'desktop') + packet(2, 'desktop') + packet(3, 'desktop') + ' '.repeat(2048)));
    await connection.closed;
    expect(connection.signal.aborted).toBe(true);
    expect(respond).not.toHaveBeenCalled();

    const fragmented = new PassThrough(), next = new Sink();
    const accepted = createStdioConnection({ input: fragmented, output: next }, respond, limits);
    accepted.start();
    for (const byte of Buffer.from(' '.repeat(600) + packet(8, 'desktop').trimEnd()))
        fragmented.write(Buffer.from([byte]));
    fragmented.end();
    await tick();
    expect(next.writes[0]?.value).toEqual({ id: 8, result: null });
    next.writes[0]!.done();
    await accepted.closed;
    expect(accepted.signal.aborted).toBe(false);
});

it.each([false, true])('retries an unreleased shutdown only after an explicit second request (%s)', async explicit => {
    const input = new PassThrough(), output = new Sink();
    output.ready = true;
    const result = (resourcesReleased: boolean) => snapshotClose({ scope: 'runtime', state: 'settled', resourcesReleased,
        appCleanup: [], failures: [], unresolvedInvocations: [] });
    const first = result(false), second = result(true);
    const handle = (report: ReturnType<typeof result>) => createCloseHandle(() => report, Promise.resolve(report));
    const desktop = { output: { subscribe() {}, unsubscribe() {} } } as unknown as IDesktop;
    const beginClose = vi.fn().mockReturnValueOnce(handle(first)).mockReturnValueOnce(handle(second));
    const runtime = { createDesktop: async () => desktop, beginClose } as unknown as IKernel;
    const finished = runStdioConnection({ runtime, input, output });
    input.write(Buffer.from('{"id":1,"method":"initialize","params":{"protocol":"aotui-stdio","majorVersion":12}}\n'));
    input.write(Buffer.from(packet(2, 'shutdown')));
    await tick();
    expect(output.writes[0]?.value.id).toEqual(1);
    output.writes[0]!.done();
    await tick();
    expect(output.writes[1]?.value).toEqual({ id: 2, result: { status: 'settled', report: first } });
    output.writes[1]!.done();
    expect(beginClose).toHaveBeenCalledTimes(1);
    if (explicit) {
        input.write(Buffer.from(packet(3, 'shutdown')));
        await tick();
        expect(output.writes[2]?.value).toEqual({ id: 3, result: { status: 'settled', report: second } });
        output.writes[2]!.done();
    } else input.end();
    await expect(finished).resolves.toEqual(explicit ? second : first);
    expect(beginClose).toHaveBeenCalledTimes(explicit ? 2 : 1);
    expect(input.listenerCount('data')).toBe(0);
});

it('coalesces consecutive view_updated notifications per instance and preserves RPC response slots under backpressure', async () => {
    const input = new PassThrough(), output = new Sink();
    output.ready = false;
    const listeners = new Set<(signal: UpdateSignal) => void>();
    const invokeGate = Promise.withResolvers<void>();
    let invokedCount = 0;
    const apps = Array.from({ length: 4 }, (_, index) => ({
        installationId: 'app_' + index,
        registrationId: 'reg_' + index,
        name: 'app_' + index,
        status: 'running' as const,
        appId: ('app_' + index) as AppID,
        instanceId: 'inst_' + index,
    }));
    let activeTurn: { id: string; isCurrent: boolean } | undefined;
    const desktop = {
        id: 'desk-c1',
        output: {
            subscribe(listener: (signal: UpdateSignal) => void) { listeners.add(listener); },
            unsubscribe(listener: (signal: UpdateSignal) => void) { listeners.delete(listener); },
        },
        listApps: () => apps,
        beginTurn() {
            const turn = {
                id: 'turn-c1',
                isCurrent: false,
                async observe() { return { status: 'observed' as const, apps: [] }; },
                readObservations() { return []; },
                adopt() { turn.isCurrent = true; return { status: 'adopted' as const, cleanupIssues: [] }; },
                async invoke() {
                    invokedCount++;
                    await invokeGate.promise;
                    return {
                        appId: 'app_0' as AppID, instanceId: 'inst_0', turnId: 'turn-c1', invocationId: 'inv-8',
                        admitted: true as const, status: 'completed' as const, result: { success: true as const, data: { ran: invokedCount } },
                    };
                },
                release() { turn.isCurrent = false; return []; },
            };
            activeTurn = turn;
            return turn;
        },
    } as unknown as IDesktop;
    const closedReport = snapshotClose({ scope: 'runtime', state: 'settled', resourcesReleased: true,
        appCleanup: [], failures: [], unresolvedInvocations: [] });
    const runtime = {
        createDesktop: async () => desktop,
        beginClose: () => createCloseHandle(() => closedReport, Promise.resolve(closedReport)),
    } as unknown as IKernel;

    const finished = runStdioConnection({ runtime, input, output });
    const drainOne = async () => {
        const current = output.writes.at(-1)!;
        current.done();
        output.emit('drain');
        await tick();
    };
    const emitUpdate = (index: number, reason: UpdateSignal['reason'], timestamp: number) => {
        const app = apps[index]!;
        for (const listener of listeners) {
            listener({ desktopId: desktop.id, appId: app.appId, instanceId: app.instanceId, reason, timestamp });
        }
    };

    input.write(Buffer.from(JSON.stringify({ id: 1, method: 'initialize', params: { protocol: 'aotui-stdio', majorVersion: 12, capabilities: { required: ['output-events'] } } }) + '\n'));
    await tick();
    expect(output.writes[0]?.value).toMatchObject({ id: 1 });
    await drainOne();

    input.write(Buffer.from(JSON.stringify({ id: 2, method: 'subscribeOutput', params: { apps: apps.map(a => a.instanceId) } }) + '\n'));
    await tick();
    expect(output.writes[1]?.value).toEqual({ id: 2, result: null });
    await drainOne();

    input.write(Buffer.from(JSON.stringify({ id: 3, method: 'beginTurn', params: {} }) + '\n'));
    await tick();
    expect(output.writes[2]?.value).toEqual({ id: 3, result: { turnId: 'turn-c1' } });
    await drainOne();

    input.write(Buffer.from(JSON.stringify({ id: 4, method: 'adoptTurn', params: { turnId: 'turn-c1', selection: { turnId: 'turn-c1', apps: [] } } }) + '\n'));
    await tick();
    expect(output.writes[3]?.value).toEqual({ id: 4, result: { status: 'adopted', turnId: 'turn-c1', cleanupIssues: [] } });
    await drainOne();

    // Start an in-flight invoke (id: 8), then flood 200 interleaved view_updated notifications while output is paused.
    input.write(Buffer.from(JSON.stringify({
        id: 8, method: 'invoke', params: { turnId: 'turn-c1', kind: 'tool', appId: 'app_0', toolId: 't', viewId: 'v', invocationId: 'inv-8', args: {} },
    }) + '\n'));
    await tick();
    expect(invokedCount).toBe(1);
    for (let step = 1; step <= 200; step++) {
        emitUpdate((step - 1) % 4, 'view_updated', step);
    }
    await tick();
    // Resolve invoke while notifications are still backpressured, then send shutdown (id: 9).
    invokeGate.resolve();
    await tick();
    input.write(Buffer.from(JSON.stringify({ id: 9, method: 'shutdown', params: {} }) + '\n'));
    await tick();

    // Resume draining all queued writes; connection must remain alive and deliver id=8 and id=9.
    for (let index = 4; index < output.writes.length; index++) {
        output.writes[index]!.done();
        output.emit('drain');
        await tick();
    }
    const report = await finished;
    expect(report).toEqual(closedReport);
    const values = output.writes.map(write => write.value);
    expect(values.find(v => v.id === 8)).toMatchObject({ id: 8, result: { status: 'completed', result: { success: true, data: { ran: 1 } } } });
    expect(values.find(v => v.id === 9)).toMatchObject({ id: 9, result: { status: 'settled', report: closedReport } });

    // First event (app_0 @ 1) was in writing; queued updates for each app coalesced to their final timestamp (197..200).
    const events = values.filter(v => v.event === 'output').map(v => v.signal as UpdateSignal);
    expect(events.length).toBeLessThanOrEqual(8);
    expect(events.filter(e => e.appId === 'app_0').at(-1)?.timestamp).toBe(197);
    expect(events.filter(e => e.appId === 'app_1').at(-1)?.timestamp).toBe(198);
    expect(events.filter(e => e.appId === 'app_2').at(-1)?.timestamp).toBe(199);
    expect(events.filter(e => e.appId === 'app_3').at(-1)?.timestamp).toBe(200);
    expect(activeTurn).toBeDefined();
});

it('never coalesces view_updated across non-coalescable instance events and enforces the non-response frame cap', async () => {
    const input = new PassThrough(), output = new Sink();
    output.ready = false;
    const listeners = new Set<(signal: UpdateSignal) => void>();
    const app = { installationId: 'a0', registrationId: 'r0', name: 'a0', status: 'running' as const, appId: 'a0' as AppID, instanceId: 'i0' };
    const desktop = {
        id: 'desk-order',
        output: {
            subscribe(listener: (signal: UpdateSignal) => void) { listeners.add(listener); },
            unsubscribe(listener: (signal: UpdateSignal) => void) { listeners.delete(listener); },
        },
        listApps: () => [app],
    } as unknown as IDesktop;
    const closedReport = snapshotClose({ scope: 'runtime', state: 'settled', resourcesReleased: true,
        appCleanup: [], failures: [], unresolvedInvocations: [] });
    const runtime = {
        createDesktop: async () => desktop,
        beginClose: () => createCloseHandle(() => closedReport, Promise.resolve(closedReport)),
    } as unknown as IKernel;

    const finished = runStdioConnection({ runtime, input, output });
    const emit = (reason: UpdateSignal['reason'], timestamp: number) => {
        for (const listener of listeners) listener({ desktopId: desktop.id, appId: app.appId, instanceId: app.instanceId, reason, timestamp });
    };
    input.write(Buffer.from(JSON.stringify({ id: 1, method: 'initialize', params: { protocol: 'aotui-stdio', majorVersion: 12, capabilities: { required: ['output-events'] } } }) + '\n'));
    await tick();
    output.writes[0]!.done();
    output.emit('drain');
    await tick();
    input.write(Buffer.from(JSON.stringify({ id: 2, method: 'subscribeOutput', params: { apps: [app.instanceId] } }) + '\n'));
    await tick();
    output.writes[1]!.done();
    output.emit('drain');
    await tick();

    // First view_updated(1) enters writing; then view_updated(2), projection_failed(3), view_updated(4), view_updated(5).
    emit('view_updated', 1);
    await tick(); // frame 1 is now in writing
    emit('view_updated', 2);
    emit('projection_failed', 3);
    emit('view_updated', 4);
    emit('view_updated', 5);
    input.write(Buffer.from(JSON.stringify({ id: 3, method: 'shutdown', params: {} }) + '\n'));
    await tick();

    for (let index = 2; index < output.writes.length; index++) {
        output.writes[index]!.done();
        output.emit('drain');
        await tick();
    }
    await expect(finished).resolves.toEqual(closedReport);
    const seq = output.writes.filter(w => w.value.event === 'output').map(w => {
        const sig = w.value.signal as UpdateSignal;
        return [sig.reason, sig.timestamp];
    });
    expect(seq).toEqual([
        ['view_updated', 1],
        ['view_updated', 2],
        ['projection_failed', 3],
        ['view_updated', 5],
    ]);

    // Non-coalescable flood beyond non-response budget (64 - 32 = 32) aborts cleanly without stealing RPC slots.
    const input2 = new PassThrough(), output2 = new Sink();
    output2.ready = false;
    const listeners2 = new Set<(signal: UpdateSignal) => void>();
    const desktop2 = {
        id: 'desk-cap',
        output: {
            subscribe(listener: (signal: UpdateSignal) => void) { listeners2.add(listener); },
            unsubscribe(listener: (signal: UpdateSignal) => void) { listeners2.delete(listener); },
        },
        listApps: () => [app],
    } as unknown as IDesktop;
    const beginClose2 = vi.fn(() => createCloseHandle(() => closedReport, Promise.resolve(closedReport)));
    const runtime2 = { createDesktop: async () => desktop2, beginClose: beginClose2 } as unknown as IKernel;
    const finished2 = runStdioConnection({ runtime: runtime2, input: input2, output: output2 });
    input2.write(Buffer.from(JSON.stringify({ id: 1, method: 'initialize', params: { protocol: 'aotui-stdio', majorVersion: 12, capabilities: { required: ['output-events'] } } }) + '\n'));
    await tick();
    output2.writes[0]!.done();
    output2.emit('drain');
    await tick();
    input2.write(Buffer.from(JSON.stringify({ id: 2, method: 'subscribeOutput', params: { apps: [app.instanceId] } }) + '\n'));
    await tick();
    output2.writes[1]!.done();
    output2.emit('drain');
    await tick();

    for (let i = 1; i <= 33; i++) {
        for (const listener of listeners2) listener({ desktopId: desktop2.id, appId: app.appId, instanceId: app.instanceId, reason: 'attention_requested', timestamp: i });
    }
    await expect(finished2).resolves.toEqual(closedReport);
    expect(beginClose2).toHaveBeenCalledTimes(1);
    expect(input2.listenerCount('data')).toBe(0);
});

it('waits for the real Runtime close attempt completion after connection abort even when connection deadlines are shorter', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-c2-stdio-'));
    const appPath = join(folder, 'slow-close.mjs');
    const sdkUrl = new URL('../../../sdk/dist/index.js', import.meta.url).href;
    await writeFile(appPath, `
        import { setTimeout as delay } from 'node:timers/promises';
        import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};
        export default createApp({
            app_name: 'slow_close',
            initialize(app) {
                const Page = defineViewType({ name: 'Page', id: 'page', multiplicity: 'single' });
                app.defineViewTypes([Page]);
                app.registerLifecycle({ async close() { await delay(120); } });
                const first = app.publish(() => [Page.frame({ body: 'ready' })]);
                if (!first.ok) throw new Error(first.issue.message);
            },
        });
    `, 'utf8');
    const engine = await executionHostFixture();
    const runtime = createRuntime({ worker: { timeoutMs: 1_000 }, executionBackends: { node: engine.nodeWorkerBackend } });
    const input = new PassThrough(), output = new Sink();
    output.ready = true;
    const abortController = new AbortController();
    try {
        const finished = runStdioConnection(
            { runtime, input, output, signal: abortController.signal },
            undefined,
            { ...stdioLimits, progressMs: 20, finalMs: 20 },
        );
        const sendReq = (id: number, method: string, params: Record<string, unknown>) => {
            input.write(Buffer.from(JSON.stringify({ id, method, params }) + '\n'));
        };
        const waitReply = async (id: number) => {
            await vi.waitFor(() => {
                expect(output.writes.some(w => w.value.id === id)).toBe(true);
            }, { timeout: 3_000, interval: 5 });
            const entry = output.writes.find(w => w.value.id === id)!;
            entry.done();
            return entry.value;
        };

        sendReq(1, 'initialize', { protocol: 'aotui-stdio', majorVersion: 12 });
        expect(await waitReply(1)).toMatchObject({ id: 1 });
        sendReq(2, 'registerApp', { installationId: 'slow', name: 'slow_close', modulePath: appPath, backend: 'node' });
        expect(await waitReply(2)).toMatchObject({ id: 2, result: null });
        sendReq(3, 'openApp', { installationId: 'slow' });
        expect(await waitReply(3)).toMatchObject({ id: 3, result: { appId: 'slow_close' } });

        // Abort connection: connection listeners detach immediately without destroying streams,
        // yet runStdioConnection still waits for the real ~120ms close attempt (> 20ms progressMs/finalMs).
        abortController.abort();
        await tick();
        expect(input.listenerCount('data')).toBe(0);
        expect(output.listenerCount('drain')).toBe(0);
        expect(output.destroyed).toBe(false);

        const report = await finished;
        expect(report).toMatchObject({
            scope: 'runtime',
            state: 'settled',
            ok: true,
            resourcesReleased: true,
            appCleanup: [{ status: 'completed' }],
        });
    } finally {
        await runtime.beginClose().completion;
        await engine.remove();
        await rm(folder, { recursive: true, force: true });
    }
}, 10_000);
