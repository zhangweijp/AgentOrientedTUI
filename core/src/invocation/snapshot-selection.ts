import { copyWireJson } from '../snapshot/json.js';
import { LOCAL_JSON_LIMITS } from '../snapshot/snapshot-support.js';
import { isAppId, isInstanceName, isRefId, type StoredSnapshot, type ViewSnapshot, type ViewToolReceiver } from '../snapshot/types.js';
import { refSelectionKey } from '../tool/snapshot-value-arguments.js';
import type { AppObservation, Issue, RefGrant } from './app-interaction-types.js';

export class SnapshotRequestError {
    readonly issue: Issue;
    constructor(code: string, message: string, path?: string) {
        this.issue = Object.freeze({ code, message, ...(path === undefined ? {} : { path }) });
    }
}

export function snapshotFailure(code: string, message: string, path?: string): never {
    throw new SnapshotRequestError(code, message, path);
}

const jsonLimits = { ...LOCAL_JSON_LIMITS, maxCanonicalBytes: LOCAL_JSON_LIMITS.maxApproxBytes };
const invalidSelection = (path: string): never =>
    snapshotFailure('TURN_SELECTION_INVALID', 'Select each View, Tool, Ref or close action once from its original sample.', path);

function jsonRecord(input: unknown, keys: readonly string[], path: string): Record<string, unknown> {
    let captured: unknown;
    try { captured = copyWireJson(input, jsonLimits); }
    catch { return invalidSelection(path); }
    return exact(captured, keys, [], path);
}

function exact(input: unknown, required: readonly string[], optional: readonly string[], path: string): Record<string, unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return invalidSelection(path);
    const value = input as Record<string, unknown>;
    if (!required.every(key => Object.hasOwn(value, key)) ||
        Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) return invalidSelection(path);
    return value;
}

function selectIds(input: unknown, allowed: ReadonlySet<string>, path: string): ReadonlySet<string> {
    if (!Array.isArray(input) || input.length > allowed.size) return invalidSelection(path);
    const ids = new Set<string>();
    for (const [index, id] of input.entries()) {
        if (typeof id !== 'string' || !allowed.has(id) || ids.has(id)) return invalidSelection(path + '[' + index + ']');
        ids.add(id);
    }
    return ids;
}

function selectViews(input: unknown, views: ReadonlyMap<string, ViewSnapshot>) {
    if (!Array.isArray(input) || input.length > views.size) return invalidSelection('$.views');
    const selected = new Map<string, ReadonlySet<string>>();
    for (const [index, entry] of input.entries()) {
        const path = '$.views[' + index + ']';
        const { viewId, toolIds } = exact(entry, ['viewId', 'toolIds'], [], path);
        const view = typeof viewId === 'string' ? views.get(viewId) : undefined;
        if (!view || selected.has(view.id)) return invalidSelection(path + '.viewId');
        selected.set(view.id, selectIds(toolIds, new Set(view.toolIds), path + '.toolIds'));
    }
    return selected;
}

function readRefGrants(input: unknown) {
    if (!Array.isArray(input)) return invalidSelection('$.refs');
    const grants = new Map<string, RefGrant>();
    for (const [index, entry] of input.entries()) {
        const path = '$.refs[' + index + ']';
        const { viewId, refId, consumers } = exact(entry, ['viewId', 'refId'], ['consumers'], path);
        if (!isInstanceName(viewId) || !isRefId(refId)) return invalidSelection(path);
        const key = refSelectionKey(viewId, refId);
        if (grants.has(key)) return invalidSelection(path);
        if (consumers !== undefined) {
            if (!Array.isArray(consumers)) return invalidSelection(path + '.consumers');
            const seen = new Set<string>();
            for (const [offset, item] of consumers.entries()) {
                const targetPath = path + '.consumers[' + offset + ']';
                const { appId, instanceId, viewId, viewInstanceId } =
                    exact(item, ['appId', 'instanceId', 'viewId', 'viewInstanceId'], [], targetPath);
                if (!isAppId(appId) || !isInstanceName(viewId) || typeof instanceId !== 'string' || !instanceId ||
                    typeof viewInstanceId !== 'string' || !viewInstanceId) return invalidSelection(targetPath);
                const identity = JSON.stringify([appId, instanceId, viewId, viewInstanceId]);
                if (seen.has(identity)) return invalidSelection(targetPath);
                seen.add(identity);
            }
        }
        grants.set(key, entry as RefGrant);
    }
    return grants;
}

const noTools = Object.freeze([]);

export function describeSnapshot(source: StoredSnapshot, toolsEnabled: boolean, sourceEpoch?: number): AppObservation {
    const views = toolsEnabled ? source.views : Object.freeze(source.views.map(view =>
        Object.freeze({ ...view, toolIds: noTools, canClose: false })));
    const refs = Object.values(source.refs).map(({ ownerViewId: viewId, id: refId, valueSchema }) =>
        Object.freeze({ viewId, refId, valueSchema }));
    return Object.freeze({
        appId: source.appId, instanceId: source.instanceId, views, refs: Object.freeze(refs),
        ...(sourceEpoch === undefined ? {} : { sample: Object.freeze({ snapshotId: source.id, sourceEpoch }) }),
        ...(source.vstatic ? { vstatic: source.vstatic } : {}),
        tools: toolsEnabled ? Object.freeze(Object.values(source.tools)) : noTools,
    });
}

export function selectSnapshot(snapshot: AppObservation, input: unknown) {
    const selection = jsonRecord(input, ['views', 'refs', 'closeViewIds'], '$');
    const views = new Map(snapshot.views.map(view => [view.id, view]));
    const selected = selectViews(selection.views, views);
    const receivers = new Map<string, Map<string, ViewToolReceiver>>();
    for (const [viewId, toolIds] of selected) {
        const receiver = Object.freeze({ viewId, viewInstanceId: views.get(viewId)!.viewInstanceId });
        for (const toolId of toolIds) {
            let byView = receivers.get(toolId);
            if (!byView) {
                byView = new Map();
                receivers.set(toolId, byView);
            }
            byView.set(viewId, receiver);
        }
    }
    const closeViewIds = selectIds(selection.closeViewIds, new Set(snapshot.views.filter(view => view.canClose).map(view => view.id)),
        '$.closeViewIds');
    const availableRefs = new Set(snapshot.refs.map(ref => refSelectionKey(ref.viewId, ref.refId)));
    const refs = new Map<string, RefGrant & { readonly viewInstanceId: string }>();
    for (const [key, ref] of readRefGrants(selection.refs)) {
        if (!availableRefs.has(key) || !selected.has(ref.viewId)) return invalidSelection('$.refs');
        refs.set(key, Object.freeze({ ...ref, viewInstanceId: views.get(ref.viewId)!.viewInstanceId }));
    }
    return { receivers, closeViewIds, refs };
}
