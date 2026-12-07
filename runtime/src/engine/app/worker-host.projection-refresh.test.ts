import { expect, it, vi } from 'vitest';
import { createTurnCoordinator } from '@aotui/core/host';
import { observeOne } from '../../e2e-test/__tests__/hosted-node-fixture.js';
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
        const turn = turns.beginTurn();
        const first = observeOne(turn, host.interaction);
        const a = requests.at(-1)!.id;
        const second = host.preview();
        const b = requests.at(-1)!.id;
        done(a, 15, 'foreign', 'other-instance');
        done(a, 2, 'first');
        done(b, 3, 'second');
        done(a, 2, 'replayed transport reply');
        expect(await first).toMatchObject({ status: 'observed', observation: { views: [{ body: 'first' }] } });
        expect(await second).toMatchObject({ status: 'previewed', views: [{ body: 'second' }] });
        expect(requests.filter(request => request.kind === 'observe')).toEqual([{ kind: 'observe', id: a }, { kind: 'observe', id: b }]);
        expect(turn.release()).toEqual([]);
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
        const turn = turns.beginTurn();
        const observing = observeOne(turn, host.interaction);
        const sample = requests.at(-1)!.id;
        await vi.advanceTimersByTimeAsync(WORKER_DEFAULTS.timeoutMs);
        expect(await observing).toMatchObject({ status: 'rejected', issue: { code: 'APP_REQUEST_TIMEOUT' } });
        expect(turn.release()).toEqual([]);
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
        const original: AppExecutionRequest[] = [];
        for (let index = 0; index < 4; index++) {
            const turn = turns.beginTurn();
            const observation = observeOne(turn, host.interaction);
            original.push(requests.at(-1)!);
            await vi.advanceTimersByTimeAsync(WORKER_DEFAULTS.timeoutMs);
            expect(await observation).toMatchObject({ status: 'rejected', issue: { code: 'APP_REQUEST_TIMEOUT' } });
            expect(turn.release()).toEqual([]);
        }
        const refused = turns.beginTurn();
        expect(await observeOne(refused, host.interaction)).toMatchObject({ status: 'rejected', issue: { code: 'APP_OBSERVE_STALLED' } });
        expect(refused.release()).toEqual([]);
        expect(requests.filter(request => request.kind === 'observe')).toHaveLength(4);
        done(original[0]!.id, 2, 'discarded');
        const preview = host.preview();
        done(requests.at(-1)!.id, 3, 'fresh');
        expect(await preview).toMatchObject({ status: 'previewed', views: [{ body: 'fresh' }] });
    } finally {
        turns.close();
        await host.beginClose().completion;
        vi.useRealTimers();
    }
});

it('releases each Preparing slot synchronously without hiding four outstanding backend pulls', async () => {
    const { host, turns, done, requests } = await fixture();
    try {
        const abandoned = Array.from({ length: 4 }, () => {
            const turn = turns.beginTurn();
            const observation = observeOne(turn, host.interaction);
            const request = requests.at(-1)!;
            expect(turn.adopt({ turn, apps: [] })).toMatchObject({ status: 'rejected', issue: { code: 'TURN_OBSERVE_INCOMPLETE' } });
            expect(turn.release()).toEqual([]);
            return { turn, observation, request };
        });
        const refused = turns.beginTurn();
        expect(await observeOne(refused, host.interaction)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(refused.release()).toEqual([]);
        expect(requests.filter(request => request.kind === 'observe')).toHaveLength(4);

        for (const [index, original] of abandoned.entries()) {
            done(original.request.id, index + 2, 'abandoned');
            expect(await original.observation).toMatchObject({ status: 'rejected', issue: { code: 'TURN_NOT_ACTIVE' } });
        }
        const fresh = turns.beginTurn();
        const observed = observeOne(fresh, host.interaction);
        for (const original of abandoned) expect(original.turn.release()).toEqual([]);
        done(requests.at(-1)!.id, 6, 'fresh');
        expect(await observed).toMatchObject({ status: 'observed', observation: { views: [{ body: 'fresh' }] } });
        expect(fresh.adopt({ turn: fresh, apps: [] })).toMatchObject({ status: 'adopted', cleanupIssues: [] });
    } finally {
        expect(turns.close()).toEqual([]);
        expect(await host.beginClose().completion).toMatchObject({ resourcesReleased: true });
    }
});
