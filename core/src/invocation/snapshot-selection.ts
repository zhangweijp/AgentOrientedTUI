import { copyWireJson } from '../snapshot/json.js';
import { LOCAL_JSON_LIMITS } from '../snapshot/snapshot-support.js';
import { isAppId, isInstanceName, isRefId, type StoredSnapshot, type ViewSnapshot, type ViewToolReceiver } from '../snapshot/types.js';
import { refConsumerAllowed } from '../tool/ref-path.js';
import { refSelectionKey } from '../tool/snapshot-value-arguments.js';
import type { AppObservation, Issue, RefConsumer, RefGrant } from './app-interaction-types.js';

type SnapshotMetadata = Pick<AppObservation, 'views' | 'tools' | 'refs'>;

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
const invalidProject = (path: string): never =>
    snapshotFailure('SNAPSHOT_PROJECT_INVALID', 'Select only original Views, their enabled Tools and Refs, and their available close actions, once each.', path);
const invalidSelection = (path: string): never =>
    snapshotFailure('TURN_SELECTION_INVALID', 'Select each granted View, Tool, Ref or close action once from its original sample.', path);
type Invalid = (path: string) => never;

function jsonRecord(input: unknown, keys: readonly string[], invalid: Invalid, path: string): Record<string, unknown> {
    let captured: unknown;
    try { captured = copyWireJson(input, jsonLimits); }
    catch { return invalid(path); }
    return exact(captured, keys, [], invalid, path);
}

function exact(input: unknown, required: readonly string[], optional: readonly string[], invalid: Invalid, path: string): Record<string, unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid(path);
    const value = input as Record<string, unknown>;
    if (!required.every(key => Object.hasOwn(value, key)) ||
        Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) return invalid(path);
    return value;
}

function selectIds(input: unknown, allowed: ReadonlySet<string>, invalid: Invalid, path: string): ReadonlySet<string> {
    if (!Array.isArray(input) || input.length > allowed.size) return invalid(path);
    const ids = new Set<string>();
    for (const [index, id] of input.entries()) {
        if (typeof id !== 'string' || !allowed.has(id) || ids.has(id)) return invalid(path + '[' + index + ']');
        ids.add(id);
    }
    return ids;
}

function selectViews(input: unknown, views: ReadonlyMap<string, ViewSnapshot>, invalid: Invalid) {
    if (!Array.isArray(input) || input.length > views.size) return invalid('$.views');
    const selected = new Map<string, ReadonlySet<string>>();
    for (const [index, entry] of input.entries()) {
        const path = '$.views[' + index + ']';
        const { viewId, toolIds } = exact(entry, ['viewId', 'toolIds'], [], invalid, path);
        const view = typeof viewId === 'string' ? views.get(viewId) : undefined;
        if (!view || selected.has(view.id)) return invalid(path + '.viewId');
        selected.set(view.id, selectIds(toolIds, new Set(view.toolIds), invalid, path + '.toolIds'));
    }
    return selected;
}

function readRefGrants(input: unknown, invalid: Invalid) {
    if (!Array.isArray(input)) return invalid('$.refs');
    const grants = new Map<string, RefGrant>();
    for (const [index, entry] of input.entries()) {
        const path = '$.refs[' + index + ']';
        const { viewId, refId, consumers } = exact(entry, ['viewId', 'refId'], ['consumers'], invalid, path);
        if (!isInstanceName(viewId) || !isRefId(refId)) return invalid(path);
        const key = refSelectionKey(viewId, refId);
        if (grants.has(key)) return invalid(path);
        if (consumers !== undefined) {
            if (!Array.isArray(consumers)) return invalid(path + '.consumers');
            const seen = new Set<string>();
            for (const [offset, item] of consumers.entries()) {
                const targetPath = path + '.consumers[' + offset + ']';
                const { appId, instanceId, viewId, viewInstanceId } =
                    exact(item, ['appId', 'instanceId', 'viewId', 'viewInstanceId'], [], invalid, targetPath);
                if (!isAppId(appId) || !isInstanceName(viewId) || typeof instanceId !== 'string' || !instanceId ||
                    typeof viewInstanceId !== 'string' || !viewInstanceId) return invalid(targetPath);
                const identity = JSON.stringify([appId, instanceId, viewId, viewInstanceId]);
                if (seen.has(identity)) return invalid(targetPath);
                seen.add(identity);
            }
        }
        grants.set(key, entry as RefGrant);
    }
    return grants;
}

