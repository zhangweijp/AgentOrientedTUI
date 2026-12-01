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

it('binds one observation to the original Desktop, Turn and running handle', async () => {
    const runtime = createRuntime({ executionBackends: { trusted: backend } });
    try {
        const desktop = await runtime.createDesktop(), neighbor = await runtime.createDesktop();
        for (const current of [desktop, neighbor])
            current.registerApp({ installationId: 'a', name: 'files', backend: 'trusted' });
        const app = await desktop.openApp('a');
        const isolated = await neighbor.openApp('a');
        expect(isolated.appId).toBe(app.appId);
        expect(isolated.instanceId).not.toBe(app.instanceId);
        expect(app).not.toHaveProperty('observe');
        expect(desktop).not.toHaveProperty('adoptTurn');
        expect(await app.preview()).toMatchObject({ status: 'previewed' });
        const turn = desktop.beginTurn(), other = neighbor.beginTurn();
        try {
            expect(() => desktop.beginTurn()).toThrow(expect.objectContaining({ code: 'TURN_PREPARING_EXISTS' }));
            for (const invalid of [[isolated], [{ ...app }], [app, app]])
                expect(await turn.observe(invalid)).toMatchObject({ status: 'rejected', issue: { code: 'TURN_OBSERVE_INVALID' } });
            expect(await turn.observe([app])).toMatchObject({ status: 'observed', apps: [{ status: 'observed',
                observation: { appId: app.appId, instanceId: app.instanceId } }] });
            expect(await turn.observe([app])).toMatchObject({ status: 'rejected', issue: { code: 'TURN_ALREADY_OBSERVED' } });
            expect(await other.observe([isolated])).toMatchObject({ status: 'observed' });
            const selection = { turn, apps: [{ appId: app.appId, instanceId: app.instanceId,
                viewIds: [], toolIds: [], refs: [], closeViewIds: [] }] };
            expect(other.adopt(selection).status).toBe('rejected');
            expect(turn.adopt(selection)).toMatchObject({ status: 'adopted' });
            expect(turn.isCurrent).toBe(true);
            expect(turn.adopt(selection).status).toBe('rejected');
            const next = desktop.beginTurn();
            expect(await app.preview()).toMatchObject({ status: 'previewed' });
            expect(next.release()).toEqual([]);
            expect(turn.isCurrent).toBe(true);
        } finally { turn.release(); other.release(); }
    } finally { await runtime.beginClose().completion; }
});
