import { checkWireJson, SnapshotDataError, type AppID, type Issue, type JsonObject, type JsonValue, type ToolDescriptor, type ViewSnapshot } from '@aotui/core';
import { performance } from 'node:perf_hooks';
import { captureSnapshotDraftEnvelope, createHostedAppInteraction, createSnapshotCore,
    type AppInteractionPolicy, type CommitResult, type SnapshotDraftEnvelope } from '@aotui/core/host';
import { captureViewTypes, type PreparedAppSnapshotDraft } from '@aotui/core/producer';
import { exact, invocationObject, text, EXECUTION_MESSAGE_LIMITS } from '../worker-message-capture.js';
import type { ExecutionViewType } from '../../spi/runtime/execution-backend.js';

type HostOptions = Parameters<typeof createHostedAppInteraction>[1];
type SampleProjection = NonNullable<HostOptions['sampleProjection']>;
const version: PreparedAppSnapshotDraft['schemaVersion'] = 10;
const monotonicNow = () => Math.floor(performance.timeOrigin + performance.now());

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

function frameData(raw: unknown, types: ReadonlyMap<string, ExecutionViewType>, appId: AppID) {
    checkWireJson(raw, EXECUTION_MESSAGE_LIMITS);
    const frame = record(raw, ['sourceEpoch', 'views', 'refs'], '$.frame');
    const { sourceEpoch } = frame;
    if (typeof sourceEpoch !== 'number' || !Number.isSafeInteger(sourceEpoch) || sourceEpoch < 1)
        invalid('$.frame.sourceEpoch', 'Expected a positive commit epoch');
    const tools: Record<string, ToolDescriptor> = Object.create(null);
    const views = array(frame.views, '$.frame.views').map((value, index): ViewSnapshot => {
        const path = '$.frame.views[' + index + ']';
        const base = ['id', 'type', 'viewInstanceId'];
        const fields = record(value, base, path, ['name', 'body', 'tools', 'canClose']);
        const id = requiredText(fields.id, path + '.id');
        const type = requiredText(fields.type, path + '.type');
        const viewInstanceId = requiredText(fields.viewInstanceId, path + '.viewInstanceId');
        const declaration = types.get(type);
        if (!declaration) invalid(path + '.type', 'Unknown sealed ViewType');
        const opening = { id, type, viewInstanceId };
        if ('staticText' in declaration) {
            if (!exact(fields, base)) invalid(path, 'A static View carries only its opening identity');
            return { ...opening, name: id, body: declaration.staticText, static: true, toolIds: [], canClose: false };
        }
        const { name, body, canClose } = record(value, [...base, 'name', 'body', 'tools', 'canClose'], path);
        if (typeof name !== 'string' || typeof body !== 'string' || typeof canClose !== 'boolean')
            invalid(path, 'Expected name, Markdown body and close capability');
        const toolIds = array(fields.tools, path + '.tools').map(name => {
            const shared = declaration.tools.find(tool => tool.name === name);
            if (!shared) invalid(path + '.tools', 'An enabled Tool must belong to the sealed ViewType');
            const toolId = JSON.stringify([appId, type, shared.name]);
            if (!Object.hasOwn(tools, toolId)) tools[toolId] = { id: toolId, viewType: type, name: shared.name,
                description: shared.description, multiplicity: declaration.multiplicity, inputSchema: shared.inputSchema as JsonObject };
            return toolId;
        });
        return { ...opening, name, body, toolIds, canClose };
    });
    const openings = new Map(views.map(view => [view.id, view]));
    const refs: Record<string, unknown> = Object.create(null);
    for (const [index, rawRef] of array(frame.refs, '$.frame.refs').entries()) {
        const path = '$.frame.refs[' + index + ']';
        const { viewId, id, scope, refType, itemType, valueSchema, value } =
            record(rawRef, ['viewId', 'id', 'scope', 'valueSchema', 'value'], path, ['refType', 'itemType']);
        const owner = typeof viewId === 'string' ? openings.get(viewId) : undefined;
        if (!owner || owner.static) invalid(path + '.viewId', 'A Ref requires an ordinary View in the complete frame');
        const key = JSON.stringify([viewId, owner.viewInstanceId, id]);
        if (Object.hasOwn(refs, key)) invalid(path + '.id', 'Duplicate Ref in App frame');
        refs[key] = { id, ownerViewId: viewId, ownerViewInstanceId: owner.viewInstanceId, scope, valueSchema,
            ...(refType === undefined ? {} : { refType }), ...(itemType === undefined ? {} : { itemType }),
            target: { kind: 'snapshot-value', payload: value } };
    }
    return { sourceEpoch, views, refs, tools };
}

/** Accepts only correlated replies supplied by the execution owner. */
export class SemanticSnapshotReceiver {
    private readonly core: ReturnType<typeof createSnapshotCore>;
    private types?: ReadonlyMap<string, ExecutionViewType>;
    private attached = false;

    constructor(private readonly appId: AppID, private readonly instanceId: string, private readonly now = monotonicNow) {
        this.core = createSnapshotCore({ appId, instanceId, now });
    }

    interaction(policy: AppInteractionPolicy, sampleProjection: SampleProjection, canExposeTools: boolean) {
        if (this.attached) throw new Error('The App already owns an interaction source.');
        const hosted = createHostedAppInteraction(this.core.store, {
            appId: this.appId, instanceId: this.instanceId, now: this.now, policy, sampleProjection, canExposeTools: () => canExposeTools,
        });
        this.attached = true;
        return hosted;
    }

    hold(snapshotId: string) { return this.core.store.acquire(snapshotId); }

    accept(frame: unknown, declaration?: unknown): CommitResult {
        let envelope: SnapshotDraftEnvelope | undefined;
        try {
            const epoch = invocationObject(frame) ? Object.getOwnPropertyDescriptor(frame, 'sourceEpoch') : undefined;
            if (epoch?.enumerable && 'value' in epoch)
                envelope = captureSnapshotDraftEnvelope({ appId: this.appId, instanceId: this.instanceId, sourceEpoch: epoch.value });
            if (this.types && declaration !== undefined) invalid('$.viewTypes', 'Open already sealed ViewTypes');
            const first = this.types ? undefined : captureViewTypes(declaration, EXECUTION_MESSAGE_LIMITS);
            const types = this.types ?? new Map(first!.map(type => [type.name, type]));
            const data = frameData(frame, types, this.appId);
            const draft = {
                schemaVersion: version, ...data, appId: this.appId, instanceId: this.instanceId,
                capturedAt: this.now(),
            };
            const result = this.core.committer.accept(draft, first);
            if (result.status !== 'rejected') this.types = types;
            return result;
        } catch (error) {
            const issue: Issue = error instanceof SnapshotDataError
                ? { code: error.code, path: error.path, message: error.message }
                : { code: 'SNAPSHOT_INVALID', message: 'Invalid App execution frame' };
            return this.core.committer.rejectPrepared(envelope, issue);
        }
    }

    stop() { this.core.lifecycle.stop(); }
    dispose() {
        this.types = undefined;
        this.core.lifecycle.dispose();
    }
}
