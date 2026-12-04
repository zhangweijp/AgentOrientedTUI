import { isInstanceName, type JsonObject } from '../snapshot/types.js';

export const APP_PROTOCOL = 'aotui-app';
export const APP_PROTOCOL_MAJOR = 8;

type Receive = (packet: JsonObject) => void;

/** Node module entry for an independent App execution connection. */
export interface TUIAppFactory {
    readonly app_name: string;
    readonly connect: (send: Receive) => Receive;
}

/** Read the App export without invoking accessors or entering the connection. */
export function readAppFactory(value: unknown): TUIAppFactory | 'APP_INVALID_EXPORT' {
    if (typeof value !== 'object' || value === null) return 'APP_INVALID_EXPORT';
    try {
        if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return 'APP_INVALID_EXPORT';
        const appName = Object.getOwnPropertyDescriptor(value, 'app_name');
        const connect = Object.getOwnPropertyDescriptor(value, 'connect');
        return appName?.enumerable && 'value' in appName && isInstanceName(appName.value) &&
            connect?.enumerable && 'value' in connect && typeof connect.value === 'function'
            ? value as TUIAppFactory : 'APP_INVALID_EXPORT';
    } catch {
        return 'APP_INVALID_EXPORT';
    }
}
