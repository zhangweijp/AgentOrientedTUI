import { expect, it, vi } from 'vitest';
import { createTurnCoordinator } from '@aotui/core/host';
import type { AppExecutionEvent, AppExecutionLaunch, AppExecutionRequest } from '../../spi/runtime/execution-backend.js';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import { WORKER_DEFAULTS } from '../../spi/config/index.js';
import { AppWorkerHost } from './worker-host.js';

const appId = createAppId('files');
const instanceId = 'instance';
function frame(sourceEpoch: number, body: string) {
    return { sourceEpoch, refs: [], views: [{
        id: 'page', type: 'Page', viewInstanceId: 'm:1', name: 'page', body, tools: [], canClose: false,
    }] };
}

async function fixture(closeFails = false) {
    let emit!: (event: AppExecutionEvent) => void;
    let launch!: AppExecutionLaunch;
    const requests: AppExecutionRequest[] = [];
    function done(id: string, epoch: number, body: string, identity = instanceId) {
        emit({ kind: 'reply', appId, instanceId: identity, id, status: 'done', frame: frame(epoch, body) });
    }
    const host = new AppWorkerHost({ appId, instanceId, desktopId: createDesktopId('desktop'), installationId: 'files', name: 'files',
        backend: { start(options, send) {
            launch = options;
            emit = send;
            return {
                send(request) {
                    requests.push(request);
                    const common = { kind: 'reply' as const, appId, instanceId, id: request.id };
                    if (request.kind === 'initialize') emit({ ...common, status: 'ready' });
                    if (request.kind === 'open') emit({ ...common, status: 'done', frame: frame(1, 'initial'),
                        viewTypes: [{ name: 'Page', id: 'page', multiplicity: 'single', contextual: false, hasClose: false, tools: [] }] });
                    if (request.kind === 'stop') emit({ ...common, status: 'done' });
                    if (request.kind === 'close') {
                        if (closeFails) {
                            emit({ ...common, status: 'failed', issue: { code: 'HOST_SHUTDOWN_FAILED', message: 'A separate close step failed.' },
                                cleanup: { status: 'completed' } });
                            emit({ kind: 'channelEnded' });
                            emit({ kind: 'exited' });
                        } else emit({ ...common, status: 'done', cleanup: { status: 'not-required' } });
                    }
                },
                terminate() { emit({ kind: 'channelEnded' }); emit({ kind: 'exited' }); },
            };
        } },
    });
    const turns = createTurnCoordinator();
    await host.start();
    expect(launch.instanceId).toBe(instanceId);
    return { host, turns, requests, done };
}

it('holds each accepted actual sample before another transport event can replace the store head', async () => {
    const { host, turns, done, requests } = await fixture();
    try {
        const first = turns.observe(host.interaction);
        const a = requests.at(-1)!.id;
        const second = turns.observe(host.interaction);
        const b = requests.at(-1)!.id;
        done(a, 15, 'foreign', 'other-instance');
        done(a, 2, 'first');
        done(b, 3, 'second');
        done(a, 2, 'replayed transport reply');
        const samples = await Promise.all([first, second]);
        expect(samples.map(sample => sample.status === 'observed' && sample.snapshot.views[0].body)).toEqual(['first', 'second']);
        expect(requests.filter(request => request.kind === 'observe')).toEqual([{ kind: 'observe', id: a }, { kind: 'observe', id: b }]);
        for (const sample of samples) if (sample.status === 'observed') expect(sample.snapshot.release()).toEqual([]);
        expect(requests.map(request => request.kind)).toEqual(['initialize', 'open', 'observe', 'observe']);
        const preview = host.preview();
        done(requests.at(-1)!.id, 3, 'second');
        expect(await preview).toMatchObject({ status: 'previewed', views: [{ body: 'second' }] });
    } finally {
        turns.close();
        expect(await host.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
    }
});

it('keeps a close failure and successful App cleanup as separate facts even with immediate exit', async () => {
    const { host, turns } = await fixture(true);
    try {
        expect(await host.beginClose().completion).toMatchObject({ ok: false, resourcesReleased: true,
            appCleanup: [{ status: 'completed' }], failures: [{ code: 'HOST_SHUTDOWN_FAILED' }],
        });
    } finally { turns.close(); }
});

it('drops a complete reply after its caller times out', async () => {
    vi.useFakeTimers();
    const { host, turns, done, requests } = await fixture();
    try {
        const observing = turns.observe(host.interaction);
        const sample = requests.at(-1)!.id;
        await vi.advanceTimersByTimeAsync(WORKER_DEFAULTS.timeoutMs);
        expect(await observing).toMatchObject({ status: 'rejected', issue: { code: 'APP_REQUEST_TIMEOUT' } });
        expect(requests.at(-1)).toEqual({ kind: 'observe', id: sample });
        done(sample, 2, 'late');
        expect(requests.map(request => request.kind)).toEqual(['initialize', 'open', 'observe']);
        const preview = host.preview();
        done(requests.at(-1)!.id, 3, 'current');
        expect(await preview).toMatchObject({ status: 'previewed', views: [{ body: 'current' }] });
    } finally {
        turns.close();
        await host.beginClose().completion;
        vi.useRealTimers();
    }
});

it('tracks timed-out pulls as real work until their replies and rejects further sends at the receive boundary', async () => {
    vi.useFakeTimers();
    const { host, turns, done, requests } = await fixture();
    try {
        const original = await Promise.all([1, 2, 3, 4].map(async index => {
            const observation = turns.observe(host.interaction);
            const request = requests.at(-1)!;
            return { index, request, observation };
        }));
        await vi.advanceTimersByTimeAsync(WORKER_DEFAULTS.timeoutMs);
        for (const { observation } of original)
            expect(await observation).toMatchObject({ status: 'rejected', issue: { code: 'APP_REQUEST_TIMEOUT' } });
        expect(await turns.observe(host.interaction)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(requests.filter(request => request.kind === 'observe')).toHaveLength(4);
        done(original[0].request.id, 2, 'discarded');
        const preview = host.preview();
        done(requests.at(-1)!.id, 3, 'fresh');
        expect(await preview).toMatchObject({ status: 'previewed', views: [{ body: 'fresh' }] });
    } finally {
        turns.close();
        await host.beginClose().completion;
        vi.useRealTimers();
    }
});
