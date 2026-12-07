import { inspectObservation, observeOne, selection } from '../e2e-test/__tests__/hosted-node-fixture.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createRuntime } from '../index.js';
import type {
    AppExecutionBackend, AppExecutionEvent, AppExecutionLaunch, AppExecutionProjection, AppExecutionRequest, ExecutionReply,
} from '../spi/runtime/execution-backend.js';

const empty = (sourceEpoch = 1): AppExecutionProjection => ({ sourceEpoch, views: [], refs: [] });
type ReplyBody<T extends ExecutionReply = ExecutionReply> = T extends ExecutionReply
    ? Omit<T, 'kind' | 'id' | 'appId' | 'instanceId'> : never;

interface Peer {
    launch: AppExecutionLaunch;
    emit(event: AppExecutionEvent): void;
    reply(request: AppExecutionRequest, value: ReplyBody): void;
    sent: AppExecutionRequest[];
}

function controlled(behavior: (peer: Peer, request: AppExecutionRequest) => boolean | void = () => {}) {
    let peer!: Peer;
    const terminate = vi.fn(() => {
        peer.emit({ kind: 'channelEnded' });
        peer.emit({ kind: 'exited' });
    });
    const backend: AppExecutionBackend = {
        start(launch, emit) {
            const { appId, instanceId } = launch;
            peer = { launch, emit, sent: [], reply: ({ id }, body) => emit({ kind: 'reply', id, appId, instanceId, ...body }) };
            return { terminate, send(request) {
                peer.sent.push(request);
                if (behavior(peer, request)) return;
                if (request.kind === 'initialize') peer.reply(request, { status: 'ready' });
                else if (request.kind === 'open') peer.reply(request, { status: 'done', frame: empty(), viewTypes: [] });
                else if (request.kind === 'observe') peer.reply(request, { status: 'done', frame: empty() });
                else if (request.kind === 'stop') peer.reply(request, { status: 'done' });
                else if (request.kind === 'close') peer.reply(request, { status: 'done', cleanup: { status: 'not-required' } });
            } };
        },
    };
    const runtime = createRuntime({ executionBackends: { controlled: backend }, worker: { maxWorkers: 1, timeoutMs: 1000 } });
    return {
        runtime, get peer() { return peer; }, terminate,
        async register() {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'neutral', name: 'neutral', backend: 'controlled' });
            return desktop;
        },
    };
}

afterEach(() => { vi.useRealTimers(); });

it.each(['no frame', 'no declarations', 'invalid frame', 'wrong identity', 'wrong request'] as const)
('requires a healthy, correlated open reply with declarations (%s)', async scenario => {
    vi.useFakeTimers();
    const sent = Promise.withResolvers<void>();
    const runtime = controlled((peer, request) => {
        if (request.kind !== 'open') return;
        const { id } = request;
        const { appId, instanceId } = peer.launch;
        const found = { kind: 'reply' as const, id, appId, instanceId, status: 'done' as const, frame: empty(), viewTypes: [] };
        switch (scenario) {
            case 'no frame': peer.reply(request, { status: 'done', viewTypes: [] }); break;
            case 'no declarations': peer.reply(request, { status: 'done', frame: empty() }); break;
            case 'invalid frame': peer.reply(request, { status: 'done', frame: empty(-1), viewTypes: [] }); break;
            case 'wrong identity': peer.emit({ ...found, instanceId: 'another-instance' }); break;
            case 'wrong request': peer.emit({ ...found, id: 'other-request' }); break;
        }
        sent.resolve();
        return true;
    });
    try {
        const desktop = await runtime.register();
        const result = expect(desktop.openApp('neutral')).rejects.toMatchObject({
            code: 'INSTALL_FAILED', closeReport: { resourcesReleased: true },
        });
        await sent.promise;
        await vi.advanceTimersByTimeAsync(1001);
        await result;
        expect(runtime.terminate).toHaveBeenCalledOnce();
        expect(desktop.listApps()[0]).toMatchObject({ status: 'registered' });
    } finally { await runtime.runtime.beginClose().completion; }
});

