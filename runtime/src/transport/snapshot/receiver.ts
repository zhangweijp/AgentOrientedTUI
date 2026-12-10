import { captureVersionedStatic, checkJsonLimits, checkWireJson, isSnapshotDataError, SnapshotDataError, type AppID, type Issue, type JsonObject, type JsonValue, type ToolDescriptor, type SnapshotEvidence, type VersionedStaticSnapshot, type ViewSnapshot } from '@aotui/core';
import { captureSnapshotDraftEnvelope, captureViewTypes, checkAppWireProfile, publicFrameIssue, previewSnapshot, createHostedAppInteraction, createSnapshotCore,
    type CommitResult, type SnapshotDraftEnvelope, type SnapshotHold } from '@aotui/core/host';
import { exact, invocationObject, isSourceEpoch, text, EXECUTION_MESSAGE_LIMITS, WORKER_MESSAGE_LIMITS } from '../worker-message-capture.js';
import type { StaticMode } from '../execution-transport.js';
import type { ExecutionViewType } from '../../spi/runtime/execution-backend.js';

type HostOptions = Parameters<typeof createHostedAppInteraction>[1];
type SampleProjection = NonNullable<HostOptions['sampleProjection']>;

function invalid(path: string, message: string): never {
    throw new SnapshotDataError('SNAPSHOT_INVALID', path, message);
}
function record(value: unknown, fields: readonly string[], path: string, optional: readonly string[] = []): JsonObject {
    if (!invocationObject(value) || !exact(value, fields, optional)) invalid(path, 'Unexpected frame shape');
    return value;
}
function array(value: JsonValue | undefined, path: string): readonly JsonValue[] {
    if (!Array.isArray(value)) invalid(path, 'Expected an array');
    return value;
}
function requiredText(value: JsonValue | undefined, path: string): string {
    if (!text(value)) invalid(path, 'Expected a non-empty string');
    return value;
}

