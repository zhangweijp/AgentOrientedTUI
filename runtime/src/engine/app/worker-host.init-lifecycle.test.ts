import { expect, it, vi } from 'vitest';
import { defineRuntimeConfig } from '../../spi/config/index.js';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import type { AppExecutionBackend, AppExecutionEvent, AppExecutionLaunch, AppExecutionRequest, ExecutionReply } from '../../spi/runtime/execution-backend.js';
import { AppWorkerHost } from './worker-host.js';

const identity = { appId: createAppId('app_init'), desktopId: createDesktopId('desk'), instanceId: 'test-run' };
const initialized = { status: 'ready' } as const;
const opened = { status: 'done', frame: { sourceEpoch: 1, views: [], refs: [] }, viewTypes: [] } as const;
type ReplyBody = ExecutionReply extends infer Reply ? Reply extends ExecutionReply
    ? Omit<Reply, 'kind' | 'id' | 'appId' | 'instanceId'> : never : never;

function controlled(options: { toolsEnabled?: boolean; sendFailure?: Error; timeout?: number } = {}) {
    const requests: AppExecutionRequest[] = [];
    let deliver: ((event: AppExecutionEvent) => void) | undefined;
    let context: AppExecutionLaunch | undefined;
    const backend: AppExecutionBackend = {
        start(launch, emit) {
            deliver = emit;
            context = launch;
            return {
                send(request) {
                    requests.push(request);
                    if (request.kind === 'initialize' && options.sendFailure) throw options.sendFailure;
                    if (request.kind === 'stop') reply('stop', { status: 'done' });
                    if (request.kind === 'close') {
                        reply('close', { status: 'done', cleanup: { status: 'not-required' } });
                        event({ kind: 'channelEnded' });
                        event({ kind: 'exited' });
                    }
                },
                terminate() {
                    event({ kind: 'channelEnded' });
                    event({ kind: 'exited' });
                },
            };
        },
    };
    const host = new AppWorkerHost({
        ...identity, backend, installationId: 'test', name: identity.appId, toolsEnabled: options.toolsEnabled,
        runtimeConfig: { worker: { timeoutMs: options.timeout ?? 1_000, maxWorkers: 1 } },
    });
    function event(value: AppExecutionEvent) { deliver?.(value); }
    function reply(kind: AppExecutionRequest['kind'], body: ReplyBody, replace?: Partial<Pick<ExecutionReply, 'id' | 'appId' | 'instanceId'>>) {
        const request = requests.find(item => item.kind === kind);
        if (!request) throw Error('The owner has not sent ' + kind);
        event({ kind: 'reply', id: request.id, appId: identity.appId, instanceId: identity.instanceId, ...body, ...replace });
    }
    return { host, event, reply, requests, launch: () => context };
}

it.each([undefined, false, true])('claims one initialization with fixed toolsEnabled %s and correlates the reply to its owner', async toolsEnabled => {
    const run = controlled({ toolsEnabled });
    const starting = run.host.start();
    try {
        await expect(run.host.start()).rejects.toMatchObject({ code: 'APP_STOPPED' });
        expect(run.launch()).toMatchObject({ toolsEnabled: toolsEnabled !== false, ...identity });
        run.reply('initialize', initialized, { id: 'wrong-request' });
        run.reply('initialize', initialized, { appId: createAppId('other') });
        run.reply('initialize', initialized, { instanceId: 'another-run' });
        await Promise.resolve();
        expect(run.requests.map(message => message.kind)).toEqual(['initialize']);
        run.reply('initialize', initialized);
        await Promise.resolve();
        run.reply('open', opened);
        await expect(starting).resolves.toBeUndefined();
        await expect(run.host.start()).rejects.toMatchObject({ code: 'APP_STOPPED' });
        expect(run.requests.map(message => message.kind)).toEqual(['initialize', 'open']);
    } finally { await run.host.beginClose().completion; }
});

it.each([
    ['initialize', 'close'],
    ['initialize', 'channel'],
    ['initialize', 'exit'],
    ['open', 'close'],
    ['open', 'channel'],
    ['open', 'exit'],
] as const)('a completed %s transport reply cannot revive an owner after %s in the same turn', async (phase, ending) => {
    const run = controlled();
    const starting = run.host.start().catch(error => error);
    if (phase === 'open') {
        run.reply('initialize', initialized);
        await Promise.resolve();
        run.reply('open', opened);
    } else run.reply('initialize', initialized);
    if (ending === 'close') run.host.beginClose();
    else if (ending === 'exit') run.event({ kind: 'exited' });
    else {
        run.event({ kind: 'channelEnded', issue: { code: 'CHANNEL_FAILED', message: 'The execution channel failed' } });
        run.event({ kind: 'exited' });
    }
    await expect(starting).resolves.toMatchObject({ code: 'APP_STOPPED' });
    await expect(run.host.preview()).resolves.toMatchObject({ status: 'rejected', issue: { code: 'APP_STOPPED' } });
    expect(run.requests.filter(request => request.kind === 'open')).toHaveLength(phase === 'open' ? 1 : 0);
    await expect(run.host.beginClose().completion).resolves.toMatchObject({ resourcesReleased: true });
});

it.each([
    ['failed reply', 'E_INIT_FAILED'],
    ['send failure', 'APP_REQUEST_SEND_FAILED'],
    ['channel failure', 'CHANNEL_FAILED'],
    ['startup timeout', 'APP_REQUEST_TIMEOUT'],
] as const)('preserves the first initialization %s after a late startup reply', async (failure, code) => {
    vi.useFakeTimers();
    const run = controlled({ sendFailure: failure === 'send failure' ? Error('initial send failed') : undefined });
    try {
        const starting = run.host.start().catch(error => error);
        if (failure === 'failed reply') run.reply('initialize', { status: 'failed', issue: { code, message: 'Initialization failed' } });
        if (failure === 'channel failure') {
            run.event({ kind: 'channelEnded', issue: { code, message: 'The execution channel failed' } });
            run.event({ kind: 'exited' });
        }
        if (failure === 'startup timeout') await vi.advanceTimersByTimeAsync(1_000);
        await expect(starting).resolves.toMatchObject({ code, phase: 'INIT' });
        run.reply('initialize', initialized);
        await expect(run.host.beginClose().completion).resolves.toMatchObject({
            state: 'settled', resourcesReleased: true, failures: expect.arrayContaining([expect.objectContaining({ code })]),
        });
        expect(run.requests.filter(request => request.kind === 'initialize')).toHaveLength(1);
        expect(run.requests.some(request => request.kind === 'open')).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
});

it('bounds the Runtime timeout configuration', () => {
    for (const timeoutMs of [0, -1, Number.NaN, Infinity, 1.5, 999, 300_001, 2_147_483_648]) {
        expect(() => defineRuntimeConfig({ worker: { timeoutMs } }))
            .toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    }
    for (const timeoutMs of [1_000, 300_000]) expect(defineRuntimeConfig({ worker: { timeoutMs } }).worker.timeoutMs).toBe(timeoutMs);
});
