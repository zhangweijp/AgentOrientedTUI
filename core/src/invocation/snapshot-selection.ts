import { copyWireJson } from '../snapshot/json.js';
import { DEFAULT_SNAPSHOT_LIMITS } from '../snapshot/snapshot-support.js';
import { isAppId, isInstanceName, isRefId, type StoredSnapshot } from '../snapshot/types.js';
import { refConsumerAllowed } from '../tool/ref-path.js';
import { refSelectionKey } from '../tool/snapshot-value-arguments.js';
import type { AppInteractionPolicy, AppSnapshot, Issue, RefConsumer, RefGrant } from './app-interaction-types.js';

type ProjectGrant = Awaited<ReturnType<AppInteractionPolicy['project']>>;
type SnapshotMetadata = Pick<AppSnapshot, 'views' | 'tools' | 'refs'>;

export class SnapshotRequestError {
    readonly issue: Issue;
    constructor(code: string, message: string, path?: string) {
        this.issue = Object.freeze({ code, message, ...(path === undefined ? {} : { path }) });
    }
}

export function snapshotFailure(code: string, message: string, path?: string): never {
    throw new SnapshotRequestError(code, message, path);
}

const jsonLimits = { ...DEFAULT_SNAPSHOT_LIMITS, maxCanonicalBytes: DEFAULT_SNAPSHOT_LIMITS.maxSnapshotBytes };
const invalidProject = (path: string): never =>
    snapshotFailure('SNAPSHOT_PROJECT_INVALID', 'Select only the original Ref, Tool and close grants, once each.', path);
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

// Internal permissive policy used by low-level assembly fixtures.
export const projectCompleteViews = ({ source }: { source: Pick<StoredSnapshot, 'views' | 'refs' | 'tools'> }): ProjectGrant => ({
    refs: Object.values(source.refs).map(ref => ({ viewId: ref.ownerViewId, refId: ref.id })),
    toolIds: Object.keys(source.tools),
    closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
});

export function projectSnapshot(source: StoredSnapshot, input: unknown, canExposeTools?: () => boolean): SnapshotMetadata {
    const grant = jsonRecord(input, ['refs', 'toolIds', 'closeViewIds'], invalidProject, '$');
    const refs = readRefGrants(grant.refs, invalidProject);
    const toolIds = selectIds(grant.toolIds, new Set(Object.keys(source.tools)), invalidProject, '$.toolIds');
    const close = selectIds(grant.closeViewIds, new Set(source.views.filter(view => view.canClose).map(view => view.id)),
        invalidProject, '$.closeViewIds');
    const projectedRefs = Object.values(source.refs).flatMap(ref => {
        const { ownerViewId: viewId, id: refId, scope, refType, itemType, valueSchema } = ref;
        const allowed = refs.get(refSelectionKey(viewId, refId));
        if (!allowed) return [];
        return [Object.freeze({ ...allowed, scope, valueSchema: valueSchema as SnapshotMetadata['refs'][number]['valueSchema'],
            ...(refType === undefined ? {} : { refType }), ...(itemType === undefined ? {} : { itemType }) })];
    });
    if (projectedRefs.length !== refs.size) return invalidProject('$.refs');
    const exposeTools = canExposeTools === undefined || canExposeTools();
    if (typeof exposeTools !== 'boolean') return invalidProject('$');
    const views = source.views.map(view => Object.freeze({ ...view,
        toolIds: Object.freeze(exposeTools ? view.toolIds.filter(id => toolIds.has(id)) : []),
        canClose: exposeTools && close.has(view.id),
    }));
    const tools = exposeTools ? Object.values(source.tools).filter(tool => toolIds.has(tool.id)) : [];
    return Object.freeze({ views: Object.freeze(views), refs: Object.freeze(projectedRefs),
        tools: Object.freeze(tools) as SnapshotMetadata['tools'] });
}

export function selectSnapshot(snapshot: AppSnapshot, input: unknown) {
    const selection = jsonRecord(input, ['viewIds', 'toolIds', 'refs', 'closeViewIds'], invalidSelection, '$');
    const views = new Map(snapshot.views.map(view => [view.id, view]));
    const viewIds = selectIds(selection.viewIds, new Set(views.keys()), invalidSelection, '$.viewIds');
    const eligible = new Set<string>();
    for (const id of viewIds) {
        for (const tool of views.get(id)!.toolIds) eligible.add(tool);
    }
    const toolIds = selectIds(selection.toolIds, eligible, invalidSelection, '$.toolIds');
    const closeViewIds = selectIds(selection.closeViewIds, new Set(snapshot.views.filter(view => view.canClose).map(view => view.id)),
        invalidSelection, '$.closeViewIds');
    const allowedRefs = new Map(snapshot.refs.map(ref => [refSelectionKey(ref.viewId, ref.refId), ref]));
    const refs = new Map<string, RefGrant & { readonly viewInstanceId: string }>();
    for (const [key, ref] of readRefGrants(selection.refs, invalidSelection)) {
        const allowed = allowedRefs.get(key);
        if (!allowed || !viewIds.has(ref.viewId) ||
            ref.consumers?.some(consumer => !refConsumerAllowed(allowed.consumers, consumer))) return invalidSelection('$.refs');
        const consumers: readonly RefConsumer[] | undefined = ref.consumers ?? allowed.consumers;
        refs.set(key, Object.freeze({ viewId: ref.viewId, refId: ref.refId, viewInstanceId: views.get(ref.viewId)!.viewInstanceId,
            ...(consumers === undefined ? {} : { consumers }) }));
    }
    return { viewIds, toolIds, closeViewIds, refs };
}
