import { checkJsonLimits, JsonCopyLimitError, measureJson } from '../snapshot/json.js';
import { EXECUTION_ALLOCATION_LIMITS, REF_SOURCE_ESTIMATE_BYTES, refKey } from '../snapshot/snapshot-support.js';
import type { JsonValue, RefScope, StoredSnapshot } from '../snapshot/types.js';
import type { ToolParameterContract } from './tool-parameters.js';
import type { RefConsumer, RefGrant } from '../invocation/app-interaction-types.js';
import { parseRefAddress } from './ref-parameters.js';
import { REF_ADDRESS_PREFIX, decodeRefLiteral, isArrayElementPath, readRefPath, refConsumerAllowed, refPath, scopeAllows,
    type LocalRefUse, type RefAddress } from './ref-path.js';

type JsonObject = Readonly<Record<string, JsonValue>>;
type Slot = Readonly<{ param: string; index?: number }>;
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

/** Resolve complete argument slots against the original adopted Snapshot data. */
export function prepareViewTypeParameters(
    sources: ReadonlyMap<string, RefArgumentSource>, receiver: RefConsumer, contract: ToolParameterContract, input: JsonObject,
    admit: (effective: JsonObject) => void = effective => checkJsonLimits(effective, EXECUTION_ALLOCATION_LIMITS),
) {
    const refSources: SnapshotValueRefSource[] = [];
    let remainingExpansion = EXECUTION_ALLOCATION_LIMITS.maxApproxBytes;

    function resolve(value: JsonValue, slot: Slot, schema?: JsonObject): JsonValue {
        const expectedType = schema?.['x-aotui-ref-kind'];
        if (typeof value !== 'string' || !value.startsWith(REF_ADDRESS_PREFIX)) {
            if (expectedType !== undefined) fail('REF_TYPE_MISMATCH', 'Choose a published Ref of type ' + expectedType + '.', slot);
            return typeof value === 'string' ? decodeRefLiteral(value) : value;
        }
        const address = parseRefAddress(value);
        if (!address) fail('TOOL_INVALID_ARGS', 'Use a complete $ref.app_id.view_id.ref_id address. To quote literal text starting with dollar signs followed by ref., add one leading $.', slot);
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
        refSources.push(Object.freeze({ ...address, ...slot, appId: origin.snapshot.appId, address: value, scope, ...(refType === undefined ? {} : { refType }),
            instanceId, snapshotId: origin.snapshotId,
            viewInstanceId: owner.viewInstanceId, value: selected.value }));
        return selected.value;
    }

    try {
        if (Object.hasOwn(input, 'view_id')) fail('TOOL_INVALID_ARGS', 'Supply the receiving View separately.', { param: 'view_id' });
        const properties = schemaObject(contract.schema.properties);
        const additional = schemaObject(contract.schema.additionalProperties);
        const effective = Object.freeze(Object.fromEntries(Object.entries(input).map(([param, value]) => {
            const schema = (properties && Object.hasOwn(properties, param) ? schemaObject(properties[param]) : additional);
            if (typeof value === 'string' && value.startsWith(REF_ADDRESS_PREFIX) && schema?.type === 'array' &&
                schemaObject(schema.items)?.['x-aotui-ref-kind'] !== undefined)
                fail('TOOL_INVALID_ARGS', 'Supply an array of published Ref addresses.', { param });
            if (!Array.isArray(value) || schema?.['x-aotui-ref-kind'] !== undefined) return [param, resolve(value, { param }, schema)];
            const positions = schema?.prefixItems;
            let changed = false;
            const values = value.map((item, index) => {
                const itemSchema = Array.isArray(positions) && index < positions.length ? positions[index] : schema?.items;
                const resolved = resolve(item, { param, index }, schemaObject(itemSchema));
                changed ||= resolved !== item;
                return resolved;
            });
            return [param, changed ? Object.freeze(values) : value];
        }))) as JsonObject;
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
function fail(code: string, message: string, slot: Slot): never {
    throw new BindingIssue(code, message, refPath(slot.param, slot.index));
}
function rejected(code: string, message: string, path?: string) {
    return Object.freeze({ status: 'rejected' as const, issue: Object.freeze({ code, message, ...(path === undefined ? {} : { path }) }) });
}
