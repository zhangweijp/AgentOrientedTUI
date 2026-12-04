import type { MessagePort } from 'node:worker_threads';
import { copyJson, isInstanceName, isViewTypeName } from '@aotui/core';
import { exact, WORKER_MESSAGE_LIMITS, invocationObject, text } from '../../transport/worker-message-capture.js';
import type { AppExecutionLaunch, AppExecutionRequest, ExecutionReply, ExecutionUpdate } from '../runtime/execution-backend.js';

type WorkerIdentity = Pick<AppExecutionLaunch, 'appId' | 'instanceId'>;

export type WorkerBoot = WorkerIdentity & { readonly port: MessagePort };
export type MainToWorkerMessage = (AppExecutionRequest & WorkerIdentity) & (
    | Readonly<{ kind: 'initialize'; modulePath: string }> &
        Pick<AppExecutionLaunch, 'desktopId' | 'name' | 'config' | 'toolsEnabled'>
    | Readonly<{ kind: Exclude<AppExecutionRequest['kind'], 'initialize'> }>
);
export type WorkerToMainMessage = ExecutionReply | ExecutionUpdate |
    Readonly<{ kind: 'waitFailed'; id: string; appId: string; instanceId: string }>;

const header = ['kind', 'id', 'appId', 'instanceId'];

/** Validate the private envelope before interpreting input or initializing App code. */
export function captureWorkerRequest(input: unknown): MainToWorkerMessage | undefined {
    try {
        if (!invocationObject(input)) return;
        const message = copyJson(input, WORKER_MESSAGE_LIMITS);
        if (!invocationObject(message)) return;
        if (!text(message.id) || !isInstanceName(message.appId) || !text(message.instanceId)) return;
        switch (message.kind) {
            case 'initialize':
                if (!exact(message, [...header, 'desktopId', 'modulePath', 'name', 'toolsEnabled'], ['config']) ||
                    !text(message.desktopId) || !text(message.modulePath) || !text(message.name) ||
                    typeof message.toolsEnabled !== 'boolean' ||
                    (Object.hasOwn(message, 'config') && !invocationObject(message.config))) return;
                break;
            case 'open':
            case 'observe':
            case 'stop':
            case 'close':
                if (!exact(message, header)) return;
                break;
            case 'invoke': {
                if (!isInstanceName(message.viewId) || !text(message.viewInstanceId) || !isViewTypeName(message.viewType)) return;
                const invocation = [...header, 'viewId', 'viewInstanceId', 'viewType', 'operation'];
                const optional = ['context'];
                if (Object.hasOwn(message, 'context') && !invocationObject(message.context)) return;
                if (message.operation === 'tool') {
                    if (!exact(message, [...invocation, 'tool', 'input'], optional) ||
                        !text(message.tool) || !invocationObject(message.input)) return;
                } else if (message.operation !== 'closeView' || !exact(message, invocation, optional)) return;
                break;
            }
            default: return;
        }
        return message as unknown as MainToWorkerMessage;
    } catch { /* The IPC decoder rejects malformed or oversized JSON. */ }
}
