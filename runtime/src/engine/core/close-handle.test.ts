import { afterEach, expect, it, vi } from 'vitest';
import type { AppID, DesktopID } from '@aotui/core';
import type { CloseReport } from '../../spi/runtime/close.interface.js';
import { createCloseHandle, snapshotClose } from './close-handle.js';

function fixture() {
    let finish!: (value: CloseReport) => void;
    const completion = new Promise<CloseReport>(resolve => { finish = resolve; });
    const report = () => snapshotClose({
        scope: 'runtime',
        state: 'closing',
        resourcesReleased: false,
        appCleanup: [],
        unresolvedInvocations: [],
        failures: [],
    });
    const handle = createCloseHandle(report, completion);
    return { handle, finish: (result = snapshotClose({ ...report(), state: 'settled', resourcesReleased: true })) => finish(result) };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('keeps the attempt active when a caller deadline ends and freezes the settled result', async () => {
    vi.useFakeTimers();
    const { handle, finish } = fixture();
    const before = handle.inspect();
    expect(Object.isFrozen(handle)).toBe(true);
    expect(Object.isFrozen(before.appCleanup)).toBe(true);
    expect(handle.inspect()).not.toBe(before);

    const deadline = handle.wait({ timeoutMs: 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect(await deadline).toMatchObject({ status: 'deadline', report: { state: 'closing', resourcesReleased: false } });

    const second = handle.wait();
    expect(vi.getTimerCount()).toBe(0);
    finish();
    const settled = await handle.completion;
    expect(settled).toMatchObject({ state: 'settled', ok: true });
    expect(handle.inspect()).toBe(settled);
    expect((await second).report).toBe(settled);
    expect((await handle.wait()).report).toBe(settled);
    expect(before.state).toBe('closing');
});

it('accepts more than sixteen independent waits without imposing a domain quota', async () => {
    vi.useFakeTimers();
    const { handle, finish } = fixture();
    const waiters = Array.from({ length: 21 }, () => handle.wait({ timeoutMs: 30 }));
    expect(vi.getTimerCount()).toBe(21);
    finish();
    expect((await Promise.all(waiters)).every(value => value.status === 'settled')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
});

it('rejects invalid options before starting timers or invoking accessors', async () => {
    vi.useFakeTimers();
    const { handle, finish } = fixture();
    const getter = vi.fn(() => 10);
    for (const timeoutMs of [-1, NaN, Infinity, 0.5, 2_147_483_648, null, '1']) {
        await expect(handle.wait({ timeoutMs } as never)).rejects.toHaveProperty('code', 'CLOSE_OPTIONS_INVALID');
    }
    await expect(handle.wait(Object.defineProperty({}, 'timeoutMs', { get: getter }))).rejects.toHaveProperty('code', 'CLOSE_OPTIONS_INVALID');
    await expect(handle.wait({ unknown: 1 } as never)).rejects.toHaveProperty('code', 'CLOSE_OPTIONS_INVALID');
    expect(getter).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect((await handle.wait({ timeoutMs: 0 })).status).toBe('deadline');
    finish();
    await handle.completion;
});

it('expired waits detach from the unfinished attempt', async () => {
    vi.useFakeTimers();
    const { handle, finish } = fixture();
    const then = vi.spyOn(handle.completion, 'then');
    for (let index = 0; index < 100; index++) {
        const wait = handle.wait({ timeoutMs: 1 });
        await vi.advanceTimersByTimeAsync(1);
        expect((await wait).status).toBe('deadline');
    }
    expect(then).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    finish();
    await handle.completion;
});

it('reports a rejected underlying completion even for waiters that arrive later', async () => {
    const failure = new Error('private completion failure');
    const report = fixture().handle.inspect;
    const handle = createCloseHandle(report, Promise.reject(failure));
    await expect(handle.wait()).rejects.toHaveProperty('code', 'CLOSE_COMPLETION_FAILED');
    await expect(handle.completion).rejects.toBe(failure);
    await expect(handle.wait()).rejects.toHaveProperty('code', 'CLOSE_COMPLETION_FAILED');
});

it('separates known failed cleanup and unknown work from released resources', () => {
    const identity = { desktopId: 'desktop' as DesktopID, appId: 'files' as AppID, instanceId: 'run' };
    const issue = { code: 'APP_CLEANUP_FAILED', message: 'The App could not save its changes.' };
    const appCleanup = [{ ...identity, status: 'failed' as const, issue }];
    const report = snapshotClose({ scope: 'app', ...identity, state: 'settled', resourcesReleased: true,
        appCleanup, unresolvedInvocations: [{ ...identity, invocationId: 'pending', status: 'unknown' }], failures: [] });
    expect(report).toEqual({ scope: 'app', ...identity, state: 'settled', resourcesReleased: true, ok: false, appCleanup,
        unresolvedInvocations: [{ ...identity, invocationId: 'pending', status: 'unknown' }], failures: [] });
    expect(Object.isFrozen(report.appCleanup[0])).toBe(true);
    expect(Object.isFrozen(report.appCleanup[0]?.issue)).toBe(true);
    expect(Object.isFrozen(report.unresolvedInvocations[0])).toBe(true);
    expect(Object.isFrozen(issue)).toBe(false);
});
