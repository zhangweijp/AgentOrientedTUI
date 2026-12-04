import { utf8Size } from '../snapshot/json.js';
import { isInstanceName, isRefId } from '../snapshot/types.js';
import { MAX_REF_ADDRESS_BYTES, MAX_REF_PATH_SEGMENTS, type RefAddress, type RefPath } from './ref-path.js';

const addressRoot = /^([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\.([A-Za-z_][A-Za-z0-9_]*)/;
const argumentRoot = /^[A-Za-z_$][A-Za-z0-9_$]*/;
const loneSurrogate = /[\uD800-\uDFFF]/u;

function quotedKey(input: string, start: number) {
    if (input[start] !== '[' || input[start + 1] !== '"') return;
    for (let index = start + 2; index < input.length; index++) {
        const character = input[index];
        if (character === '\\') {
            index++;
        } else if (character === '"') {
            if (input[index + 1] !== ']') return;
            try {
                const key: string = JSON.parse(input.slice(start + 1, index + 1));
                if (!loneSurrogate.test(key)) return { key, end: index + 2 };
            } catch { /* A quoted key must be a JSON string. */ }
            return;
        }
    }
}

function scanPath(input: string, offset: number, path: (string | number)[], maxSegments: number): RefPath | undefined {
    // Sticky matches consume exactly one complete segment at the current offset.
    const segment = /\.([A-Za-z_$][A-Za-z0-9_$]*)|\[(0|[1-9][0-9]*)\]/y;
    while (offset < input.length) {
        if (path.length >= maxSegments) return;
        segment.lastIndex = offset;
        const part = segment.exec(input);
        if (part) {
            if (part[1] !== undefined) path.push(part[1]);
            else {
                const index = Number(part[2]);
                if (!Number.isSafeInteger(index)) return;
                path.push(index);
            }
            offset = segment.lastIndex;
        } else {
            const quoted = quotedKey(input, offset);
            if (!quoted) return;
            path.push(quoted.key);
            offset = quoted.end;
        }
    }
    return Object.freeze(path);
}

export function parseRefAddress(address: string): RefAddress | undefined {
    if (typeof address !== 'string' || address.length > MAX_REF_ADDRESS_BYTES ||
        loneSurrogate.test(address) || utf8Size(address) > MAX_REF_ADDRESS_BYTES) return;
    const root = addressRoot.exec(address);
    if (!root) return;
    const [, appId, viewId, refId] = root;
    if (!isInstanceName(appId) || !isInstanceName(viewId) || !isRefId(refId)) return;
    const path = scanPath(address, root[0].length, [], MAX_REF_PATH_SEGMENTS);
    if (path) return Object.freeze({ appId, viewId, refId, path });
}

/** The first segment names a property of the business argument object. */
export function parseRefTarget(slot: string, maxSegments: number): RefPath | undefined {
    const root = argumentRoot.exec(slot);
    if (root) return scanPath(slot, root[0].length, [root[0]], maxSegments);
    const quoted = quotedKey(slot, 0);
    if (quoted) return scanPath(slot, quoted.end, [quoted.key], maxSegments);
}
