import type { Issue } from '../errors.js';
import type { JsonObject, JsonValue } from './types.js';

const snapshotError = Symbol.for('@aotui/core/snapshot-data-error');

/** Parsing/normalization errors, never a business Tool error. */
export class SnapshotDataError extends Error implements Issue {
    readonly [snapshotError] = true;

    constructor(
        readonly code: string,
        readonly path: string,
        message: string,
    ) {
        super(message);
        this.name = 'SnapshotDataError';
    }
}

export function isSnapshotDataError(value: unknown): value is SnapshotDataError {
    return value instanceof Error && Object.getOwnPropertyDescriptor(value, snapshotError)?.value === true;
}

/** Internal reason for a strict JSON copy budget rejection. */
export class JsonCopyLimitError extends SnapshotDataError {
    constructor(readonly limit: 'bytes' | 'nodes' | 'depth', path: string, message: string) {
        super('SNAPSHOT_SERIALIZATION_ERROR', path, message);
    }
}

export interface JsonCopyLimits {
    readonly maxDepth: number;
    readonly maxNodes: number;
    readonly maxApproxBytes?: number;
    readonly nodeBytes?: number;
}

/**
 * Copy instead of freezing developer-owned objects. Strict JSON data only:
 * no getters, symbols, class instances, sparse arrays, cycles or non-finite numbers.
 * A shared subobject is valid (copied twice); only ancestor cycles are rejected.
 * Security note: an untrusted Proxy may execute traps before it is rejected.
 * This is a data contract, not a hostile-JavaScript isolation boundary.
 */
export function copyJson(input: unknown, limits: JsonCopyLimits): JsonValue {
    return createJsonCopier(limits)(input);
}

export function sameJson(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
    if (left === right) return true;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
    if (Array.isArray(left) !== Array.isArray(right)) return false;
    const a: JsonObject = left as JsonObject;
    const b: JsonObject = right as JsonObject;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length &&
        keys.every(key => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
}

/** Several values in the same candidate can share the existing copy budget. */
export function createJsonCopier(limits: JsonCopyLimits) {
    return createJsonWalker(limits, true);
}

export function createJsonMeasurer(limits: JsonCopyLimits) {
    return createJsonWalker(limits, false);
}

/** Check a captured value against a narrower budget without building a second tree. */
export function checkJsonLimits(input: unknown, limits: JsonCopyLimits): boolean {
    const ownership = { frozen: true };
    createJsonWalker(limits, false, false, undefined, ownership)(input);
    return ownership.frozen;
}

type WireLimits = JsonCopyLimits & { readonly maxCanonicalBytes: number };

export function copyWireJson(input: unknown, limits: WireLimits): JsonValue {
    return createWireJsonCopier(limits)(input);
}

/** Capture several values under one cumulative encoded JSON budget. */
export function createWireJsonCopier(limits: WireLimits): (input: unknown) => JsonValue {
    return createJsonWalker(limits, true, false, limits.maxCanonicalBytes);
}

/** Validate bounded JSON and report whether the checked tree is frozen. */
export function checkWireJson(input: unknown, limits: WireLimits, freeze = false): boolean {
    const ownership = { frozen: true };
    createJsonWalker(limits, false, freeze, limits.maxCanonicalBytes, ownership)(input);
    return ownership.frozen;
}

export function measureWireJson(input: unknown, limits: WireLimits): number {
    const measure = createJsonWalker(limits, false, false, limits.maxCanonicalBytes);
    measure(input);
    return measure.bytes();
}

export function measureJson(input: unknown, limits: JsonCopyLimits): number {
    const measure = createJsonMeasurer(limits);
    measure(input);
    return measure.bytes();
}

function createJsonWalker(limits: JsonCopyLimits, clone: boolean, freeze = false, maxWireBytes?: number,
    ownership?: { frozen: boolean }) {
    const ancestors = new Set<object>();
    let nodes = 0;
    let measuredBytes = 0;
    const wire = maxWireBytes !== undefined;
    const byteLimit = maxWireBytes ?? limits.maxApproxBytes ?? Number.MAX_SAFE_INTEGER;
    function reserve(bytes: number, path: string): void {
        measuredBytes += bytes;
        if (measuredBytes > byteLimit) {
            throw new JsonCopyLimitError('bytes', path, wire ? 'Encoded JSON exceeds the byte limit' : 'Approximate input byte budget exceeded');
        }
    }
    function reserveNodes(count: number, path: string): void {
        if (!wire) reserve(count * (limits.nodeBytes ?? 2), path);
        nodes += count;
        if (nodes > limits.maxNodes) {
            throw new JsonCopyLimitError('nodes', path, 'Node budget exceeded');
        }
    }
    function walk(value: unknown, path: string, depth: number): JsonValue {
        reserveNodes(1, path);
        if (depth > limits.maxDepth) {
            throw new JsonCopyLimitError('depth', path, 'Depth budget exceeded');
        }
        if (typeof value === 'string') {
            if (value.length > byteLimit) {
                throw new JsonCopyLimitError('bytes', path, 'String exceeds input byte budget');
            }
            reserve(wire ? jsonStringBytes(value) : value.length * 2, path);
            return value;
        }
        if (value === null || typeof value === 'boolean') {
            if (wire) reserve(value === false ? 5 : 4, path);
            return value;
        }
        if (typeof value === 'number' && Number.isFinite(value)) {
            reserve(wire ? JSON.stringify(value).length : 24, path);
            return Object.is(value, -0) ? 0 : value;
        }
        if (typeof value !== 'object') {
            throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, 'Expected finite JSON data');
        }
        if (ancestors.has(value)) {
            throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, 'Cyclic object reference');
        }
        if (ownership?.frozen && !freeze && !Object.isFrozen(value)) ownership.frozen = false;
        const array = Array.isArray(value);
        const prototype = Object.getPrototypeOf(value);
        if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
            throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, 'Expected plain JSON object/array');
        }
        ancestors.add(value);
        try {
            // A dense array has at least one node per element. Reject impossible
            // input before enumerating/materializing its property descriptors.
            const length = array ? (value as unknown[]).length : 0;
            if (array && length > limits.maxNodes - nodes)
                throw new JsonCopyLimitError('nodes', path, 'Node budget exceeded');
            const keys = Reflect.ownKeys(value);
            if (keys.length - (array ? 1 : 0) > limits.maxNodes - nodes)
                throw new JsonCopyLimitError('nodes', path, 'Node budget exceeded');
            if (keys.some(key => typeof key !== 'string')) {
                throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, 'Symbol properties are forbidden');
            }
            if (array) {
                if (keys.length !== length + 1) {
                    throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, 'Sparse array or extra properties');
                }
                if (wire) reserve(2 + Math.max(length - 1, 0), path);
                const result: JsonValue[] | undefined = clone ? [] : undefined;
                for (let i = 0; i < length; i++) {
                    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
                    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
                        throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path + '[' + i + ']', 'Invalid array element');
                    }
                    const child = walk(descriptor.value, path + '[' + i + ']', depth + 1);
                    result?.push(child);
                }
                if (freeze) Object.freeze(value);
                return result ? Object.freeze(result) : null;
            }
            if (wire) reserve(2 + Math.max(keys.length - 1, 0), path);
            const result: Record<string, JsonValue> | undefined = clone ? Object.create(null) : undefined;
            for (const key of keys as string[]) {
                if (key.length > byteLimit) {
                    throw new JsonCopyLimitError('bytes', path, 'Object key exceeds byte budget');
                }
                const descriptor = Object.getOwnPropertyDescriptor(value, key);
                reserve(wire ? jsonStringBytes(key) + 1 : key.length * 2 + 4, path);
                const diagnosticKey = key.length > 128 ? key.slice(0, 128) + '…' : key;
                const fieldPath = path + '[' + JSON.stringify(diagnosticKey) + ']';
                if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
                    throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', fieldPath, 'Accessors/hidden properties are forbidden');
                }
                const child = walk(descriptor.value, fieldPath, depth + 1);
                if (result) Object.defineProperty(result, key, {
                    enumerable: true,
                    configurable: false,
                    writable: false,
                    value: child,
                });
            }
            if (freeze) Object.freeze(value);
            return result ? Object.freeze(result) : null;
        } finally {
            ancestors.delete(value);
        }
    }
    return Object.assign((input: unknown) => walk(input, '$', 0), { bytes: () => measuredBytes, reserveNodes });
}

