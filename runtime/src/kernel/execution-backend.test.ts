import { afterEach, expect, it, vi } from 'vitest';
import type { AppObservation, Invocation } from '@aotui/core';
import { observeOne } from '../e2e-test/__tests__/hosted-node-fixture.js';
import { createRuntime } from '../index.js';
import type { CloseHandle } from '../spi/runtime/close.interface.js';
import type { IDesktop, RunningApp } from '../spi/runtime/kernel.interface.js';
import type {
    AppExecutionBackend, AppExecutionEvent, AppExecutionLaunch, AppExecutionProjection, AppExecutionRequest,
    ExecutionReply, ExecutionViewType,
} from '../spi/runtime/execution-backend.js';

const viewTypes: readonly ExecutionViewType[] = [{
    name: 'File', multiplicity: 'single', contextual: false, hasClose: false, id: 'file',
    tools: [{ name: 'edit', description: 'Edit a file.',
        inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } }],
}];
const frame: AppExecutionProjection = {
    sourceEpoch: 1,
    views: [{ id: 'file', type: 'File', name: 'File', viewInstanceId: 'm:1', body: 'Original file',
        tools: ['edit'], canClose: false }],
    refs: [{ id: 'text', viewId: 'file', valueSchema: { type: 'string' }, value: 'original' }],
};
type ReplyBody<T extends ExecutionReply = ExecutionReply> = T extends ExecutionReply
    ? Omit<T, 'kind' | 'id' | 'appId' | 'instanceId'> : never;
type ToolRequest = Extract<AppExecutionRequest, { kind: 'invoke' }>;

function controlled(options: { exitOnTerminate?: boolean; holdClose?: boolean; failCleanup?: boolean } = {}) {
    const runs: Array<{
        launch: AppExecutionLaunch;
        emit(event: AppExecutionEvent): void;
        messages: AppExecutionRequest[];
        invoked: ReturnType<typeof Promise.withResolvers<ToolRequest>>;
        closing: ReturnType<typeof Promise.withResolvers<AppExecutionRequest>>;
        terminate: ReturnType<typeof vi.fn<() => void | Promise<void>>>;
        reply(request: AppExecutionRequest, value: ReplyBody): void;
        exit(): void;
    }> = [];
    const backend: AppExecutionBackend = {
        start(launch, emit) {
            const messages: AppExecutionRequest[] = [];
            const invoked = Promise.withResolvers<ToolRequest>();
            const closing = Promise.withResolvers<AppExecutionRequest>();
            const { appId, instanceId } = launch;
            const reply = ({ id }: AppExecutionRequest, value: ReplyBody) => emit({ kind: 'reply', id, appId, instanceId, ...value });
            function exit() {
                emit({ kind: 'channelEnded' });
                emit({ kind: 'exited' });
            }
            const terminate = vi.fn<() => void | Promise<void>>(() => {
                if (options.exitOnTerminate !== false) exit();
            });
            runs.push({ launch, emit, messages, invoked, closing, terminate, reply, exit });
            return { terminate, send(request) {
                messages.push(request);
                switch (request.kind) {
                    case 'initialize': return reply(request, { status: 'ready' });
                    case 'open': return reply(request, { status: 'done', frame, viewTypes });
                    case 'observe': return reply(request, { status: 'done', frame });
                    case 'invoke': return invoked.resolve(request);
                    case 'stop': return reply(request, { status: 'done' });
                    case 'close': {
                        closing.resolve(request);
                        if (options.holdClose) return;
                        if (options.failCleanup) {
                            const issue = { code: 'APP_CLEANUP_FAILED', message: 'Could not save the App.' };
                            return reply(request, { status: 'failed', issue, cleanup: { status: 'failed', issue } });
                        }
                        return reply(request, { status: 'done', cleanup: { status: 'completed' } });
                    }
                }
            } };
        },
    };
    return { backend, runs };
}

function register(desktop: IDesktop, installationId = 'isolated') {
    desktop.registerApp({ installationId, name: 'files', backend: 'controlled' });
    return installationId;
}

function choose(snapshot: AppObservation) {
    return { appId: snapshot.appId, instanceId: snapshot.instanceId,
        views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [] };
}

