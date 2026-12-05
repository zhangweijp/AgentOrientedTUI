import type { Issue } from '../errors.js';
import type { JsonObject, JsonValue } from './types.js';

export const MAX_SAFE_JSON_NUMBER = Number.MAX_SAFE_INTEGER;

/** C1 shared numeric domain: finite binary64 within safe integer magnitude. */
export function isSafeJsonNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_SAFE_JSON_NUMBER;
}

/** Reject lone UTF-16 surrogates while preserving valid pairs, controls and noncharacters. */
export function isWellFormedUnicode(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdfff) {
            if (code > 0xdbff) return false;
            const next = value.charCodeAt(i + 1);
            if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
            i++;
        }
    }
    return true;
}

/**
 * Sanitize diagnostic text to well-formed Unicode (replacing lone surrogates with U+FFFD)
 * and optionally truncate without splitting surrogate pairs.
 */
export function sanitizeDiagnosticText(value: string, maxUnits?: number, suffix = ''): string {
    if (maxUnits !== undefined && maxUnits <= 0) return '';
    const safeSuffix = suffix ? (isWellFormedUnicode(suffix) ? suffix : sanitizeDiagnosticText(suffix)) : '';
    if (maxUnits === undefined) {
        if (isWellFormedUnicode(value)) return value;
        let out = '';
        for (let i = 0; i < value.length; i++) {
            const code = value.charCodeAt(i);
            if (code >= 0xd800 && code <= 0xdfff) {
                const next = value.charCodeAt(i + 1);
                if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
                    out += value.slice(i, i + 2);
                    i++;
                } else {
                    out += '\uFFFD';
                }
            } else {
                out += value[i]!;
            }
        }
        return out;
    }
    if (value.length <= maxUnits && isWellFormedUnicode(value)) return value;
    const budget = maxUnits - safeSuffix.length;
    if (budget <= 0) return safeSuffix.length <= maxUnits ? safeSuffix : '';
    let out = '';
    let prefixForSuffix = '';
    let truncated = false;
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        let unit: string;
        if (code >= 0xd800 && code <= 0xdfff) {
            const next = value.charCodeAt(i + 1);
            if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
                unit = value.slice(i, i + 2);
                i++;
            } else {
                unit = '\uFFFD';
            }
        } else {
            unit = value[i]!;
        }
        if (out.length + unit.length > maxUnits) {
            truncated = true;
            break;
        }
        out += unit;
        if (out.length <= budget) prefixForSuffix = out;
    }
    return truncated ? prefixForSuffix + safeSuffix : out;
}

/** Sanitize diagnostic text to well-formed Unicode within a UTF-8 byte limit. */
export function boundedDiagnosticText(value: string, maxBytes: number): string {
    if (maxBytes <= 0) return '';
    const budget = maxBytes - 3;
    let out = '';
    let bytes = 0;
    let prefixForEllipsis = '';
    let truncated = false;
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        let unit: string;
        if (code >= 0xd800 && code <= 0xdfff) {
            const next = value.charCodeAt(i + 1);
            if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
                unit = value.slice(i, i + 2);
                i++;
            } else {
                unit = '\uFFFD';
            }
        } else {
            unit = value[i]!;
        }
        const size = utf8Size(unit);
        if (bytes + size > maxBytes) {
            truncated = true;
            break;
        }
        out += unit;
        bytes += size;
        if (budget >= 0 && bytes <= budget) prefixForEllipsis = out;
    }
    return truncated ? (budget >= 0 ? prefixForEllipsis + '…' : '') : out;
}

const snapshotError = Symbol.for('@aotui/core/snapshot-data-error');
const ownData = (value: object, key: PropertyKey): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
};

/** Parsing/normalization errors, never a business Tool error. */
export class SnapshotDataError extends Error implements Issue {
    readonly [snapshotError] = true;

    constructor(
        readonly code: string,
        readonly path: string,
        message: string,
        options?: ErrorOptions,
    ) {
        super(message, options);
        this.name = 'SnapshotDataError';
    }
}

