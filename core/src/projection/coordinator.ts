import type { Issue } from '../errors.js';
import type { ViewToolInvocationTerminal } from '../tool/invocation-terminal.js';
import { isSnapshotDataError, JsonCopyLimitError, SnapshotDataError, createFrameJsonCopiers, createJsonCopier,
    sanitizeDiagnosticText } from '../snapshot/json.js';
import { LOCAL_JSON_LIMITS, publicFrameIssue, refKey } from '../snapshot/snapshot-support.js';
import type {
    JsonObject, JsonValue, MinimalViewType, PreparedAppSnapshotDraft,
    StoredRef, SnapshotCommitter,
    ToolDescriptor, ToolRoute, ViewSnapshot, ViewToolReceiver,
} from '../snapshot/types.js';
import { appWireFrame, checkAppWireProfile } from '../snapshot/app-wire-profile.js';
import { captureVersionedStatic, type VersionedStaticSnapshot } from '../snapshot/versioned-static.js';
import { validateCapturedSnapshot } from '../snapshot/validate-snapshot.js';
import { createViewOwnedTools, ignoreNativePromiseRejection, prepareMountedFrame, ViewToolContractError,
    type AppViewTypeDefinition, type ViewOwnedToolsOptions } from '../tool/view-owned-tools.js';

export interface AppFrameRef {
    readonly id: string;
    readonly value: JsonValue;
    readonly valueSchema: JsonObject;
}

/** Static instances carry only their type; ordinary instances supply a complete body. */
export type AppFrameView = Readonly<{ type: string }> & (
    | Readonly<{ body?: never; name?: never; key?: never; refs?: never; context?: never }>
    | Readonly<{ body: string; name?: string; key?: string; refs: readonly AppFrameRef[]; context?: JsonObject }>
);
export interface AppProjectionFrame {
    readonly vstatic?: VersionedStaticSnapshot;
    readonly views: readonly AppFrameView[];
}
export type PublishResult = Readonly<{ ok: true; sourceEpoch?: number; viewId(type: string, key?: string): string | undefined }> |
    Readonly<{ ok: false; issue: Issue; cause?: unknown }>;

const stoppedInvocation: ViewToolInvocationTerminal = Object.freeze({
    status: 'rejected', issue: Object.freeze({ code: 'APP_STOPPED', message: 'The App is stopping.' }),
});

type ViewIds = Map<string, Map<string | undefined, string>>;

function success(ids: ViewIds, sourceEpoch: number): Extract<PublishResult, {ok: true}> {
    return Object.freeze({ ok: true, sourceEpoch, viewId: (type: string, key?: string) => ids.get(type)?.get(key) });
}

function stoppedPublication(): Extract<PublishResult, {ok: false}> {
    return Object.freeze({ ok: false, issue: Object.freeze({ code: 'APP_STOPPED', message: 'App projection is stopped' }) });
}
function exhaustedPublication(): Extract<PublishResult, {ok: false}> {
    return Object.freeze({ ok: false, issue: Object.freeze({ code: 'SNAPSHOT_CAPACITY', message: 'App publication sequence exhausted' }) });
}
export type AppProducerOptions = ViewOwnedToolsOptions & Readonly<{
    /** Bind this execution to the default App wire profile. Local Core retains its allocation guard. */
    wireProfile?: boolean;
    versionedStatic?: 'disabled' | 'optional' | 'required';
}>;

type PublicationOptions = Readonly<{ includeViewTypes?: boolean }>;
type FrameBuilder = (this: void) => AppProjectionFrame;
type FrameCapture = (this: void, build: FrameBuilder, copy: ReturnType<typeof createFrameCopier>) => AppProjectionFrame;

/** Complete candidate with prospective identities from the View registry. */
interface MountedFrame {
    readonly vstatic?: VersionedStaticSnapshot;
    readonly views: readonly ViewSnapshot[];
    readonly refs: readonly (AppFrameRef & { readonly viewId: string; readonly viewInstanceId: string })[];
    readonly tools: readonly ToolDescriptor[];
    readonly viewTypes: readonly MinimalViewType[];
    readonly accept: () => void;
    readonly viewContexts?: Readonly<Record<string, JsonObject>>;
    readonly ids: ViewIds;
}

type ProjectionToken = Readonly<{ epoch: number; ready: boolean }>;
type ProjectionListener = (this: void, token: ProjectionToken) => void;
type Publication = { draft: PreparedAppSnapshotDraft; viewTypes?: readonly MinimalViewType[] } |
    { failure: Parameters<SnapshotCommitter['reportPrepareFailure']>[0] };
const asyncFunction = Object.getPrototypeOf(async function () {});

