import type {
    AdoptTurnResult, AppID, AppLaunchConfig, DesktopID, Issue, ObserveResult, PreviewResult,
    ReceiptAccess, ReceiptLocator, TurnSelection, WaitOptions,
} from '@aotui/core';
import type { AppInteractionPolicy } from '@aotui/core/host';
import type { UpdateSignal } from '../core/signals.js';
import type { CloseHandle } from './close.interface.js';

interface RegisterAppMetadata {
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

export interface AppPolicyTarget {
    readonly desktopId: DesktopID;
    readonly appId: AppID;
    readonly installationId: string;
    readonly name: string;
}

export interface CreateDesktopOptions {
    readonly id?: DesktopID;
    readonly policyForApp?: (app: AppPolicyTarget) => AppInteractionPolicy;
}

export interface OpenAppOptions {
    readonly policy?: AppInteractionPolicy;
}

interface AppIdentity {
    readonly appId: AppID;
    readonly instanceId: string;
}

export interface RunningApp extends AppIdentity {
    observe(): Promise<ObserveResult>;
    preview(): Promise<PreviewResult>;
    readReceipt(invocationId: string, options?: WaitOptions): Promise<ReceiptAccess>;
    beginClose(): CloseHandle;
}

export type RunningAppResult = Readonly<{ status: 'ready'; app: RunningApp }> |
    Readonly<{ status: 'rejected'; issue: Issue }>;

export type AppDiscoveryInfo = Readonly<{
    installationId: string;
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
    openApp(installationId: string, options?: OpenAppOptions): Promise<RunningApp>;
    listApps(): readonly AppDiscoveryInfo[];
    getRunningApp(appId: AppID, instanceId: string): RunningAppResult;
    adoptTurn(selection: TurnSelection): AdoptTurnResult;
    readReceipt(locator: ReceiptLocator, options?: WaitOptions): Promise<ReceiptAccess>;
    beginCloseApp(appId: AppID, instanceId: string): CloseHandle;
    beginClose(): CloseHandle;
    getSystemLogs?(): readonly Readonly<{ timestamp: number; message: string }>[];
    readonly output: Readonly<{
        subscribe(listener: (signal: UpdateSignal) => void): void;
        unsubscribe(listener: (signal: UpdateSignal) => void): void;
    }>;
}

export interface IKernel {
    createDesktop(options?: CreateDesktopOptions): Promise<IDesktop>;
    getDesktop(id: DesktopID): IDesktop;
    beginClose(): CloseHandle;
}
