import { expect, it, vi } from 'vitest';
import { createRuntime } from '../../index.js';
import type { AppExecutionBackend } from '../../spi/runtime/execution-backend.js';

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

it('rejects retired configuration fields before allocating a Desktop or launching an App', async () => {
    const start = vi.fn(backend.start);
    const runtime = createRuntime({ executionBackends: { trusted: { start } } });
    try {
        const id = 'dt_invalid_policy' as NonNullable<Parameters<typeof runtime.createDesktop>[0]>['id'];
        const legacyFactory = vi.fn();
        for (const policyForApp of [undefined, legacyFactory]) {
            await expect(runtime.createDesktop({ id, policyForApp } as never))
                .rejects.toMatchObject({ code: 'CONFIG_INVALID', context: { path: 'options.policyForApp' } });
        }
        expect(legacyFactory).not.toHaveBeenCalled();
        const desktop = await runtime.createDesktop({ id });
        desktop.registerApp({ installationId: 'a', name: 'files', backend: 'trusted' });
        const original = desktop.listApps()[0]!;
        const getter = vi.fn();
        for (const options of [{ policy: undefined }, { policy: {} },
            Object.defineProperty({}, 'policy', { enumerable: true, get: getter })]) {
            await expect(desktop.openApp('a', options as never))
                .rejects.toMatchObject({ code: 'CONFIG_INVALID', context: { path: 'options.policy' } });
        }
        expect(getter).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
        expect(desktop.listApps()).toEqual([original]);

        const first = desktop.openApp('a', { registrationId: original.registrationId });
        const shared = desktop.openApp('a');
        expect(await first).toBe(await shared);
        expect(start).toHaveBeenCalledOnce();
        await expect(desktop.openApp('a')).resolves.toBe(await first);
        expect(start).toHaveBeenCalledOnce();
        await (await first).beginClose().completion;
        const next = await desktop.openApp('a', { registrationId: original.registrationId });
        expect(next.instanceId).not.toBe((await first).instanceId);
    } finally { await runtime.beginClose().completion; }
});

it('rejects a replaced registration if options capture reenters the catalog', async () => {
    const start = vi.fn(backend.start);
    const runtime = createRuntime({ executionBackends: { trusted: { start } } });
    try {
        const desktop = await runtime.createDesktop();
        const entry = { installationId: 'a', name: 'files', backend: 'trusted' };
        desktop.registerApp(entry);
        const original = desktop.listApps()[0]!;
        const options = new Proxy({ registrationId: original.registrationId }, {
            ownKeys(target) {
                desktop.unregisterApp('a');
                desktop.registerApp(entry);
                return Reflect.ownKeys(target);
            },
        });
        await expect(desktop.openApp('a', options)).rejects.toHaveProperty('code', 'APP_STATE_CHANGED');
        expect(start).not.toHaveBeenCalled();
        expect(desktop.listApps()[0]?.registrationId).not.toBe(original.registrationId);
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
                views: [], refs: [], closeViewIds: [] }] };
            expect(other.adopt(selection).status).toBe('rejected');
            expect(turn.adopt(selection)).toMatchObject({ status: 'adopted' });
            expect(turn.isCurrent).toBe(true);
            expect(turn.adopt(selection).status).toBe('rejected');
            expect(() => desktop.beginTurn()).toThrow(expect.objectContaining({ code: 'TURN_ACTIVE_EXISTS' }));
            expect(await app.preview()).toMatchObject({ status: 'previewed' });
            expect(turn.isCurrent).toBe(true);
            expect(turn.release()).toEqual([]);
            const next = desktop.beginTurn();
            expect(await next.observe([app])).toMatchObject({ status: 'observed' });
            expect(turn.release()).toEqual([]);
            expect(next.release()).toEqual([]);
        } finally { turn.release(); other.release(); }
    } finally { await runtime.beginClose().completion; }
});
