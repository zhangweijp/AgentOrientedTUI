import { expect, it, vi } from 'vitest';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import type {
    AppExecutionBackend, AppExecutionCleanup, AppExecutionEvent, AppExecutionRequest, ExecutionReply,
} from '../../spi/runtime/execution-backend.js';
import { WorkerCapacity } from './worker-capacity.js';
import { AppWorkerHost } from './worker-host.js';

const identity = { appId: createAppId('lifecycle'), desktopId: createDesktopId('desk'), instanceId: 'test-run' };
const grace = 1_000;
const cleanupFailure = { code: 'APP_CLEANUP_FAILED', message: 'The callback failed.' };
const stopFailure = { code: 'APP_STOP_FAILED', message: 'Could not confirm stop.' };

function make(options: { failStop?: boolean; failCloseSend?: boolean; terminate?: () => Promise<void> } = {}) {
    const workerCapacity = new WorkerCapacity(1);
    const onRelease = vi.fn();
    const requests: AppExecutionRequest[] = [];
    let deliver: ((event: AppExecutionEvent) => void) | undefined;
    const terminate = vi.fn(options.terminate ?? (() => Promise.resolve()));
    const start = vi.fn<AppExecutionBackend['start']>((launch, emit) => {
        deliver = emit;
        return {
            send(request) {
                requests.push(request);
                const base = { kind: 'reply' as const, id: request.id, appId: launch.appId, instanceId: launch.instanceId };
                if (request.kind === 'initialize') emit({ ...base, status: 'ready' });
                if (request.kind === 'open') emit({
                    ...base, status: 'done', frame: { sourceEpoch: 1, views: [], refs: [] }, viewTypes: [],
                });
                if (request.kind === 'stop') emit(options.failStop
                    ? { ...base, status: 'failed', issue: stopFailure }
                    : { ...base, status: 'done' });
                if (request.kind === 'close' && options.failCloseSend) throw Error('Close may have been delivered.');
            },
            terminate,
        };
    });
    const host = new AppWorkerHost({
        ...identity, installationId: 'test', name: identity.appId,
        backend: { start }, workerCapacity, onRelease,
        runtimeConfig: { worker: { timeoutMs: grace, maxWorkers: 1 } },
    });
    function event(value: AppExecutionEvent) {
        if (!deliver) throw Error('No backend has started.');
        deliver(value);
    }
    function cleanupReply(cleanup?: AppExecutionCleanup, issue?: typeof cleanupFailure): ExecutionReply {
        const request = requests.find(message => message.kind === 'close');
        if (!request) throw Error('Close has not been sent.');
        const base = { kind: 'reply' as const, id: request.id, appId: identity.appId, instanceId: identity.instanceId };
        return issue ? { ...base, status: 'failed', issue, ...(cleanup ? { cleanup } : {}) }
            : { ...base, status: 'done', ...(cleanup ? { cleanup } : {}) };
    }
    function exit() {
        event({ kind: 'channelEnded' });
        event({ kind: 'exited' });
    }
    return { host, requests, event, exit, cleanupReply, terminate, start, workerCapacity, onRelease };
}

