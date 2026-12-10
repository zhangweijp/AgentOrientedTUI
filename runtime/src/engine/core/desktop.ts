import {
    AOTUIError, type AppID, type DesktopID, type Turn,
} from '@aotui/core';
import { createTurnCoordinator } from '@aotui/core/host';
import type { UpdateSignal } from '../../spi/core/signals.js';
import type {
    AppDiscoveryInfo, IDesktop, OpenAppOptions, RegisterAppOptions, RunningApp, RunningAppResult,
} from '../../spi/runtime/kernel.interface.js';
import { ExecutionJournal, desktopJournals, lifecycleOrigin } from '../managed-execution.js';
import type { CloseOptions, CloseFailure, CloseHandle, CloseReport } from '../../spi/runtime/close.interface.js';
import { appInteractionUnavailable } from '../../spi/runtime/app-interaction.interface.js';
import { RUNTIME_DEFAULTS, type RuntimeConfig } from '../../spi/config/index.js';
import { AppManager } from '../app/manager.js';
import type { AppWorkerHost } from '../app/worker-host.js';
import type { WorkerCapacity } from '../app/worker-capacity.js';
import { captureOptions } from '../app/interaction-config.js';
import { closeError, createCloseHandle, mergeCloseReports, ReleaseSignal } from './close-handle.js';
import { SignalBus, type SignalListener } from './signal-bus.js';

interface DesktopOptions {
    readonly journal?: ExecutionJournal;
    readonly workerCapacity?: WorkerCapacity;
    readonly onResourcesReleased?: (desktop: Desktop) => void;
    readonly runtimeConfig?: RuntimeConfig;
}

export class Desktop implements IDesktop {
    private readonly physicalRelease = new ReleaseSignal();
    private closeHandle?: CloseHandle;
    private closeState: CloseReport['state'] = 'closing';
    private onResourcesReleased?: DesktopOptions['onResourcesReleased'];
    private readonly closingApps = new Map<AppWorkerHost, CloseHandle | undefined>();
    private readonly releasedApps: CloseReport[] = [];
    private readonly closeFailures = new Map<string, CloseFailure>();
    private readonly signalBus = new SignalBus();
    private signalsReleased = false;

    private readonly appManager: AppManager;
    private readonly runningApps = new WeakMap<AppWorkerHost, RunningApp>();
    readonly #ownedTurns = new WeakSet<Turn<never>>();
    private readonly turns = createTurnCoordinator<RunningApp>(app => {
        if (this.isClosing || !app || typeof app !== 'object') return;
        const appId: unknown = Object.getOwnPropertyDescriptor(app, 'appId')?.value;
        const instanceId: unknown = Object.getOwnPropertyDescriptor(app, 'instanceId')?.value;
        if (typeof appId !== 'string' || typeof instanceId !== 'string') return;
        const owner = this.appManager.getOwner(appId as AppID);
        if (owner && this.runningApps.get(owner) === app && this.appManager.isRunning(owner.appId, instanceId))
            return owner.interaction;
    });

    constructor(readonly id: DesktopID, options?: DesktopOptions) {
        const runtimeConfig = options?.runtimeConfig ?? RUNTIME_DEFAULTS;
        const journal = options?.journal ?? (runtimeConfig.managedExecution ? new ExecutionJournal(runtimeConfig.managedExecution) : undefined);
        if (journal) desktopJournals.set(this, journal);
        this.onResourcesReleased = options?.onResourcesReleased;
        this.appManager = new AppManager(this, {
            workerCapacity: options?.workerCapacity,
            runtimeConfig, journal, onRelease: () => this.confirmRelease(),
        });
    }

    get isClosing(): boolean { return this.closeHandle !== undefined; }

    get resourcesReleased(): boolean {
        return this.isClosing && this.signalsReleased && this.appManager.resourcesReleased;
    }

    readonly output: IDesktop['output'] = Object.freeze({
        subscribe: (listener: SignalListener) => {
            this.assertActive();
            this.signalBus.subscribe(listener);
        },
        unsubscribe: (listener: SignalListener) => this.signalBus.unsubscribe(listener),
    });

    private assertActive(): void {
        if (this.isClosing) throw new AOTUIError('DESKTOP_DISPOSED', { desktopId: this.id });
    }

    registerApp(options: RegisterAppOptions): void {
        this.assertActive();
        this.appManager.registerApp(options);
    }

    unregisterApp(installationId: string): void {
        this.assertActive();
        this.appManager.unregisterApp(installationId);
    }

    async openApp(installationId: string, options?: OpenAppOptions): Promise<RunningApp> {
        this.assertActive();
        const input = captureOptions(options, { registrationId: 'string' });
        const owner = await this.appManager.openApp(installationId, input?.registrationId, lifecycleOrigin(options));
        const result = this.getRunningApp(owner.appId, owner.appInstanceId);
        if (result.status === 'rejected') throw closeError(result.issue.code);
        return result.app;
    }

    listApps(): readonly AppDiscoveryInfo[] {
        return this.appManager.listApps();
    }

