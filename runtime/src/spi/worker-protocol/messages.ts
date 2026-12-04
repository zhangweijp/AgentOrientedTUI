import type { MessagePort } from 'node:worker_threads';
import type { AppExecutionIssue } from '../runtime/execution-backend.js';

export interface WorkerBoot {
    readonly port: MessagePort;
    readonly modulePath: string;
    readonly name: string;
    readonly appId: string;
    readonly instanceId: string;
}

/** Worker control travels on parentPort. The transferred App port carries only App wire data. */
export type WorkerReport =
    | Readonly<{ kind: 'startupFailed'; issue: AppExecutionIssue }>
    | Readonly<{ kind: 'deliveryFailed'; id: string; issue: AppExecutionIssue }>;
