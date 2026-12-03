import type { Issue } from '../errors.js';
import { isSnapshotDataError, JsonCopyLimitError, SnapshotDataError, createFrameJsonCopiers, createJsonCopier,
    sanitizeDiagnosticText } from '../snapshot/json.js';
import { captureSnapshotPrepareIssue, LOCAL_JSON_LIMITS, isSnapshotPrepareIssueCode, publicFrameIssue, refKey } from '../snapshot/snapshot-support.js';
import {
    SNAPSHOT_SCHEMA_VERSION,
    type JsonObject, type JsonValue, type MinimalViewType, type PreparedAppSnapshotDraft,
    type StoredRef, type RefScope, type SnapshotCommitter,
    type ToolDescriptor, type ViewSnapshot,
} from '../snapshot/types.js';
import { validateCapturedSnapshot } from '../snapshot/validate-snapshot.js';
import { ignoreNativePromiseRejection, prepareMountedFrame, ViewToolContractError, type createViewOwnedTools } from '../tool/view-owned-tools.js';

export interface AppFrameRef {
    readonly id: string;
    readonly value: JsonValue;
    readonly refType?: string;
    readonly scope: RefScope;
    readonly itemType?: string;
    readonly valueSchema: JsonObject;
}

/** Static instances carry only their type; ordinary instances supply a complete body. */
export type AppFrameView = Readonly<{ type: string }> & (
    | Readonly<{ body?: never; name?: never; key?: never; refs?: never; context?: never }>
    | Readonly<{ body: string; name?: string; key?: string; refs: readonly AppFrameRef[]; context?: JsonObject }>
);
export interface AppProjectionFrame {
    readonly views: readonly AppFrameView[];
}
export type PublishResult = Readonly<{ ok: true; viewId(type: string, key?: string): string | undefined }> |
    Readonly<{ ok: false; issue: Issue; cause?: unknown }>;

type ViewIds = Map<string, Map<string | undefined, string>>;

function success(ids: ViewIds): Extract<PublishResult, {ok: true}> {
    return Object.freeze({ ok: true, viewId: (type: string, key?: string) => ids.get(type)?.get(key) });
}

function stoppedPublication(): Extract<PublishResult, {ok: false}> {
    return Object.freeze({ ok: false, issue: Object.freeze({ code: 'APP_STOPPED', message: 'App projection is stopped' }) });
}
export interface ProjectionSource {
    identity(): { readonly appId: string; readonly instanceId: string };
    isStopped?(): boolean;
}

/** Complete candidate with prospective identities from the View registry. */
interface MountedFrame {
    readonly views: readonly ViewSnapshot[];
    readonly refs: readonly (AppFrameRef & { readonly viewId: string; readonly viewInstanceId: string })[];
    readonly tools: readonly ToolDescriptor[];
    readonly viewTypes: readonly MinimalViewType[];
    readonly accept: () => void;
    readonly viewContexts?: Readonly<Record<string, JsonObject>>;
    readonly ids: ViewIds;
}

let commitLocalFrame: (projection: SemanticProjectionCoordinator, build: () => MountedFrame) => PublishResult;

type ProjectionToken = Readonly<{ epoch: number; ready: boolean }>;
type Publication = { draft: PreparedAppSnapshotDraft } |
    { failure: Parameters<SnapshotCommitter['reportPrepareFailure']>[0] };
const asyncFunction = Object.getPrototypeOf(async function () {});

function failureIssue(error: unknown): Issue {
    try {
        if (isSnapshotDataError(error)) return {
            code: error instanceof JsonCopyLimitError && error.limit === 'bytes' ? 'SNAPSHOT_CAPACITY' : error.code,
            path: error.path, message: error.message,
        };
        if (error instanceof ViewToolContractError) {
            const { code, message, path } = error;
            return {
                code: code === 'TOOL_CAPACITY' || code === 'VIEW_CAPACITY' ? 'SNAPSHOT_CAPACITY' : 'SNAPSHOT_INVALID',
                message, ...(path === undefined ? {} : { path }),
            };
        }
        if (error instanceof Error) {
            const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
            const message = Object.getOwnPropertyDescriptor(error, 'message')?.value;
            if (isSnapshotPrepareIssueCode(code)) {
                const reason = Object.getOwnPropertyDescriptor(error, 'reason')?.value;
                const path = Object.getOwnPropertyDescriptor(error, 'path')?.value;
                return captureSnapshotPrepareIssue({ code, message: typeof reason === 'string' ? reason : message, path });
            }
        }
    } catch { /* Diagnostic capture cannot replace the App's error. */ }
    return { code: 'SNAPSHOT_INVALID', path: '$.build', message: 'Semantic projection commit failed' };
}

