import { afterEach, expect, it, vi } from 'vitest';
import { createRuntime } from '../facades/facades.js';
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
    const f = controlled((peer, request) => {
        if (request.kind !== 'observe') return;
        switch (mode) {
            case 'good': peer.reply(request, { status: 'done', frame: empty(2) }); break;
            case 'fault': peer.reply(request, { status: 'failed', issue: fault }); break;
            case 'undeclared': peer.reply(request, { status: 'done', frame: empty(2), viewTypes: [] }); break;
        }
        return true;
    });
    try {
        const desktop = await f.register();
        const app = await desktop.openApp('neutral');
        expect(f.peer.sent.map(request => request.kind)).toEqual(['initialize', 'open']);
        expect(await app.preview()).toMatchObject({ status: 'previewed', views: [] });
        expect(f.peer.sent.at(-1)).toEqual({ kind: 'observe', id: expect.any(String), retain: false });
        mode = 'fault';
        expect(await app.observe()).toEqual({ status: 'rejected', issue: fault });
        expect(desktop.listApps()[0]).toMatchObject({ status: 'running', issue: fault });
        mode = 'undeclared';
        expect(await app.preview()).toMatchObject({ status: 'rejected', issue: { code: 'APP_PROTOCOL_INVALID' } });
        mode = 'good';
        const observation = await app.observe();
        expect(observation.status).toBe('observed');
        expect(desktop.listApps()[0]).not.toHaveProperty('issue');
        if (observation.status === 'observed') {
            expect(observation.snapshot.views).toEqual([]);
            expect(observation.snapshot.release()).toEqual([]);
        }
    } finally { await f.runtime.beginClose().completion; }
});

it('releases a superseded sample and preserves the latest projection diagnostics', async () => {
    const f = controlled((_peer, request) => request.kind === 'observe');
    try {
        const desktop = await f.register(), app = await desktop.openApp('neutral');
        const listener = vi.fn();
        desktop.output.subscribe(listener);

        const older = app.observe();
        const oldRequest = f.peer.sent.at(-1)!;
        const newer = app.observe();
        const newRequest = f.peer.sent.at(-1)!;
        expect(oldRequest).toMatchObject({ kind: 'observe', retain: true });
        expect(newRequest).toMatchObject({ kind: 'observe', retain: true });
        expect(newRequest.id).not.toBe(oldRequest.id);

        f.peer.reply(newRequest, { status: 'done', frame: empty(3) });
        const latest = await newer;
        if (latest.status !== 'observed') throw Error(latest.issue.message);
        try {
            f.peer.reply(oldRequest, { status: 'done', frame: empty(2) });
            expect(await older).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
            expect(f.peer.sent.filter(request => request.kind === 'releaseSample')).toEqual([
                { kind: 'releaseSample', id: oldRequest.id },
            ]);
            expect(desktop.listApps()[0]).not.toHaveProperty('issue');
            expect(listener).not.toHaveBeenCalled();

            const observed = app.observe();
            const active = f.peer.sent.at(-1)!;
            f.peer.reply(active, { status: 'done', frame: empty(3) });
            const sampled = await observed;
            if (sampled.status !== 'observed') throw Error(sampled.issue.message);
            expect(sampled.snapshot.release()).toEqual([]);
            expect(latest.snapshot.release()).toEqual([]);
            expect(f.peer.sent.filter(request => request.kind === 'releaseSample').map(request => request.id))
                .toEqual([oldRequest.id, active.id, newRequest.id]);
        } finally { latest.snapshot.release(); }
    } finally { await f.runtime.beginClose().completion; }
});

it('reports an independent backend failure even when it uses the stale sample code', async () => {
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
        expect(await app.observe()).toEqual({ status: 'rejected', issue });
        expect(desktop.listApps()[0]).toMatchObject({ status: 'running', issue });
        expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ appId: app.appId, reason: 'projection_failed' }));
        f.peer.emit({ kind: 'update', appId: app.appId, instanceId: app.instanceId, reason: 'projection_recovered' });
        expect(desktop.listApps()[0]?.issue).toEqual(issue);
    } finally { await f.runtime.beginClose().completion; }
});

