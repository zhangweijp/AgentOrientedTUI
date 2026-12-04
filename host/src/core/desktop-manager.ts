import {
    createRuntime,
    AOTUIError,
    type AppLaunchConfig,
    type DesktopID,
    type IDesktop,
    type IKernel,
} from '@aotui/runtime';
import { AppCatalog, type AppCatalogEntry, type AppCatalogFailure, type AppConfigEntry,
    type DesktopInstallResult, type DesktopUninstallResult, type InstallAppOptions, type InstallAppResult,
    type RemoveAppResult } from '../app-distribution/app-catalog.js';
import { rethrowAfterDesktopClose } from './desktop-close.js';

export type { DesktopID, DesktopInstallResult, DesktopUninstallResult, InstallAppOptions, InstallAppResult, RemoveAppResult };

export interface DesktopManagerOptions {
    kernel?: IKernel;
    appCatalog?: AppCatalog;
}

export interface DesktopManagerInitializeOptions {
    appEntries?: AppCatalogEntry[];
}

export class DesktopManager {
    private readonly kernel: IKernel;
    private readonly appCatalog: AppCatalog;
    private readonly launchConfig = new WeakMap<IDesktop, AppLaunchConfig | undefined>();
    private appEntries?: readonly AppCatalogEntry[];

    constructor(options?: DesktopManagerOptions) {
        this.kernel = options?.kernel ?? createRuntime();
        this.appCatalog = options?.appCatalog ?? new AppCatalog();
    }

    async initialize(options?: DesktopManagerInitializeOptions): Promise<void> {
        this.appEntries = options?.appEntries;
        const discovery = await this.appCatalog.discover(this.appEntries);
        for (const result of discovery) if (result.status === 'failed') this.reportAppFailure(result);
        console.log(`[DesktopManager] Discovered ${discovery.filter(result => result.status === 'loaded').length} enabled apps`);
    }

    /**
     * Get the Kernel instance
     * 
     * [SDK 标准化] 返回 IKernel 接口而非具体实现
     */
    getKernel(): IKernel {
        return this.kernel;
    }

    /**
     * Create a new Desktop
     * 
     * @param desktopId - Optional: specify a custom Desktop ID (for historical topics)
     * @param config - Optional: runtime config to inject into apps (e.g. projectPath)
     */
    async createDesktop(desktopId?: DesktopID, config?: AppLaunchConfig): Promise<IDesktop> {
        const desktop = await this.kernel.createDesktop(desktopId === undefined ? undefined : { id: desktopId });
        try {
            if (desktop.isClosing) throw new AOTUIError('DESKTOP_DISPOSED', { desktopId: desktop.id });
            const dynamicConfig = structuredClone(config);
            const results = await this.appCatalog.installAll(desktop, {
                entries: this.appEntries,
                dynamicConfig,
            });
            for (const result of results) {
                if (result.status === 'failed') this.reportAppFailure(result);
            }
            if (desktop.isClosing || this.getDesktop(desktop.id) !== desktop) {
                throw new AOTUIError('DESKTOP_DISPOSED', { desktopId: desktop.id });
            }
            this.launchConfig.set(desktop, dynamicConfig);
            console.log(`[DesktopManager] Created Desktop ${desktop.id} with ${desktop.listApps().length} apps`);
            return desktop;
        } catch (error) {
            console.error('[DesktopManager] Failed to install apps:', error);
            return rethrowAfterDesktopClose(desktop, error);
        }
    }

    private reportAppFailure(result: AppCatalogFailure): void {
        console.warn(`[DesktopManager] App ${result.name} failed during ${result.phase}`, result.issue);
    }

    /**
     * Get Desktop by ID
     */
    getDesktop(desktopId: DesktopID): IDesktop | null {
        try {
            return this.kernel.getDesktop(desktopId);
        } catch {
            return null;
        }
    }

    async getAppsConfig(): Promise<Record<string, AppConfigEntry>> {
        return this.appCatalog.getEntries(this.appEntries);
    }

    installApp(source: string, options?: InstallAppOptions): Promise<InstallAppResult> {
        return this.appCatalog.install(source, options);
    }

    removeApp(name: string): Promise<RemoveAppResult> {
        return this.appCatalog.remove(name);
    }

    async installAppOnDesktop(desktopId: DesktopID, source: string, options?: InstallAppOptions): Promise<DesktopInstallResult> {
        const desktop = this.assembledDesktop(desktopId);
        return this.appCatalog.installOnDesktop(desktop, source, this.launchConfig.get(desktop), options);
    }

    async uninstallAppFromDesktop(desktopId: DesktopID, name: string, registrationId: string): Promise<DesktopUninstallResult> {
        return this.appCatalog.uninstallFromDesktop(this.assembledDesktop(desktopId), name, registrationId);
    }

    private assembledDesktop(desktopId: DesktopID): IDesktop {
        const desktop = this.kernel.getDesktop(desktopId);
        if (desktop.isClosing) throw new AOTUIError('DESKTOP_DISPOSED', { desktopId });
        if (!this.launchConfig.has(desktop)) throw Object.assign(new Error('Wait until the target Desktop finishes opening.'), {
            code: 'DESKTOP_NOT_READY',
        });
        return desktop;
    }

    setAppEnabled(name: string, enabled: boolean): Promise<void> {
        return this.appCatalog.setEnabled(name, enabled);
    }
}

export const desktopManager = new DesktopManager();