it('samples an empty projection explicitly and recovers from a failed observation', async () => {
    const fault = { code: 'SNAPSHOT_INVALID', message: 'The sampled frame was invalid.' };
    let mode: 'good' | 'fault' | 'undeclared' = 'good';
    let epoch = 2;
    const f = controlled((peer, request) => {
        if (request.kind !== 'observe') return;
        switch (mode) {
            case 'good': peer.reply(request, { status: 'done', frame: empty(epoch) }); break;
            case 'fault': peer.reply(request, { status: 'projection_failed', sourceEpoch: epoch, issue: fault }); break;
            case 'undeclared': peer.reply(request, { status: 'done', frame: empty(epoch), viewTypes: [] }); break;
        }
        return true;
    });
    try {
        const desktop = await f.register();
        const app = await desktop.openApp('neutral');
        expect(f.peer.sent.map(request => request.kind)).toEqual(['initialize', 'open']);
        expect(await app.preview()).toMatchObject({ status: 'previewed', views: [] });
        expect(f.peer.sent.at(-1)).toEqual({ kind: 'observe', id: expect.any(String) });
        mode = 'fault';
        epoch++;
        expect(await inspectObservation(desktop, app)).toEqual({ status: 'rejected', appId: app.appId, instanceId: app.instanceId, issue: fault });
        expect(desktop.listApps()[0]).toMatchObject({ status: 'running', issue: fault });
        mode = 'undeclared';
        expect(await app.preview()).toMatchObject({ status: 'rejected', issue: { code: 'APP_PROTOCOL_INVALID' } });
        mode = 'good';
        epoch++;
        const observation = await inspectObservation(desktop, app);
        expect(observation.status).toBe('observed');
        expect(desktop.listApps()[0]).not.toHaveProperty('issue');
        if (observation.status === 'observed') {
            expect(observation.observation.views).toEqual([]);
        }
    } finally { await f.runtime.beginClose().completion; }
});