export function isSnapshotDataError(value: unknown): value is SnapshotDataError {
    if (!(value instanceof Error) || ownData(value, snapshotError) !== true) return false;
    const code = ownData(value, 'code');
    const path = ownData(value, 'path');
    const message = ownData(value, 'message');
    return typeof code === 'string' && code.length > 0 && code.length <= 128 && /^[A-Za-z0-9_.-]+$/.test(code) &&
        typeof path === 'string' && path.length <= 16_384 &&
        typeof message === 'string' && message.length <= 8_192;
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
    /** Optional resource label for an additive, quantitative capacity diagnostic. */
    readonly capacityLabel?: string;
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

interface JsonCost { readonly nodes: number; readonly bytes: number; readonly depth: number }
type CapturedRoots = WeakMap<object, JsonCost | false>;

/** Both passes use the same limits and count each occurrence in their own budget. */
export function createFrameJsonCopiers(limits: JsonCopyLimits) {
    const roots: CapturedRoots = new WeakMap();
    return {
        capture: createJsonWalker(limits, true, false, undefined, undefined, { roots, record: true }),
        assemble: createJsonWalker(limits, true, false, undefined, undefined, { roots, record: false }),
    };
}

export function createJsonMeasurer(limits: JsonCopyLimits) {
    return createJsonWalker(limits, false);
}

/** Check a captured value against a narrower budget and report whether it is frozen and normalized for reuse. */
export function checkJsonLimits(input: unknown, limits: JsonCopyLimits): boolean {
    const ownership = { frozen: true };
    createJsonWalker(limits, false, false, undefined, ownership)(input);
    return ownership.frozen;
}

type WireLimits = JsonCopyLimits & { readonly maxCanonicalBytes: number };

export function copyWireJson(input: unknown, limits: WireLimits): JsonValue {
    return createJsonWalker(limits, true, false, limits.maxCanonicalBytes)(input);
}

/** Validate bounded JSON and report whether the checked tree is frozen and normalized. */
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
    ownership?: { frozen: boolean }, capture?: { roots: CapturedRoots; record: boolean }) {
    const ancestors = new Set<object>();
    let nodes = 0;
    let measuredBytes = 0;
    let measurement: { depth: number; reentered: boolean } | undefined;
    const captured = capture?.record === false ? capture.roots : undefined;
    const wire = maxWireBytes !== undefined;
    const byteLimit = maxWireBytes ?? limits.maxApproxBytes ?? Number.MAX_SAFE_INTEGER;
    function limitError(kind: 'bytes' | 'nodes' | 'depth', path: string, observed: number, reason?: string): never {
        const label = reason ?? (kind === 'bytes' ? (wire ? 'Encoded JSON exceeds the byte limit' : 'Approximate input byte budget exceeded')
            : kind === 'nodes' ? 'Node budget exceeded' : 'Depth budget exceeded');
        const unit = kind === 'bytes' ? (wire ? 'UTF-8 bytes' : 'approximate bytes') : kind === 'nodes' ? 'nodes' : 'levels';
        const limit = kind === 'bytes' ? byteLimit : kind === 'nodes' ? limits.maxNodes : limits.maxDepth;
        throw new JsonCopyLimitError(kind, path.length > 4096 ? sanitizeDiagnosticText(path, 4096, '…') : path, limits.capacityLabel === undefined ? label : limits.capacityLabel + ': ' + label +
            ' (limit ' + limit + ' ' + unit + '; required >= ' + observed + '); reduce data and retry.');
    }
    function reserve(bytes: number, path: string): void {
        measuredBytes += bytes;
        if (measuredBytes > byteLimit) {
            limitError('bytes', path, measuredBytes);
        }
    }
    function reserveNodes(count: number, path: string): void {
        if (!wire) reserve(count * (limits.nodeBytes ?? 2), path);
        nodes += count;
        if (nodes > limits.maxNodes) {
            limitError('nodes', path, nodes);
        }
    }
    function chargeString(value: string, path: string, key: boolean): void {
        if (!wire) {
            if (value.length > byteLimit) limitError('bytes', path, measuredBytes + value.length * 2 + (key ? 4 : 0),
                key ? 'Object key exceeds byte budget' : 'String exceeds input byte budget');
            reserve(value.length * 2 + (key ? 4 : 0), path);
            if (!isWellFormedUnicode(value))
                throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, key ? 'Expected well-formed Unicode object key' : 'Expected well-formed Unicode string');
            return;
        }
        const overhead = key ? 3 : 2; // quotes and, for a key, colon
        if (value.length + overhead > byteLimit - measuredBytes)
            limitError('bytes', path, measuredBytes + value.length + overhead, value.length > byteLimit
                ? key ? 'Object key exceeds byte budget' : 'String exceeds input byte budget' : undefined);
        const bytes = stringBytes(value, true, byteLimit - measuredBytes - overhead,
            () => limitError('bytes', path, byteLimit + 1),
            () => { throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, key ? 'Expected well-formed Unicode object key' : 'Expected well-formed Unicode string'); });
        reserve(bytes + overhead, path);
    }
    function walk(value: unknown, path: string, depth: number, cloneValue: boolean): JsonValue {
        const cost = cloneValue && captured && value !== null && typeof value === 'object' ? captured.get(value) : undefined;
        if (cost && cost.nodes <= limits.maxNodes - nodes && cost.bytes <= byteLimit - measuredBytes &&
            depth + cost.depth <= limits.maxDepth) {
            nodes += cost.nodes;
            measuredBytes += cost.bytes;
            return value as JsonValue;
        }
        if (measurement && depth > measurement.depth) measurement.depth = depth;
        reserveNodes(1, path);
        if (depth > limits.maxDepth) {
            limitError('depth', path, depth);
        }
        if (typeof value === 'string') {
            chargeString(value, path, false);
            return value;
        }
        if (value === null || typeof value === 'boolean') {
            if (wire) reserve(value === false ? 5 : 4, path);
            return value;
        }
        if (typeof value === 'number') {
            if (!isSafeJsonNumber(value)) {
                throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, 'Expected finite JSON number within safe magnitude');
            }
            reserve(wire ? JSON.stringify(value).length : 24, path);
            const negativeZero = Object.is(value, -0);
            if (ownership && negativeZero) ownership.frozen = false;
            return negativeZero ? 0 : value;
        }
        if (typeof value !== 'object') {
            throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, 'Expected finite JSON data');
        }
        if (ancestors.has(value)) {
            throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, 'Cyclic object reference');
        }
        if (ownership?.frozen && !freeze && !Object.isFrozen(value)) ownership.frozen = false;
        const array = Array.isArray(value);
        // Keep the frozen value on fallback, and traverse for the exact rejection location.
        const reuse = cost !== undefined;
        const copyChildren = cloneValue && !reuse;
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
                limitError('nodes', path, nodes + length);
            const keys = Reflect.ownKeys(value);
            if (keys.length - (array ? 1 : 0) > limits.maxNodes - nodes)
                limitError('nodes', path, nodes + keys.length - (array ? 1 : 0));
            if (keys.some(key => typeof key !== 'string')) {
                throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, 'Symbol properties are forbidden');
            }
            if (array) {
                if (keys.length !== length + 1) {
                    throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, 'Sparse array or extra properties');
                }
                if (wire) reserve(2 + Math.max(length - 1, 0), path);
                const result: JsonValue[] | undefined = copyChildren ? [] : undefined;
                for (let i = 0; i < length; i++) {
                    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
                    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
                        throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path + '[' + i + ']', 'Invalid array element');
                    }
                    const child = walk(descriptor.value, path + '[' + i + ']', depth + 1, copyChildren);
                    result?.push(child);
                }
                if (freeze) Object.freeze(value);
                return reuse ? value as JsonValue : result ? Object.freeze(result) : null;
            }
            if (wire) reserve(2 + Math.max(keys.length - 1, 0), path);
            const result: Record<string, JsonValue> | undefined = copyChildren ? Object.create(null) : undefined;
            for (const key of keys as string[]) {
                const descriptor = Object.getOwnPropertyDescriptor(value, key);
                chargeString(key, path, true);
                const diagnosticKey = sanitizeDiagnosticText(key, 129, '…');
                const fieldPath = path + '[' + JSON.stringify(diagnosticKey) + ']';
                if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
                    throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', fieldPath, 'Accessors/hidden properties are forbidden');
                }
                const child = walk(descriptor.value, fieldPath, depth + 1, copyChildren);
                if (result) Object.defineProperty(result, key, {
                    enumerable: true,
                    configurable: false,
                    writable: false,
                    value: child,
                });
            }
            if (freeze) Object.freeze(value);
            return reuse ? value as JsonValue : result ? Object.freeze(result) : null;
        } finally {
            ancestors.delete(value);
        }
    }
    const copy = (input: unknown) => walk(input, '$', 0, clone);
    if (!capture?.record) return Object.assign(copy, { bytes: () => measuredBytes, reserveNodes });
    return Object.assign((input: unknown) => {
        const enclosing = measurement;
        if (enclosing) enclosing.reentered = true;
        const startNodes = nodes, startBytes = measuredBytes;
        const current = { depth: 0, reentered: false };
        measurement = current;
        try {
            const value = copy(input);
            if (value !== null && typeof value === 'object') capture.roots.set(value, current.reentered ? false : {
                nodes: nodes - startNodes, bytes: measuredBytes - startBytes, depth: current.depth,
            });
            return value;
        } finally { measurement = enclosing; }
    }, { bytes: () => measuredBytes, reserveNodes(count: number, path: string) {
        if (measurement) measurement.reentered = true;
        reserveNodes(count, path);
    } });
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

function stringBytes(value: string, quoted: boolean, budget = Infinity,
    exceeded?: () => never, invalidUnicode?: () => never): number {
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
            else if (invalidUnicode) invalidUnicode();
            else bytes += quoted ? 6 : 3;
        } else bytes += 3;
        if (bytes > budget) exceeded?.();
    }
    return bytes;
}