it('releases a late invalid frame without replacing the newer healthy projection or its diagnostics', async () => {
    const page = { id: 'page', type: 'Page', name: 'Page', viewInstanceId: 'm:1', body: 'current', tools: [], canClose: false };
    const f = controlled((peer, request) => {
        if (request.kind === 'open') {
            peer.reply(request, {
                status: 'done', frame: { ...empty(), views: [{ ...page, body: 'initial' }] },
                viewTypes: [{ name: 'Page', id: 'page', multiplicity: 'single', tools: [] }],
            });
            return true;
        }
        return request.kind === 'observe';
    });
    try {
        const desktop = await f.register(), app = await desktop.openApp('neutral');
        const listener = vi.fn();
        desktop.output.subscribe(listener);
        const older = app.observe(), oldRequest = f.peer.sent.at(-1)!;
        const newer = app.observe(), newRequest = f.peer.sent.at(-1)!;
        const healthy = { ...empty(3), views: [page] };
        const invalid = { ...empty(2), views: [page, page] };
        f.peer.reply(newRequest, { status: 'done', frame: healthy });
        const latest = await newer;
        if (latest.status !== 'observed') throw Error(latest.issue.message);
        try {
            f.peer.reply(oldRequest, { status: 'done', frame: invalid });
            expect({
                result: await older,
                directoryIssue: desktop.listApps()[0]?.issue,
                signals: listener.mock.calls,
                releases: f.peer.sent.filter(request => request.kind === 'releaseSample'),
            }).toEqual({
                result: { status: 'rejected', issue: expect.objectContaining({ code: 'SNAPSHOT_SEQUENCE_STALE' }) },
                directoryIssue: undefined,
                signals: [],
                releases: [{ kind: 'releaseSample', id: oldRequest.id }],
            });

            const preview = app.preview(), previewRequest = f.peer.sent.at(-1)!;
            f.peer.reply(previewRequest, { status: 'done', frame: healthy });
            expect(await preview).toMatchObject({ status: 'previewed', views: [expect.objectContaining({ body: 'current' })] });

            const pending = app.observe(), pendingRequest = f.peer.sent.at(-1)!;
            f.peer.reply(pendingRequest, { status: 'done', frame: { ...invalid, sourceEpoch: 4 } });
            const result = await pending;
            expect(result).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID', path: '$.views[1].id' } });
            if (result.status !== 'rejected') throw Error('Expected the newer invalid frame to be rejected');
            expect(desktop.listApps()[0]).toMatchObject({ status: 'running', issue: result.issue });
            expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ appId: app.appId, reason: 'projection_failed' }));
            expect(latest.snapshot.views).toEqual([expect.objectContaining({ body: 'current' })]);
            expect(latest.snapshot.release()).toEqual([]);
            expect(f.peer.sent.filter(request => request.kind === 'releaseSample').map(request => request.id))
                .toEqual([oldRequest.id, pendingRequest.id, newRequest.id]);
        } finally { latest.snapshot.release(); }
    } finally { await f.runtime.beginClose().completion; }
});