function failureIssue(error: unknown): Issue {
    try {
        if (isSnapshotDataError(error)) {
            const reason = Object.getOwnPropertyDescriptor(error, 'reason')?.value;
            return {
                code: error instanceof JsonCopyLimitError && error.limit === 'bytes' ? 'SNAPSHOT_CAPACITY' : error.code,
                path: error.path, message: typeof reason === 'string' ? reason : error.message,
            };
        }
        if (error instanceof ViewToolContractError) {
            const { code, message, path } = error;
            return {
                code: code === 'TOOL_CAPACITY' || code === 'VIEW_CAPACITY' ? 'SNAPSHOT_CAPACITY' : 'SNAPSHOT_INVALID',
                message, ...(path === undefined ? {} : { path }),
            };
        }
    } catch { /* Diagnostic capture cannot replace the App's error. */ }
    return { code: 'SNAPSHOT_INVALID', path: '$.build', message: 'Semantic projection commit failed' };
}

function readPublicationOptions(options: PublicationOptions): boolean {
    if (!options || typeof options !== 'object' || Reflect.ownKeys(options).some(key => key !== 'includeViewTypes'))
        throw new TypeError('Expected publication options with includeViewTypes');
    const field = Object.getOwnPropertyDescriptor(options, 'includeViewTypes');
    if (field === undefined) return false;
    if (!field.enumerable || !('value' in field) || typeof field.value !== 'boolean')
        throw new TypeError('Expected a boolean includeViewTypes');
    return field.value;
}

const closedError = () => Object.assign(new Error('Projection owner closed'), { code: 'PROJECTION_CLOSED' });

/** Bound allocations for a builder's captured author data or for a complete Frame. */
export function createFrameCopier() {
    return frameCopier(createJsonCopier({ ...LOCAL_JSON_LIMITS, capacityLabel: 'App Frame capture' }));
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

function prepareAppFrame(registry: ReturnType<typeof createViewOwnedTools>, build: FrameBuilder, capture?: FrameCapture): MountedFrame {
    if (typeof build !== 'function' || Object.getPrototypeOf(build) === asyncFunction)
        throw new SnapshotDataError('SNAPSHOT_INVALID', '$.build', 'Projection builder must be synchronous');
    const copiers = capture && createFrameJsonCopiers({ ...LOCAL_JSON_LIMITS, capacityLabel: 'App Frame capture' });
    const frame = capture && copiers ? capture(build, frameCopier(copiers.capture)) : build();
    const field = frame && Object.getOwnPropertyDescriptor(frame, 'views');
    if (!field?.enumerable || !('value' in field) || ![Object.prototype, null].includes(Object.getPrototypeOf(frame)) ||
        Reflect.ownKeys(frame).some(key => key !== 'views' && key !== 'vstatic') || !Array.isArray(field.value)) {
        if (ignoreNativePromiseRejection(frame))
            throw new SnapshotDataError('SNAPSHOT_INVALID', '$.build', 'Projection builder must be synchronous');
        throw new SnapshotDataError('SNAPSHOT_INVALID', '$', 'Expected a complete View frame');
    }
    const staticField = Object.getOwnPropertyDescriptor(frame, 'vstatic');
    if (staticField && (!staticField.enumerable || !('value' in staticField)))
        throw new SnapshotDataError('SNAPSHOT_INVALID', '$.vstatic', 'Expected an own Static data field.');
    const vstatic = staticField && captureVersionedStatic(staticField.value);
    const views: readonly AppFrameView[] = field.value;
    if (Object.getPrototypeOf(views) !== Array.prototype ||
        views.length > LOCAL_JSON_LIMITS.maxNodes || Reflect.ownKeys(views).length !== views.length + 1)
        throw new SnapshotDataError('SNAPSHOT_INVALID', '$.views', 'Expected a dense View array');
    // Capture all author values before the first enabled callback, under one allocation guard.
    const copy = frameCopier(copiers?.assemble ?? createJsonCopier({ ...LOCAL_JSON_LIMITS, capacityLabel: 'App Frame capture' }));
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
        const refFields = ['id', 'value', 'valueSchema'];
        for (const [offset, ref] of captured.entries()) {
            const path = '$.views[' + index + '].refs[' + offset + ']';
            if (!ref || typeof ref !== 'object' || Array.isArray(ref) ||
                refFields.some(key => !Object.hasOwn(ref, key)) ||
                Object.keys(ref).some(key => !refFields.includes(key)))
                throw new SnapshotDataError('SNAPSHOT_INVALID', path, 'Expected a complete Ref declaration');
        }
        return { view, key, type, name, body, refs: captured as readonly AppFrameRef[] };
    });
    const plan = prepareMountedFrame(registry, data.map(entry => entry.view), (count, path) => {
        try { copy.reserveNodes(count, path); }
        catch (error) {
            if (error instanceof JsonCopyLimitError) throw new SnapshotDataError('SNAPSHOT_CAPACITY', path, error.message);
            throw error;
        }
    });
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
        ids, ...(vstatic ? { vstatic } : {}),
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
}

