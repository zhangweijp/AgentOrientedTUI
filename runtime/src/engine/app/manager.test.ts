import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopID } from '@aotui/core';
import type { AppInteractionPolicy } from '@aotui/core/host';
import type { AppWorkerHost } from './worker-host.js';
import { createCloseHandle, snapshotClose } from '../core/close-handle.js';

type AppWorkerHostConfig = ConstructorParameters<typeof AppWorkerHost>[0];

const active = vi.hoisted(() => ({
    owners: [] as Array<{
        config: AppWorkerHostConfig;
        finishStart(): void;
        release(): void;
    }>,
}));
vi.mock('./worker-host.js', () => ({
    AppWorkerHost: class {
        get appId() { return this.config.appId; }
        get appInstanceId() { return this.config.instanceId; }
        readonly started = Promise.withResolvers<void>();
        readonly exited = Promise.withResolvers<void>();
        isClosing = false;
        resourcesReleased = false;
        issue = undefined;
        private close?: ReturnType<typeof createCloseHandle>;

        constructor(readonly config: AppWorkerHostConfig) {
            active.owners.push({ config, finishStart: () => this.started.resolve(), release: () => this.release() });
        }

        start() { return this.started.promise; }

        private release() {
            if (this.resourcesReleased) return;
            this.resourcesReleased = true;
            this.config.onRelease?.();
            this.exited.resolve();
            this.started.reject(new Error('Fixture closed'));
        }

        beginClose() {
            if (this.close) return this.close;
            this.isClosing = true;
            const progress = () => snapshotClose({ scope: 'app', desktopId: this.config.desktopId,
                appId: this.appId, instanceId: this.appInstanceId, state: this.resourcesReleased ? 'settled' : 'closing',
                resourcesReleased: this.resourcesReleased, appCleanup: [], unresolvedInvocations: [], failures: [] });
            return this.close = createCloseHandle(progress, this.exited.promise.then(progress));
        }
    },
}));

import { AppManager } from './manager.js';

describe('App registration and owner admission', () => {
    const emitSignal = vi.fn();
    let manager: AppManager;
    const options = { installationId: 'notes-local', name: 'notes', modulePath: '/not-loaded.mjs' };
    beforeEach(() => {
        active.owners = [];
        emitSignal.mockClear();
        manager = new AppManager({ id: 'dt_test' as DesktopID, emitSignal });
    });
    afterEach(async () => {
        const handles = manager.stopAdmission().map(app => app.beginClose());
        active.owners.forEach(owner => owner.release());
        await Promise.all(handles.map(handle => handle.completion));
    });

    it('registers an explicit module synchronously without checking its existence or creating an owner', async () => {
        expect(manager.registerApp({ ...options, description: 'Draft notes' })).toBeUndefined();
        expect(manager.listApps()).toEqual([
            { installationId: 'notes-local', name: 'notes', description: 'Draft notes', status: 'registered' },
        ]);
        expect(active.owners).toHaveLength(0);
        expect(() => manager.registerApp(options)).toThrow(expect.objectContaining({ code: 'APP_ALREADY_EXISTS' }));
        await expect(manager.openApp('missing')).rejects.toHaveProperty('code', 'LIFECYCLE_CONFLICT');
        expect(active.owners).toHaveLength(0);
    });

    it('uses one source for an admitted open and keeps the same original config across reopens', async () => {
        const config = { workspace: { name: 'original' } };
        const registration = { ...options, config, toolsEnabled: false };
        manager.registerApp(registration);
        config.workspace.name = 'edited after registration';
        registration.toolsEnabled = true;
        const start = manager.openApp(options.installationId);
        expect(manager.openApp(options.installationId)).toBe(start);
        const policy: AppInteractionPolicy = { project: () => ({ refs: [], toolIds: [], closeViewIds: [] }),
            authorize: () => true, canReadReceipt: () => true };
        await expect(manager.openApp(options.installationId, policy)).rejects.toHaveProperty('code', 'APP_ALREADY_EXISTS');
        expect(active.owners).toHaveLength(1);
        const first = active.owners[0]!;
        expect(first.config).toMatchObject({ appId: 'notes', appModulePath: '/not-loaded.mjs',
            config: { workspace: { name: 'original' } }, toolsEnabled: false });
        expect(Object.isFrozen(first.config.config?.workspace)).toBe(true);
        expect(manager.listApps()[0]).toMatchObject({ status: 'starting', appId: 'notes', instanceId: first.config.instanceId });
        first.finishStart();
        const owner = await start;
        expect(manager.listApps()[0]).toMatchObject({ status: 'running', instanceId: owner.appInstanceId });
        await expect(manager.openApp(options.installationId)).rejects.toHaveProperty('code', 'LIFECYCLE_CONFLICT');

        const closing = owner.beginClose();
        expect(manager.listApps()[0]).toMatchObject({ status: 'closing', instanceId: owner.appInstanceId });
        await expect(manager.openApp(options.installationId)).rejects.toHaveProperty('code', 'LIFECYCLE_CONFLICT');
        first.release();
        await closing.completion;
        expect(manager.listApps()[0]).toEqual({ status: 'registered', name: 'notes', installationId: options.installationId });

        const next = manager.openApp(options.installationId);
        const second = active.owners[1]!;
        second.finishStart();
        expect((await next).appInstanceId).not.toBe(owner.appInstanceId);
        expect(second.config.appId).toBe(first.config.appId);
        expect(second.config.config).toBe(first.config.config);
        expect(second.config.toolsEnabled).toBe(false);
        const calls = emitSignal.mock.calls.length;
        first.config.emitUpdate?.({ reason: 'view_updated', appId: owner.appId, instanceId: owner.appInstanceId,
            desktopId: first.config.desktopId, timestamp: Date.now() });
        expect(emitSignal).toHaveBeenCalledTimes(calls);
    });

    it('keeps failed startup and closing ownership separate from registration', async () => {
        manager.registerApp(options);
        const opening = manager.openApp(options.installationId);
        const [owner] = manager.stopAdmission();
        expect(owner).toBeDefined();
        const closing = owner!.beginClose();
        expect(manager.listApps()[0]).toMatchObject({ status: 'closing', appId: owner!.appId });
        active.owners[0]!.release();
        await expect(opening).rejects.toMatchObject({ code: 'INSTALL_FAILED', closeReport: { resourcesReleased: true } });
        expect((await closing.completion).resourcesReleased).toBe(true);
        expect(manager.listApps()[0]).toMatchObject({ status: 'registered' });
    });
});
