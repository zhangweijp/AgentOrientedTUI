import type {
    AppCapability, CancellationSignal, AppID, AppLaunchConfig, DesktopID, Issue, PreviewResult, SnapshotEvidence,
    Turn,
} from '@aotui/core';
import type { UpdateSignal } from '../core/signals.js';
import type { ExecutionRecoveryResult, ReconcileBackendReceipt } from './managed-execution.js';
import type { CloseHandle, CloseOptions } from './close.interface.js';

interface RegisterAppMetadata {
    readonly requires?: readonly AppCapability[];
    readonly installationId: string;
    readonly name: string;
    readonly description?: string;
    readonly whatItIs?: string;
    readonly whenToUse?: string;
    readonly config?: AppLaunchConfig;
    readonly toolsEnabled?: boolean;
}

export type RegisterAppOptions = RegisterAppMetadata & (
    | Readonly<{ modulePath: string; backend?: string; command?: never }>
    | Readonly<{ command: readonly string[]; modulePath?: never; backend?: never }>
    | Readonly<{ backend: string; modulePath?: never; command?: never }>
);

export interface CreateDesktopOptions {
    readonly id?: DesktopID;
}

export interface OpenAppOptions {
    readonly registrationId?: string;
}

interface AppIdentity {
    readonly appId: AppID;
    readonly instanceId: string;
}

export interface RunningApp extends AppIdentity {
    /** Checks this original instance's currently accepted, healthy projection without sampling or acquiring a grant. */
    isSampleCurrent?(sample: SnapshotEvidence): boolean;
    preview(options?: Readonly<{ signal?: CancellationSignal }>): Promise<PreviewResult>;
    beginClose(options?: CloseOptions): CloseHandle;
}

export type RunningAppResult = Readonly<{ status: 'ready'; app: RunningApp }> |
    Readonly<{ status: 'rejected'; issue: Issue }>;

export type AppDiscoveryInfo = Readonly<{
    installationId: string;
    registrationId: string;
    name: string;
    description?: string;
    whatItIs?: string;
    whenToUse?: string;
    issue?: Issue;
}> & (
    | Readonly<{ status: 'registered'; appId?: never; instanceId?: never }>
    | (AppIdentity & Readonly<{ status: 'starting' | 'running' | 'closing' }>)
);

export interface IDesktop {
    readonly id: DesktopID;
    readonly isClosing: boolean;
    registerApp(options: RegisterAppOptions): void;
    /** Remove a registration whose Run has fully released. */
    unregisterApp(installationId: string): void;
    openApp(installationId: string, options?: OpenAppOptions): Promise<RunningApp>;
    listApps(): readonly AppDiscoveryInfo[];
    getRunningApp(appId: AppID, instanceId: string): RunningAppResult;
    beginTurn(): Turn<RunningApp>;
    /** Check the original object identity of a Turn created by this Desktop. */
    ownsTurn(turn: Turn<never>): boolean;
    beginCloseApp(appId: AppID, instanceId: string, options?: CloseOptions): CloseHandle;
    beginClose(options?: CloseOptions): CloseHandle;
    readonly output: Readonly<{
        subscribe(listener: (signal: UpdateSignal) => void): void;
        unsubscribe(listener: (signal: UpdateSignal) => void): void;
    }>;
}

export interface IKernel {
    /** Host-initiated reconciliation after storage and any uncertain arm have been checked. */
    retryExecutionFacts(reconcile?: ReconcileBackendReceipt): ExecutionRecoveryResult;
    createDesktop(options?: CreateDesktopOptions): Promise<IDesktop>;
    getDesktop(id: DesktopID): IDesktop;
    beginClose(options?: CloseOptions): CloseHandle;
}
