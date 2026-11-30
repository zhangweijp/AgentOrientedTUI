import { expect, it, vi } from 'vitest';
import type { AppInteractionPolicy } from '@aotui/core/host';
import { createRuntime } from '../../facades/facades.js';
import type { AppExecutionBackend } from '../../spi/runtime/execution-backend.js';

const policy: AppInteractionPolicy = {
    project: () => ({ toolIds: [], refs: [], closeViewIds: [] }),
    authorize: () => true,
    canReadReceipt: () => true,
};

const backend: AppExecutionBackend = {
    start({ appId, instanceId }, emit) {
        return {
            send({ kind, id }) {
                const base = { kind: 'reply' as const, id, appId, instanceId };
                if (kind === 'initialize') return emit({ ...base, status: 'ready' });
                if (kind === 'close') return emit({ ...base, status: 'done', cleanup: { status: 'not-required' } });
                if (kind === 'open' || kind === 'observe') return emit({ ...base, status: 'done',
                    frame: { sourceEpoch: 1, views: [], refs: [] }, ...(kind === 'open' ? { viewTypes: [] } : {}) });
                if (kind === 'stop') return emit({ ...base, status: 'done' });
            },
            terminate() { emit({ kind: 'channelEnded' }); emit({ kind: 'exited' }); },
        };
    },
};

it('captures an explicit custom source and does not inspect a supplied module path', async () => {
    const start = vi.fn(backend.start);
    const runtime = createRuntime({ executionBackends: { trusted: { start } } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'a', name: 'files', modulePath: '/missing-app.mjs', backend: 'trusted' });
        expect(start).not.toHaveBeenCalled();
        const app = await desktop.openApp('a');
        expect(start).toHaveBeenCalledWith(expect.objectContaining({ appId: app.appId, instanceId: app.instanceId,
            modulePath: '/missing-app.mjs' }), expect.any(Function));
        expect(await app.preview()).toMatchObject({ status: 'previewed', views: [] });
    } finally { await runtime.beginClose().completion; }
});

it('validates policy before backend start and coalesces only the same pending policy', async () => {
    const start = vi.fn(backend.start);
    const createPolicy = vi.fn(() => policy);
    const runtime = createRuntime({ executionBackends: { trusted: { start } } });
    try {
        const desktop = await runtime.createDesktop({ policyForApp: createPolicy });
        desktop.registerApp({ installationId: 'a', name: 'files', backend: 'trusted' });
        await expect(desktop.openApp('a', { policy: { project: () => ({ toolIds: [], refs: [], closeViewIds: [] }) } as AppInteractionPolicy }))
            .rejects.toHaveProperty('code', 'APP_INTERACTION_POLICY_INVALID');
        expect(start).not.toHaveBeenCalled();

        const first = desktop.openApp('a', { policy });
        const same = desktop.openApp('a', { policy });
        await expect(desktop.openApp('a')).rejects.toHaveProperty('code', 'APP_ALREADY_EXISTS');
        expect(await first).toBe(await same);
        expect(createPolicy).not.toHaveBeenCalled();
        expect(start).toHaveBeenCalledOnce();
        await (await first).beginClose().completion;

        const next = await desktop.openApp('a');
        expect(next.instanceId).not.toBe((await first).instanceId);
        expect(createPolicy).toHaveBeenCalledExactlyOnceWith({ desktopId: desktop.id, appId: next.appId,
            installationId: 'a', name: 'files' });
    } finally { await runtime.beginClose().completion; }
});

it('keeps the Core sample origin bound to the original Desktop and consumes it once', async () => {
    const runtime = createRuntime({ executionBackends: { trusted: backend } });
    try {
        const desktop = await runtime.createDesktop(), neighbor = await runtime.createDesktop();
        for (const current of [desktop, neighbor])
            current.registerApp({ installationId: 'a', name: 'files', backend: 'trusted' });
        const app = await desktop.openApp('a');
        const isolated = await neighbor.openApp('a');
        expect(isolated.appId).toBe(app.appId);
        expect(isolated.instanceId).not.toBe(app.instanceId);
        const result = await app.observe();
        expect(result.status).toBe('observed');
        if (result.status !== 'observed') return;
        const { snapshot } = result;
        const selection = { apps: [{ snapshot, viewIds: [], toolIds: [], refs: [], closeViewIds: [] }] };
        try {
            expect(neighbor.adoptTurn(selection).status).toBe('rejected');
            const adopted = desktop.adoptTurn(selection);
            expect(adopted.status).toBe('adopted');
            if (adopted.status !== 'adopted') return;
            expect(snapshot.release()).toEqual([]);
            expect(adopted.turn.isCurrent).toBe(true);
            expect(desktop.adoptTurn(selection).status).toBe('rejected');
        } finally { snapshot.release(); }
    } finally { await runtime.beginClose().completion; }
});
