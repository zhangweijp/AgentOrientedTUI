import { createRuntime, type AppExecutionBackend, type IDesktop, type Invocation, type RunningApp,
    type RuntimeConfigInput, type Turn } from '@aotui/runtime';
import type { Receipt, ReceiptAccess } from '@aotui/core';
import { adoptPresentation, projectDesktop, runStandardStdio, type BoundPresentation, type StandardInvocationResult } from '@aotui/runtime/adapters';
import { runStdio, type StdioOptions } from '@aotui/runtime/stdio';

export const supportedConfig: RuntimeConfigInput = { worker: { timeoutMs: 60_000, maxWorkers: 12 } };
// @ts-expect-error Runtime accepts only its declared configuration domains.
export const unknownConfig: RuntimeConfigInput = { unexpected: {} };

export function register(desktop: IDesktop, modulePath: string): void {
    desktop.registerApp({ installationId: 'files', name: 'files', modulePath, config: { folder: 'example' } });
    desktop.registerApp({ installationId: 'command', name: 'command', command: ['python3', '/example/app.py'] });
    // @ts-expect-error The command and the module are distinct execution sources.
    desktop.registerApp({ installationId: 'ambiguous', name: 'ambiguous', modulePath, command: ['python3'] });
    // @ts-expect-error Registration does not start an App or prepare a CandidateScope.
    desktop.createCandidateScope();
}

export async function invoke(app: RunningApp, turn: Turn, toolId: string, viewId: string): Promise<ReceiptAccess> {
    const request: Invocation = { kind: 'tool', appId: app.appId, invocationId: 'edit-1', toolId, viewId, args: {} };
    const outcome = await turn.invoke(request, { timeoutMs: 100 });
    if (outcome.status === 'completed') {
        const receipt: Receipt = outcome;
        return receipt;
    }
    if (outcome.status === 'unavailable' && outcome.admitted === true) return app.readReceipt({ turnId: outcome.turnId, invocationId: outcome.invocationId });
    if (outcome.status === 'pending') {
        // @ts-expect-error Waiting ended without receiving a terminal Receipt.
        const terminal: Receipt = outcome;
        void terminal;
    }
    return app.readReceipt({ turnId: turn.id, invocationId: request.invocationId });
}

export function configured(backend: AppExecutionBackend) {
    return createRuntime({ executionBackends: { sample: backend } });
}

export function standard(desktop: IDesktop, turn: Turn<RunningApp>, app: RunningApp): BoundPresentation {
    const candidate = projectDesktop({ turn, entrances: ['native', 'ptc'], apps: [{ appId: app.appId, instanceId: app.instanceId, viewGrants: [] }], capabilities: ['open', 'close'],
        catalog: desktop.listApps().map(entry => ({ app: entry })), excludedTools: [] });
    const result = adoptPresentation(desktop, turn, candidate, { allowApp: entry => entry.status === 'running' });
    if (result.status === 'rejected') throw Error(result.issue.message);
    return result;
}

export function native(bound: BoundPresentation): Promise<StandardInvocationResult> {
    return bound.invokeNative('system-close_app', { app_id: 'files' }, 'call_0', { timeoutMs: 3 });
}

export function stdio(options: StdioOptions, standard: boolean) {
    return standard ? runStandardStdio(options) : runStdio(options);
}
