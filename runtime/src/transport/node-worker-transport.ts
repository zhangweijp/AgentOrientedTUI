import { MessageChannel, Worker } from 'node:worker_threads';
import { captureExecutionIssue, exact, invocationObject, text } from './worker-message-capture.js';
import { externalAppProtocol } from './external-app-protocol.js';
import { startupControl, type TransportEvents } from './execution-transport.js';
import type { WorkerBoot } from '../spi/worker-protocol/messages.js';
import type { AppExecutionBackend, AppExecutionIssue } from '../spi/runtime/execution-backend.js';

export const nodeWorkerBackend: AppExecutionBackend = {
    start(launch, emit) {
        const { modulePath, name, appId, instanceId } = launch;
        if (!modulePath) throw new TypeError('A Worker App requires its module path');
        const { port1, port2 } = new MessageChannel();
        let worker: Worker;
        try {
            worker = new Worker(new URL('../worker-runtime/index.js', import.meta.url), {
                workerData: { port: port2, modulePath, name, appId, instanceId } satisfies WorkerBoot,
                transferList: [port2],
            });
        } catch (error) {
            port1.close();
            port2.close();
            throw error;
        }

        let channelEnded = false;
        let exitCode: number | undefined;
        let exitReported = false;
        let terminationRequested = false;
        let failure: AppExecutionIssue | undefined;
        let closeId: string | undefined;
        const protocol = externalAppProtocol(launch, packet => {
            if (channelEnded) throw new Error('The Worker response channel is closed');
            if (packet.type === 'close' && text(packet.id)) closeId = packet.id;
            port1.postMessage(packet);
        }, event => {
            (emit as TransportEvents)(event);
            if (event.kind === 'reply' && event.id === closeId && (event.status === 'failed' ||
                event.status === 'done' && event.cleanup && !event.frame && !event.viewTypes)) port1.close();
        });

        function emitExit() {
            if (exitReported || exitCode === undefined || !channelEnded) return;
            exitReported = true;
            const issue = failure ?? (exitCode !== 0 && !terminationRequested ? {
                code: 'WORKER_EXITED_UNEXPECTEDLY', message: 'The Worker exited with code ' + exitCode,
            } : undefined);
            emit({ kind: 'exited', ...(issue ? { issue } : {}) });
        }
        port1.on('message', (packet: unknown) => {
            try { protocol.receive(packet); }
            catch {
                failure ??= { code: 'APP_PROTOCOL_INVALID', message: 'Invalid App packet on the Worker channel.' };
                port1.close();
            }
        });
        port1.on('messageerror', () => {
            failure ??= { code: 'WORKER_MESSAGE_INVALID', message: 'A Worker message could not be received' };
            port1.close();
        });
        port1.once('close', () => {
            channelEnded = true;
            emit({ kind: 'channelEnded', ...(failure ? { issue: failure } : {}) });
            emitExit();
        });
        worker.on('message', (message: unknown) => {
            if (!invocationObject(message)) return;
            const issue = captureExecutionIssue(message.issue);
            if (!issue) return;
            if (message.kind === 'startupFailed' && exact(message, ['kind', 'issue'])) protocol.startupFailed(issue);
            if (message.kind === 'requestDeliveryFailed' && exact(message, ['kind', 'id', 'issue']) && text(message.id) && message.id.length <= 256)
                protocol.requestDeliveryFailed(message.id, issue);
            if (message.kind === 'replyDeliveryFailed' && exact(message, ['kind', 'id', 'issue']) && text(message.id) && message.id.length <= 256)
                protocol.replyDeliveryFailed(message.id, issue);
        });
        worker.on('error', () => {
            failure ??= { code: 'WORKER_ERROR', message: 'The Worker failed unexpectedly' };
        });
        worker.once('exit', code => {
            exitCode = code;
            emitExit();
        });

        return {
            send(request) {
                if (channelEnded) throw new Error('The Worker response channel is closed');
                if (request.kind === 'close' && !protocol.cleanupRequired && text(request.id) &&
                    request.id.length <= 256 && Object.keys(request).length === 2) closeId = request.id;
                protocol.send(request);
            },
            [startupControl]: protocol,
            async terminate() {
                terminationRequested = true;
                await worker.terminate();
            },
        };
    },
};