export function projectSnapshot(source: StoredSnapshot, input: unknown, canExposeTools?: () => boolean): SnapshotMetadata {
    const grant = jsonRecord(input, ['views', 'refs', 'closeViewIds'], invalidProject, '$');
    const selection = selectViews(grant.views, new Map(source.views.map(view => [view.id, view])), invalidProject);
    const refs = readRefGrants(grant.refs, invalidProject);
    const close = selectIds(grant.closeViewIds, new Set(source.views.filter(view => view.canClose && selection.has(view.id)).map(view => view.id)),
        invalidProject, '$.closeViewIds');
    const projectedRefs = Object.values(source.refs).flatMap(ref => {
        const { ownerViewId: viewId, id: refId, scope, refType, itemType, valueSchema } = ref;
        const allowed = refs.get(refSelectionKey(viewId, refId));
        if (!allowed || !selection.has(viewId)) return [];
        return [Object.freeze({ ...allowed, scope, valueSchema: valueSchema as SnapshotMetadata['refs'][number]['valueSchema'],
            ...(refType === undefined ? {} : { refType }), ...(itemType === undefined ? {} : { itemType }) })];
    });
    if (projectedRefs.length !== refs.size) return invalidProject('$.refs');
    const exposeTools = canExposeTools === undefined || canExposeTools();
    if (typeof exposeTools !== 'boolean') return invalidProject('$');
    const usedTools = new Set<string>();
    const views = source.views.flatMap(view => {
        const selected = selection.get(view.id);
        if (!selected) return [];
        const toolIds = Object.freeze(exposeTools ? view.toolIds.filter(id => selected.has(id)) : []);
        for (const id of toolIds) usedTools.add(id);
        return [Object.freeze({ ...view, toolIds, canClose: exposeTools && close.has(view.id) })];
    });
    const tools = Object.values(source.tools).filter(tool => usedTools.has(tool.id));
    return Object.freeze({ views: Object.freeze(views), refs: Object.freeze(projectedRefs), tools: Object.freeze(tools) });
}

export function selectSnapshot(snapshot: AppObservation, input: unknown) {
    const selection = jsonRecord(input, ['views', 'refs', 'closeViewIds'], invalidSelection, '$');
    const views = new Map(snapshot.views.map(view => [view.id, view]));
    const selected = selectViews(selection.views, views, invalidSelection);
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
        invalidSelection, '$.closeViewIds');
    const allowedRefs = new Map(snapshot.refs.map(ref => [refSelectionKey(ref.viewId, ref.refId), ref]));
    const refs = new Map<string, RefGrant & { readonly viewInstanceId: string }>();
    for (const [key, ref] of readRefGrants(selection.refs, invalidSelection)) {
        const allowed = allowedRefs.get(key);
        if (!allowed || !selected.has(ref.viewId) ||
            ref.consumers?.some(consumer => !refConsumerAllowed(allowed.consumers, consumer))) return invalidSelection('$.refs');
        const consumers: readonly RefConsumer[] | undefined = ref.consumers ?? allowed.consumers;
        refs.set(key, Object.freeze({ viewId: ref.viewId, refId: ref.refId, viewInstanceId: views.get(ref.viewId)!.viewInstanceId,
            ...(consumers === undefined ? {} : { consumers }) }));
    }
    return { receivers, closeViewIds, refs };
}