const closedError = () => Object.assign(new Error('Projection owner closed'), { code: 'PROJECTION_CLOSED' });

/** Bound allocations for a builder's captured author data or for a complete Frame. */
export function createFrameCopier() {
    return frameCopier(createJsonCopier(LOCAL_JSON_LIMITS));
}

function frameCopier(copy: ReturnType<typeof createJsonCopier>) {
    return Object.assign((input: unknown, path: string): JsonValue => {
        try { return copy(input); }
        catch (error) {
            if (!isSnapshotDataError(error)) {
                const failure = new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', path, 'Could not capture JSON data');
                Object.defineProperty(failure, 'cause', { value: error });
                throw failure;
            }
            throw new SnapshotDataError(error instanceof JsonCopyLimitError && error.limit === 'bytes' ? 'SNAPSHOT_CAPACITY' : error.code,
                path + error.path.slice(1), error.message);
        }
    }, { reserveNodes: copy.reserveNodes });
}

/** Stage live bindings with their View and Ref identities. Only a valid complete frame can install them. */
export function commitAppFrame(projection: SemanticProjectionCoordinator, registry: ReturnType<typeof createViewOwnedTools>,
    build: () => AppProjectionFrame,
    capture?: (build: () => AppProjectionFrame, copy: ReturnType<typeof createFrameCopier>) => AppProjectionFrame): PublishResult {
    return commitLocalFrame(projection, () => {
        if (typeof build !== 'function' || Object.getPrototypeOf(build) === asyncFunction)
            throw new SnapshotDataError('SNAPSHOT_INVALID', '$.build', 'Projection builder must be synchronous');
        const copiers = capture && createFrameJsonCopiers(LOCAL_JSON_LIMITS);
        const frame = capture && copiers ? capture(build, frameCopier(copiers.capture)) : build();
        const field = frame && Object.getOwnPropertyDescriptor(frame, 'views');
        if (!field?.enumerable || !('value' in field) || ![Object.prototype, null].includes(Object.getPrototypeOf(frame)) ||
            Reflect.ownKeys(frame).length !== 1 || !Array.isArray(field.value)) {
            if (ignoreNativePromiseRejection(frame))
                throw new SnapshotDataError('SNAPSHOT_INVALID', '$.build', 'Projection builder must be synchronous');
            throw new SnapshotDataError('SNAPSHOT_INVALID', '$', 'Expected a complete View frame');
        }
        const views: readonly AppFrameView[] = field.value;
        if (Object.getPrototypeOf(views) !== Array.prototype ||
            views.length > LOCAL_JSON_LIMITS.maxNodes || Reflect.ownKeys(views).length !== views.length + 1)
            throw new SnapshotDataError('SNAPSHOT_INVALID', '$.views', 'Expected a dense View array');
        // Capture all author values before the first enabled callback, under one allocation guard.
        const copy = frameCopier(copiers?.assemble ?? createJsonCopier(LOCAL_JSON_LIMITS));
        const data = Array.from({ length: views.length }, (_, index) => {
            const entry = Object.getOwnPropertyDescriptor(views, String(index));
            if (!entry?.enumerable || !('value' in entry) || !entry.value || typeof entry.value !== 'object' ||
                ![Object.prototype, null].includes(Object.getPrototypeOf(entry.value)))
                throw new SnapshotDataError('SNAPSHOT_INVALID', '$.views[' + index + ']', 'Expected a plain View record');
            const view: AppFrameView = Object.create(null);
            const path = '$.views[' + index + ']';
            const fields = new Map<string, unknown>();
            for (const key of Reflect.ownKeys(entry.value)) {
                const field = Object.getOwnPropertyDescriptor(entry.value, key);
                if (!field?.enumerable || !('value' in field) || typeof key !== 'string' ||
                    !['key', 'type', 'name', 'body', 'refs', 'context'].includes(key))
                    throw new SnapshotDataError('SNAPSHOT_INVALID', path, 'Unexpected or non-data frame field');
                fields.set(key, field.value);
            }
            for (const [key, field] of fields) {
                const value = copy(field, path + '.' + key);
                if (key === 'context' ? !value || typeof value !== 'object' || Array.isArray(value) :
                    key !== 'refs' && typeof value !== 'string')
                    throw new SnapshotDataError('SNAPSHOT_INVALID', path + '.' + key,
                        key === 'context' ? 'Expected a JSON object' : 'Expected a string');
                Object.defineProperty(view, key, { enumerable: true, value });
            }
            const { key, type, name, body, refs } = view;
            const captured = Object.hasOwn(view, 'refs') ? refs : [];
            if (!Array.isArray(captured))
                throw new SnapshotDataError('SNAPSHOT_INVALID', '$.views[' + index + '].refs', 'Expected Ref array');
            for (const [offset, ref] of captured.entries()) {
                const path = '$.views[' + index + '].refs[' + offset + ']';
                if (!ref || typeof ref !== 'object' || Array.isArray(ref) ||
                    ['id', 'scope', 'value', 'valueSchema'].some(key => !Object.hasOwn(ref, key)) ||
                    Object.keys(ref).some(key => !['id', 'scope', 'value', 'valueSchema', 'refType', 'itemType'].includes(key)))
                    throw new SnapshotDataError('SNAPSHOT_INVALID', path, 'Expected a complete Ref declaration');
            }
            return { view, key, type, name, body, refs: captured as readonly AppFrameRef[] };
        });
        const plan = prepareMountedFrame(registry, data.map(entry => entry.view), copy.reserveNodes);
        const ids: ViewIds = new Map();
        const contexts: Record<string, JsonObject> = Object.create(null);
        for (const [i, view] of data.entries()) {
            const { viewId, context } = plan.instances[i]!;
            let entries = ids.get(view.type);
            if (!entries) ids.set(view.type, entries = new Map());
            entries.set(view.key, viewId);
            if (context !== undefined) contexts[viewId] = context;
        }
        return {
            ...(Object.keys(contexts).length === 0 ? {} : { viewContexts: Object.freeze(contexts) }),
            ids,
            views: data.map(({ type, name, body }, index) => {
                const { viewId: id, viewInstanceId, toolIds, canClose, staticText } = plan.instances[index]!;
                if (staticText !== undefined)
                    return { id, type, viewInstanceId, name: id, body: staticText, static: true as const, canClose: false, toolIds };
                if (typeof body !== 'string')
                    throw new SnapshotDataError('SNAPSHOT_INVALID', '$.views[' + index + '].body', 'Expected a string body');
                return { id, type, name: name === undefined ? id : name, body, viewInstanceId, toolIds, canClose };
            }),
            refs: data.flatMap(({ refs }, index) => {
                const { viewId, viewInstanceId } = plan.instances[index]!;
                return refs.map(ref => ({ ...ref, viewId, viewInstanceId }));
            }),
            tools: plan.tools,
            viewTypes: registry.viewTypes(),
            accept: () => {
                try { plan.accept(); }
                catch (error) {
                    registry.dispose();
                    throw error;
                }
            },
        };
    });
}

