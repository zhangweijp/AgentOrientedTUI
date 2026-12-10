import type { AppExecutionBackend, AppExecutionEvent, AppExecutionHandle, AppExecutionIssue, AppExecutionLaunch } from '../spi/runtime/execution-backend.js';

export type TransportEvent = AppExecutionEvent
    | (Readonly<{ kind: 'waitFailed'; id: string }> &
        (Readonly<{ error: Error }> | Readonly<{ appId: string; instanceId: string; issue?: AppExecutionIssue; requestUncertain?: boolean }>));
export type TransportEvents = (event: TransportEvent) => void;
export const startupControl = Symbol('execution startup control');

export type ControlWrite = (phase: 'initialize' | 'open' | 'stop' | 'close', id: string) => void;
export type StaticMode = 'disabled' | 'optional' | 'required';
interface StartupControl {
    readonly versionedStatic: StaticMode;
    setControlGate(gate: ControlWrite): void;
    readonly cleanupRequired: boolean;
    sealStartup(): 'not-dispatched' | 'cleanup-required';
}

export interface ExecutionConnection {
    readonly transport: Pick<AppExecutionHandle, 'send'>;
    readonly terminate: () => void | Promise<void>;
    readonly startup?: StartupControl;
}

const claimed = new WeakSet<AppExecutionHandle>();

export function startExecutionBackend(backend: AppExecutionBackend, launch: AppExecutionLaunch, emit: TransportEvents): ExecutionConnection {
    const handle = backend.start(Object.freeze(launch), emit);
    if (!handle || typeof handle.send !== 'function' || typeof handle.terminate !== 'function')
        throw Object.assign(new TypeError('The backend must return its execution handle'), { code: 'EXECUTION_HANDLE_INVALID' });
    if (claimed.has(handle))
        throw Object.assign(new Error('Create a new handle for each App execution'), { code: 'APP_INSTANCE_REUSE_UNSUPPORTED' });
    claimed.add(handle);
    const startup = (handle as AppExecutionHandle & { [startupControl]?: StartupControl })[startupControl];
    return {
        transport: { send: request => handle.send(request) },
        terminate: () => handle.terminate(),
        ...(startup ? { startup } : {}),
    };
}