    getRunningApp(appId: AppID, instanceId: string): RunningAppResult {
        const owner = this.appManager.getOwner(appId);
        if (this.isClosing || !owner) return appInteractionUnavailable();
        if (owner.appInstanceId !== instanceId) return appInteractionUnavailable('APP_INSTANCE_MISMATCH');
        const current = () => this.appManager.isRunning(appId, instanceId);
        if (!current()) return appInteractionUnavailable();

        let app = this.runningApps.get(owner);
        if (!app) {
            app = Object.freeze({
                appId, instanceId,
                isSampleCurrent: (sample: Parameters<NonNullable<RunningApp['isSampleCurrent']>>[0]) => current() && owner.isSampleCurrent(sample),
                preview: (options?: Parameters<RunningApp['preview']>[0]) => current() ? owner.preview(options) : Promise.resolve(appInteractionUnavailable()),
                beginClose: (options?: CloseOptions) => owner.beginClose(options),
            });
            this.runningApps.set(owner, app);
        }
        return Object.freeze({ status: 'ready', app });
    }

    beginCloseApp(appId: AppID, instanceId: string, options?: CloseOptions): CloseHandle {
        const owner = this.appManager.getOwner(appId);
        if (!owner) throw closeError('APP_INTERACTION_UNAVAILABLE');
        if (owner.appInstanceId !== instanceId) throw closeError('APP_INSTANCE_MISMATCH');
        return owner.beginClose(options);
    }

    beginTurn() {
        this.assertActive();
        const turn = this.turns.beginTurn();
        this.#ownedTurns.add(turn);
        return turn;
    }

    ownsTurn(turn: Turn<never>): boolean {
        return this.#ownedTurns.has(turn);
    }

    emitSignal(update: Pick<UpdateSignal, 'appId' | 'instanceId' | 'reason'>): void {
        if (this.isClosing) return;
        const signal = Object.freeze({ ...update, desktopId: this.id, timestamp: Date.now() });
        this.signalBus.emit(signal, () => !this.isClosing);
    }

    inspectClose(): CloseReport {
        const outstanding = [...this.closingApps].flatMap(([app, handle]) => {
            if (!handle) return [];
            const attempt = handle.inspect();
            return [app.resourcesReleased && !attempt.resourcesReleased ? app.inspectClose() : attempt];
        });
        return mergeCloseReports({ scope: 'desktop', desktopId: this.id }, this.closeState, this.resourcesReleased,
            [...this.releasedApps, ...outstanding], [...this.closeFailures.values()]);
    }

    beginClose(options?: CloseOptions): CloseHandle {
        const previous = this.closeHandle;
        if (previous && (this.closeState === 'closing' || previous.inspect().resourcesReleased)) {
            if (options?.terminateOnly) for (const app of this.closingApps.keys()) app.beginClose(options);
            return previous;
        }
        this.closeState = 'closing';
        let finish!: (report: CloseReport) => void;
        let fail!: (reason: unknown) => void;
        const completion = new Promise<CloseReport>((resolve, reject) => { finish = resolve; fail = reject; });
        const handle = createCloseHandle(() => this.inspectClose(), completion, this.physicalRelease);
        this.closeHandle = handle;

        const apps = previous ? [...this.closingApps.keys()] : this.appManager.stopAdmission();
        if (!previous) {
            for (const [index, issue] of this.turns.close().entries()) {
                this.closeFailures.set('turn-' + index, { ...issue, desktopId: this.id });
            }
        }
        for (const app of apps) {
            try { this.closingApps.set(app, app.beginClose(options)); }
            catch {
                this.closingApps.set(app, undefined);
                this.recordAppCloseFailure(app);
            }
        }
        void this.finishClose().then(finish, fail);
        return handle;
    }

    private recordAppCloseFailure(app: AppWorkerHost): void {
        const key = 'app-' + app.appInstanceId;
        if (this.closeFailures.has(key)) return;
        this.closeFailures.set(key, { code: 'APP_CLOSE_FAILED', message: 'The Desktop could not complete the App close attempt.',
            desktopId: this.id, appId: app.appId, instanceId: app.appInstanceId });
    }

    private async finishClose(): Promise<CloseReport> {
        await Promise.all([...this.closingApps].map(async ([app, handle]) => {
            if (!handle) return;
            try {
                const report = await handle.completion;
                if (report.resourcesReleased) {
                    this.releasedApps.push(report);
                    this.closingApps.delete(app);
                }
            } catch { this.recordAppCloseFailure(app); }
        }));
        if (!this.signalsReleased) {
            try { await this.signalBus.cleanup(); this.signalsReleased = true; }
            catch { this.recordCleanupFailure('signals', 'The Desktop signal subscriptions could not be released.'); }
        }
        this.closeState = 'settled';
        try { this.confirmRelease(); }
        catch { this.recordCleanupFailure('owner', 'The Desktop owner could not be notified of the release.'); }
        const report = this.inspectClose();
        return report;
    }

    private recordCleanupFailure(key: string, message: string): void {
        if (!this.closeFailures.has(key)) {
            this.closeFailures.set(key, { code: 'DESKTOP_CLEANUP_FAILED', desktopId: this.id, message });
        }
    }

    private confirmRelease(): void {
        if (!this.isClosing) return;
        this.appManager.clearInactiveRegistrations();
        if (!this.resourcesReleased) return;
        queueMicrotask(() => this.physicalRelease.notify());
        const notify = this.onResourcesReleased;
        notify?.(this);
        this.onResourcesReleased = undefined;
    }
}