it.each([false, true])('clears the matching App directory diagnostic on recovery with a failed sample reply: %s', async sampled => {
    const issue = { code: 'SNAPSHOT_INVALID', message: 'The local projection failed.' };
    const f = controlled((peer, request) => {
        if (request.kind !== 'observe') return;
        peer.reply(request, { status: 'failed', issue });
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
        f.peer.emit({ kind: 'update', appId, instanceId, reason: 'projection_failed', issue });
        if (sampled) expect(await app.preview()).toEqual({ status: 'rejected', issue });
        f.peer.emit({ kind: 'update', appId, instanceId: 'another', reason: 'projection_recovered' });
        expect(desktop.listApps()[0]).toMatchObject({ status: 'running', issue });
        f.peer.emit({ kind: 'update', appId, instanceId, reason: 'projection_recovered' });
        expect(diagnostics).toEqual([issue, undefined]);
        expect(desktop.listApps()[0]).not.toHaveProperty('issue');
        expect(f.peer.sent.map(request => request.kind)).toEqual(sampled ? ['initialize', 'open', 'observe'] : ['initialize', 'open']);
    } finally { await f.runtime.beginClose().completion; }
});

it('keeps the receiver diagnostic through producer failure and recovery notifications', async () => {
    let invalid = true;
    const f = controlled((peer, request) => {
        if (request.kind !== 'observe') return;
        peer.reply(request, { status: 'done', frame: empty(invalid ? -1 : 2) });
        return true;
    });
    try {
        const desktop = await f.register(), app = await desktop.openApp('neutral');
        const { appId, instanceId } = app;
        const result = await app.preview();
        expect(result).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID', path: '$.frame.sourceEpoch' } });
        if (result.status !== 'rejected') throw Error('Expected the invalid receiver frame to be rejected');
        const receiverIssue = result.issue;
        expect(desktop.listApps()[0]?.issue).toEqual(receiverIssue);

        const issue = { code: 'SNAPSHOT_INVALID', message: 'The local projection failed.' };
        f.peer.emit({ kind: 'update', appId, instanceId, reason: 'projection_failed', issue });
        const afterFailure = desktop.listApps()[0]?.issue;
        f.peer.emit({ kind: 'update', appId, instanceId, reason: 'projection_recovered' });
        const afterRecovery = desktop.listApps()[0]?.issue;
        expect([afterFailure, afterRecovery]).toEqual([receiverIssue, receiverIssue]);

        invalid = false;
        expect(await app.preview()).toMatchObject({ status: 'previewed' });
        expect(desktop.listApps()[0]).not.toHaveProperty('issue');
    } finally { await f.runtime.beginClose().completion; }
});

it('releases a late retained sample without satisfying a later request', async () => {
    vi.useFakeTimers();
    const f = controlled((_peer, request) => request.kind === 'observe');
    try {
        const desktop = await f.register(), app = await desktop.openApp('neutral');
        const old = app.observe();
        const first = f.peer.sent.at(-1)!;
        expect(first.kind).toBe('observe');
        await vi.advanceTimersByTimeAsync(1000);
        expect(await old).toMatchObject({ status: 'rejected', issue: { code: 'APP_REQUEST_TIMEOUT' } });
        expect(f.peer.sent.at(-1)).toEqual({ kind: 'releaseSample', id: first.id });

        const pending = app.observe();
        const current = f.peer.sent.at(-1)!;
        expect(current.id).not.toBe(first.id);
        let finished = false;
        void pending.then(() => { finished = true; });
        f.peer.reply(first, { status: 'done', frame: empty() });
        await vi.advanceTimersByTimeAsync(0);
        expect(finished).toBe(false);
        expect(f.peer.sent.at(-1)).toEqual({ kind: 'releaseSample', id: first.id });
        f.peer.reply(current, { status: 'done', frame: empty() });
        const result = await pending;
        expect(result.status).toBe('observed');
        if (result.status === 'observed') expect(result.snapshot.release()).toEqual([]);
        expect(f.peer.sent.at(-1)).toEqual({ kind: 'releaseSample', id: current.id });
    } finally { await f.runtime.beginClose().completion; }
});

it.each([false, true])('preserves the actual startup reply when the transport throws (reply present: %s)', async reply => {
    const f = controlled((peer, request) => {
        if (request.kind !== 'initialize') return;
        if (reply) peer.reply(request, { status: 'ready' });
        throw Object.assign(new Error('The transport raised a fixture fault'), { code: 'FIXTURE_TRANSPORT_FAILURE' });
    });
    try {
        const desktop = await f.register();
        const opening = desktop.openApp('neutral');
        if (reply) {
            expect(await (await opening).preview()).toMatchObject({ status: 'previewed' });
        } else {
            await expect(opening).rejects.toMatchObject({
                code: 'INSTALL_FAILED', cause: { code: 'FIXTURE_TRANSPORT_FAILURE' }, closeReport: { resourcesReleased: true },
            });
            expect(f.peer.sent.map(request => request.kind)).toEqual(['initialize', 'stop', 'close']);
        }
    } finally { await f.runtime.beginClose().completion; }
});
