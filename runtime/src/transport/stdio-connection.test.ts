import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createStdioConnection, stdioLimits, type StdioLimits } from './stdio-connection.js';
import { createCloseHandle, snapshotClose } from '../engine/core/close-handle.js';
import type { IDesktop, IKernel } from '../index.js';
import { runStdioConnection } from '../stdio-bridge.js';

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
    input.write(Buffer.from('{"id":1,"method":"initialize","params":{"protocol":"aotui-stdio","majorVersion":10}}\n'));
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
