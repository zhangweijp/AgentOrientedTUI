import type { MessagePort } from 'node:worker_threads';
import { copyJson, isInstanceName, isViewTypeName } from '@aotui/core';
import { exact, WORKER_MESSAGE_LIMITS, invocationObject, text } from '../../adapters/worker-message-capture.js';
import type { AppExecutionLaunch, AppExecutionRequest, ExecutionReply, ExecutionUpdate } from '../runtime/execution-backend.js';
export const WORKER_PROTOCOL = 'app-worker/v15' as const;

type WorkerIdentity = Pick<AppExecutionLaunch, 'appId' | 'instanceId'>;

export type WorkerBoot = WorkerIdentity & { readonly port: MessagePort };
export type MainToWorkerMessage = (AppExecutionRequest & WorkerIdentity) & (
    | Readonly<{ kind: 'initialize'; protocol: string; modulePath: string }> &
        Pick<AppExecutionLaunch, 'desktopId' | 'name' | 'config' | 'toolsEnabled'>
    | Readonly<{ kind: Exclude<AppExecutionRequest['kind'], 'initialize'> }>
);
export type WorkerToMainMessage = Exclude<ExecutionReply, { status: 'ready' }> | ExecutionUpdate |
    (Extract<ExecutionReply, { status: 'ready' }> & Readonly<{ protocol: typeof WORKER_PROTOCOL }>);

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
                if (!exact(message, [...header, 'protocol', 'desktopId', 'modulePath', 'name', 'toolsEnabled'], ['config']) ||
                    !text(message.protocol) || !text(message.desktopId) || !text(message.modulePath) || !text(message.name) ||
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