async function observe(desktop: IDesktop, app: RunningApp) {
    const turn = desktop.beginTurn();
    try {
        const result = await observeOne(turn, app);
        if (result.status !== 'observed') throw new Error(JSON.stringify(result));
        const snapshot = result.observation;
        const adopted = turn.adopt({ turn, apps: [choose(snapshot)] });
        if (adopted.status !== 'adopted') throw new Error(JSON.stringify(adopted));
        return { turn, snapshot };
    } finally {
        if (!turn.isCurrent) expect(turn.release()).toEqual([]);
    }
}

afterEach(() => { vi.useRealTimers(); });

it('captures configured sources, merges identical in-flight open and isolates the next instance', async () => {
    const { backend, runs } = controlled();
    const startDenied = vi.fn(() => { throw Object.assign(new Error('Deployment denied the start'), { code: 'DEPLOYMENT_DENIED' }); });
    const registry = { controlled: backend, unavailable: { start: startDenied } };
    const runtime = createRuntime({ executionBackends: registry, worker: { maxWorkers: 1, timeoutMs: 1000 } });
    try {
        const desktop = await runtime.createDesktop();
        expect(() => desktop.registerApp({ installationId: 'missing', name: 'files', backend: 'missing' }))
            .toThrow(expect.objectContaining({ code: 'EXECUTION_BACKEND_UNAVAILABLE', path: 'options.backend' }));
        expect(desktop.listApps()).toEqual([]);
        desktop.registerApp({ installationId: 'denied', name: 'files', backend: 'unavailable' });
        await expect(desktop.openApp('denied')).rejects.toMatchObject({
            code: 'INSTALL_FAILED', cause: { code: 'DEPLOYMENT_DENIED' }, closeReport: { resourcesReleased: true },
        });
        expect(startDenied).toHaveBeenCalledOnce();
        expect(desktop.listApps()[0]).toMatchObject({ status: 'registered' });
        registry.controlled = registry.unavailable;
        const installation = register(desktop);
        expect(runs).toHaveLength(0);
        const [first, second] = await Promise.all([desktop.openApp(installation), desktop.openApp(installation)]);
        expect(first).toBe(second);
        expect(runs).toHaveLength(1);
        const old = runs[0]!;
        expect(old.messages.map(message => message.kind)).toEqual(['initialize', 'open']);
        const preview = await first.preview();
        expect(preview.status).toBe('previewed');
        expect(old.messages.at(-1)).toMatchObject({ kind: 'observe' });
        const { turn } = await observe(desktop, first);
        expect(turn.isCurrent).toBe(true);
        const retained = old.messages.findLast(message => message.kind === 'observe');
        expect(retained).toBeDefined();
        turn.release();
        expect(old.messages.at(-1)).toEqual({ kind: 'observe', id: retained!.id });

        const closed = await first.beginClose().completion;
        expect(closed).toMatchObject({ ok: true, resourcesReleased: true, failures: [] });
        expect(old.terminate).toHaveBeenCalledOnce();
        const next = await desktop.openApp(installation);
        expect(next.appId).toBe(first.appId);
        expect(next.instanceId).not.toBe(first.instanceId);
        const listener = vi.fn();
        desktop.output.subscribe(listener);
        old.emit({ kind: 'update', reason: 'view_updated', appId: first.appId, instanceId: first.instanceId });
        expect(listener).not.toHaveBeenCalled();
        expect(desktop.getRunningApp(first.appId, first.instanceId)).toMatchObject({ status: 'rejected', issue: { code: 'APP_INSTANCE_MISMATCH' } });
        expect(() => desktop.beginCloseApp(first.appId, first.instanceId)).toThrow(expect.objectContaining({ code: 'APP_INSTANCE_MISMATCH' }));
        expect((await observe(desktop, next)).snapshot.views.map(view => view.id)).toEqual(['file']);
    } finally { await runtime.beginClose().completion; }
});

