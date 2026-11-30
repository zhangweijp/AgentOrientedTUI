import { expect, it, vi } from 'vitest';
import { createAppLifecycle } from './app-lifecycle.js';

it('runs one close callback, joins concurrent and reentrant close, and reports completion', async () => {
    const lifecycle = createAppLifecycle();
    let done!: () => void;
    const gate = new Promise<void>(resolve => { done = resolve; });
    const close = vi.fn(async () => {
        expect(lifecycle.close()).toBe(completion);
        await gate;
    });
    lifecycle.port.register({ close });

    const completion = lifecycle.close();
    expect(lifecycle.close()).toBe(completion);
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
    done();
    await expect(completion).resolves.toEqual({ status: 'completed' });
});

it('reports callback failure only once and keeps its private details local', async () => {
    const lifecycle = createAppLifecycle();
    const close = vi.fn(async () => { throw new Error('private cleanup details'); });
    lifecycle.port.register({ close });
    const completion = lifecycle.close();
    await expect(completion).resolves.toEqual({ status: 'failed', issue: {
        code: 'APP_CLEANUP_FAILED', message: 'The App close callback failed',
    } });
    expect(lifecycle.close()).toBe(completion);
    expect(close).toHaveBeenCalledTimes(1);
});

it.each([false, true])('recognizes optional cleanup and seals registration (registered=%s)', async registered => {
    const lifecycle = createAppLifecycle();
    if (registered) {
        lifecycle.port.register({});
        expect(() => lifecycle.port.register({ close() {} })).toThrow('APP_LIFECYCLE_REGISTRATION_CLOSED');
    }
    const completion = lifecycle.close();
    expect(() => lifecycle.port.register({ close() {} })).toThrow('APP_LIFECYCLE_REGISTRATION_CLOSED');
    await expect(completion).resolves.toEqual({ status: 'not-required' });
});

it('rejects a retired stop callback or an accessor without reading it', () => {
    const lifecycle = createAppLifecycle();
    const callbacks = { stop() {}, close() {} };
    expect(() => lifecycle.port.register(callbacks)).toThrow('APP_LIFECYCLE_INVALID');
    const accessor = vi.fn(() => () => {});
    expect(() => lifecycle.port.register(Object.defineProperty({}, 'close', { enumerable: true, get: accessor })))
        .toThrow('APP_LIFECYCLE_INVALID');
    expect(accessor).not.toHaveBeenCalled();
});