it.each(['done', 'projection_failed'] as const)('preserves the latest projection when an older %s reply arrives', async status => {
    const f = controlled((_peer, request) => request.kind === 'observe');
    try {
        const desktop = await f.register(), app = await desktop.openApp('neutral');
        const listener = vi.fn();
        desktop.output.subscribe(listener);

        const older = app.preview();
        const oldRequest = f.peer.sent.at(-1)!;
        const candidate = desktop.beginTurn(), newer = observeOne(candidate, app);
        const newRequest = f.peer.sent.at(-1)!;
        expect(oldRequest).toMatchObject({ kind: 'observe' });
        expect(newRequest).toMatchObject({ kind: 'observe' });
        expect(newRequest.id).not.toBe(oldRequest.id);

        f.peer.reply(newRequest, { status: 'done', frame: empty(3) });
        const latest = await newer;
        if (latest.status !== 'observed') throw Error(latest.issue.message);
        expect(candidate.adopt({ turn: candidate, apps: [selection(latest.observation)] })).toMatchObject({ status: 'adopted' });
        try {
            const oldFault = { code: 'SNAPSHOT_INVALID', message: 'A prior publication failed.' };
            f.peer.reply(oldRequest, status === 'done' ? { status, frame: empty(2) } :
                { status, sourceEpoch: 2, issue: oldFault });
            expect(await older).toMatchObject({ status: 'rejected',
                issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
            expect(f.peer.sent.filter(request => request.kind === 'observe').map(request => request.id))
                .toEqual([oldRequest.id, newRequest.id]);
            expect(desktop.listApps()[0]).not.toHaveProperty('issue');
            expect(listener).not.toHaveBeenCalled();

            const observed = app.preview();
            const active = f.peer.sent.at(-1)!;
            f.peer.reply(active, { status: 'done', frame: empty(3) });
            const sampled = await observed;
            if (sampled.status !== 'previewed') throw Error(sampled.issue.message);
            expect(candidate.isCurrent).toBe(true);
            expect(f.peer.sent.filter(request => request.kind === 'observe').map(request => request.id))
                .toEqual([oldRequest.id, newRequest.id, active.id]);
        } finally { expect(candidate.release()).toEqual([]); }
    } finally { await f.runtime.beginClose().completion; }
});

it('reports a request failure without changing accepted health', async () => {
    const issue = { code: 'SNAPSHOT_SEQUENCE_STALE', message: 'The backend reported its own sampling failure.' };
    const f = controlled((peer, request) => {
        if (request.kind === 'observe') {
            peer.reply(request, { status: 'failed', issue });
            return true;
        }
    });
    try {
        const desktop = await f.register(), app = await desktop.openApp('neutral');
        const listener = vi.fn();
        desktop.output.subscribe(listener);
        expect(await inspectObservation(desktop, app)).toEqual({ status: 'rejected', appId: app.appId, instanceId: app.instanceId, issue });
        expect(desktop.listApps()[0]).not.toHaveProperty('issue');
        expect(listener).not.toHaveBeenCalled();
    } finally { await f.runtime.beginClose().completion; }
});

it('rejects a late invalid frame without replacing the newer healthy projection or its diagnostics', async () => {
    const page = { id: 'page', type: 'Page', name: 'Page', viewInstanceId: 'm:1', body: 'current', tools: [], canClose: false };
    const f = controlled((peer, request) => {
        if (request.kind === 'open') {
            peer.reply(request, {
                status: 'done', frame: { ...empty(), views: [{ ...page, body: 'initial' }] },
                viewTypes: [{ name: 'Page', id: 'page', multiplicity: 'single', contextual: false, hasClose: false, tools: [] }],
            });
            return true;
        }
        return request.kind === 'observe';
    });
    try {
        const desktop = await f.register(), app = await desktop.openApp('neutral');
        const listener = vi.fn();
        desktop.output.subscribe(listener);
        const older = app.preview(), oldRequest = f.peer.sent.at(-1)!;
        const candidate = desktop.beginTurn(), newer = observeOne(candidate, app), newRequest = f.peer.sent.at(-1)!;
        const healthy = { ...empty(3), views: [page] };
        const invalid = { ...empty(2), views: [page, page] };
        f.peer.reply(newRequest, { status: 'done', frame: healthy });
        const latest = await newer;
        if (latest.status !== 'observed') throw Error(latest.issue.message);
        expect(candidate.adopt({ turn: candidate, apps: [selection(latest.observation)] })).toMatchObject({ status: 'adopted' });
        try {
            f.peer.reply(oldRequest, { status: 'done', frame: invalid });
            expect({
                result: await older,
                directoryIssue: desktop.listApps()[0]?.issue,
                signals: listener.mock.calls,
                requests: f.peer.sent.filter(request => request.kind === 'observe'),
            }).toEqual({
                result: { status: 'rejected', issue: expect.objectContaining({ code: 'SNAPSHOT_SEQUENCE_STALE' }) },
                directoryIssue: undefined,
                signals: [],
                requests: [oldRequest, newRequest],
            });

            const preview = app.preview(), previewRequest = f.peer.sent.at(-1)!;
            f.peer.reply(previewRequest, { status: 'done', frame: healthy });
            expect(await preview).toMatchObject({ status: 'previewed', views: [expect.objectContaining({ body: 'current' })] });

            const pending = app.preview(), pendingRequest = f.peer.sent.at(-1)!;
            f.peer.reply(pendingRequest, { status: 'done', frame: { ...invalid, sourceEpoch: 4 } });
            const result = await pending;
            expect(result).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID', path: '$.views[1].id' } });
            if (result.status !== 'rejected') throw Error('Expected the newer invalid frame to be rejected');
            expect(desktop.listApps()[0]).toMatchObject({ status: 'running', issue: result.issue });
            expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ appId: app.appId, reason: 'projection_failed' }));
            expect(latest.observation.views).toEqual([expect.objectContaining({ body: 'current' })]);
            expect(candidate.isCurrent).toBe(true);
            expect(f.peer.sent.filter(request => request.kind === 'observe').map(request => request.id))
                .toEqual([oldRequest.id, newRequest.id, previewRequest.id, pendingRequest.id]);
        } finally { expect(candidate.release()).toEqual([]); }
    } finally { await f.runtime.beginClose().completion; }
});

