import { MessagePort, workerData } from 'node:worker_threads';
import { captureAppMetadata, checkWireJson, isInstanceName, SnapshotDataError, type Issue } from '@aotui/core';
import {
    APP_LIFECYCLE_PROTOCOL, VIEW_TYPE_TOOL_PROTOCOL, captureSnapshotPrepareIssue, readAppFactory,
    ViewToolContractError, type PreparedAppSnapshotDraft, type ViewToolInvocationTerminal,
} from '@aotui/core/producer';
import { EXECUTION_MESSAGE_LIMITS, invocationObject, text } from '../adapters/worker-message-capture.js';
import { createAppId } from '../spi/core/id-factory.js';
import { captureWorkerRequest, WORKER_PROTOCOL, type MainToWorkerMessage, type WorkerToMainMessage } from '../spi/worker-protocol/index.js';
import type { AppExecutionCleanup, AppExecutionProjection, ExecutionUpdate } from '../spi/runtime/execution-backend.js';
import { AppKernel } from './app-kernel/AppKernel.js';

const boot: unknown = workerData;
if (!boot || typeof boot !== 'object' || !('port' in boot) || !(boot.port instanceof MessagePort) ||
    !('appId' in boot) || !isInstanceName(boot.appId) || !('instanceId' in boot) || !text(boot.instanceId))
    throw new TypeError('The Worker requires a bound App execution port');

const port = boot.port;
const identity = { appId: createAppId(boot.appId), instanceId: boot.instanceId };
let state: 'boot' | 'initializing' | 'ready' | 'opening' | 'running' | 'stopping' = 'boot';
let initializing: Promise<void> | undefined;
let app: AppKernel | undefined;
let projectionUnsubscribe: (() => void) | undefined;
let updateTimer: ReturnType<typeof setTimeout> | undefined;
const retainedSamples = new Map<string, ReturnType<AppKernel['retainExecution']>>();

type ReplyFields<Message = WorkerToMainMessage> = Message extends { kind: 'reply' }
    ? Omit<Message, 'kind' | 'id' | 'appId' | 'instanceId'> : never;

const stopped = { code: 'APP_STOPPED', message: 'The App is stopping' };
const unavailable = { code: 'SNAPSHOT_UNAVAILABLE', message: 'The sampled projection is unavailable' };
const toolsUnavailable = { code: 'TOOL_EXECUTION_UNAVAILABLE', message: 'Tool execution is unavailable for this App' };
const mismatch = { code: 'APP_INSTANCE_MISMATCH', message: 'The request belongs to another App execution' };
const unknownOutcome = { status: 'unknown', issue: {
    code: 'ACTION_OUTCOME_UNKNOWN', message: 'The final business outcome could not be established',
} } as const;

function post(message: WorkerToMainMessage) {
    checkWireJson(message, EXECUTION_MESSAGE_LIMITS);
    port.postMessage(message);
}

function reply(id: string, fields: ReplyFields) {
    post({ kind: 'reply', id, ...identity, ...fields });
}

function fail(id: string, issue: Issue) { reply(id, { status: 'failed', issue }); }
function refuse(id: string, issue: Issue) { terminal(id, { status: 'rejected', issue }); }
function terminal(id: string, result: ViewToolInvocationTerminal) {
    reply(id, { status: 'tool', terminal: result });
}

function startupIssue(code: 'E_INIT_FAILED' | 'E_OPEN_FAILED', fallback: string, error: unknown): Issue {
    if (text(error)) return { code, message: error.slice(0, 2048) };
    if (error && typeof error === 'object') {
        try {
            const message: unknown = Object.getOwnPropertyDescriptor(error, 'message')?.value;
            const path: unknown = Object.getOwnPropertyDescriptor(error, 'path')?.value;
            return { code, message: text(message) ? message.slice(0, 2048) : fallback,
                ...(text(path) && path.length <= 512 ? { path } : {}) };
        } catch { /* An unrecoverable diagnostic cannot replace the startup failure. */ }
    }
    return { code, message: fallback };
}

function notify(reason: ExecutionUpdate['reason'], issue?: Issue) {
    if (state === 'running') post({ kind: 'update', ...identity, reason, ...(issue ? { issue } : {}) });
}