/** Owns the declarations, opening identities, and frames of one App execution. */
export class AppProducer {
    readonly #identity: Readonly<{ appId: string; instanceId: string }>;
    #registry: ReturnType<typeof createViewOwnedTools>;
    readonly #registryOptions: ViewOwnedToolsOptions;
    readonly #wireProfile: boolean;
    readonly #staticMode: NonNullable<AppProducerOptions['versionedStatic']>;
    private defining = false;
    private defined = false;
    readonly #signal: AppProducerOptions['signal'];

    private epoch = 0;
    private exhausted = false;
    private committing = false;
    private commitIssue?: Issue;
    #prepared?: PreparedAppSnapshotDraft;
    private fault?: Issue;
    private closed = false;
    private poisoned = false;
    private queuedNotice = false;
    private readonly listeners = new Set<ProjectionListener>();

    constructor(appId: string, instanceId: string, { signal, onDiagnostic, wireProfile = false, versionedStatic = 'optional' }: AppProducerOptions = {}) {
        this.#identity = Object.freeze({ appId, instanceId });
        this.#registryOptions = {
            ...(signal === undefined ? {} : { signal }), ...(onDiagnostic === undefined ? {} : { onDiagnostic }),
        };
        this.#registry = createViewOwnedTools(appId, instanceId, this.#registryOptions);
        if (typeof wireProfile !== 'boolean') throw new TypeError('Expected boolean wireProfile');
        this.#wireProfile = wireProfile;
        this.#staticMode = versionedStatic;
        this.#signal = signal;
    }

    defineViewTypes(definitions: readonly AppViewTypeDefinition[]): void {
        this.#assertWritable();
        if (!this.#wireProfile) {
            this.#registry.defineViewTypes(definitions);
            return;
        }
        if (this.defined || this.defining)
            throw new ViewToolContractError('TOOL_DUPLICATE', 'App Tool definitions were already supplied');
        this.defining = true;
        // Capture and normalize in the existing registry implementation. Install
        // the complete candidate only after its actual wire declaration fits.
        const candidate = createViewOwnedTools(this.#identity.appId, this.#identity.instanceId, this.#registryOptions);
        try {
            candidate.defineViewTypes(definitions);
            checkAppWireProfile(candidate.viewTypes(), 'viewTypes');
            this.#assertWritable();
            this.#registry.dispose();
            this.#registry = candidate;
            this.defined = true;
        } catch (error) {
            candidate.dispose();
            throw error;
        } finally { this.defining = false; }
    }

    commit(build: FrameBuilder, capture?: FrameCapture): PublishResult {
        return this.#commit(() => prepareAppFrame(this.#registry, build, capture));
    }

    readViewId(type: string, key?: string): string | undefined {
        if (this.healthy) return this.#registry.readViewId(type, key);
    }

    invokeTypeTool(tool: ToolRoute, receiver: ViewToolReceiver, args: unknown, context?: JsonObject): Promise<ViewToolInvocationTerminal> {
        if (this.stopped) return Promise.resolve(stoppedInvocation);
        return this.#registry.invokeTypeTool(tool, receiver, args, context);
    }

    closeView(type: string, receiver: ViewToolReceiver, context?: JsonObject): Promise<ViewToolInvocationTerminal> {
        if (this.stopped) return Promise.resolve(stoppedInvocation);
        return this.#registry.closeView(type, receiver, context);
    }

    #assertWritable(): void {
        if (this.stopped) throw closedError();
        if (this.committing) {
            const error = new SnapshotDataError('SNAPSHOT_INVALID', '$', 'Projection bindings cannot change during preparation');
            this.commitIssue ??= failureIssue(error);
            throw error;
        }
    }

    private get stopped(): boolean { return this.closed || this.poisoned || this.#signal?.aborted === true; }

    #commit(build: () => MountedFrame): PublishResult {
        if (this.stopped) return stoppedPublication();
        if (this.exhausted || this.epoch >= Number.MAX_SAFE_INTEGER) {
            this.exhausted = true;
            return exhaustedPublication();
        }
        if (this.defining) return this.failureResult({ code: 'SNAPSHOT_INVALID', path: '$.viewTypes', message: 'ViewType declarations are being prepared' });
        if (this.committing) {
            this.commitIssue ??= { code: 'SNAPSHOT_INVALID', path: '$.build', message: 'Projection bindings cannot change during preparation' };
            return this.failureResult(this.commitIssue, undefined, false);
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

    #prepare({ views, refs, tools, viewTypes, accept, ids, viewContexts, vstatic }: MountedFrame): PublishResult {
        const values: Record<string, StoredRef> = Object.create(null);
        for (const { id, value, viewId, viewInstanceId, valueSchema } of refs) {
            const key = refKey(viewId, viewInstanceId, id);
            if (Object.hasOwn(values, key)) throw new SnapshotDataError('SNAPSHOT_INVALID', '$.refs', 'Duplicate Ref in App frame');
            if (valueSchema === undefined) throw new SnapshotDataError('SNAPSHOT_INVALID', 'Ref ' + viewId + '.' + id + '.valueSchema', 'Declare a schema for every published Ref.');
            values[key] = Object.freeze({ id, ownerViewId: viewId, ownerViewInstanceId: viewInstanceId,
                valueSchema, value });
        }
        const definitions: Record<string, ToolDescriptor> = Object.create(null);
        for (const tool of tools) {
            if (Object.hasOwn(definitions, tool.id)) throw new Error('Duplicate Tool definition');
            definitions[tool.id] = tool;
        }
        const previousStatic = this.#prepared?.vstatic;
        const completeStatic = vstatic ? captureVersionedStatic(vstatic, previousStatic) : previousStatic;
        if (this.#staticMode === 'disabled' && completeStatic || this.#staticMode === 'required' && !completeStatic)
            throw new SnapshotDataError('SNAPSHOT_INVALID', '$.vstatic', 'The complete Static collection must match the negotiated capability.');
        const candidate = Object.freeze({
            ...(completeStatic ? { vstatic: completeStatic } : {}),
            ...this.#identity,
            sourceEpoch: this.epoch + 1,
            views: Object.freeze(views.map(view => Object.freeze(view))),
            refs: Object.freeze(values), tools: Object.freeze(definitions),
            ...(viewContexts === undefined ? {} : { viewContexts }),
        });
        if (this.#wireProfile) {
            checkAppWireProfile(candidate, 'draft');
            checkAppWireProfile(appWireFrame(candidate), 'frame');
        }
        const checked = validateCapturedSnapshot(candidate as unknown as JsonValue, viewTypes);
        if (this.commitIssue) return this.failureResult(this.commitIssue);
        if (!checked.ok) return this.failureResult(checked.issue);

        const { draft } = checked;
        if (this.stopped) return stoppedPublication();
        if (this.commitIssue) return this.failureResult(this.commitIssue);
        const result = success(ids, draft.sourceEpoch);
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

    private failureResult(issue: Issue, cause?: { readonly error: unknown }, advanceEpoch = true): Extract<PublishResult, {ok: false}> {
        if (this.stopped) return stoppedPublication();
        const { code, message, path } = publicFrameIssue(issue);
        const diagnostic = Object.freeze({ code: sanitizeDiagnosticText(code, 128) || 'SNAPSHOT_INVALID',
            message: sanitizeDiagnosticText(message, 4096), ...(path === undefined ? {} : { path: sanitizeDiagnosticText(path) }) });
        const failure = { ok: false as const, issue: diagnostic };
        if (advanceEpoch) {
            if (this.epoch >= Number.MAX_SAFE_INTEGER) {
                this.exhausted = true;
                return exhaustedPublication();
            }
            this.epoch += 1;
            this.fault = diagnostic;
        }
        if (cause) Object.defineProperty(failure, 'cause', { value: cause.error });
        return Object.freeze(failure);
    }

    nextPublication(options?: PublicationOptions): Publication {
        if (this.closed || this.#signal?.aborted === true) throw closedError();
        if (this.committing) throw new Error('Projection commit is still active');
        const includeViewTypes = options === undefined ? false : readPublicationOptions(options);
        if (!this.fault && this.#prepared)
            return { draft: this.#prepared, ...(includeViewTypes ? { viewTypes: this.#registry.viewTypes() } : {}) };
        return { failure: { ...this.#identity, sourceEpoch: this.epoch,
            issue: this.fault ?? { code: 'SNAPSHOT_INVALID', message: 'Projection has no successful commit' } } };
    }

    publishTo(committer: SnapshotCommitter, options?: PublicationOptions) {
        const publication = this.nextPublication(options);
        return 'draft' in publication
            ? committer.accept(publication.draft, publication.viewTypes)
            : committer.reportPrepareFailure(publication.failure);
    }

    get failure(): Issue | undefined { return this.fault; }
    get healthy(): boolean { return !this.stopped && !this.committing && !this.fault && !!this.#prepared; }

    close(): void {
        this.closed = true;
        this.#registry.dispose();
        this.#prepared = undefined;
        this.fault = undefined;
        this.listeners.clear();
    }

    token(): ProjectionToken {
        return Object.freeze({ epoch: this.epoch, ready: !this.closed && !this.committing });
    }

    subscribe(listener: ProjectionListener): () => void {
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
