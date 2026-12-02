import { MessagePort, workerData } from 'node:worker_threads';
import { checkJsonLimits, isInstanceName, type Issue, type JsonObject } from '@aotui/core';
import { readAppFactory } from '@aotui/core/producer';
import { externalAppProtocol } from '../adapters/external-app-protocol.js';
import { type TransportEvent } from '../adapters/execution-transport.js';
import { WORKER_MESSAGE_LIMITS, invocationObject, text } from '../adapters/worker-message-capture.js';
import { createAppId } from '../spi/core/id-factory.js';
import { captureWorkerRequest, WORKER_PROTOCOL, type MainToWorkerMessage, type WorkerToMainMessage } from '../spi/worker-protocol/index.js';

const boot: unknown = workerData;
if (!boot || typeof boot !== 'object' || !('port' in boot) || !(boot.port instanceof MessagePort) ||
    !('appId' in boot) || !isInstanceName(boot.appId) || !('instanceId' in boot) || !text(boot.instanceId))
    throw new TypeError('The Worker requires a bound App execution port');

const port = boot.port;
const identity = { appId: createAppId(boot.appId), instanceId: boot.instanceId };
const stopped: Issue = { code: 'APP_STOPPED', message: 'The App is stopping' };
let bridge: ReturnType<typeof externalAppProtocol> | undefined;
let loadAttempted = false;
let stopping = false;
let closeId: string | undefined;

function post(message: WorkerToMainMessage) {
    checkJsonLimits(message, WORKER_MESSAGE_LIMITS);
    port.postMessage(message);
}
function fail(id: string, issue: Issue) {
    post({ kind: 'reply', ...identity, id, status: 'failed', issue });
}
function refuse(id: string, issue: Issue) {
    post({ kind: 'reply', ...identity, id, status: 'tool', terminal: { status: 'rejected', issue } });
}
function diagnostic(error: unknown, fallback: Issue): Issue {
    try {
        if (error && typeof error === 'object') {
            const data = (key: string): unknown => Object.getOwnPropertyDescriptor(error, key)?.value;
            const code = data('code'), message = data('message'), path = data('path');
            return { code: text(code) && code.length <= 128 ? code : fallback.code,
                message: text(message) ? message.slice(0, 4096) : fallback.message,
                ...(text(path) && path.length <= 2048 ? { path } : {}) };
        }
    } catch { /* The original failure still needs an issue. */ }
    return fallback;
}

function forward(event: TransportEvent) {
    if (event.kind === 'waitFailed') {
        return fail(event.id, diagnostic('error' in event ? event.error : undefined,
            { code: 'APP_PROTOCOL_INVALID', message: 'The App reply does not match its request.' }));
    }
    if (event.kind !== 'reply' && event.kind !== 'update') return;
    if (event.kind === 'reply' && event.status === 'ready') return post({ ...event, protocol: WORKER_PROTOCOL });
    try { post(event); }
    catch (error) {
        if (event.kind !== 'reply' || event.status !== 'done' || !event.frame) throw error;
        fail(event.id, { code: 'TRANSPORT_MESSAGE_TOO_LARGE', message: 'The Frame exceeds the Worker message budget.' });
        return;
    }
    if (event.kind === 'reply' && event.id === closeId && (event.status === 'failed' ||
        event.status === 'done' && event.cleanup && !event.frame && !event.viewTypes)) queueMicrotask(() => port.close());
}

async function connect(message: Extract<MainToWorkerMessage, { kind: 'initialize' }>) {
    const { id, protocol, modulePath, name, config, desktopId, toolsEnabled } = message;
    if (stopping) return fail(id, stopped);
    if (loadAttempted) return fail(id, { code: 'APP_INSTANCE_REUSE_UNSUPPORTED', message: 'A Worker loads one App instance' });
    loadAttempted = true;
    if (protocol !== WORKER_PROTOCOL)
        return fail(id, { code: 'WORKER_PROTOCOL_UNSUPPORTED', message: 'The Worker requires ' + WORKER_PROTOCOL });
    if (config && Object.hasOwn(config, 'AOTUI_APP_NAME'))
        return fail(id, { code: 'APP_CONFIG_UNSUPPORTED', message: 'Launch configuration cannot override the App name', path: 'config.AOTUI_APP_NAME' });
    try {
        const module = await import(modulePath);
        if (stopping) return fail(id, stopped);
        const factory = readAppFactory(module.default);
        if (typeof factory === 'string')
            return fail(id, { code: 'APP_INVALID_EXPORT', message: 'Export an App with app_name and connect(send).' });
        if (factory.app_name !== name)
            return fail(id, { code: 'APP_IDENTITY_MISMATCH', message: 'The registered name differs from the App name', path: 'factory.app_name' });
        let receiveApp: ((packet: JsonObject) => void) | undefined;
        const connection = externalAppProtocol({ ...identity, desktopId, name, toolsEnabled, ...(config && { config }) },
            packet => receiveApp!(packet), forward);
        receiveApp = factory.connect(connection.receive);
        if (typeof receiveApp !== 'function')
            return fail(id, { code: 'APP_INVALID_EXPORT', message: 'connect(send) must synchronously return a receiving function.' });
        bridge = connection;
        bridge.send({ kind: 'initialize', id });
    } catch (error) {
        fail(id, diagnostic(error, { code: 'E_INIT_FAILED', message: 'The Worker could not load and connect the App' }));
    }
}

async function receive(input: unknown) {
    if (!invocationObject(input) || !text(input.id) || !text(input.kind)) return;
    const { id, kind } = input;
    if (input.appId !== identity.appId || input.instanceId !== identity.instanceId) {
        const issue = { code: 'APP_INSTANCE_MISMATCH', message: 'The request belongs to another App execution' };
        return kind === 'invoke' ? refuse(id, issue) : fail(id, issue);
    }
    const message = captureWorkerRequest(input);
    if (!message) {
        const issue = { code: kind === 'invoke' ? 'E_INVALID_ARGS' : 'WORKER_REQUEST_INVALID', message: 'Expected a bounded Worker request' };
        return kind === 'invoke' ? refuse(id, issue) : fail(id, issue);
    }
    if (message.kind === 'initialize') return connect(message);
    if (message.kind === 'stop' || message.kind === 'close') {
        stopping = true;
        if (message.kind === 'close') closeId = id;
        if (!bridge || bridge.sealStartup() === 'not-dispatched') {
            if (message.kind === 'stop') return post({ kind: 'reply', ...identity, id, status: 'done' });
            post({ kind: 'reply', ...identity, id, status: 'done', cleanup: { status: 'not-required' } });
            queueMicrotask(() => port.close());
            return;
        }
    }
    if (!bridge?.cleanupRequired) {
        return message.kind === 'invoke'
            ? refuse(id, { code: 'TOOL_EXECUTION_UNAVAILABLE', message: 'The App has not initialized' })
            : fail(id, stopping ? stopped : { code: 'SNAPSHOT_UNAVAILABLE', message: 'The App has not initialized' });
    }
    // Private IPC includes routing identities. Only invoke carries them on the App protocol.
    const { appId: _app, instanceId: _instance, ...request } = message;
    bridge.send(request);
}

port.on('message', (packet: unknown) => {
    void receive(packet).catch(() => port.close());
});