function releaseSample(id: string): void {
    const sample = retainedSamples.get(id);
    if (!sample) return;
    retainedSamples.delete(id);
    sample.release();
}

function stopApplication() {
    state = 'stopping';
    projectionUnsubscribe?.();
    projectionUnsubscribe = undefined;
    clearTimeout(updateTimer);
    updateTimer = undefined;
    app?.stopApplication();
}

function monitorProjection(kernel: AppKernel) {
    const { projection } = kernel;
    let issue = projection.failure;
    let epoch = projection.token().epoch;
    projectionUnsubscribe = projection.subscribe(sample => {
        const nextIssue = projection.failure;
        if (nextIssue !== issue) {
            clearTimeout(updateTimer);
            updateTimer = undefined;
            if (nextIssue) notify('projection_failed', captureSnapshotPrepareIssue(nextIssue));
            else notify('projection_recovered');
        } else if (!nextIssue && sample.epoch !== epoch && !updateTimer) {
            updateTimer = setTimeout(() => {
                updateTimer = undefined;
                notify('view_updated');
            }, 16);
        }
        issue = nextIssue;
        epoch = sample.epoch;
    });
}

function frameOf(draft: PreparedAppSnapshotDraft): AppExecutionProjection {
    return {
        sourceEpoch: draft.sourceEpoch,
        views: draft.views.map(view => {
            const { id, type, viewInstanceId, name, body, toolIds, canClose } = view;
            const opening = { id, type, viewInstanceId };
            return view.static ? opening : { ...opening, name, body, tools: toolIds.map(key => draft.tools[key].name), canClose };
        }),
        refs: Object.values(draft.refs).map(({ ownerViewId, id, scope, refType, itemType, valueSchema, target }) => ({
            viewId: ownerViewId, id, scope, ...(refType === undefined ? {} : { refType }),
            ...(itemType === undefined ? {} : { itemType }), valueSchema, value: target.payload,
        })),
    };
}

async function initialize(message: Extract<MainToWorkerMessage, { kind: 'initialize' }>) {
    const { id, protocol, modulePath, name, config, desktopId, toolsEnabled } = message;
    if (protocol !== WORKER_PROTOCOL) {
        return fail(id, { code: 'WORKER_PROTOCOL_UNSUPPORTED', message: 'The Worker requires ' + WORKER_PROTOCOL });
    }
    if (config && Object.hasOwn(config, 'AOTUI_APP_NAME')) {
        return fail(id, { code: 'APP_CONFIG_UNSUPPORTED', message: 'Launch configuration cannot override the App name',
            path: 'config.AOTUI_APP_NAME' });
    }
    try {
        const module = await import(modulePath);
        if (state !== 'initializing') return fail(id, stopped);
        const factory = readAppFactory(module.default);
        if (factory === 'APP_AUTHORING_PROTOCOL_UNSUPPORTED') {
            return fail(id, { code: factory, message: 'The App must use ' + VIEW_TYPE_TOOL_PROTOCOL, path: 'factory.toolAuthoringProtocol' });
        }
        if (factory === 'APP_LIFECYCLE_UNSUPPORTED') {
            return fail(id, { code: factory, message: 'The App must use ' + APP_LIFECYCLE_PROTOCOL, path: 'factory.appLifecycleSupport' });
        }
        if (factory === 'APP_INVALID_EXPORT') {
            return fail(id, { code: factory, message: 'The App module must export a valid default App factory' });
        }
        const { app_name } = captureAppMetadata({ app_name: factory.app_name });
        if (name !== app_name) {
            return fail(id, { code: 'APP_IDENTITY_MISMATCH', message: 'The registered name differs from the App factory name',
                path: 'factory.app_name' });
        }
        app = new AppKernel({ ...identity, desktopId, launchConfig: config, factory, toolsEnabled,
            requestAttention: () => notify('attention_requested') });
        state = 'ready';
        reply(id, { status: 'ready', protocol: WORKER_PROTOCOL });
    } catch (error) {
        fail(id, startupIssue('E_INIT_FAILED', 'The Worker could not load the App module or validate its factory', error));
    }
}

