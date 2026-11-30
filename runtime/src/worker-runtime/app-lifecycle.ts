import { APP_LIFECYCLE_PROTOCOL, type AppLifecycleCallbacks, type AppLifecyclePort } from '@aotui/core/producer';
import type { AppExecutionCleanup } from '../spi/runtime/execution-backend.js';

export function createAppLifecycle() {
    let registered = false;
    let callback: AppLifecycleCallbacks['close'];
    let completion: Promise<AppExecutionCleanup> | undefined;
    const port: AppLifecyclePort = Object.freeze({
        protocol: APP_LIFECYCLE_PROTOCOL,
        register(callbacks: AppLifecycleCallbacks) {
            if (registered || completion) throw new Error('APP_LIFECYCLE_REGISTRATION_CLOSED');
            if (!callbacks || typeof callbacks !== 'object' ||
                ![Object.prototype, null].includes(Object.getPrototypeOf(callbacks)))
                throw new Error('APP_LIFECYCLE_INVALID');
            const keys = Reflect.ownKeys(callbacks);
            const field = Object.getOwnPropertyDescriptor(callbacks, 'close');
            if (keys.length > (field ? 1 : 0) ||
                (field && (!field.enumerable || !('value' in field) || typeof field.value !== 'function')))
                throw new Error('APP_LIFECYCLE_INVALID');
            registered = true;
            callback = field?.value;
        },
    });
    return Object.freeze({
        port,
        close() {
            return completion ??= Promise.resolve().then(async (): Promise<AppExecutionCleanup> => {
                if (!callback) return { status: 'not-required' };
                try {
                    await callback();
                    return { status: 'completed' };
                } catch {
                    return { status: 'failed', issue: {
                        code: 'APP_CLEANUP_FAILED', message: 'The App close callback failed',
                    } };
                }
            });
        },
    });
}
