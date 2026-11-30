import { MessageChannel, Worker } from 'node:worker_threads';
import { checkWireJson } from '@aotui/core';
import { TOOL_REQUEST_LIMITS } from '@aotui/core/producer';
import {
    captureExecutionReply, captureExecutionUpdate, EXECUTION_MESSAGE_LIMITS, invocationObject, readExecutionReply,
} from './worker-message-capture.js';
import { WORKER_PROTOCOL, type MainToWorkerMessage, type WorkerBoot } from '../spi/worker-protocol/index.js';
import type { AppExecutionBackend, AppExecutionIssue } from '../spi/runtime/execution-backend.js';
import type { TransportEvents } from './execution-transport.js';

export const nodeWorkerBackend: AppExecutionBackend = {
    start(launch, emit) {
        const { appId, instanceId, modulePath, desktopId, toolsEnabled, name, config } = launch;
        if (!modulePath) throw new TypeError('A Worker App requires its module path');
        const identity = { appId, instanceId };
        const { port1, port2 } = new MessageChannel();
        let worker: Worker;
        try {
            worker = new Worker(new URL('../worker-runtime/index.js', import.meta.url), {
                workerData: { ...identity, port: port2 } satisfies WorkerBoot,
                transferList: [port2],
            });
        } catch (error) {
            port1.close();
            port2.close();
            throw error;
        }

        let channelEnded = false;
        let exitCode: number | undefined;
        let terminationRequested = false;
        let failure: AppExecutionIssue | undefined;

        function emitExit() {
            if (exitCode === undefined || !channelEnded) return;
            const issue = failure ?? (exitCode !== 0 && !terminationRequested ? {
                code: 'WORKER_EXITED_UNEXPECTEDLY', message: 'The Worker exited with code ' + exitCode,
            } : undefined);
            emit({ kind: 'exited', ...(issue ? { issue } : {}) });
        }
        port1.on('message', (input: unknown) => {
            if (!invocationObject(input) || input.appId !== appId || input.instanceId !== instanceId) return;
            if (input.kind === 'update') {
                const update = captureExecutionUpdate(input);
                if (update) emit(update);
                return;
            }
            if (input.kind !== 'reply') return;
            if (input.status === 'ready') {
                const { protocol, ...details } = input;
                const ready = captureExecutionReply(details);
                if (ready?.status !== 'ready') return;
                emit(protocol === WORKER_PROTOCOL ? ready : {
                    ...ready, status: 'failed', issue: {
                        code: 'WORKER_PROTOCOL_UNSUPPORTED', message: 'The Worker must use ' + WORKER_PROTOCOL,
                    },
                });
                return;
            }
            const reply = readExecutionReply(input);
            if (reply) (emit as TransportEvents)(reply);
        });
        port1.on('messageerror', () => {
            failure ??= { code: 'WORKER_MESSAGE_INVALID', message: 'A Worker message could not be received' };
        });
        port1.once('close', () => {
            channelEnded = true;
            emit({ kind: 'channelEnded', ...(failure ? { issue: failure } : {}) });
            emitExit();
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
                const message: MainToWorkerMessage = request.kind === 'initialize'
                    ? { ...request, kind: 'initialize', ...identity, desktopId, modulePath, name, toolsEnabled,
                        protocol: WORKER_PROTOCOL, ...(config === undefined ? {} : { config }) }
                    : { ...request, ...identity } as MainToWorkerMessage;
                try {
                    checkWireJson(message, message.kind === 'invoke' ? TOOL_REQUEST_LIMITS : EXECUTION_MESSAGE_LIMITS);
                } catch (error) {
                    if (message.kind !== 'invoke') throw error;
                    emit({ kind: 'reply', id: request.id, ...identity, status: 'tool', terminal: {
                        status: 'rejected', issue: {
                            code: 'REF_ARGUMENT_BUDGET_EXCEEDED', message: 'The complete operation exceeds the Worker message budget',
                        },
                    } });
                    return;
                }
                port1.postMessage(message);
            },
            async terminate() {
                terminationRequested = true;
                await worker.terminate();
            },
        };
    },
};
