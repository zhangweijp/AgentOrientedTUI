import { AOTUIError, type DesktopID } from '@aotui/core';
import type { CreateDesktopOptions, IKernel, IDesktop } from '../spi/runtime/kernel.interface.js';
import type { ReconcileBackendReceipt } from '../spi/runtime/managed-execution.js';
import { ExecutionJournal } from '../engine/managed-execution.js';
import type { CloseOptions, CloseFailure, CloseHandle, CloseReport } from '../spi/runtime/close.interface.js';
import { RUNTIME_DEFAULTS, type RuntimeConfig } from '../spi/config/index.js';
import { createDesktopId } from '../spi/core/id-factory.js';
import { Desktop } from '../engine/core/desktop.js';
import { closeError, createCloseHandle, mergeCloseReports, ReleaseSignal } from '../engine/core/close-handle.js';
import { WorkerCapacity } from '../engine/app/worker-capacity.js';
import { captureOptions } from '../engine/app/interaction-config.js';

export class Kernel implements IKernel {
    private readonly desktops = new Map<DesktopID, Desktop>();
    private readonly workerCapacity: WorkerCapacity;
    private readonly physicalRelease = new ReleaseSignal();
    private readonly journal?: ExecutionJournal;
    private closeHandle?: CloseHandle;
    private closeState: CloseReport['state'] = 'closing';
    private readonly closingDesktops = new Map<Desktop, CloseHandle | undefined>();
    private readonly releasedDesktops: CloseReport[] = [];
    private readonly closeFailures = new Map<DesktopID, CloseFailure>();

    constructor(private readonly config: RuntimeConfig = RUNTIME_DEFAULTS) {
        if (config.managedExecution) this.journal = new ExecutionJournal(config.managedExecution);
        this.workerCapacity = new WorkerCapacity(config.worker.maxWorkers);
    }

    retryExecutionFacts(reconcile?: ReconcileBackendReceipt) { return this.journal?.retry(reconcile) ?? { status: 'ready' as const }; }

    private assertActive(): void {
        if (this.closeHandle) throw new AOTUIError('RUNTIME_SHUTDOWN');
    }

    async createDesktop(options?: CreateDesktopOptions): Promise<IDesktop> {
        this.assertActive();
        const input = captureOptions(options, { id: 'string' });
        const id = input?.id ?? createDesktopId();
        this.assertActive();
        if (this.desktops.has(id)) throw closeError('DESKTOP_ALREADY_EXISTS');

        const desktop = new Desktop(id, {
            runtimeConfig: this.config, journal: this.journal, workerCapacity: this.workerCapacity,
            onResourcesReleased: released => {
                if (this.desktops.get(id) === released) this.desktops.delete(id);
                queueMicrotask(() => this.physicalRelease.notify());
            },
        });
        this.desktops.set(id, desktop);
        // The constructed Desktop is already owned if shutdown races this handoff.
        await Promise.resolve();
        this.assertActive();
        if (desktop.isClosing) throw new AOTUIError('DESKTOP_DISPOSED', { desktopId: desktop.id });
        return desktop;
    }

    getDesktop(id: DesktopID): IDesktop {
        const desktop = this.desktops.get(id);
        if (!desktop) throw new AOTUIError('DESKTOP_NOT_FOUND', { desktopId: id });
        return desktop;
    }

    private report(): CloseReport {
        const resourcesReleased = this.desktops.size === 0 && this.workerCapacity.getReport().state === 'closed';
        const outstanding = [...this.closingDesktops].flatMap(([desktop, handle]) => {
            if (!handle) return [];
            const attempt = handle.inspect();
            return [desktop.resourcesReleased && !attempt.resourcesReleased ? desktop.inspectClose() : attempt];
        });
        return mergeCloseReports({ scope: 'runtime' }, this.closeState, resourcesReleased,
            [...this.releasedDesktops, ...outstanding], [...this.closeFailures.values()]);
    }

    beginClose(options?: CloseOptions): CloseHandle {
        const previous = this.closeHandle;
        if (previous && (this.closeState === 'closing' || previous.inspect().resourcesReleased)) {
            if (options?.terminateOnly) for (const desktop of this.closingDesktops.keys()) desktop.beginClose(options);
            return previous;
        }
        this.closeState = 'closing';
        let finish!: (report: CloseReport) => void;
        let fail!: (reason: unknown) => void;
        const completion = new Promise<CloseReport>((resolve, reject) => { finish = resolve; fail = reject; });
        const handle = createCloseHandle(() => this.report(), completion, this.physicalRelease);
        this.closeHandle = handle;

        void this.workerCapacity.close();
        const desktops = previous ? this.closingDesktops.keys() : this.desktops.values();
        for (const desktop of [...desktops]) {
            try { this.closingDesktops.set(desktop, desktop.beginClose(options)); }
            catch {
                this.closingDesktops.set(desktop, undefined);
                this.recordCloseFailure(desktop);
            }
        }
        void this.finishClose().then(finish, fail);
        return handle;
    }

    private recordCloseFailure(desktop: Desktop): void {
        if (this.closeFailures.has(desktop.id)) return;
        this.closeFailures.set(desktop.id, { code: 'DESKTOP_CLEANUP_FAILED',
            message: 'The Runtime could not complete the Desktop close attempt.', desktopId: desktop.id });
    }

    private async finishClose(): Promise<CloseReport> {
        await Promise.all([...this.closingDesktops].map(async ([desktop, handle]) => {
            if (!handle) return;
            try {
                const report = await handle.completion;
                if (report.resourcesReleased) {
                    this.releasedDesktops.push(report);
                    this.closingDesktops.delete(desktop);
                }
            } catch { this.recordCloseFailure(desktop); }
        }));
        this.closeState = 'settled';
        return this.report();
    }
}
