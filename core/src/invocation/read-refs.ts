import { checkWireJson, JsonCopyLimitError } from '../snapshot/json.js';
import { REF_READ_ADDRESS_LIMITS, REF_READ_RESULT_LIMITS } from '../snapshot/snapshot-support.js';
import { originalViewContext } from '../snapshot/store.js';
import type { JsonObject, StoredRef } from '../snapshot/types.js';
import { parseRefAddress } from '../tool/ref-parameters.js';
import { readRefPath, type RefAddress, type RefPath } from '../tool/ref-path.js';
import { grantedRefDescriptor, refSelectionKey, type RefArgumentSource } from '../tool/snapshot-value-arguments.js';
import type { InspectRefMode, InspectRefResult, Issue, RefValue, ReadRefsResult } from './app-interaction-types.js';

const hidden: Issue = Object.freeze({ code: 'REF_NOT_VISIBLE', message: 'Choose a published Ref from a selected page in this turn.' });
function refReadCapacity(scope: string, limits: { maxCanonicalBytes: number; maxNodes: number; maxDepth: number }, error?: unknown, observed?: number): Issue {
    const kind = error instanceof JsonCopyLimitError ? error.limit : undefined;
    const bound = kind === 'bytes' ? `${limits.maxCanonicalBytes} B compact UTF-8 limit (required >= ${limits.maxCanonicalBytes + 1} B)`
        : kind === 'nodes' ? `${limits.maxNodes} JSON node limit (required >= ${observed ?? limits.maxNodes + 1} nodes)`
            : kind === 'depth' ? `${limits.maxDepth} JSON depth limit (required >= ${limits.maxDepth + 1} levels)`
                : observed !== undefined
                    ? `${limits.maxNodes} JSON node limit (received >= ${observed})`
                    : `${limits.maxCanonicalBytes} B compact UTF-8 / ${limits.maxNodes} nodes / ${limits.maxDepth} depth limit`;
    return Object.freeze({ code: 'REF_READ_CAPACITY', message: `${scope} exceeds the ${bound}. Supply fewer or smaller selections.` });
}
const rejected = (issue: Issue) => Object.freeze({ status: 'rejected' as const, issue: Object.freeze(issue) });
const root: RefPath = Object.freeze([]);

type Sources = ReadonlyMap<string, RefArgumentSource>;

function invalidAddresses(index?: number) {
    return rejected(index === undefined ? {
        code: 'REF_INSPECTION_INVALID', message: 'Supply an array of bare app_id.view_id.ref_id addresses.',
    } : {
        code: 'REF_INSPECTION_INVALID', message: 'Supply a bare app_id.view_id.ref_id address.',
        path: '$.addresses[' + index + ']',
    });
}

function selectedRef(source: RefArgumentSource, { viewId, refId }: RefAddress) {
    const grant = source.refs.get(refSelectionKey(viewId, refId));
    return grant ? grantedRefDescriptor(source, grant) : undefined;
}

function readValue(original: StoredRef, path: RefPath) {
    const value = readRefPath(original.value, path);
    return value.found ? Object.freeze({ status: 'ready' as const, value: value.value }) : rejected(hidden);
}

export type RefReadGate = (receiver: Readonly<{ appId: string; instanceId: string; viewId: string;
    viewInstanceId: string; refId: string; path: RefPath }>, context?: JsonObject) => Issue | undefined;

export function inspectTurnRef(sources: Sources, address: string, mode: InspectRefMode, beforeRead?: RefReadGate): InspectRefResult {
    const parsed = parseRefAddress(address);
    if (!parsed || (mode !== 'schema' && mode !== 'value')) return rejected({
        code: 'REF_INSPECTION_INVALID', message: 'Supply a bare app_id.view_id.ref_id address and schema or value mode.',
    });
    const source = sources.get(parsed.appId);
    const original = source && selectedRef(source, parsed);
    if (!source || !original) return rejected(hidden);
    if (beforeRead) {
        const issue = beforeRead({ ...parsed, instanceId: source.snapshot.instanceId, viewInstanceId: original.ownerViewInstanceId },
            originalViewContext(source.snapshot, parsed.viewId));
        if (issue) return rejected(issue);
    }
    if (mode === 'value') return readValue(original, parsed.path);
    return Object.freeze({ status: 'ready' as const, schema: original.valueSchema, path: parsed.path });
}

function captureAddresses(input: readonly string[]) {
    const strings: string[] = [];
    let index: number | undefined;
    try {
        if (!Array.isArray(input)) return invalidAddresses();
        const length: unknown = Object.getOwnPropertyDescriptor(input, 'length')?.value;
        if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return invalidAddresses();
        if (length >= REF_READ_ADDRESS_LIMITS.maxNodes) return rejected(refReadCapacity('Ref address list', REF_READ_ADDRESS_LIMITS, undefined, length + 1));
        for (index = 0; index < length; index++) {
            const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
            if (!descriptor?.enumerable || !('value' in descriptor) || typeof descriptor.value !== 'string') return invalidAddresses(index);
            strings.push(descriptor.value);
        }
    } catch { return invalidAddresses(index); }
    try { checkWireJson(strings, REF_READ_ADDRESS_LIMITS); }
    catch (error) { return rejected(refReadCapacity('Ref address list', REF_READ_ADDRESS_LIMITS, error)); }
    const requested: RefAddress[] = [];
    for (const [index, address] of strings.entries()) {
        const parsed = parseRefAddress(address);
        if (!parsed) return invalidAddresses(index);
        requested.push(parsed);
    }
    return requested;
}

export function readTurnRefs(sources: Sources, addresses?: readonly string[]): ReadRefsResult {
    const refs: RefValue[] = [];
    if (addresses === undefined) {
        for (const source of sources.values()) {
            for (const grant of source.refs.values()) {
                const original = grantedRefDescriptor(source, grant);
                if (!original) return rejected(hidden);
                // Every result row consumes at least one JSON node.
                if (refs.length >= REF_READ_RESULT_LIMITS.maxNodes) return rejected(refReadCapacity('Ref read result', REF_READ_RESULT_LIMITS, undefined, refs.length + 1));
                refs.push(Object.freeze({ appId: source.snapshot.appId, viewId: grant.viewId, refId: grant.refId, path: root, value: original.value }));
            }
        }
    } else {
        const requested = captureAddresses(addresses);
        if (!Array.isArray(requested)) return requested;
        const seen = new Set<string>();
        for (const address of requested) {
            const source = sources.get(address.appId);
            if (!source) return rejected(hidden);
            const original = selectedRef(source, address);
            if (!original) return rejected(hidden);
            const value = readValue(original, address.path);
            if (value.status === 'rejected') return value;
            const key = JSON.stringify([address.appId, address.viewId, address.refId, ...address.path]);
            if (seen.has(key)) continue;
            seen.add(key);
            refs.push(Object.freeze({ ...address, appId: source.snapshot.appId, value: value.value }));
        }
    }
    const result = Object.freeze({ status: 'ready' as const, refs: Object.freeze(refs) });
    try { checkWireJson(result, REF_READ_RESULT_LIMITS); }
    catch (error) { return rejected(refReadCapacity('Ref read result', REF_READ_RESULT_LIMITS, error)); }
    return result;
}
