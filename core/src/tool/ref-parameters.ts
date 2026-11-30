import { utf8Size } from '../snapshot/json.js';
import { isInstanceName, isRefId } from '../snapshot/types.js';
import { MAX_REF_ADDRESS_BYTES, MAX_REF_PATH_SEGMENTS, type RefAddress } from './ref-path.js';

const addressRoot = /^\$ref\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\.([A-Za-z_][A-Za-z0-9_]*)/;
const loneSurrogate = /[\uD800-\uDFFF]/u;

export function parseRefAddress(address: string): RefAddress | undefined {
    if (typeof address !== 'string' || address.length > MAX_REF_ADDRESS_BYTES ||
        loneSurrogate.test(address) || utf8Size(address) > MAX_REF_ADDRESS_BYTES) return;
    const root = addressRoot.exec(address);
    if (!root) return;
    const [, appId, viewId, refId] = root;
    if (!isInstanceName(appId) || !isInstanceName(viewId) || !isRefId(refId)) return;

    // Sticky matches consume exactly one complete segment at the current offset.
    const segment = /\.([A-Za-z_$][A-Za-z0-9_$]*)|\[(0|[1-9][0-9]*)\]|\[("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9A-Fa-f]{4}))*")\]/y;
    const path: (string | number)[] = [];
    segment.lastIndex = root[0].length;
    while (segment.lastIndex < address.length) {
        if (path.length >= MAX_REF_PATH_SEGMENTS) return;
        const part = segment.exec(address);
        if (!part) return;
        if (part[1] !== undefined) path.push(part[1]);
        else if (part[2] !== undefined) {
            const index = Number(part[2]);
            if (!Number.isSafeInteger(index)) return;
            path.push(index);
        } else {
            const key: string = JSON.parse(part[3]!);
            if (loneSurrogate.test(key)) return;
            path.push(key);
        }
    }
    return Object.freeze({ appId, viewId, refId, path: Object.freeze(path) });
}
