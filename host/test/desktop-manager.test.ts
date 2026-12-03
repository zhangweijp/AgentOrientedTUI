/**
 * DesktopManager Unit Tests
 * 
 * Tests the DesktopManager:
 * - Desktop creation and close ownership
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDesktopId, type IDesktop } from '@aotui/runtime';
import { AppCatalog } from '../src/app-distribution/app-catalog.js';
import { DesktopManager } from '../src/core/desktop-manager.js';

describe('DesktopManager', () => {
    let desktopManager: DesktopManager;
    let appCatalog: AppCatalog;

    beforeEach(async () => {
        appCatalog = new AppCatalog();
        desktopManager = new DesktopManager({ appCatalog });
        await desktopManager.initialize({ appEntries: [] });
    });
    afterEach(async () => { await desktopManager.getKernel().beginClose().completion; });

    describe('createDesktop', () => {
        it('returns the assembled Desktop owner', async () => {
            const desktop = await desktopManager.createDesktop();
            expect(desktop.id).toMatch(/^dt_/);
            expect(desktopManager.getKernel().getDesktop(desktop.id)).toBe(desktop);
            expect(desktop.listApps()).toEqual([]);
        });

        it('should allow multiple Desktops to be created', async () => {
            const desktop1 = await desktopManager.createDesktop();
            const desktop2 = await desktopManager.createDesktop();

            expect(desktop1.id).not.toBe(desktop2.id);

            // Both should be retrievable
            expect(desktopManager.getDesktop(desktop1.id)).toBe(desktop1);
            expect(desktopManager.getDesktop(desktop2.id)).toBe(desktop2);
        });
    });

    it('allows the assembled Desktop owner to close and free its ID', async () => {
        const desktop = await desktopManager.createDesktop();
        expect(await desktop.beginClose().completion).toMatchObject({ scope: 'desktop', state: 'settled', resourcesReleased: true });
        expect(desktopManager.getDesktop(desktop.id)).toBeNull();
        const next = await desktopManager.createDesktop(desktop.id);
        expect(next).not.toBe(desktop);
    });

    it.each([false, true])('keeps a same-ID replacement when assembly returns late (failed: %s)', async installFails => {
        const id = createDesktopId('dt_late_assembly');
        const entered = Promise.withResolvers<IDesktop>();
        const resumeInstall = Promise.withResolvers<void>();
        const installError = new Error('catalog installation failed');
        vi.spyOn(appCatalog, 'installAll').mockImplementationOnce(async desktop => {
            entered.resolve(desktop);
            await resumeInstall.promise;
            if (installFails) throw installError;
            return [];
        });

        const opening = desktopManager.createDesktop(id);
        try {
            const original = await entered.promise;
            expect(await original.beginClose().completion).toMatchObject({ resourcesReleased: true });
            const replacement = await desktopManager.createDesktop(id);
            expect(replacement).not.toBe(original);

            resumeInstall.resolve();
            if (installFails) await expect(opening).rejects.toBe(installError);
            else await expect(opening).rejects.toMatchObject({ code: 'DESKTOP_DISPOSED' });
            expect(desktopManager.getDesktop(id)).toBe(replacement);
            expect(replacement.isClosing).toBe(false);
        } finally {
            resumeInstall.resolve();
            await opening.catch(() => {});
        }
    });
});

describe('DesktopManager catalog delegation', () => {
    let mockKernel: any;
    let mockCatalog: any;

    beforeEach(() => {
        const desktop = { id: 'dt_test', listApps: () => [{ id: 'app' }] };
        mockKernel = {
            createDesktop: vi.fn().mockResolvedValue(desktop),
            getDesktop: vi.fn().mockReturnValue(desktop),
        };

        mockCatalog = {
            discover: vi.fn().mockResolvedValue([]),
            installAll: vi.fn().mockResolvedValue([]),
            getEntries: vi.fn().mockReturnValue({
                'explicit-app': {
                    source: 'local:/explicit-app',
                    enabled: true,
                    autoStart: true,
                },
            }),
        };
    });

    it('uses standard AppCatalog installation without restating the Runtime tool default', async () => {
        const manager = new DesktopManager({ kernel: mockKernel, appCatalog: mockCatalog });
        const desktop = await manager.createDesktop('dt_test', { projectPath: '/test/workspace', AOTUI_DATA_DIR: '/fixture/state' });
        expect(mockKernel.createDesktop).toHaveBeenCalledWith({ id: 'dt_test' });
        expect(desktop.listApps().length).toBe(1);
        expect(mockCatalog.installAll).toHaveBeenCalledWith(mockKernel.getDesktop(), {
            entries: undefined,
            dynamicConfig: { projectPath: '/test/workspace', AOTUI_DATA_DIR: '/fixture/state' },
        });
    });

    it('should prefer explicit app entries over ambient config loading', async () => {
        const manager = new DesktopManager({
            kernel: mockKernel,
            appCatalog: mockCatalog,
        });

        await manager.initialize({
            appEntries: [
                {
                    name: 'explicit-app',
                    source: 'local:/explicit-app',
                    enabled: true,
                    autoStart: true,
                },
            ],
        });

        expect(mockCatalog.discover).toHaveBeenCalledWith([
            {
                name: 'explicit-app',
                source: 'local:/explicit-app',
                enabled: true,
                autoStart: true,
            },
        ]);
        expect(mockCatalog.discover).toHaveBeenCalledTimes(1);
    });

    it('should expose app config from registry entries instead of Config singleton', async () => {
        const manager = new DesktopManager({
            kernel: mockKernel,
            appCatalog: mockCatalog,
        });

        const apps = await manager.getAppsConfig();

        expect(apps).toEqual({
            'explicit-app': {
                source: 'local:/explicit-app',
                enabled: true,
                autoStart: true,
            },
        });
        expect(mockCatalog.getEntries).toHaveBeenCalled();
    });
});
