import type { MessagePort } from 'node:worker_threads';
import { checkWireJson, isInstanceName } from '@aotui/core';
import { TOOL_REQUEST_LIMITS } from '@aotui/core/producer';
import { exact, EXECUTION_MESSAGE_LIMITS, invocationObject, text } from '../../adapters/worker-message-capture.js';
import type { AppExecutionLaunch, AppExecutionRequest, ExecutionReply, ExecutionUpdate } from '../runtime/execution-backend.js';
import { WORKER_PROTOCOL } from './types.js';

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
        const kind = Object.getOwnPropertyDescriptor(input, 'kind')?.value;
        // The MessagePort already detached the received data from its sender.
        checkWireJson(input, kind === 'invoke' ? TOOL_REQUEST_LIMITS : EXECUTION_MESSAGE_LIMITS, true);
        const message = input;
        if (!text(message.id) || !isInstanceName(message.appId) || !text(message.instanceId)) return;
        switch (message.kind) {
            case 'initialize':
                if (!exact(message, [...header, 'protocol', 'desktopId', 'modulePath', 'name', 'toolsEnabled'], ['config']) ||
                    !text(message.protocol) || !text(message.desktopId) || !text(message.modulePath) || !text(message.name) ||
                    typeof message.toolsEnabled !== 'boolean' ||
                    (Object.hasOwn(message, 'config') && !invocationObject(message.config))) return;
                break;
            case 'open':
            case 'stop':
            case 'close':
            case 'releaseSample':
                if (!exact(message, header)) return;
                break;
            case 'observe':
                if (!exact(message, [...header, 'retain']) || typeof message.retain !== 'boolean') return;
                break;
            case 'invoke': {
                if (!text(message.sampleId) || !isInstanceName(message.viewId)) return;
                const invocation = [...header, 'sampleId', 'viewId', 'operation'];
                if (message.operation === 'tool') {
                    if (!exact(message, [...invocation, 'tool', 'input']) || !invocationObject(message.input) ||
                        !invocationObject(message.tool) || !exact(message.tool, ['viewType', 'name']) ||
                        !text(message.tool.viewType) || !text(message.tool.name)) return;
                } else if (message.operation !== 'closeView' || !exact(message, invocation)) return;
                break;
            }
            default: return;
        }
        return message as unknown as MainToWorkerMessage;
    } catch { /* The IPC decoder rejects malformed or oversized JSON. */ }
}
