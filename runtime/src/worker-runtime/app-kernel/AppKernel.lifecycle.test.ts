import { expect, it, vi } from 'vitest';
import type { RuntimeContext } from '@aotui/core/producer';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import { AppKernel } from './AppKernel.js';

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(finish => { resolve = finish; });
    return { promise, resolve };
}

function kernelFor(initialize: (context: RuntimeContext) => void | Promise<void>) {
    return new AppKernel({
        appId: createAppId('lifecycle'), desktopId: createDesktopId('desk'), instanceId: 'run',
        factory: { initialize }, toolsEnabled: true, requestAttention() {},
    });
}

it('passes a native signal and stops App output before awaiting actual cleanup', async () => {
    const released = deferred();
    const started = deferred();
    const abort = vi.fn();
    const attention = vi.fn();
    let context!: RuntimeContext;
    const kernel = new AppKernel({
        appId: createAppId('lifecycle'), desktopId: createDesktopId('desk'), instanceId: 'run', toolsEnabled: true,
        requestAttention: attention, factory: { initialize(app) {
            context = app;
            expect(app.signal).toBeInstanceOf(AbortSignal);
            app.signal.addEventListener('abort', abort);
            app.appLifecycle.register({ async close() { started.resolve(); await released.promise; } });
            app.defineViewTypes([]);
            expect(app.publishFrame(() => ({ views: [] })).ok).toBe(true);
        } },
    });
    await kernel.onOpen();
    context.requestAttention();
    const closing = kernel.onClose();
    expect(kernel.onClose()).toBe(closing);
    expect(abort).toHaveBeenCalledTimes(1);
    context.requestAttention();
    expect(attention).toHaveBeenCalledTimes(1);
    await started.promise;
    let completed = false;
    void closing.then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    released.resolve();
    await expect(closing).resolves.toEqual({ status: 'completed' });
});

it('joins a cleanup registered by an already-entered initializer after the stop signal', async () => {
    const entered = deferred();
    const finish = deferred();
    const cleanup = vi.fn();
    let context!: RuntimeContext;
    const kernel = kernelFor(async app => {
        context = app;
        entered.resolve();
        await finish.promise;
        app.appLifecycle.register({ close: cleanup });
    });

    const open = kernel.onOpen();
    void open.catch(() => {});
    await entered.promise;
    const close = kernel.onClose();
    expect(context.signal.aborted).toBe(true);
    expect(context.publishFrame(() => ({ views: [] }))).toMatchObject({ ok: false, issue: { code: 'APP_STOPPED' } });
    expect(cleanup).not.toHaveBeenCalled();
    finish.resolve();
    await expect(open).rejects.toHaveProperty('code', 'APP_STOPPED');
    await expect(close).resolves.toEqual({ status: 'completed' });
    expect(cleanup).toHaveBeenCalledTimes(1);
});

it('seals re-entry when stop happens before App initialization', async () => {
    const initialize = vi.fn();
    const kernel = kernelFor(initialize);
    kernel.stopApplication();
    await expect(kernel.onOpen()).rejects.toHaveProperty('code', 'APP_STOPPED');
    expect(initialize).not.toHaveBeenCalled();
    await expect(kernel.onClose()).resolves.toEqual({ status: 'not-required' });
});

it('requires a healthy first commit when initialization returns', async () => {
    const kernel = kernelFor(context => { context.defineViewTypes([]); });
    await expect(kernel.onOpen()).rejects.toHaveProperty('code', 'SNAPSHOT_UNREADY');
    await expect(kernel.onClose()).resolves.toEqual({ status: 'not-required' });
});
