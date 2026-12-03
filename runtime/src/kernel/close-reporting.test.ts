import { afterEach, expect, it, vi } from 'vitest';
import { createRuntime } from '../index.js';
import { SignalBus } from '../engine/core/signal-bus.js';
import { createDesktopId } from '../spi/core/id-factory.js';

const id = createDesktopId;
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it('joins an accepted closing Desktop while shutting down other Desktops independently', async () => {
    const runtime = createRuntime();
    const held = await runtime.createDesktop({ id: id('held') });
    const neighbor = await runtime.createDesktop({ id: id('neighbor') });
    held.registerApp({ installationId: 'files', name: 'files', modulePath: '/file.mjs' });
    const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
    const cleanup = SignalBus.prototype.cleanup;
    vi.spyOn(SignalBus.prototype, 'cleanup').mockImplementationOnce(async function (this: SignalBus) {
        entered.resolve();
        await gate.promise;
        await cleanup.call(this);
    });
    const child = held.beginClose();
    await entered.promise;
    const closing = runtime.beginClose();
    try {
        expect(runtime.beginClose()).toBe(closing);
        expect(neighbor.isClosing).toBe(true);
        await expect(runtime.createDesktop()).rejects.toHaveProperty('code', 'RUNTIME_SHUTDOWN');
        await expect(held.openApp('files')).rejects.toHaveProperty('code', 'DESKTOP_DISPOSED');
        expect(held.listApps()[0]).toMatchObject({ status: 'registered' });
        expect(runtime.getDesktop(held.id)).toBe(held);
        expect(held.beginClose()).toBe(child);
        expect((await neighbor.beginClose().completion).resourcesReleased).toBe(true);
        expect(() => runtime.getDesktop(neighbor.id)).toThrow(expect.objectContaining({ code: 'DESKTOP_NOT_FOUND' }));
        expect(closing.inspect().resourcesReleased).toBe(false);
    } finally { gate.resolve(); }
    expect(await closing.completion).toMatchObject({ ok: true, resourcesReleased: true, failures: [], appCleanup: [] });
    expect(() => runtime.getDesktop(held.id)).toThrow(expect.objectContaining({ code: 'DESKTOP_NOT_FOUND' }));
});

it('joins accepted Desktop creation when Runtime shutdown begins before delivery', async () => {
    const runtime = createRuntime();
    const creating = [runtime.createDesktop({ id: id('first') }), runtime.createDesktop({ id: id('second') })];
    const closing = runtime.beginClose();
    for (const pending of creating) await expect(pending).rejects.toHaveProperty('code', 'RUNTIME_SHUTDOWN');
    expect(await closing.completion).toMatchObject({ ok: true, resourcesReleased: true });
    for (const key of ['first', 'second'])
        expect(() => runtime.getDesktop(id(key))).toThrow(expect.objectContaining({ code: 'DESKTOP_NOT_FOUND' }));
});

it('allows more than 128 accepted Desktop creations before any reply is delivered', async () => {
    const runtime = createRuntime();
    try {
        const creating = Array.from({ length: 131 }, (_, index) => runtime.createDesktop({ id: id('desktop-' + index) }));
        for (const desktop of await Promise.all(creating)) expect(runtime.getDesktop(desktop.id)).toBe(desktop);
    } finally { expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true }); }
});

it('a deadline leaves a Desktop ID held until its signal cleanup finishes', async () => {
    vi.useFakeTimers();
    const runtime = createRuntime(), expected = id('held');
    const desktop = await runtime.createDesktop({ id: expected });
    const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
    const cleanup = SignalBus.prototype.cleanup;
    vi.spyOn(SignalBus.prototype, 'cleanup').mockImplementationOnce(async function (this: SignalBus) {
        entered.resolve();
        await gate.promise;
        await cleanup.call(this);
    });
    const closing = desktop.beginClose();
    try {
        await entered.promise;
        const waiting = closing.wait({ timeoutMs: 5 });
        await vi.advanceTimersByTimeAsync(5);
        expect(await waiting).toMatchObject({ status: 'deadline', report: { state: 'closing', resourcesReleased: false } });
        await expect(runtime.createDesktop({ id: expected })).rejects.toHaveProperty('code', 'DESKTOP_ALREADY_EXISTS');
        expect(runtime.getDesktop(expected)).toBe(desktop);
    } finally { gate.resolve(); }
    expect((await closing.completion).resourcesReleased).toBe(true);
    const next = await runtime.createDesktop({ id: expected });
    expect(next).not.toBe(desktop);
    await runtime.beginClose().completion;
});

it('continues healthy release after a child close throws and retries only the original failed Desktop', async () => {
    const runtime = createRuntime();
    const failed = await runtime.createDesktop({ id: id('failed') });
    const healthy = await runtime.createDesktop({ id: id('healthy') });
    vi.spyOn(failed, 'beginClose').mockImplementationOnce(() => { throw new Error('private failure'); });
    const initial = runtime.beginClose();
    const report = await initial.completion;
    expect(report).toMatchObject({ state: 'settled', ok: false, resourcesReleased: false,
        failures: [{ code: 'DESKTOP_CLEANUP_FAILED', desktopId: failed.id }] });
    expect(JSON.stringify(report)).not.toContain('private failure');
    expect(runtime.getDesktop(failed.id)).toBe(failed);
    expect(() => runtime.getDesktop(healthy.id)).toThrow(expect.objectContaining({ code: 'DESKTOP_NOT_FOUND' }));
    expect(await runtime.beginClose().completion).toMatchObject({ ok: false, resourcesReleased: true, failures: report.failures });
    expect(initial.inspect()).toBe(report);
});
