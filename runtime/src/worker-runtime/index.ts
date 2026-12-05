import { MessagePort, parentPort, workerData } from 'node:worker_threads';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkJsonLimits, isInstanceName, readAppFactory, sanitizeDiagnosticText, type Issue, type JsonObject } from '@aotui/core';
import type { WorkerReport } from '../spi/worker-protocol/messages.js';
import { failedExecutionReply, invocationObject, text, WORKER_MESSAGE_LIMITS } from '../transport/worker-message-capture.js';

const boot: unknown = workerData;
if (!parentPort || !boot || typeof boot !== 'object' || !('port' in boot) || !(boot.port instanceof MessagePort) ||
    !('modulePath' in boot) || !text(boot.modulePath) || !('name' in boot) || !text(boot.name) ||
    !('appId' in boot) || !isInstanceName(boot.appId) || !('instanceId' in boot) || !text(boot.instanceId) ||
    Object.keys(boot).length !== 5)
    throw new TypeError('The Worker requires a bound App execution port and factory.');

const { port, modulePath, name, appId, instanceId } = boot;
const control = parentPort;
const deliveryIssue = { code: 'TRANSPORT_MESSAGE_TOO_LARGE', message: 'The reply could not be delivered on the bounded Worker channel.' };
function report(value: WorkerReport) { control.postMessage(value); }

function diagnostic(error: unknown): Issue {
    const fallback = { code: 'E_INIT_FAILED', message: 'The Worker could not load and connect the App' };
    try {
        if (error && typeof error === 'object') {
            const own = (key: string): unknown => Object.getOwnPropertyDescriptor(error, key)?.value;
            const code = own('code'), message = own('message'), path = own('path');
            return { code: text(code) && code.length <= 128 ? sanitizeDiagnosticText(code) : fallback.code,
                message: text(message) ? sanitizeDiagnosticText(message, 4096) : fallback.message,
                ...(text(path) && path.length <= 2048 ? { path: sanitizeDiagnosticText(path) } : {}) };
        }
    } catch { /* A diagnostic must not prevent reporting the startup fault. */ }
    return fallback;
}

function send(packet: JsonObject) {
    try {
        checkJsonLimits(packet, WORKER_MESSAGE_LIMITS);
        port.postMessage(packet);
    } catch {
        const failed = failedExecutionReply(packet, 'type');
        if (failed?.appId === appId && failed.instanceId === instanceId)
            report({ kind: 'replyDeliveryFailed', id: failed.id, issue: deliveryIssue });
        else if (invocationObject(packet) && Object.getOwnPropertyDescriptor(packet, 'type')?.value === 'hello')
            report({ kind: 'startupFailed', issue: deliveryIssue });
    }
}

async function load() {
    let receive: (packet: JsonObject) => void;
    try {
        const module = await import(isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath);
        const factory = readAppFactory(module.default);
        if (typeof factory === 'string')
            throw { code: 'APP_INVALID_EXPORT', message: 'Export an App with app_name and connect(send).' };
        if (factory.app_name !== name)
            throw { code: 'APP_IDENTITY_MISMATCH', message: 'The registered name differs from the App name', path: 'factory.app_name' };
        receive = factory.connect(send);
        if (typeof receive !== 'function')
            throw { code: 'APP_INVALID_EXPORT', message: 'connect(send) must synchronously return a receiving function.' };
    } catch (error) {
        report({ kind: 'startupFailed', issue: diagnostic(error) });
        // The parent receives the startup fact before it closes the App channel.
        port.on('message', () => undefined);
        return;
    }
    port.on('message', (packet: unknown) => {
        if (!invocationObject(packet)) return;
        try { receive(packet); }
        catch {
            const issue = { code: 'APP_REQUEST_DELIVERY_FAILED', message: 'The App receiving function failed.' };
            if (text(packet.id) && packet.id.length <= 256)
                report({ kind: 'requestDeliveryFailed', id: packet.id, issue });
            else if (packet.type === 'hello') report({ kind: 'startupFailed', issue });
        }
    });
}
void load();