function frameData(raw: unknown, types: ReadonlyMap<string, ExecutionViewType>, appId: AppID, mode: StaticMode, prior?: VersionedStaticSnapshot) {
    checkAppWireProfile(raw, 'frame');
    checkJsonLimits(raw, { ...WORKER_MESSAGE_LIMITS, capacityLabel: 'Receiver frame allocation' });
    const frame = record(raw, ['sourceEpoch', 'views', 'refs'], '$.frame', mode === 'disabled' ? [] : ['vstatic']);
    if (!Object.hasOwn(frame, 'vstatic') && (mode === 'required' || prior))
        throw new SnapshotDataError('VSTATIC_VERSION_CONFLICT', '$.frame.vstatic', 'The complete frame omitted the required or previously active Static collection.');
    const vstatic = Object.hasOwn(frame, 'vstatic') ? captureVersionedStatic(frame.vstatic, prior) : undefined;
    const { sourceEpoch } = frame;
    if (!isSourceEpoch(sourceEpoch))
        invalid('$.frame.sourceEpoch', 'Expected a positive commit epoch');
    const tools: Record<string, ToolDescriptor> = Object.create(null);
    type DeclaredTool = Extract<ExecutionViewType, { tools: unknown }>['tools'][number];
    const toolsByType = new Map<string, Map<string, DeclaredTool | ToolDescriptor>>();
    const { maxApproxBytes, nodeBytes } = WORKER_MESSAGE_LIMITS;
    let remaining = maxApproxBytes;
    function toolCapacity(path: string): never {
        throw new SnapshotDataError('SNAPSHOT_CAPACITY', path, 'Receiver tool index approximate byte budget exceeded (limit ' + maxApproxBytes + ' approximate bytes; required >= ' + Math.max(maxApproxBytes + 1, maxApproxBytes - remaining) + '); reduce enabled bindings and retry.');
    }
    function reserve(bytes: number, path: string): void {
        remaining -= bytes;
        if (remaining < 0) toolCapacity(path);
    }
    const viewContexts: Record<string, JsonObject> = Object.create(null);
    const views = array(frame.views, '$.frame.views').map((value, index): ViewSnapshot => {
        const path = '$.frame.views[' + index + ']';
        const base = ['id', 'type', 'viewInstanceId'];
        const fields = record(value, base, path, ['name', 'body', 'tools', 'canClose', 'context']);
        const id = requiredText(fields.id, path + '.id');
        const type = requiredText(fields.type, path + '.type');
        const viewInstanceId = requiredText(fields.viewInstanceId, path + '.viewInstanceId');
        const mount = Number(viewInstanceId.slice(2));
        if (!viewInstanceId.startsWith('m:') || !Number.isSafeInteger(mount) || mount <= 0 || 'm:' + mount !== viewInstanceId)
            invalid(path + '.viewInstanceId', 'Expected a monotonic m: positive integer');
        const declaration = types.get(type);
        if (!declaration) invalid(path + '.type', 'Unknown sealed ViewType');
        const opening = { id, type, viewInstanceId };
        if ('staticText' in declaration) {
            if (!exact(fields, base)) invalid(path, 'A static View carries only its opening identity');
            return { ...opening, name: id, body: declaration.staticText, static: true, toolIds: [], canClose: false };
        }
        const { name, body, canClose, context } = record(value, [
            ...base, 'name', 'body', 'tools', 'canClose', ...(declaration.contextual ? ['context'] : []),
        ], path);
        if (declaration.contextual) {
            if (!invocationObject(context)) invalid(path + '.context', 'Expected original View Context object');
            viewContexts[id] = context;
        }
        if (typeof name !== 'string' || typeof body !== 'string' || typeof canClose !== 'boolean')
            invalid(path, 'Expected name, Markdown body and close capability');
        const toolPath = path + '.tools';
        const enabled = array(fields.tools, toolPath);
        reserve((enabled.length + 1) * nodeBytes, toolPath);
        if (enabled.length === 0) return { ...opening, name, body, toolIds: [], canClose };
        let byName = toolsByType.get(type);
        if (!byName) {
            reserve((declaration.tools.length + 1) * nodeBytes, toolPath);
            byName = new Map<string, DeclaredTool | ToolDescriptor>();
            for (const tool of declaration.tools) byName.set(tool.name, tool);
            toolsByType.set(type, byName);
        }
        const indexedTools = byName;
        const toolIds = enabled.map(name => {
            const shared = typeof name === 'string' ? indexedTools.get(name) : undefined;
            if (!shared) invalid(toolPath, 'An enabled Tool must belong to the sealed ViewType');
            if ('id' in shared && typeof shared.id === 'string') return shared.id;
            reserve(2 * nodeBytes, toolPath);
            const route = [appId, type, shared.name];
            try {
                checkWireJson(route, { ...EXECUTION_MESSAGE_LIMITS, maxCanonicalBytes: Math.floor(remaining / 2), capacityLabel: 'Receiver tool route' });
            } catch (error) {
                if (isSnapshotDataError(error)) throw new SnapshotDataError('SNAPSHOT_CAPACITY', toolPath, error.message);
                throw error;
            }
            const id = JSON.stringify(route);
            reserve(id.length * 2, toolPath);
            const { inputSchema } = shared;
            if (!invocationObject(inputSchema)) invalid(toolPath, 'A sealed Tool requires an object input schema');
            const descriptor: ToolDescriptor = { id, viewType: type, name: shared.name, description: shared.description,
                multiplicity: declaration.multiplicity, inputSchema };
            tools[id] = descriptor;
            indexedTools.set(shared.name, descriptor);
            return id;
        });
        return { ...opening, name, body, toolIds, canClose };
    });
    const openings = new Map(views.map(view => [view.id, view]));
    const refs: Record<string, unknown> = Object.create(null);
    for (const [index, rawRef] of array(frame.refs, '$.frame.refs').entries()) {
        const path = '$.frame.refs[' + index + ']';
        const { viewId, id, valueSchema, value } =
            record(rawRef, ['viewId', 'id', 'valueSchema', 'value'], path);
        const owner = typeof viewId === 'string' ? openings.get(viewId) : undefined;
        if (!owner || owner.static) invalid(path + '.viewId', 'A Ref requires an ordinary View in the complete frame');
        const key = JSON.stringify([viewId, owner.viewInstanceId, id]);
        if (Object.hasOwn(refs, key)) invalid(path + '.id', 'Duplicate Ref in App frame');
        refs[key] = { id, ownerViewId: viewId, ownerViewInstanceId: owner.viewInstanceId, valueSchema,
            value };
    }
    return { sourceEpoch, views, refs, tools, ...(vstatic ? { vstatic } : {}), ...(Object.keys(viewContexts).length ? { viewContexts } : {}) };
}

/** Accepts only correlated replies supplied by the execution owner. */
export class SemanticSnapshotReceiver {
    private readonly core: ReturnType<typeof createSnapshotCore>;
    private types?: ReadonlyMap<string, ExecutionViewType>;
    private attached = false;

    constructor(private readonly appId: AppID, private readonly instanceId: string,
        private readonly staticBaseline?: { read(): VersionedStaticSnapshot | undefined; accept(value: VersionedStaticSnapshot): void }) {
        this.core = createSnapshotCore({ appId, instanceId });
    }

    interaction(sampleProjection: SampleProjection, toolsEnabled: boolean,
        checkDispatch: NonNullable<HostOptions['checkDispatch']>, hooks?: Pick<HostOptions, 'onRejectedInput' | 'onDelivery'>) {
        if (this.attached) throw new Error('The App already owns an interaction source.');
        const hosted = createHostedAppInteraction(this.core.store, {
            appId: this.appId, instanceId: this.instanceId,
            sampleProjection, checkDispatch, ...hooks, canExposeTools: () => toolsEnabled,
        });
        this.attached = true;
        return hosted;
    }

    hold(snapshotId: string) { return this.core.store.acquire(snapshotId); }

    get issue(): Issue | undefined {
        const current = this.core.store.readLatest(this.appId);
        return current.status === 'degraded' ? current.issue : undefined;
    }

