import type { CloseFailure, CloseHandle, CloseReport, CloseTarget, CloseWaitResult } from '../../spi/runtime/close.interface.js';

export function closeError(code: string, message = code): Error & { readonly code: string } {
    return Object.assign(new Error(message), { code });
}

function closeTimeout(options: Parameters<CloseHandle['wait']>[0]): number | undefined {
    if (options === undefined) return;
    if (!options || typeof options !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(options)))
        throw closeError('CLOSE_OPTIONS_INVALID');
    const keys = Reflect.ownKeys(options);
    if (!keys.length) return;
    const field = keys.length === 1 ? Object.getOwnPropertyDescriptor(options, 'timeoutMs') : undefined;
    if (!field?.enumerable || !('value' in field)) throw closeError('CLOSE_OPTIONS_INVALID');
    const timeout: unknown = field.value;
    if (timeout === undefined) return;
    if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout < 0 || timeout > 2_147_483_647)
        throw closeError('CLOSE_OPTIONS_INVALID');
    return timeout;
}

function freezeClose(value: unknown): void {
    if (value && typeof value === 'object') {
        for (const child of Object.values(value)) freezeClose(child);
        Object.freeze(value);
    }
}

type CloseProgress = CloseTarget & Omit<CloseReport, 'scope' | 'ok'>;

/** Capture this attempt's report independently of subsequent resource events. */
export function snapshotClose(progress: CloseProgress): CloseReport {
    const report: CloseReport = structuredClone({
        ...progress,
        ok: progress.state === 'settled' && progress.resourcesReleased &&
            !progress.failures.length && !progress.unresolvedInvocations.length &&
            progress.appCleanup.every(item => item.status === 'completed' || item.status === 'not-required'),
    });
    freezeClose(report);
    return report;
}

export function mergeCloseReports(
    target: CloseTarget, state: CloseReport['state'], resourcesReleased: boolean,
    children: readonly CloseReport[], failures: readonly CloseFailure[],
): CloseReport {
    return snapshotClose({
        ...target, state, resourcesReleased,
        appCleanup: children.flatMap(report => report.appCleanup),
        unresolvedInvocations: children.flatMap(report => report.unresolvedInvocations),
        failures: [...failures, ...children.flatMap(report => report.failures)],
    });
}

/** Each caller's deadline is independent of the owner and detaches when it ends. */
export function createCloseHandle(inspect: () => CloseReport, completion: Promise<CloseReport>): CloseHandle {
    let final: CloseWaitResult | undefined;
    let failed = false;
    type Waiter = {
        timer?: ReturnType<typeof setTimeout>;
        resolve: (value: CloseWaitResult) => void;
        reject: (reason: Error) => void;
    };
    const waiters = new Set<Waiter>();
    const completed = completion.then(report => {
        final = Object.freeze({ status: 'settled', report });
        inspect = () => report;
        for (const waiter of waiters) {
            clearTimeout(waiter.timer);
            waiter.resolve(final);
        }
        waiters.clear();
        return report;
    }, error => {
        failed = true;
        for (const waiter of waiters) {
            clearTimeout(waiter.timer);
            waiter.reject(closeError('CLOSE_COMPLETION_FAILED'));
        }
        waiters.clear();
        throw error;
    });
    void completed.catch(() => {});
    return Object.freeze({
        completion: completed,
        inspect: () => inspect(),
        async wait(options?: Readonly<{ timeoutMs?: number }>): Promise<CloseWaitResult> {
            const timeout = closeTimeout(options);
            if (final) return final;
            if (failed) throw closeError('CLOSE_COMPLETION_FAILED');
            const deadline = (): CloseWaitResult => Object.freeze({ status: 'deadline', report: inspect() });
            if (timeout === 0) return deadline();
            return new Promise<CloseWaitResult>((resolve, reject) => {
                const waiter: Waiter = { resolve, reject };
                if (timeout !== undefined) waiter.timer = setTimeout(() => {
                    waiters.delete(waiter);
                    try { resolve(deadline()); } catch { reject(closeError('CLOSE_COMPLETION_FAILED')); }
                }, timeout);
                waiters.add(waiter);
            });
        },
    });
}