/** Lossless canonical encoding of *strict* JSON data (object field order normalized). */
export function canonicalJson(value: JsonValue): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    const record = value as Readonly<Record<string, JsonValue>>;
    return '{' + Object.keys(record).sort().map(
        key => JSON.stringify(key) + ':' + canonicalJson(record[key]!),
    ).join(',') + '}';
}

export function utf8Size(value: string): number {
    return stringBytes(value, false);
}

function jsonStringBytes(value: string): number {
    return stringBytes(value, true) + 2;
}

function stringBytes(value: string, quoted: boolean): number {
    let bytes = 0;
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code < 0x80) {
            if (quoted && (code === 0x22 || code === 0x5c || code < 0x20))
                bytes += code >= 0x20 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
            else bytes++;
        } else if (code < 0x800) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdfff) {
            const next = value.charCodeAt(i + 1);
            if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; }
            else bytes += quoted ? 6 : 3;
        } else bytes += 3;
    }
    return bytes;
}

/** For diagnostics only. Equality and authorization compare canonical data, not this hash. */
export function diagnosticDigest(bytes: Uint8Array): string {
    let hi = 0xcbf29ce4;
    let lo = 0x84222325;
    for (let i = 0; i < bytes.length; i++) {
        lo = (lo ^ bytes[i]!) >>> 0;
        const t0 = (lo & 0xffff) * 0x1b3;
        const t1 = (lo >>> 16) * 0x1b3 + (t0 >>> 16);
        hi = (Math.imul(hi, 0x1b3) + (lo << 8) + (t1 >>> 16)) >>> 0;
        lo = ((t1 << 16) | (t0 & 0xffff)) >>> 0;
    }
    return 'fnv1a64:' + hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}
