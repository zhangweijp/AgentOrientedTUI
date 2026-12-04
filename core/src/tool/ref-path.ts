import type { JsonValue } from '../snapshot/types.js';
import type { RefConsumer } from '../invocation/app-interaction-types.js';

const dotProperty = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function isRefDotProperty(key: string): boolean {
    return dotProperty.test(key);
}

export const MAX_REF_ADDRESS_BYTES = 4096;
export const MAX_REF_PATH_SEGMENTS = 44;
type JsonObject = Readonly<Record<string, JsonValue>>;
export type RefPath = readonly (string | number)[];

export interface RefAddress {
    readonly appId: string;
    readonly viewId: string;
    readonly refId: string;
    readonly path: RefPath;
}
export function formatRefPath(path: RefPath): string {
    return path.map(segment => {
        if (typeof segment === 'number') return '[' + segment + ']';
        return isRefDotProperty(segment) ? '.' + segment : '[' + JSON.stringify(segment) + ']';
    }).join('');
}

/** The caller owns a captured snapshot value. Only its own JSON keys and indices are traversed. */
export function readRefPath(root: JsonValue, path: RefPath):
    { readonly found: true; readonly value: JsonValue } | { readonly found: false; readonly segment: number; readonly reason: string } {
    let value = root;
    for (const [index, segment] of path.entries()) {
        if (typeof segment === 'number') {
            if (!Array.isArray(value)) return { found: false, segment: index, reason: 'requires an array' };
            if (!Object.hasOwn(value, segment)) return { found: false, segment: index, reason: 'is outside the observed array' };
            value = (value as readonly JsonValue[])[segment]!;
        } else {
            if (value === null || typeof value !== 'object' || Array.isArray(value))
                return { found: false, segment: index, reason: 'requires a JSON object' };
            if (!Object.hasOwn(value, segment)) return { found: false, segment: index, reason: 'is absent in the observed object' };
            value = (value as JsonObject)[segment]!;
        }
    }
    return { found: true, value };
}

export function refConsumerAllowed(consumers: readonly RefConsumer[] | undefined, target: RefConsumer): boolean {
    return consumers === undefined || consumers.some(entry => entry.appId === target.appId &&
        entry.instanceId === target.instanceId && entry.viewId === target.viewId && entry.viewInstanceId === target.viewInstanceId);
}
