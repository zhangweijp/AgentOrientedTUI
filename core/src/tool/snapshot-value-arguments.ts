import { checkJsonLimits, JsonCopyLimitError, measureJson } from '../snapshot/json.js';
import { EXECUTION_ALLOCATION_LIMITS, INVOCATION_INPUT_LIMITS, refKey } from '../snapshot/snapshot-support.js';
import type { JsonObject, JsonValue, StoredSnapshot } from '../snapshot/types.js';
import { fullParameterPath, type ToolParameterContract } from './tool-parameters.js';
import type { RefConsumer, RefGrant } from '../invocation/app-interaction-types.js';
import { parseRefAddress, parseRefTarget } from './ref-parameters.js';
import { formatRefPath, readRefPath, refConsumerAllowed, type RefPath, type RefAddress } from './ref-path.js';

export type SelectedRefGrant = Readonly<RefGrant & { viewInstanceId: string }>;
export interface RefArgumentSource {
    readonly snapshot: StoredSnapshot;
    /** Identity of the adopted sample of this Snapshot. */
    readonly snapshotId: string;
    /** The adopted grants, keyed by their viewId + '.' + refId. */
    readonly refs: ReadonlyMap<string, SelectedRefGrant>;
}
export interface SnapshotValueRefSource extends RefAddress {
    readonly appId: StoredSnapshot['appId'];
    readonly address: string;
    readonly instanceId: string;
    readonly viewInstanceId: string;
    readonly snapshotId: string;
    readonly targetPath: RefPath;
    readonly value: JsonValue;
}

export function refSelectionKey(viewId: string, refId: string): string {
    return viewId + '.' + refId;
}

export function grantedRefDescriptor(source: RefArgumentSource, grant: SelectedRefGrant) {
    const key = refKey(grant.viewId, grant.viewInstanceId, grant.refId);
    const refs = source.snapshot.refs;
    return Object.hasOwn(refs, key) ? refs[key] : undefined;
}

function comparePaths(left: RefPath, right: RefPath): number {
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const a = left[index]!, b = right[index]!;
        if (a === b) continue;
        if (typeof a !== typeof b) return typeof a === 'number' ? -1 : 1;
        return a < b ? -1 : 1;
    }
    return left.length - right.length;
}

export function normalizeRefSlots(slots: readonly JsonValue[], maxBytes: number) {
    const paths: RefPath[] = [];
    let charge = INVOCATION_INPUT_LIMITS.nodeBytes;
    for (const [index, slot] of slots.entries()) {
        const field = '$.refSlots[' + index + ']';
        if (typeof slot !== 'string') return rejected('INVOCATION_INVALID', 'Supply a string path relative to args.', field);
        const path = parseRefTarget(slot, INVOCATION_INPUT_LIMITS.maxDepth);
        if (!path) return rejected('TOOL_INVALID_ARGS', 'Supply a valid property path relative to args.', field);
        charge += measureJson(path, { ...INVOCATION_INPUT_LIMITS, maxApproxBytes: maxBytes - charge });
        paths.push(path);
    }
    paths.sort(comparePaths);
    for (let index = 1; index < paths.length; index++) {
        const parent = paths[index - 1]!, child = paths[index]!;
        if (parent.length <= child.length && parent.every((part, position) => part === child[position]))
            return rejected('TOOL_INVALID_ARGS', 'Ref slots must be unique and cannot overlap.', argumentPath(child));
    }
    return { status: 'normalized' as const, slots: Object.freeze(paths), charge };
}

