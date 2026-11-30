import { createRuntime, type AppExecutionBackend, type IDesktop, type Invocation, type RunningApp, type Turn } from '@aotui/runtime';
import type { Receipt, ReceiptAccess } from '@aotui/core';

export function register(desktop: IDesktop, modulePath: string): void {
    desktop.registerApp({ installationId: 'files', name: 'files', modulePath, config: { folder: 'example' } });
    desktop.registerApp({ installationId: 'command', name: 'command', command: ['python3', '/example/app.py'] });
    // @ts-expect-error The command and the module are distinct execution sources.
    desktop.registerApp({ installationId: 'ambiguous', name: 'ambiguous', modulePath, command: ['python3'] });
    // @ts-expect-error Registration does not start an App or prepare a CandidateScope.
    desktop.createCandidateScope();
}

export async function invoke(app: RunningApp, turn: Turn, toolId: string): Promise<ReceiptAccess> {
    const request: Invocation = { kind: 'tool', appId: app.appId, invocationId: 'edit-1', toolId, input: {} };
    const outcome = await turn.invoke(request, { timeoutMs: 100 });
    if (outcome.status === 'completed') {
        const receipt: Receipt = outcome;
        return receipt;
    }
    if (outcome.status === 'unavailable' && outcome.admitted === true) return app.readReceipt(outcome.invocationId);
    if (outcome.status === 'pending') {
        // @ts-expect-error Waiting ended without receiving a terminal Receipt.
        const terminal: Receipt = outcome;
        void terminal;
    }
    return app.readReceipt(request.invocationId);
}

export function configured(backend: AppExecutionBackend) {
    return createRuntime({ executionBackends: { sample: backend } });
}