it('a short caller wait ends independently before grace actively requests termination and holds capacity until actual exit', async () => {
    vi.useFakeTimers();
    try {
        const run = make();
        await run.host.start();
        const close = run.host.beginClose();
        expect(run.host.beginClose()).toBe(close);
        await expect(close.wait({ timeoutMs: 0 })).resolves.toMatchObject({
            status: 'deadline', report: { resourcesReleased: false, appCleanup: [{ status: 'pending' }] },
        });
        await vi.advanceTimersByTimeAsync(grace - 1);
        expect(run.requests.map(request => request.kind)).toEqual(['initialize', 'open', 'stop', 'close']);
        expect(run.terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        const first = await close.completion;
        expect(first).toMatchObject({
            state: 'settled', resourcesReleased: false, ok: false,
            failures: [{ code: 'APP_CLOSE_DEADLINE_EXCEEDED' }],
        });
        expect(run.terminate).toHaveBeenCalledOnce();
        run.event({ kind: 'channelEnded' });
        expect(run.host.resourcesReleased).toBe(false);
        expect(run.workerCapacity.getReport().total).toBe(1);
        expect(() => run.workerCapacity.reserve()).toThrow(expect.objectContaining({ code: 'WORKER_CAPACITY_EXCEEDED' }));
        const retry = run.host.beginClose();
        expect(retry).not.toBe(close);
        run.event({ kind: 'exited' });
        run.event({ kind: 'exited' });
        await expect(retry.completion).resolves.toMatchObject({
            resourcesReleased: true, appCleanup: [{ status: 'unknown' }],
            failures: [{ code: 'APP_CLOSE_DEADLINE_EXCEEDED' }],
        });
        expect(close.inspect()).toBe(first);
        expect(first.resourcesReleased).toBe(false);
        expect(Object.isFrozen(first)).toBe(true);
        expect(run.onRelease).toHaveBeenCalledOnce();
        expect(run.workerCapacity.getReport().total).toBe(0);
        expect(run.requests.filter(request => request.kind === 'close')).toHaveLength(1);
    } finally { vi.useRealTimers(); }
});

it('keeps actual cleanup, a rejected termination, and a later physical exit separately', async () => {
    const run = make({ terminate: () => Promise.reject(Error('termination refused')) });
    await run.host.start();
    const close = run.host.beginClose();
    await vi.waitFor(() => expect(run.requests.at(-1)?.kind).toBe('close'));
    run.event(run.cleanupReply({ status: 'completed' }));
    const first = await close.completion;
    expect(first).toMatchObject({
        resourcesReleased: false, ok: false, appCleanup: [{ status: 'completed' }],
        failures: [{ code: 'EXECUTION_TERMINATION_FAILED', message: 'termination refused' }],
    });
    expect(run.workerCapacity.getReport().total).toBe(1);
    run.event({ kind: 'channelEnded' });
    expect(run.host.resourcesReleased).toBe(false);
    run.event({ kind: 'exited' });
    await vi.waitFor(() => expect(run.host.resourcesReleased).toBe(true));
    expect(close.inspect()).toBe(first);
    expect(run.host.inspectClose()).toMatchObject({
        resourcesReleased: true, appCleanup: [{ status: 'completed' }],
        failures: [{ code: 'EXECUTION_TERMINATION_FAILED' }],
    });
    expect(run.onRelease).toHaveBeenCalledOnce();
    expect(run.workerCapacity.getReport().total).toBe(0);
});

it('receives the original cleanup after close send throws and holds capacity until exit', async () => {
    const run = make({ failCloseSend: true });
    await run.host.start();
    const close = run.host.beginClose();
    await vi.waitFor(() => expect(close.inspect().failures).toMatchObject([{ code: 'APP_REQUEST_SEND_FAILED' }]));
    expect(run.terminate).not.toHaveBeenCalled();
    expect(close.inspect().appCleanup).toMatchObject([{ status: 'pending' }]);
    run.event(run.cleanupReply({ status: 'completed' }));
    expect(run.terminate).toHaveBeenCalledOnce();
    expect(run.workerCapacity.getReport().total).toBe(1);
    run.exit();
    const report = await close.completion;
    expect(report).toMatchObject({ resourcesReleased: true, appCleanup: [{ status: 'completed' }] });
    expect(run.requests.filter(request => request.kind === 'close')).toHaveLength(1);
});

it.each([false, true])('settles on detach failure and retries only the unfinished release (%s persistent)', async persistent => {
    const run = make();
    run.onRelease.mockImplementationOnce(() => { throw new Error('first detach failure'); });
    if (persistent) run.onRelease.mockImplementation(() => { throw new Error('still cannot detach'); });
    await run.host.start();
    const close = run.host.beginClose();
    await vi.waitFor(() => expect(run.requests.at(-1)?.kind).toBe('close'));
    run.event(run.cleanupReply({ status: 'completed' }));
    run.exit();
    const first = await close.completion;
    expect(first).toMatchObject({ resourcesReleased: false, failures: [{ code: 'APP_OWNER_RELEASE_FAILED' }] });
    expect(run.workerCapacity.getReport().total).toBe(0);
    const next = await run.host.beginClose().completion;
    expect(next.resourcesReleased).toBe(!persistent);
    expect(close.inspect()).toBe(first);
    expect(run.terminate).toHaveBeenCalledOnce();
    expect(run.onRelease).toHaveBeenCalledTimes(2);
    expect(run.requests.filter(request => request.kind === 'close')).toHaveLength(1);
});

it('keeps a termination rejection learned after grace out of the earlier report', async () => {
    vi.useFakeTimers();
    try {
        const response = Promise.withResolvers<void>();
        const run = make({ terminate: () => response.promise });
        await run.host.start();
        const close = run.host.beginClose();
        await vi.advanceTimersByTimeAsync(grace);
        const first = await close.completion;
        expect(first.failures.map(issue => issue.code)).toEqual(['APP_CLOSE_DEADLINE_EXCEEDED']);
        expect(first.resourcesReleased).toBe(false);
        expect(run.terminate).toHaveBeenCalledOnce();

        response.reject(new Error('Backend declined termination.'));
        await vi.advanceTimersByTimeAsync(0);
        expect(close.inspect()).toBe(first);
        expect(run.host.inspectClose().failures.map(issue => issue.code)).toEqual([
            'APP_CLOSE_DEADLINE_EXCEEDED', 'EXECUTION_TERMINATION_FAILED',
        ]);
        expect(run.workerCapacity.getReport().total).toBe(1);
        run.exit();
        await vi.advanceTimersByTimeAsync(0);
        const retry = await run.host.beginClose().completion;
        expect(retry.resourcesReleased).toBe(true);
        expect(retry.failures.map(issue => issue.code)).toEqual(['APP_CLOSE_DEADLINE_EXCEEDED', 'EXECUTION_TERMINATION_FAILED']);
        expect(run.requests.filter(request => request.kind === 'close')).toHaveLength(1);
    } finally { vi.useRealTimers(); }
});

it('still joins cleanup after stop fails, and never replaces its first terminal with a duplicate', async () => {
    const run = make({ failStop: true });
    await run.host.start();
    const close = run.host.beginClose();
    await vi.waitFor(() => expect(run.requests.at(-1)?.kind).toBe('close'));
    run.event(run.cleanupReply({ status: 'failed', issue: cleanupFailure }, cleanupFailure));
    run.event(run.cleanupReply({ status: 'completed' }));
    expect(close.inspect()).toMatchObject({ resourcesReleased: false, appCleanup: [{ status: 'failed' }] });
    run.exit();
    await expect(close.completion).resolves.toMatchObject({
        resourcesReleased: true, ok: false, appCleanup: [{ status: 'failed', issue: cleanupFailure }],
        failures: [expect.objectContaining(stopFailure)],
    });
    expect(run.onRelease).toHaveBeenCalledOnce();
});

it.each(['wrong-owner', 'wrong-request', 'missing', 'active', 'wrong-operation'] as const)(
    'does not treat %s close evidence as actual cleanup', async fault => {
        vi.useFakeTimers();
        try {
            const run = make();
            await run.host.start();
            const close = run.host.beginClose();
            await vi.advanceTimersByTimeAsync(0);
            const valid = run.cleanupReply({ status: 'completed' });
            switch (fault) {
                case 'wrong-owner': run.event({ ...valid, instanceId: 'different-run' }); break;
                case 'wrong-request': run.event({ ...valid, id: 'different-ticket' }); break;
                case 'missing': run.event(run.cleanupReply()); break;
                case 'active': run.event({ ...valid, cleanup: { status: 'active' } } as unknown as AppExecutionEvent); break;
                case 'wrong-operation': run.event({ ...valid, status: 'ready' }); break;
            }
            expect(close.inspect()).toMatchObject({ resourcesReleased: false, appCleanup: [{ status: 'pending' }] });
            run.exit();
            await expect(close.completion).resolves.toMatchObject({
                resourcesReleased: true, ok: false, appCleanup: [{ status: 'unknown' }],
            });
        } finally { vi.useRealTimers(); }
    },
);

it('a failed close can report completed cleanup without concealing the separate failure or claiming early release', async () => {
    const run = make();
    await run.host.start();
    const close = run.host.beginClose();
    await vi.waitFor(() => expect(run.requests.at(-1)?.kind).toBe('close'));
    const issue = { code: 'CLOSE_TRANSPORT_FAILED', message: 'The close operation reported an independent failure.' };
    run.event(run.cleanupReply({ status: 'completed' }, issue));
    expect(close.inspect()).toMatchObject({
        resourcesReleased: false, appCleanup: [{ status: 'completed' }], failures: [expect.objectContaining(issue)],
    });
    run.exit();
    await expect(close.completion).resolves.toMatchObject({ resourcesReleased: true, ok: false });
});

it('closes a never-started owner without launching and refuses its later start', async () => {
    const run = make();
    await expect(run.host.beginClose().completion).resolves.toMatchObject({
        state: 'settled', resourcesReleased: true, ok: true, appCleanup: [{ status: 'not-required' }],
    });
    await expect(run.host.start()).rejects.toMatchObject({ code: 'APP_STOPPED' });
    expect(run.start).not.toHaveBeenCalled();
    expect(run.terminate).not.toHaveBeenCalled();
    expect(run.requests).toEqual([]);
    expect(run.workerCapacity.getReport().total).toBe(0);
    expect(run.onRelease).toHaveBeenCalledOnce();
});
