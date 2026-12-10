import type { AppID, DesktopID, Issue, ReceiptLocator, WaitOptions } from '@aotui/core';

export type CloseTarget =
    | Readonly<{ scope: 'runtime' }>
    | Readonly<{ scope: 'desktop'; desktopId: DesktopID }>
    | Readonly<{ scope: 'app'; desktopId: DesktopID; appId: AppID; instanceId: string }>;

type AppCloseIdentity = Readonly<{ desktopId: DesktopID; appId: AppID; instanceId: string }>;

export type AppCleanup = AppCloseIdentity & Readonly<{
    status: 'not-required' | 'pending' | 'completed' | 'failed' | 'unknown';
    issue?: Issue;
}>;

export type UnresolvedInvocation = ReceiptLocator & Readonly<{
    desktopId: DesktopID;
    status: 'pending' | 'unknown';
}>;

export type CloseFailure = Issue & Partial<AppCloseIdentity & Readonly<{ invocationId: string }>>;

export type CloseReport = CloseTarget & Readonly<{
    state: 'closing' | 'settled';
    ok: boolean;
    resourcesReleased: boolean;
    appCleanup: readonly AppCleanup[];
    unresolvedInvocations: readonly UnresolvedInvocation[];
    failures: readonly CloseFailure[];
}>;

export type CloseWaitResult = Readonly<{ status: 'settled'; report: CloseReport }> |
    Readonly<{ status: 'deadline'; report: CloseReport }>;

export interface CloseOptions {
    readonly terminateOnly?: true;
}
export type ReleaseWaitResult = Readonly<{ status: 'released'; report: CloseReport & { resourcesReleased: true } }>
    | Readonly<{ status: 'unconfirmed'; report: CloseReport; issue?: Issue }>;
export interface CloseHandle {
    waitForResourcesReleased(options?: WaitOptions): Promise<ReleaseWaitResult>;
    readonly completion: Promise<CloseReport>;
    inspect(): CloseReport;
    wait(options?: Readonly<{ timeoutMs?: number }>): Promise<CloseWaitResult>;
}