/** Return one complete local commit, acquiring any execution hold before crossing IPC. */
function sample(id: string, kernel: AppKernel, mode: 'open' | 'preview' | 'retain'): boolean {
    if (retainedSamples.has(id)) {
        fail(id, { code: 'SNAPSHOT_INVALID', message: 'The sample request is already retained' });
        return false;
    }
    const publication = kernel.projection.nextPublication();
    if ('failure' in publication) {
        fail(id, captureSnapshotPrepareIssue(publication.failure.issue));
        return false;
    }
    try {
        const frame = frameOf(publication.draft);
        const fields = mode === 'open' ? { frame, viewTypes: kernel.getViewTypes() } : { frame };
        if (mode === 'retain') retainedSamples.set(id, kernel.retainExecution());
        reply(id, { status: 'done', ...fields });
        return true;
    } catch (error) {
        releaseSample(id);
        if (!(error instanceof ViewToolContractError) && !(error instanceof SnapshotDataError)) throw error;
        fail(id, captureSnapshotPrepareIssue({
            code: 'SNAPSHOT_CAPACITY', message: error.message, path: error.path,
        }));
        return false;
    }
}

async function open(id: string, kernel: AppKernel) {
    try { await kernel.onOpen(); }
    catch (error) {
        fail(id, state === 'stopping' ? stopped : kernel.projection.failure
            ? captureSnapshotPrepareIssue(kernel.projection.failure)
            : startupIssue('E_OPEN_FAILED', 'App initialization did not complete with a healthy first Frame', error));
        return;
    }
    if (state === 'stopping') return fail(id, stopped);
    if (sample(id, kernel, 'open')) {
        state = 'running';
        monitorProjection(kernel);
    }
}

async function close(id: string) {
    stopApplication();
    await initializing?.catch(() => {});
    let cleanup: AppExecutionCleanup;
    try { cleanup = await app?.onClose() ?? { status: 'not-required' }; }
    catch { cleanup = { status: 'unknown', issue: { code: 'APP_CLEANUP_UNKNOWN', message: 'The App cleanup outcome is unknown' } }; }
    for (const sampleId of retainedSamples.keys()) releaseSample(sampleId);
    try {
        if ('issue' in cleanup) reply(id, { status: 'failed', issue: cleanup.issue, cleanup });
        else reply(id, { status: 'done', cleanup });
    } finally {
        // Already waiting close requests can report the same cleanup before draining the port.
        queueMicrotask(() => port.close());
    }
}

async function receive(input: unknown) {
    if (!invocationObject(input) || !text(input.id) || !text(input.kind)) return;
    const { id, kind } = input;
    const message = captureWorkerRequest(input);
    if (input.appId !== identity.appId || input.instanceId !== identity.instanceId) {
        if (kind === 'invoke') refuse(id, mismatch);
        else if (kind !== 'releaseSample') fail(id, mismatch);
        return;
    }
    if (!message) {
        const issue = { code: kind === 'invoke' ? 'E_INVALID_ARGS' : 'WORKER_REQUEST_INVALID',
            message: 'The Worker requires a complete bounded request' };
        if (kind === 'invoke') refuse(id, issue);
        else if (kind !== 'releaseSample') fail(id, issue);
        return;
    }
    switch (message.kind) {
        case 'initialize':
            if (state !== 'boot') return fail(id, state === 'stopping' ? stopped : {
                code: 'APP_INSTANCE_REUSE_UNSUPPORTED', message: 'A Worker initializes one App instance',
            });
            state = 'initializing';
            initializing = initialize(message);
            await initializing;
            return;
        case 'open':
            if (!app || state !== 'ready') return fail(id, state === 'stopping' ? stopped : unavailable);
            state = 'opening';
            await open(id, app);
            return;
        case 'observe':
            if (!app || state !== 'running') return fail(id, state === 'stopping' ? stopped : unavailable);
            sample(id, app, message.retain ? 'retain' : 'preview');
            return;
        case 'releaseSample':
            releaseSample(id);
            return;
        case 'invoke':
            if (!app || state !== 'running') return refuse(id, toolsUnavailable);
            try { await app.invoke(message, retainedSamples.get(message.sampleId), fact => terminal(id, fact)); }
            catch { terminal(id, unknownOutcome); }
            return;
        case 'stop':
            stopApplication();
            reply(id, { status: 'done' });
            return;
        case 'close':
            await close(id);
    }
}

port.on('message', (input: unknown) => {
    void receive(input).catch(() => port.close());
});
