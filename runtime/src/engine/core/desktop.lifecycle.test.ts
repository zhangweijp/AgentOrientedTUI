import { afterEach, expect, it, vi } from 'vitest';
import { Desktop } from './desktop.js';
import { createRuntime } from '../../facades/facades.js';
import { createDesktopId } from '../../spi/core/id-factory.js';
import { SignalBus } from './signal-bus.js';
import { DesktopLogger } from './desktop-logger.js';

afterEach(() => vi.restoreAllMocks());

it('default empty close is managed, shared and freezes fresh snapshots', async () => {
    const desktop = new Desktop(createDesktopId('empty'));
    const handle = desktop.beginClose(), before = handle.inspect();
    expect(desktop.beginClose()).toBe(handle);
    expect(Object.isFrozen(before.appCleanup)).toBe(true);
    expect(await handle.completion).toMatchObject({ ok: true, resourcesReleased: true, appCleanup: [], failures: [] });
    expect(before.state).toBe('closing');
    expect(await handle.completion).not.toHaveProperty('persistence');
});

it('stops admission and joins the accepted App before cleaning the Desktop', async () => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const cleanup = vi.spyOn(DesktopLogger.prototype, 'cleanup');
    const runtime = createRuntime({ executionBackends: { delayed: {
        start(launch, emit) {
            return {
                send({ kind, id }) {
                    const owner = { kind: 'reply' as const, id, appId: launch.appId, instanceId: launch.instanceId };
                    if (kind === 'initialize') return emit({ ...owner, status: 'ready' });
                    if (kind === 'open') return emit({ ...owner, status: 'done', viewTypes: [], frame: { sourceEpoch: 1, views: [], refs: [] } });
                    if (kind === 'close') {
                        entered.resolve();
                        void release.promise.then(() => emit({ ...owner, status: 'done', cleanup: { status: 'completed' } }));
                        return;
                    }
                    if (kind === 'stop') emit({ ...owner, status: 'done' });
                },
                terminate() { emit({ kind: 'channelEnded' }); emit({ kind: 'exited' }); },
            };
        },
    } } });
    try {
        const desktop = await runtime.createDesktop({ id: createDesktopId('joined') });
        desktop.registerApp({ installationId: 'draft', name: 'draft', backend: 'delayed' });
        await desktop.openApp('draft');
        const handle = desktop.beginClose();
        await entered.promise;
        expect(desktop.beginClose()).toBe(handle);
        await expect(desktop.openApp('draft')).rejects.toHaveProperty('code', 'DESKTOP_DISPOSED');
        expect(cleanup).not.toHaveBeenCalled();
        expect(handle.inspect().appCleanup).toMatchObject([{ status: 'pending' }]);
        release.resolve();
        expect(await handle.completion).toMatchObject({ ok: true, resourcesReleased: true, appCleanup: [{ status: 'completed' }] });
        expect(cleanup).toHaveBeenCalledOnce();
    } finally {
        release.resolve();
        await runtime.beginClose().completion;
    }
});

it('reports logger failure separately and retries its release without repeating signal cleanup', async () => {
    const cleanBus = vi.spyOn(SignalBus.prototype, 'cleanup');
    const cleanLog = vi.spyOn(DesktopLogger.prototype, 'cleanup').mockImplementationOnce(() => { throw Error('private'); });
    const desktop = new Desktop(createDesktopId('failed-log'));
    const first = desktop.beginClose(), report = await first.completion;
    expect(report).toMatchObject({ ok: false, resourcesReleased: false });
    expect(report.failures).toMatchObject([{ code: 'DESKTOP_CLEANUP_FAILED', desktopId: 'failed-log' }]);
    expect(JSON.stringify(report)).not.toContain('private');
    expect(await desktop.beginClose().completion).toMatchObject({ ok: false, resourcesReleased: true, failures: report.failures });
    expect(await first.completion).toBe(report);
    expect(first.inspect()).toBe(report);
    expect(Object.isFrozen(report.failures[0])).toBe(true);
    expect(cleanBus).toHaveBeenCalledOnce();
    expect(cleanLog).toHaveBeenCalledTimes(2);
});