it.each([false, true])('keeps a dispatched operation and capacity occupied until actual exit (terminal tail %s)', async tail => {
    vi.useFakeTimers();
    const { backend, runs } = controlled({ exitOnTerminate: false });
    const runtime = createRuntime({ executionBackends: { controlled: backend }, worker: { maxWorkers: 1, timeoutMs: 1000 } });
    try {
        const desktop = await runtime.createDesktop();
        const installation = register(desktop);
        const app = await desktop.openApp(installation);
        const { turn, snapshot } = await observe(desktop, app);
        const request: Invocation = { kind: 'tool', appId: app.appId, invocationId: 'edit-once', viewId: 'file',
            toolId: snapshot.tools[0]!.id, args: { value: app.appId + '.file.text' }, refSlots: ['value'] };
        const pending = turn.invoke(request, { timeoutMs: 10 });
        const run = runs[0]!;
        const sent = await run.invoked.promise;
        expect(sent).toEqual({ kind: 'invoke', id: expect.any(String),
            operation: 'tool', tool: 'edit', viewType: 'File', viewInstanceId: 'm:1', viewId: 'file', input: { value: 'original' } });
        expect(await turn.invoke({ ...request, invocationId: 'busy' })).toMatchObject({
            admitted: false, status: 'rejected', issue: { code: 'INVOCATION_BUSY' },
        });
        await vi.advanceTimersByTimeAsync(10);
        expect(await pending).toMatchObject({ admitted: true, status: 'pending', invocationId: request.invocationId });
        expect(run.terminate).not.toHaveBeenCalled();

        if (tail) run.reply(sent, { status: 'tool', terminal: { status: 'completed', result: { success: true, data: { edits: 1 } } } });
        run.emit({ kind: 'channelEnded' });
        await vi.advanceTimersByTimeAsync(0);
        expect(await app.preview()).toMatchObject({ status: 'rejected' });
        expect(run.messages.filter(message => message.kind === 'invoke')).toHaveLength(1);
        const secondInstallation = register(desktop, 'next');
        await expect(desktop.openApp(secondInstallation)).rejects.toMatchObject({ code: 'INSTALL_FAILED',
            cause: { code: 'WORKER_CAPACITY_EXCEEDED' } });
        const handle = app.beginClose();
        expect(handle.inspect().resourcesReleased).toBe(false);
        if (!tail) expect(handle.inspect().unresolvedInvocations).toMatchObject([
            { invocationId: request.invocationId, turnId: turn.id, status: 'unknown' },
        ]);
        expect(desktop.listApps()[0]).toMatchObject({ status: 'closing', instanceId: app.instanceId });
        run.exit();
        const closed = await handle.completion;
        expect(closed.resourcesReleased).toBe(true);
        expect((await desktop.openApp(secondInstallation)).instanceId).not.toBe(app.instanceId);
    } finally {
        for (const run of runs) run.exit();
        await runtime.beginClose().completion;
    }
});