it.each([false, true])('requires a newer accepted epoch after a projection failure (also observed: %s)', async sampled => {
    const issue = { code: 'SNAPSHOT_INVALID', message: 'The local projection failed.' };
    let failed = true, epoch = 2;
    const f = controlled((peer, request) => {
        if (request.kind !== 'observe') return;
        peer.reply(request, failed ? { status: 'projection_failed', sourceEpoch: epoch, issue } :
            { status: 'done', frame: empty(epoch) });
        return true;
    });
    try {
        const desktop = await f.register(), app = await desktop.openApp('neutral');
        const { appId, instanceId } = app;
        const diagnostics: unknown[] = [];
        desktop.output.subscribe(signal => {
            if (signal.reason === 'projection_failed' || signal.reason === 'projection_recovered')
                diagnostics.push(desktop.listApps()[0]?.issue);
        });
        f.peer.emit({ kind: 'update', appId, instanceId, reason: 'projection_failed', sourceEpoch: epoch, issue });
        if (sampled) expect(await app.preview()).toEqual({ status: 'rejected', issue });
        f.peer.emit({ kind: 'update', appId, instanceId: 'another', reason: 'projection_recovered' });
        expect(desktop.listApps()[0]).toMatchObject({ status: 'running', issue });
        f.peer.emit({ kind: 'update', appId, instanceId, reason: 'projection_recovered' });
        expect(diagnostics).toMatchObject([issue, issue]);
        failed = false;
        expect(await app.preview()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        expect(desktop.listApps()[0]).toMatchObject({ status: 'running', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        epoch++;
        expect(await app.preview()).toMatchObject({ status: 'previewed' });
        expect(diagnostics).toMatchObject([issue, issue, { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' }, undefined]);
        expect(desktop.listApps()[0]).not.toHaveProperty('issue');
    } finally { await f.runtime.beginClose().completion; }
});

it.each(['projection_failed', 'failed'] as const)('rejects a malformed %s reply only for its correlated pending observe', async status => {
    const f = controlled((_peer, request) => request.kind === 'observe');
    try {
        const desktop = await f.register(), app = await desktop.openApp('neutral');
        const { appId, instanceId } = app;
        const first = app.preview(), firstRequest = f.peer.sent.at(-1)!;
        const second = app.preview(), secondRequest = f.peer.sent.at(-1)!;
        let secondSettled = false;
        void second.then(() => { secondSettled = true; });
        const issue = { code: 'SNAPSHOT_INVALID', message: 'The local projection failed.' };
        const malformed = { kind: 'reply', appId, instanceId, id: firstRequest.id, status, issue: status === 'failed' ? '' : issue };
        f.peer.emit({ ...malformed, instanceId: 'another', id: secondRequest.id } as AppExecutionEvent);
        f.peer.emit(malformed as AppExecutionEvent);
        expect(await first).toMatchObject({ status: 'rejected', issue: { code: 'APP_PROTOCOL_INVALID' } });
        expect(secondSettled).toBe(false);
        expect(desktop.listApps()[0]).not.toHaveProperty('issue');
        f.peer.reply(secondRequest, { status: 'done', frame: empty() });
        expect(await second).toMatchObject({ status: 'previewed' });
        expect(desktop.listApps()[0]).not.toHaveProperty('issue');
    } finally { await f.runtime.beginClose().completion; }
});

it('discards a late reply without satisfying a later request', async () => {
    vi.useFakeTimers();
    const f = controlled((_peer, request) => request.kind === 'observe');
    try {
        const desktop = await f.register(), app = await desktop.openApp('neutral');
        const old = inspectObservation(desktop, app);
        const first = f.peer.sent.at(-1)!;
        expect(first.kind).toBe('observe');
        await vi.advanceTimersByTimeAsync(1000);
        expect(await old).toMatchObject({ status: 'rejected', issue: { code: 'APP_REQUEST_TIMEOUT' } });
        expect(f.peer.sent.at(-1)).toEqual({ kind: 'observe', id: first.id });

        const pending = inspectObservation(desktop, app);
        const current = f.peer.sent.at(-1)!;
        expect(current.id).not.toBe(first.id);
        let finished = false;
        void pending.then(() => { finished = true; });
        f.peer.reply(first, { status: 'done', frame: empty() });
        await vi.advanceTimersByTimeAsync(0);
        expect(finished).toBe(false);
        expect(f.peer.sent.at(-1)).toEqual({ kind: 'observe', id: current.id });
        f.peer.reply(current, { status: 'done', frame: empty() });
        const result = await pending;
        expect(result.status).toBe('observed');
        expect(f.peer.sent.at(-1)).toEqual({ kind: 'observe', id: current.id });
    } finally { await f.runtime.beginClose().completion; }
});

it.each([[false, 'FIXTURE_TRANSPORT_FAILURE'], [true, 'FIXTURE_TRANSPORT_FAILURE'], [false, '']] as const)(
    'preserves the actual startup reply when the transport throws (reply present: %s, issue code: %s)', async (reply, code) => {
        const f = controlled((peer, request) => {
            if (request.kind !== 'initialize') return;
            if (reply) peer.reply(request, { status: 'ready' });
            throw Object.assign(new Error('The transport raised a fixture fault'), { code });
        });
        try {
            const desktop = await f.register();
            const opening = desktop.openApp('neutral');
            if (reply) {
                expect(await (await opening).preview()).toMatchObject({ status: 'previewed' });
            } else {
                await expect(opening).rejects.toMatchObject({
                    code: 'INSTALL_FAILED', cause: { code: code || 'APP_REQUEST_SEND_FAILED' }, closeReport: { resourcesReleased: true },
                });
                expect(f.peer.sent.map(request => request.kind)).toEqual(['initialize', 'stop', 'close']);
            }
        } finally { await f.runtime.beginClose().completion; }
    });

it('forwards Store SNAPSHOT_SOURCE_EPOCH_CONFLICT and SNAPSHOT_SEQUENCE_STALE for both observe and async update projection_failed (G4.1)', async () => {
    const f = controlled((_peer, request) => request.kind === 'observe');
    try {
        const desktop = await f.register(), app = await desktop.openApp('neutral');
        const listener = vi.fn();
        desktop.output.subscribe(listener);

        // open installed Healthy(1). Same-epoch observe projection_failed(1) => SNAPSHOT_SOURCE_EPOCH_CONFLICT.
        const conflictPreview = app.preview();
        const conflictReq = f.peer.sent.at(-1)!;
        const innerFault = { code: 'SNAPSHOT_INVALID', message: 'Same-epoch fault' };
        f.peer.reply(conflictReq, { status: 'projection_failed', sourceEpoch: 1, issue: innerFault });
        expect(await conflictPreview).toMatchObject({
            status: 'rejected',
            issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' },
        });
        expect(desktop.listApps()[0]?.issue).toMatchObject({ code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' });
        expect(listener).toHaveBeenCalledTimes(1);

        // Recover to Healthy(3).
        const recoverPreview = app.preview();
        const recoverReq = f.peer.sent.at(-1)!;
        f.peer.reply(recoverReq, { status: 'done', frame: empty(3) });
        expect(await recoverPreview).toMatchObject({ status: 'previewed' });
        expect(desktop.listApps()[0]).not.toHaveProperty('issue');
        const notificationsAfterRecover = listener.mock.calls.length;

        // Async update(projection_failed) at stale epoch 2 => preserves Healthy(3) and does not notify.
        f.peer.emit({
            kind: 'update', appId: app.appId, instanceId: app.instanceId,
            reason: 'projection_failed', sourceEpoch: 2, issue: innerFault,
        });
        expect(desktop.listApps()[0]).not.toHaveProperty('issue');
        expect(listener.mock.calls.length).toBe(notificationsAfterRecover);

        // Async update(projection_failed) at same epoch 3 => degrades to SNAPSHOT_SOURCE_EPOCH_CONFLICT and notifies.
        f.peer.emit({
            kind: 'update', appId: app.appId, instanceId: app.instanceId,
            reason: 'projection_failed', sourceEpoch: 3, issue: innerFault,
        });
        expect(desktop.listApps()[0]?.issue).toMatchObject({ code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' });
        expect(listener.mock.calls.length).toBe(notificationsAfterRecover + 1);

        // Confirm observe projection_failed(4) installs real fault, and duplicate(4) preserves it.
        const fault4 = { code: 'SNAPSHOT_CAPACITY', message: 'Fault at epoch 4' };
        const obs4 = inspectObservation(desktop, app);
        f.peer.reply(f.peer.sent.at(-1)!, { status: 'projection_failed', sourceEpoch: 4, issue: fault4 });
        expect(await obs4).toMatchObject({ status: 'rejected', issue: fault4 });
        expect(desktop.listApps()[0]?.issue).toMatchObject(fault4);

        // Conflicting fault diagnostic at epoch 4 => SNAPSHOT_SOURCE_EPOCH_CONFLICT forwarded to waiter.
        const obs4Conflict = inspectObservation(desktop, app);
        f.peer.reply(f.peer.sent.at(-1)!, {
            status: 'projection_failed', sourceEpoch: 4,
            issue: { code: 'SNAPSHOT_INVALID', message: 'Different fault at 4' },
        });
        expect(await obs4Conflict).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        expect(desktop.listApps()[0]?.issue).toMatchObject({ code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' });
    } finally { await f.runtime.beginClose().completion; }
});