/** Resolve captured argument paths against the original adopted Snapshot data. */
export function prepareViewTypeParameters(
    sources: ReadonlyMap<string, RefArgumentSource>, receiver: RefConsumer, contract: ToolParameterContract, args: JsonObject,
    refSlots: readonly RefPath[] = [],
    admit: (effective: JsonObject, sourceCharge: number) => void = effective => checkJsonLimits(effective, EXECUTION_ALLOCATION_LIMITS),
) {
    const refSources: SnapshotValueRefSource[] = [];
    let remainingExpansion = EXECUTION_ALLOCATION_LIMITS.maxApproxBytes;
    let sourceCharge = 0;

    function resolve(value: JsonValue, slot: RefPath): JsonValue {
        const address = typeof value === 'string' ? parseRefAddress(value) : undefined;
        if (!address || typeof value !== 'string') fail('TOOL_INVALID_ARGS', 'Supply a bare app_id.view_id.ref_id address for this Ref slot.', slot);
        const { appId, viewId, refId, path } = address;
        const origin = sources.get(appId);
        if (!origin || origin.snapshot.appId !== appId) fail('REF_NOT_VISIBLE', 'Choose a Ref from an App in this turn.', slot);
        const owner = origin.refs.get(refSelectionKey(viewId, refId));
        if (!owner || !refConsumerAllowed(owner.consumers, receiver))
            fail('REF_NOT_VISIBLE', 'Choose a Ref granted to the receiving View in this turn.', slot);
        const ref = grantedRefDescriptor(origin, owner);
        if (!ref) fail('REF_NOT_VISIBLE', 'Choose a Ref granted to the receiving View in this turn.', slot);
        const selected = readRefPath(ref.value, path);
        if (!selected.found) fail('REF_TARGET_UNSUPPORTED', 'Ref path segment ' + (selected.segment + 1) + ' ' + selected.reason + '.', slot);
        const metadata = { ...address, appId: origin.snapshot.appId, address: value, instanceId: origin.snapshot.instanceId,
            snapshotId: origin.snapshotId, viewInstanceId: owner.viewInstanceId, targetPath: slot };
        const bytes = measureJson(metadata, { ...EXECUTION_ALLOCATION_LIMITS, maxApproxBytes: remainingExpansion });
        sourceCharge += bytes;
        remainingExpansion -= bytes;
        // Charge the selected value at every occurrence, including shared immutable values.
        remainingExpansion -= measureJson(selected.value, { ...EXECUTION_ALLOCATION_LIMITS, maxApproxBytes: remainingExpansion });
        refSources.push(Object.freeze({ ...metadata, value: selected.value }));
        return selected.value;
    }

    // Sorted, non-overlapping paths let each changed ancestor be copied once per
    // occurrence. A shared JSON object in a different branch keeps its old value.
    function expand(original: JsonValue, start: number, end: number, depth: number): JsonValue {
        const target = refSlots[start]!;
        if (depth === target.length) return resolve(original, target);
        const list = Array.isArray(original);
        if (!original || typeof original !== 'object')
            fail('TOOL_INVALID_ARGS', 'Ref slot must select an existing own property or array element.', target);
        const result = list ? original.slice() : { ...original };
        for (let index = start; index < end;) {
            const slot = refSlots[index]!;
            const part = slot[depth]!;
            if ((typeof part === 'number') !== list || !Object.hasOwn(original, part))
                fail('TOOL_INVALID_ARGS', 'Ref slot must select an existing own property or array element.', slot);
            let next = index + 1;
            while (next < end && refSlots[next]![depth] === part) next++;
            if (typeof part === 'number') {
                (result as JsonValue[])[part] = expand((original as readonly JsonValue[])[part]!, index, next, depth + 1);
            } else {
                const value = expand((original as JsonObject)[part]!, index, next, depth + 1);
                Object.defineProperty(result, part, { value, enumerable: true });
            }
            index = next;
        }
        return Object.freeze(result);
    }

    try {
        const effective = refSlots.length ? expand(args, 0, refSlots.length, 0) as JsonObject : args;
        admit(effective, sourceCharge);
        const result = contract.validateResolvedInput(effective);
        if (result.ok) return Object.freeze({ status: 'prepared' as const, effectiveArgs: result.value, refSources: Object.freeze(refSources), sourceCharge });
        if (result.code === 'PARAMETER_INPUT_CAPACITY')
            return rejected('REF_ARGUMENT_BUDGET_EXCEEDED',
                `Combined business parameters exceed the ${EXECUTION_ALLOCATION_LIMITS.maxApproxBytes} approx B / ${EXECUTION_ALLOCATION_LIMITS.maxNodes} nodes / ${EXECUTION_ALLOCATION_LIMITS.maxDepth} depth execution limit. Pass smaller arguments or fewer Ref expansions.`, '$.args');
        const diagnostic = result.diagnostics[0];
        const path = diagnostic && fullParameterPath(diagnostic);
        const selectedRef = refSources.some(ref => {
            const target = '$' + formatRefPath(ref.targetPath);
            return path === target || path?.startsWith(target + '.') || path?.startsWith(target + '[');
        });
        return rejected(selectedRef ? 'REF_VALUE_UNSUPPORTED' : 'TOOL_INVALID_ARGS',
            diagnostic?.message ?? 'Effective parameters do not match the contract.',
            diagnostic?.path === undefined ? undefined : ('$.args' + diagnostic.path.slice(1)).slice(0, 512));
    } catch (error) {
        if (error instanceof JsonCopyLimitError) {
            const used = EXECUTION_ALLOCATION_LIMITS.maxApproxBytes - remainingExpansion;
            const detail = error.limit === 'bytes'
                ? `${EXECUTION_ALLOCATION_LIMITS.maxApproxBytes} approx B execution limit (used ${used} approx B, remaining ${remainingExpansion} approx B; required >= ${EXECUTION_ALLOCATION_LIMITS.maxApproxBytes + 1} approx B)`
                : error.limit === 'nodes'
                    ? `${EXECUTION_ALLOCATION_LIMITS.maxNodes} JSON node execution limit (required >= ${EXECUTION_ALLOCATION_LIMITS.maxNodes + 1} nodes)`
                    : `${EXECUTION_ALLOCATION_LIMITS.maxDepth} JSON depth execution limit (required >= ${EXECUTION_ALLOCATION_LIMITS.maxDepth + 1} levels)`;
            return rejected('REF_ARGUMENT_BUDGET_EXCEEDED',
                `Combined business parameters exceed the ${detail}. Pass smaller arguments or fewer Ref expansions.`, '$.args');
        }
        if (!(error instanceof BindingIssue)) throw error;
        return rejected(error.code, error.message, error.path);
    }
}

class BindingIssue extends Error {
    constructor(readonly code: string, message: string, readonly path: string) { super(message); }
}
function argumentPath(slot: RefPath) {
    return ('$.args' + formatRefPath(slot)).slice(0, 512);
}
function fail(code: string, message: string, slot: RefPath): never {
    throw new BindingIssue(code, message, argumentPath(slot));
}
function rejected(code: string, message: string, path?: string) {
    return Object.freeze({ status: 'rejected' as const, issue: Object.freeze({ code, message, ...(path === undefined ? {} : { path }) }) });
}
