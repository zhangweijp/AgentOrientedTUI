import { checkJsonLimits, JsonCopyLimitError, measureJson } from '../snapshot/json.js';
import { EXECUTION_ALLOCATION_LIMITS, REF_SOURCE_ESTIMATE_BYTES, refKey } from '../snapshot/snapshot-support.js';
import type { JsonObject, JsonValue, RefScope, StoredSnapshot } from '../snapshot/types.js';
import type { ToolParameterContract } from './tool-parameters.js';
import type { RefConsumer, RefGrant, RefSlot } from '../invocation/app-interaction-types.js';
import { parseRefAddress } from './ref-parameters.js';
import { isArrayElementPath, readRefPath, refConsumerAllowed, refPath, scopeAllows,
    type LocalRefUse, type RefAddress } from './ref-path.js';

export type SelectedRefGrant = Readonly<RefGrant & { viewInstanceId: string }>;
export interface RefArgumentSource {
    readonly snapshot: StoredSnapshot;
    /** Identity of the adopted sample of this Snapshot. */
    readonly snapshotId: string;
    /** The adopted grants, keyed by their viewId + '.' + refId. */
    readonly refs: ReadonlyMap<string, SelectedRefGrant>;
}
export interface SnapshotValueRefSource extends LocalRefUse, RefAddress {
    readonly appId: StoredSnapshot['appId'];
    readonly address: string;
    readonly refType?: string;
    readonly scope: RefScope;
    readonly instanceId: string;
    readonly snapshotId: string;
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

function schemaObject(value: JsonValue | undefined): JsonObject | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

export function normalizeRefSlots(slots: readonly RefSlot[]) {
    for (const slot of slots) {
        if (slot.index !== undefined && (!Number.isSafeInteger(slot.index) || slot.index < 0))
            return rejected('TOOL_INVALID_ARGS', 'Ref slot index must be a non-negative safe integer.', refPath(slot.param, slot.index));
    }
    // String comparison follows the same UTF-16 key order as canonicalJson.
    const sorted = [...slots].sort((left, right) => {
        if (left.param !== right.param) return left.param < right.param ? -1 : 1;
        return (left.index ?? -1) - (right.index ?? -1);
    });
    let previous: RefSlot | undefined;
    for (const slot of sorted) {
        if (previous?.param === slot.param && (previous.index === undefined || previous.index === slot.index))
            return rejected('TOOL_INVALID_ARGS', 'Ref slots must be unique and cannot overlap.', refPath(slot.param, slot.index));
        previous = slot;
    }
    return { status: 'normalized' as const, slots: Object.freeze(sorted) };
}

/** Resolve complete argument slots against the original adopted Snapshot data. */
export function prepareViewTypeParameters(
    sources: ReadonlyMap<string, RefArgumentSource>, receiver: RefConsumer, contract: ToolParameterContract, args: JsonObject,
    refSlots: readonly RefSlot[] = [],
    admit: (effective: JsonObject) => void = effective => checkJsonLimits(effective, EXECUTION_ALLOCATION_LIMITS),
) {
    const refSources: SnapshotValueRefSource[] = [];
    let remainingExpansion = EXECUTION_ALLOCATION_LIMITS.maxApproxBytes;

    function resolve(value: JsonValue, slot: RefSlot, expectedType?: JsonValue): JsonValue {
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
        const { scope } = ref;
        const { instanceId } = origin.snapshot;
        if (!scopeAllows(scope, owner.viewInstanceId, receiver.viewInstanceId,
            appId === receiver.appId && instanceId === receiver.instanceId))
            fail('TOOL_PERMISSION_DENIED', 'This Ref does not grant access to the receiving View.', slot);
        const refType = !path.length ? ref.refType : isArrayElementPath(path) ? ref.itemType : undefined;
        if (expectedType !== undefined && refType !== expectedType)
            fail('REF_TYPE_MISMATCH', 'Choose a published Ref of type ' + expectedType + '.', slot);
        const selected = readRefPath(ref.target.payload, path);
        if (!selected.found) fail('REF_TARGET_UNSUPPORTED', 'Ref path segment ' + (selected.segment + 1) + ' ' + selected.reason + '.', slot);
        remainingExpansion -= REF_SOURCE_ESTIMATE_BYTES;
        remainingExpansion -= measureJson(selected.value, { ...EXECUTION_ALLOCATION_LIMITS, maxApproxBytes: remainingExpansion });
        refSources.push(Object.freeze({ ...address, param: slot.param, ...(slot.index === undefined ? {} : { index: slot.index }),
            appId: origin.snapshot.appId, address: value, scope, ...(refType === undefined ? {} : { refType }),
            instanceId, snapshotId: origin.snapshotId,
            viewInstanceId: owner.viewInstanceId, value: selected.value }));
        return selected.value;
    }

    try {
        if (Object.hasOwn(args, 'view_id')) fail('TOOL_INVALID_ARGS', 'Supply the receiving View separately.', { param: 'view_id' });
        const normalized = normalizeRefSlots(refSlots);
        if (normalized.status === 'rejected') return normalized;
        const byParam = new Map<string, RefSlot[]>();
        for (const slot of normalized.slots) {
            const list = byParam.get(slot.param);
            if (list) list.push(slot);
            else byParam.set(slot.param, [slot]);
        }
        const properties = contract.schema.properties as JsonObject;
        const resolved = { ...args };
        for (const [param, slots] of byParam) {
            const first = slots[0]!;
            if (!Object.hasOwn(args, param)) fail('TOOL_INVALID_ARGS', 'Ref slot must select a supplied business parameter.', first);
            const value = args[param]!;
            const schema = Object.hasOwn(properties, param) ? schemaObject(properties[param]) : undefined;
            const expectedType = schema?.['x-aotui-ref-kind'];
            const itemType = schemaObject(schema?.items)?.['x-aotui-ref-kind'];
            if (first.index === undefined) {
                if (itemType !== undefined)
                    fail('TOOL_INVALID_ARGS', 'Mark each array element as a Ref slot.', first);
                resolved[param] = resolve(value, first, expectedType);
            } else {
                if (expectedType !== undefined)
                    fail('TOOL_INVALID_ARGS', 'Mark the whole parameter as a Ref slot.', first);
                if (!Array.isArray(value)) fail('TOOL_INVALID_ARGS', 'An indexed Ref slot requires a supplied array.', first);
                const items: JsonValue[] = value.slice();
                for (const slot of slots) {
                    const index = slot.index!;
                    if (!Object.hasOwn(value, index)) fail('TOOL_INVALID_ARGS', 'Ref slot is outside the supplied array.', slot);
                    items[index] = resolve(value[index], slot, itemType);
                }
                resolved[param] = Object.freeze(items);
            }
        }
        for (const [param, declaration] of Object.entries(properties)) {
            if (!Object.hasOwn(args, param)) continue;
            const schema = schemaObject(declaration);
            const slots = byParam.get(param);
            const expectedType = schema?.['x-aotui-ref-kind'];
            if (expectedType !== undefined && !slots)
                fail('REF_TYPE_MISMATCH', 'Choose a published Ref of type ' + expectedType + '.', { param });
            const value = args[param];
            const itemType = schemaObject(schema?.items)?.['x-aotui-ref-kind'];
            if (itemType !== undefined && Array.isArray(value) && (slots?.length ?? 0) < value.length) {
                let index = 0;
                for (const slot of slots ?? []) {
                    if (slot.index !== index) break;
                    index++;
                }
                fail('REF_TYPE_MISMATCH', 'Choose a published Ref of type ' + itemType + '.', { param, index });
            }
        }
        const effective = Object.freeze(resolved);
        admit(effective);
        const result = contract.validateResolvedInput(effective);
        if (result.ok) return Object.freeze({ status: 'prepared' as const, effectiveArgs: result.value, refSources: Object.freeze(refSources) });
        if (result.code === 'PARAMETER_INPUT_CAPACITY')
            return rejected('REF_ARGUMENT_BUDGET_EXCEEDED', 'Combined business parameters exceed the call limit.', '$');
        const diagnostic = result.diagnostics[0];
        const path = diagnostic?.path;
        const selectedRef = refSources.some(ref => {
            const slot = refPath(ref.param, ref.index);
            return path === slot || path?.startsWith(slot + '.') || path?.startsWith(slot + '[');
        });
        return rejected(selectedRef ? 'REF_VALUE_UNSUPPORTED' : 'TOOL_INVALID_ARGS',
            diagnostic?.message ?? 'Effective parameters do not match the contract.', path);
    } catch (error) {
        if (error instanceof JsonCopyLimitError)
            return rejected('REF_ARGUMENT_BUDGET_EXCEEDED', 'Combined business parameters exceed available execution resources.', '$');
        if (!(error instanceof BindingIssue)) throw error;
        return rejected(error.code, error.message, error.path);
    }
}

class BindingIssue extends Error {
    constructor(readonly code: string, message: string, readonly path: string) { super(message); }
}
function fail(code: string, message: string, slot: RefSlot): never {
    throw new BindingIssue(code, message, refPath(slot.param, slot.index));
}
function rejected(code: string, message: string, path?: string) {
    return Object.freeze({ status: 'rejected' as const, issue: Object.freeze({ code, message, ...(path === undefined ? {} : { path }) }) });
}