it('requests termination at grace, retains the old failed report, and propagates confirmed late exit to parents', async () => {
    vi.useFakeTimers();
    const { backend, runs } = controlled({ holdClose: true, exitOnTerminate: false });
    const runtime = createRuntime({ executionBackends: { controlled: backend }, worker: { maxWorkers: 1, timeoutMs: 1000 } });
    const desktop = await runtime.createDesktop();
    const app = await desktop.openApp(register(desktop));
    const run = runs[0]!;
    try {
        const closing = runtime.beginClose();
        const perApp = app.beginClose();
        await run.closing.promise;
        const waiting = perApp.wait({ timeoutMs: 2 });
        await vi.advanceTimersByTimeAsync(2);
        expect(await waiting).toMatchObject({ status: 'deadline', report: { state: 'closing', resourcesReleased: false } });
        expect(run.terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(998);
        expect(run.terminate).toHaveBeenCalledOnce();
        const first = await closing.completion;
        expect(first).toMatchObject({ scope: 'runtime', state: 'settled', resourcesReleased: false, ok: false,
            appCleanup: [{ desktopId: desktop.id, appId: app.appId, instanceId: app.instanceId, status: 'pending' }],
            failures: [{ code: 'APP_CLOSE_DEADLINE_EXCEEDED', desktopId: desktop.id, appId: app.appId, instanceId: app.instanceId }] });
        expect(runtime.getDesktop(desktop.id)).toBe(desktop);
        expect(desktop.listApps()[0]).toMatchObject({ status: 'closing' });
        run.emit({ kind: 'channelEnded' });
        expect(runtime.getDesktop(desktop.id)).toBe(desktop);
        run.emit({ kind: 'exited' });
        await vi.advanceTimersByTimeAsync(0);
        expect(() => runtime.getDesktop(desktop.id)).toThrow(expect.objectContaining({ code: 'DESKTOP_NOT_FOUND' }));
        expect(desktop.listApps()).toEqual([]);
        expect(closing.inspect()).toBe(first);
        expect(first.resourcesReleased).toBe(false);
        const retried = runtime.beginClose();
        expect(retried).not.toBe(closing);
        expect(await retried.completion).toMatchObject({ resourcesReleased: true, ok: false, failures: first.failures });
        expect(run.messages.filter(message => message.kind === 'close')).toHaveLength(1);
        expect(run.terminate).toHaveBeenCalledOnce();
    } finally {
        run.exit();
        await runtime.beginClose().completion;
    }
});

it.each(['desktop', 'runtime'] as const)('summarizes exits confirmed while the %s still closes another child', async scope => {
    vi.useFakeTimers();
    const { backend, runs } = controlled({ exitOnTerminate: false, holdClose: true });
    const runtime = createRuntime({ executionBackends: { controlled: backend }, worker: { timeoutMs: 1000 } });
    const firstDesktop = await runtime.createDesktop();
    const secondDesktop = scope === 'desktop' ? firstDesktop : await runtime.createDesktop();
    const first = await firstDesktop.openApp(register(firstDesktop, 'first'));
    await secondDesktop.openApp(register(secondDesktop, 'second'));
    const firstRun = runs[0]!, secondRun = runs[1]!;
    try {
        const firstClose = first.beginClose();
        await firstRun.closing.promise;
        await vi.advanceTimersByTimeAsync(500);
        const parent = (scope === 'desktop' ? firstDesktop : runtime).beginClose();
        const secondCloseRequest = await secondRun.closing.promise;
        await vi.advanceTimersByTimeAsync(500);
        const attempt = await firstClose.completion;
        expect(attempt).toMatchObject({ resourcesReleased: false, appCleanup: [{ status: 'pending' }] });
        firstRun.exit();
        await vi.advanceTimersByTimeAsync(0);
        expect(parent.inspect().state).toBe('closing');
        secondRun.reply(secondCloseRequest, { status: 'done', cleanup: { status: 'completed' } });
        secondRun.exit();
        const report = await parent.completion;
        expect(report).toMatchObject({ resourcesReleased: true, ok: false });
        expect(report.appCleanup).toEqual(expect.arrayContaining([
            expect.objectContaining({ instanceId: first.instanceId, status: 'unknown' }),
            expect.objectContaining({ instanceId: secondRun.launch.instanceId, status: 'completed' }),
        ]));
        expect(firstClose.inspect()).toBe(attempt);
        expect(firstRun.terminate).toHaveBeenCalledOnce();
    } finally {
        firstRun.exit();
        secondRun.exit();
        await runtime.beginClose().completion;
    }
});

it('retries an explicitly failed termination without repeating App cleanup', async () => {
    vi.useFakeTimers();
    const { backend, runs } = controlled({ exitOnTerminate: false });
    const runtime = createRuntime({ executionBackends: { controlled: backend }, worker: { timeoutMs: 1000 } });
    const desktop = await runtime.createDesktop();
    const installationId = register(desktop);
    const app = await desktop.openApp(installationId);
    const run = runs[0]!;
    run.terminate.mockRejectedValueOnce(new Error('Could not terminate now'));
    try {
        const closing = app.beginClose();
        await vi.advanceTimersByTimeAsync(1000);
        const failed = await closing.completion;
        expect(failed).toMatchObject({ resourcesReleased: false, ok: false, appCleanup: [{ status: 'completed' }],
            failures: expect.arrayContaining([expect.objectContaining({ code: 'EXECUTION_TERMINATION_FAILED' })]) });
        expect(desktop.listApps()[0]).toMatchObject({ status: 'closing' });
        const retry = desktop.beginCloseApp(app.appId, app.instanceId);
        expect(retry).not.toBe(closing);
        await vi.advanceTimersByTimeAsync(0);
        expect(run.messages.filter(message => message.kind === 'close')).toHaveLength(1);
        expect(run.terminate).toHaveBeenCalledTimes(2);
        expect(retry.inspect().resourcesReleased).toBe(false);
        expect(() => desktop.unregisterApp(installationId)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_CONFLICT' }));
        run.exit();
        expect(() => desktop.unregisterApp(installationId)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_CONFLICT' }));
        expect(await retry.completion).toMatchObject({ resourcesReleased: true, ok: false, failures: failed.failures });
        expect(closing.inspect()).toBe(failed);
        expect(desktop.listApps()[0]).toMatchObject({ status: 'registered' });
        desktop.unregisterApp(installationId);
    } finally {
        run.exit();
        await runtime.beginClose().completion;
    }
});

it('opens another instance after failed business cleanup when physical resources were released', async () => {
    const { backend, runs } = controlled({ failCleanup: true });
    const runtime = createRuntime({ executionBackends: { controlled: backend }, worker: { maxWorkers: 1, timeoutMs: 1000 } });
    try {
        const desktop = await runtime.createDesktop();
        const key = register(desktop);
        const first = await desktop.openApp(key);
        expect(await first.beginClose().completion).toMatchObject({ scope: 'app', ok: false, resourcesReleased: true,
            appCleanup: [{ status: 'failed', issue: { code: 'APP_CLEANUP_FAILED' } }] });
        const [released] = desktop.listApps();
        expect(released?.status).toBe('registered');
        desktop.unregisterApp(key);
        expect(desktop.listApps()).toEqual([]);
        register(desktop, key);
        expect(desktop.listApps()[0]?.registrationId).not.toBe(released?.registrationId);
        const next = await desktop.openApp(key);
        expect(next.instanceId).not.toBe(first.instanceId);
        expect(runs[0]!.messages.filter(message => message.kind === 'close')).toHaveLength(1);
    } finally { await runtime.beginClose().completion; }
});

it('publishes the actual starting owner before a backend reenters shutdown', async () => {
    let closing: CloseHandle | undefined;
    let runtime: ReturnType<typeof createRuntime>;
    const sent = vi.fn();
    const terminated = vi.fn();
    const backend: AppExecutionBackend = {
        start(_launch, emit) {
            closing = runtime.beginClose();
            return { send: sent, terminate() {
                terminated();
                emit({ kind: 'channelEnded' });
                emit({ kind: 'exited' });
            } };
        },
    };
    runtime = createRuntime({ executionBackends: { controlled: backend }, worker: { maxWorkers: 1, timeoutMs: 1000 } });
    const desktop = await runtime.createDesktop();
    await expect(desktop.openApp(register(desktop))).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
    expect((await closing?.completion)?.resourcesReleased).toBe(true);
    expect(sent).not.toHaveBeenCalled();
    expect(terminated).toHaveBeenCalledOnce();
});

it('recognizes a backend which has already exited before initialize is sent', async () => {
    const sent = vi.fn();
    const terminated = vi.fn();
    const backend: AppExecutionBackend = {
        start(_launch, emit) {
            emit({ kind: 'channelEnded' });
            emit({ kind: 'exited' });
            return { send: sent, terminate: terminated };
        },
    };
    const runtime = createRuntime({ executionBackends: { controlled: backend } });
    try {
        const desktop = await runtime.createDesktop();
        await expect(desktop.openApp(register(desktop))).rejects.toMatchObject({
            code: 'INSTALL_FAILED', closeReport: { resourcesReleased: true },
        });
        expect(desktop.listApps()[0]).toMatchObject({ status: 'registered' });
        expect(sent).not.toHaveBeenCalled();
        expect(terminated).not.toHaveBeenCalled();
    } finally { await runtime.beginClose().completion; }
});

it('rejects a reused execution handle while the original owner still runs', async () => {
    const { backend } = controlled();
    let original: ReturnType<AppExecutionBackend['start']> | undefined;
    const current = { start(launch: AppExecutionLaunch, emit: (event: AppExecutionEvent) => void) {
        return original ??= backend.start(launch, emit);
    } };
    const runtime = createRuntime({ executionBackends: { controlled: current }, worker: { maxWorkers: 2, timeoutMs: 1000 } });
    try {
        const desktop = await runtime.createDesktop();
        const first = await desktop.openApp(register(desktop, 'first'));
        const second = register(desktop, 'second');
        await expect(desktop.openApp(second)).rejects.toMatchObject({
            code: 'INSTALL_FAILED', cause: { code: 'APP_INSTANCE_REUSE_UNSUPPORTED' },
        });
        expect((await first.preview()).status).toBe('previewed');
        expect(desktop.listApps().map(app => app.status)).toEqual(['running', 'registered']);
    } finally { await runtime.beginClose().completion; }
});

it('preserves a late confirmed business result when the grace expires before the channel ends', async () => {
    vi.useFakeTimers();
    const { backend, runs } = controlled({ holdClose: true, exitOnTerminate: false });
    const runtime = createRuntime({ executionBackends: { controlled: backend }, worker: { timeoutMs: 1000 } });
    const desktop = await runtime.createDesktop(), app = await desktop.openApp(register(desktop));
    const run = runs[0]!;
    try {
        const { turn, snapshot } = await observe(desktop, app);
        const request: Invocation = { kind: 'tool', appId: app.appId, invocationId: 'late-result', viewId: 'file',
            toolId: snapshot.tools[0]!.id, args: { value: 'late' } };
        const settled = turn.invoke(request);
        const wire = await run.invoked.promise;
        const attempt = app.beginClose();
        const closing = await run.closing.promise;
        await vi.advanceTimersByTimeAsync(1000);
        const previous = await attempt.completion;
        expect(run.terminate).toHaveBeenCalledOnce();
        expect(previous).toMatchObject({ resourcesReleased: false, unresolvedInvocations: [{
            desktopId: desktop.id, appId: app.appId, instanceId: app.instanceId, turnId: turn.id, invocationId: request.invocationId, status: 'pending',
        }] });

        const result = { success: true, data: { saved: true } } as const;
        run.reply(wire, { status: 'tool', terminal: { status: 'completed', result } });
        expect(await settled).toMatchObject({ status: 'completed', admitted: true, result });
        run.reply(closing, { status: 'done', cleanup: { status: 'completed' } });
        run.exit();
        await vi.advanceTimersByTimeAsync(0);

        expect(attempt.inspect()).toBe(previous);
        expect(await app.beginClose().completion).toMatchObject({ resourcesReleased: true, ok: false, appCleanup: [{ status: 'completed' }],
            unresolvedInvocations: [], failures: previous.failures });
        expect(run.terminate).toHaveBeenCalledOnce();
    } finally {
        run.exit();
        await runtime.beginClose().completion;
    }
});


it('quarantines an uncertified terminate-only backend and resolves the original handle only after real exit', async () => {
    const { backend, runs } = controlled();
    const runtime = createRuntime({ executionBackends: {controlled:backend}, worker: {timeoutMs:1000} });
    const desktop = await runtime.createDesktop();
    const app = await desktop.openApp(register(desktop));
    const run = runs[0]!;
    try {
        const closing = app.beginClose({terminateOnly:true});
        const attempt = await closing.completion;
        expect(attempt).toMatchObject({resourcesReleased:false, failures:[{code:'TERMINATION_UNVERIFIED'}]});
        expect(run.terminate).not.toHaveBeenCalled();
        expect(run.messages.map(message => message.kind)).toEqual(['initialize','open']);
        expect(await closing.waitForResourcesReleased({timeoutMs:0})).toMatchObject({status:'unconfirmed'});
        const physical = closing.waitForResourcesReleased();
        run.exit();
        expect(await physical).toMatchObject({status:'released', report:{resourcesReleased:true, failures:attempt.failures}});
        expect(closing.inspect()).toBe(attempt);
    } finally { run.exit(); await runtime.beginClose().waitForResourcesReleased(); }
});