    previewAt(sourceEpoch: number) {
        const latest = this.core.store.readLatest(this.appId);
        return latest.status === 'ready' && latest.sourceEpoch === sourceEpoch ? previewSnapshot(latest.snapshot, sourceEpoch) : undefined;
    }

    isSampleCurrent(sample: SnapshotEvidence): boolean {
        const latest = this.core.store.readLatest(this.appId);
        return latest.status === 'ready' && latest.sourceEpoch === sample.sourceEpoch && latest.snapshot.id === sample.snapshotId;
    }

    knownHealthyEpoch(): number | undefined {
        const latest = this.core.store.readLatest(this.appId);
        return latest.status === 'ready' ? latest.sourceEpoch : undefined;
    }

    acquireUnchanged(sourceEpoch: number, hold: boolean):
        | Readonly<{ ok: true; hold?: SnapshotHold }>
        | Readonly<{ ok: false; issue: Issue }> {
        if (!this.types || !isSourceEpoch(sourceEpoch)) {
            return Object.freeze({ ok: false, issue: Object.freeze({
                code: 'APP_PROTOCOL_INVALID', message: 'Unexpected unchanged reply for App observation.',
            }) });
        }
        const latest = this.core.store.readLatest(this.appId);
        if (latest.status !== 'ready') {
            return Object.freeze({ ok: false, issue: Object.freeze({
                code: 'SNAPSHOT_UNAVAILABLE', message: 'Cannot reuse an unchanged snapshot while the App projection is not ready.',
            }) });
        }
        if (sourceEpoch < latest.sourceEpoch) {
            return Object.freeze({ ok: false, issue: Object.freeze({
                code: 'SNAPSHOT_SEQUENCE_STALE', message: 'The unchanged sample predates the latest accepted App Commit.',
            }) });
        }
        if (sourceEpoch !== latest.sourceEpoch) {
            return Object.freeze({ ok: false, issue: Object.freeze({
                code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT', message: 'Unchanged reply epoch does not match the current accepted snapshot.',
            }) });
        }
        if (!hold) return Object.freeze({ ok: true });
        const acquired = this.core.store.acquire(latest.snapshot.id);
        return acquired.status === 'acquired'
            ? Object.freeze({ ok: true, hold: acquired.hold })
            : Object.freeze({ ok: false, issue: acquired.issue });
    }

    reportFailure(sourceEpoch: number, issue: Issue): CommitResult {
        if (!isSourceEpoch(sourceEpoch)) {
            return Object.freeze({ status: 'rejected', issue: Object.freeze({
                code: 'SNAPSHOT_INVALID', message: 'Expected a positive commit epoch', path: '$.sourceEpoch',
            }) });
        }
        if (!this.types) return Object.freeze({ status: 'rejected', issue });
        return this.core.committer.reportPrepareFailure({ appId: this.appId, instanceId: this.instanceId, sourceEpoch, issue });
    }

    accept(frame: unknown, declaration?: unknown, mode: StaticMode = 'disabled'): CommitResult {
        let envelope: SnapshotDraftEnvelope | undefined;
        try {
            const epoch = invocationObject(frame) ? Object.getOwnPropertyDescriptor(frame, 'sourceEpoch') : undefined;
            if (epoch?.enumerable && 'value' in epoch && isSourceEpoch(epoch.value))
                envelope = captureSnapshotDraftEnvelope({ appId: this.appId, instanceId: this.instanceId, sourceEpoch: epoch.value });
            if (this.types && declaration !== undefined) invalid('$.viewTypes', 'Open already sealed ViewTypes');
            const first = this.types ? undefined : captureViewTypes(declaration, EXECUTION_MESSAGE_LIMITS, true);
            const types = this.types ?? new Map(first!.map(type => [type.name, type]));
            const data = frameData(frame, types, this.appId, mode, this.staticBaseline?.read());
            const draft = { ...data, appId: this.appId, instanceId: this.instanceId };
            checkAppWireProfile(draft, 'draft');
            const result = this.core.committer.accept(draft, first);
            if (result.status !== 'rejected') {
                this.types = types;
                if (result.snapshot.vstatic) this.staticBaseline?.accept(result.snapshot.vstatic);
            }
            return result;
        } catch (error) {
            const contextIndex = isSnapshotDataError(error)
                ? /^\$\["views"\]\[(\d+)\]\["context"\](?:\[|$)/.exec(error.path)?.[1] : undefined;
            const issue: Issue = isSnapshotDataError(error)
                ? { code: error.code, path: contextIndex === undefined ? error.path : '$.frame.views[' + contextIndex + '].context',
                    message: error.message }
                : { code: 'SNAPSHOT_INVALID', message: 'Invalid App execution frame' };
            return this.core.committer.rejectPrepared(envelope, publicFrameIssue(issue));
        }
    }

    stop() {
        this.core.lifecycle.stop();
    }
    dispose() {
        this.types = undefined;
        this.core.lifecycle.dispose();
    }
}