/** Validate and accept one complete frame. Core owns the published snapshot. */
export class SemanticProjectionCoordinator {
    static {
        commitLocalFrame = (projection, build) => projection.#commit(build);
    }

    private epoch = 0;
    private committing = false;
    private commitIssue?: Issue;
    #prepared?: PreparedAppSnapshotDraft;
    private fault?: Issue;
    private closed = false;
    private poisoned = false;
    private queuedNotice = false;
    private readonly listeners = new Set<(token: ProjectionToken) => void>();

    constructor(private readonly source: ProjectionSource) {}

    readViewId(registry: ReturnType<typeof createViewOwnedTools>, type: string, key?: string): string | undefined {
        if (this.healthy) return registry.readViewId(type, key);
    }

    assertWritable(): void {
        if (this.stopped) throw closedError();
        if (this.committing) {
            const error = new SnapshotDataError('SNAPSHOT_INVALID', '$', 'Projection bindings cannot change during preparation');
            this.commitIssue ??= failureIssue(error);
            throw error;
        }
    }

    private get stopped(): boolean { return this.closed || this.poisoned || this.source.isStopped?.() === true; }

    #commit(build: () => MountedFrame): PublishResult {
        if (this.stopped) return stoppedPublication();
        if (this.committing) {
            this.commitIssue ??= { code: 'SNAPSHOT_INVALID', path: '$.build', message: 'Projection bindings cannot change during preparation' };
            return this.failureResult(this.commitIssue);
        }
        this.committing = true;
        try {
            const frame = build();
            if (this.commitIssue) return this.failureResult(this.commitIssue);
            return this.#prepare(frame);
        } catch (error) {
            return this.failureResult(this.commitIssue ?? failureIssue(error), { error });
        } finally {
            this.committing = false;
            this.commitIssue = undefined;
            this.scheduleNotice();
        }
    }

    #prepare({ views, refs, tools, viewTypes, accept, ids, viewContexts }: MountedFrame): PublishResult {
        const values: Record<string, StoredRef> = Object.create(null);
        for (const { id, value, viewId, viewInstanceId, refType, scope, itemType, valueSchema } of refs) {
            const key = refKey(viewId, viewInstanceId, id);
            if (Object.hasOwn(values, key)) throw new SnapshotDataError('SNAPSHOT_INVALID', '$.refs', 'Duplicate Ref in App frame');
            if (valueSchema === undefined) throw new SnapshotDataError('SNAPSHOT_INVALID', 'Ref ' + viewId + '.' + id + '.valueSchema', 'Declare a schema for every published Ref.');
            values[key] = Object.freeze({ id, ownerViewId: viewId, ownerViewInstanceId: viewInstanceId,
                scope, ...(refType === undefined ? {} : { refType }), ...(itemType === undefined ? {} : { itemType }),
                valueSchema, value });
        }
        const definitions: Record<string, ToolDescriptor> = Object.create(null);
        for (const tool of tools) {
            if (Object.hasOwn(definitions, tool.id)) throw new Error('Duplicate Tool definition');
            definitions[tool.id] = tool;
        }
        const candidate = Object.freeze({
            schemaVersion: SNAPSHOT_SCHEMA_VERSION, ...this.source.identity(),
            sourceEpoch: this.epoch + 1,
            views: Object.freeze(views.map(view => Object.freeze(view))),
            refs: Object.freeze(values), tools: Object.freeze(definitions),
            ...(viewContexts === undefined ? {} : { viewContexts }),
        });
        const checked = validateCapturedSnapshot(candidate as unknown as JsonValue, viewTypes);
        if (this.commitIssue) return this.failureResult(this.commitIssue);
        if (!checked.ok) return this.failureResult(checked.issue);

        const { draft } = checked;
        if (this.stopped) return stoppedPublication();
        if (this.commitIssue) return this.failureResult(this.commitIssue);
        const result = success(ids);
        // From here only the Core-owned plan installs state; if that fails,
        // the inventory cannot be certified and this execution must fail closed.
        try { accept(); }
        catch (error) {
            const issue = failureIssue(error);
            const failure = this.failureResult(issue, {error});
            this.poisoned = true;
            return failure;
        }
        this.#prepared = draft;
        this.epoch = draft.sourceEpoch;
        this.fault = undefined;
        return result;
    }

    private failureResult(issue: Issue, cause?: { readonly error: unknown }): Extract<PublishResult, {ok: false}> {
        if (this.stopped) return stoppedPublication();
        const { code, message, path } = publicFrameIssue(issue);
        const diagnostic = Object.freeze({ code: sanitizeDiagnosticText(code, 128) || 'SNAPSHOT_INVALID',
            message: sanitizeDiagnosticText(message, 4096), ...(path === undefined ? {} : { path: sanitizeDiagnosticText(path) }) });
        const failure = { ok: false as const, issue: diagnostic };
        this.fault = diagnostic;
        if (cause) Object.defineProperty(failure, 'cause', { value: cause.error });
        return Object.freeze(failure);
    }

    nextPublication(): Publication {
        if (this.closed || this.source.isStopped?.() === true) throw closedError();
        if (this.committing) throw new Error('Projection commit is still active');
        if (!this.fault && this.#prepared) return { draft: this.#prepared };
        return { failure: { ...this.source.identity(), sourceEpoch: this.epoch,
            issue: this.fault ?? { code: 'SNAPSHOT_INVALID', message: 'Projection has no successful commit' } } };
    }

    publishTo(committer: SnapshotCommitter, viewTypes?: readonly MinimalViewType[]) {
        const publication = this.nextPublication();
        return 'draft' in publication ? committer.accept(publication.draft, viewTypes) : committer.reportPrepareFailure(publication.failure);
    }

    get failure(): Issue | undefined { return this.fault; }
    get healthy(): boolean { return !this.stopped && !this.committing && !this.fault && !!this.#prepared; }

    close(): void {
        this.closed = true;
        this.#prepared = undefined;
        this.fault = undefined;
        this.listeners.clear();
    }

    token(): ProjectionToken {
        return Object.freeze({ epoch: this.epoch, ready: !this.closed && !this.committing });
    }

    subscribe(listener: (token: ProjectionToken) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private scheduleNotice(): void {
        if (this.closed || this.queuedNotice || this.listeners.size === 0) return;
        this.queuedNotice = true;
        queueMicrotask(() => {
            this.queuedNotice = false;
            if (!this.token().ready) return;
            const token = this.token();
            for (const listener of [...this.listeners]) {
                try { listener(token); } catch { /* Subscriber errors do not invalidate the projection. */ }
            }
        });
    }
}
