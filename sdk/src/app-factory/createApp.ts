import {
    SnapshotDataError, captureAppMetadata, isInstanceName,
    type AppID, type AppLaunchConfig, type DesktopID, type JsonObject, type PublishResult as CorePublishResult,
} from '@aotui/core';
import {
    APP_LIFECYCLE_PROTOCOL, VIEW_TYPE_TOOL_PROTOCOL,
    type AppFrameRef, type AppLifecycleCallbacks, type AppProjectionFrame, type RuntimeContext, type TUIAppFactory as CoreAppFactory,
} from '@aotui/core/producer';
import { captureViewTypes, readViewType, type ViewContextProps, type ViewType } from '../tools/view-type-tool.js';
import { dataFields, invalid } from './data-fields.js';
import { collectFrameRefs, type FrameCallback } from './refs.js';

declare const viewHandle: unique symbol;
declare const frameBrand: unique symbol;
export interface ViewFrame { readonly [frameBrand]: true }
type FrameData = {
    readonly body: string;
    readonly name?: string;
};
type FrameOptions<D extends ViewType> = FrameData & ViewContextProps<D>;
type UnionKeys<Value> = Value extends unknown ? keyof Value : never;
type FrameOutputKeys<Input> = Input extends FrameCallback<infer Output> ? UnionKeys<Output> : keyof Input;
type BuildFrame<Options> = <const Input extends Options | FrameCallback<Options>>(
    input: Input & Record<Exclude<FrameOutputKeys<Input>, keyof Options>, never>,
) => ViewFrame;
type CreateViewOptions<D extends ViewType> = {
    readonly idPrefix?: [D['multiplicity']] extends ['multiple'] ? string : never;
    readonly id?: never;
};
export interface ViewHandle<D extends ViewType = ViewType> {
    readonly [viewHandle]: D['staticText'];
    readonly frame: D extends { readonly staticText: string } ? () => ViewFrame : BuildFrame<FrameOptions<D>>;
}
type Handles<D extends ViewType> = D extends unknown ? ViewHandle<D> : never;

export type PublishResult = Readonly<{ ok: true; viewId(handle: ViewHandle): string | undefined }> |
    Extract<CorePublishResult, { ok: false }>;

export interface AppAuthorContext {
    readonly appId: AppID;
    readonly desktopId: DesktopID;
    readonly launchConfig?: AppLaunchConfig;
    readonly signal: AbortSignal;
    defineViewTypes(types: readonly ViewType[]): void;
    registerLifecycle(callbacks: AppLifecycleCallbacks): void;
    /** Commit one complete local frame synchronously. */
    publish(build: () => readonly ViewFrame[]): PublishResult;
    /** Read the handle's routing ID from the current healthy local frame. */
    readViewId(handle: ViewHandle): string | undefined;
    requestAttention(): void;
}

/** Lets author declaration emit name the factory through the SDK entry. */
export interface TUIAppFactory extends CoreAppFactory {}

export interface CreateAppConfig {
    readonly app_name: string;
    initialize(app: AppAuthorContext): void | Promise<void>;
}

type CapturedViewType = ReturnType<typeof readViewType>;
const frames = new WeakMap<object, {
    handle: object;
    type: CapturedViewType;
    idPrefix?: string;
    output?: FrameData & { readonly context?: JsonObject; readonly refs: readonly AppFrameRef[] };
}>();
const asyncFunction = Object.getPrototypeOf(async function () {});
const noRefs: readonly AppFrameRef[] = Object.freeze([]);

function ignoreNativePromiseRejection(input: unknown): boolean {
    if (!input || typeof input !== 'object') return false;
    const ignore = () => {};
    try {
        // The Promise brand check does not read a thenable's .then.
        void Promise.prototype.then.call(input, ignore, ignore);
        return true;
    } catch {
        return false;
    }
}

function dense(input: unknown, path: string): readonly unknown[] {
    if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) {
        ignoreNativePromiseRejection(input);
        invalid(path, 'Expected a dense synchronous array');
    }
    const descriptors = Object.getOwnPropertyDescriptors(input);
    const length = Object.getOwnPropertyDescriptor(input, 'length')?.value;
    if (!Number.isSafeInteger(length) || length < 0 || Reflect.ownKeys(descriptors).length !== length + 1)
        invalid(path, 'Expected only array elements');
    return Array.from({ length }, (_, i) => {
        const field = descriptors[String(i)];
        if (!field || !field.enumerable || !('value' in field)) invalid(path + '[' + i + ']', 'Expected a data element');
        return field.value;
    });
}

/** Reusable handle with no routing ID or business state. */
export function createView<const D extends ViewType>(type: D, options?: CreateViewOptions<NoInfer<D>>): Handles<D>;
export function createView(input: ViewType, options?: unknown): unknown {
    const type = readViewType(input);
    const { descriptor, contextual } = type;
    const { idPrefix } = dataFields(options === undefined ? {} : options, descriptor.multiplicity === 'multiple' ? ['idPrefix'] : [], '$.options');
    if (idPrefix !== undefined && !isInstanceName(idPrefix))
        invalid('$.options.idPrefix', 'A multiple ViewType accepts a valid idPrefix');
    const prefix = idPrefix === undefined ? {} : { idPrefix };
    const label = idPrefix ?? descriptor.id ?? descriptor.name;
    const handle = Object.freeze({ frame(input?: unknown): ViewFrame {
        const frame = Object.freeze({}) as ViewFrame;
        if (descriptor.staticText !== undefined) {
            if (arguments.length !== 0) invalid('$.frame', 'Call frame() without arguments for a static View');
            frames.set(frame, { handle, type });
            return frame;
        }
        let refs = noRefs;
        if (typeof input === 'function') {
            const prototype = Object.getPrototypeOf(input);
            if (prototype === asyncFunction ||
                (prototype && Object.getOwnPropertyDescriptor(prototype, Symbol.toStringTag)?.value === 'AsyncFunction'))
                invalid('$.frame', 'Frame callback must be synchronous');
            const captured = collectFrameRefs(input as FrameCallback<unknown>);
            if (ignoreNativePromiseRejection(captured.output))
                invalid('$.frame', 'Frame callback must be synchronous');
            input = captured.output;
            refs = captured.refs;
        }
        const data = dataFields(input, ['body', 'name', 'context'], '$.frame');
        if (Object.hasOwn(data, 'context') !== contextual)
            throw new SnapshotDataError('TOOL_BINDING_INVALID', 'View ' + label + '.context',
                contextual ? 'Supply the instance context object for this ViewType' : 'This ViewType does not accept context');
        const output = Object.freeze({ ...data, refs }) as FrameData & { context?: JsonObject; refs: readonly AppFrameRef[] };
        frames.set(frame, { handle, type, ...prefix, output });
        return frame;
    } });
    return handle;
}

function authorSignal(signal: RuntimeContext['signal']): AbortSignal {
    const invalidSignal = () => Object.assign(new TypeError('The SDK requires the owner’s native AbortSignal'),
        { code: 'APP_INVALID_INSTANCE', path: 'signal' });
    if (!(signal instanceof AbortSignal)) throw invalidSignal();
    let aborted: boolean;
    try { aborted = Reflect.get(AbortSignal.prototype, 'aborted', signal); }
    catch { throw invalidSignal(); }
    if (aborted) throw Object.assign(new Error('App projection is closed'), { code: 'PROJECTION_CLOSED' });
    return signal;
}

/** Create a managed App factory. */
export function createApp(config: CreateAppConfig): TUIAppFactory {
    const { app_name } = captureAppMetadata({ app_name: Object.getOwnPropertyDescriptor(config, 'app_name')?.value });
    const initializeField = Object.getOwnPropertyDescriptor(config, 'initialize');
    if (!initializeField?.enumerable || !('value' in initializeField) || typeof initializeField.value !== 'function')
        throw Object.assign(new TypeError('App requires an initialize function'), { code: 'APP_INVALID_EXPORT', path: 'initialize' });
    if (Object.hasOwn(config, 'viewTypes'))
        throw Object.assign(new TypeError('Call app.defineViewTypes inside initialize'), { code: 'APP_INVALID_EXPORT', path: 'viewTypes' });
    const initializeAuthor: CreateAppConfig['initialize'] = initializeField.value;
    return { app_name, toolAuthoringProtocol: VIEW_TYPE_TOOL_PROTOCOL, appLifecycleSupport: APP_LIFECYCLE_PROTOCOL, initialize };

    async function initialize(context: RuntimeContext) {
        const { appId, desktopId, launchConfig, appLifecycle } = context;
        if (appLifecycle?.protocol !== APP_LIFECYCLE_PROTOCOL || typeof appLifecycle.register !== 'function')
            throw new Error('APP_LIFECYCLE_UNSUPPORTED');
        const signal = authorSignal(context.signal);
        let types: ReadonlyMap<string, CapturedViewType> | undefined;
        let initializing = true;
        let defining = false;

        function build(builder: () => readonly ViewFrame[]): AppProjectionFrame {
            if (types === undefined)
                throw new SnapshotDataError('VIEW_TYPE_INVALID', 'viewTypes', 'Call app.defineViewTypes before publishing');
            if (typeof builder !== 'function' || Object.getPrototypeOf(builder) === asyncFunction)
                invalid('$.build', 'Projection builder must be synchronous');
            const views: AppProjectionFrame['views'][number][] = [];
            for (const frame of dense(builder(), '$.views')) {
                const entry = frames.get(frame as object);
                if (!entry) invalid('$.views', 'Expected a ViewFrame created by a View handle');
                const { handle, type, idPrefix, output } = entry;
                const name = type.descriptor.name;
                if (types.get(name) !== type)
                    throw new SnapshotDataError('VIEW_TYPE_INVALID', name, 'Use the ViewType descriptor registered by this App instance');
                if (output === undefined) {
                    views.push({ owner: handle, type: name });
                    continue;
                }
                views.push({ owner: handle, type: name, body: output.body, refs: output.refs,
                    ...(idPrefix === undefined ? {} : { idPrefix }),
                    ...(output.name === undefined ? {} : { name: output.name }),
                    // Core validates and freezes this source before calling any predicate or handler.
                    ...(Object.hasOwn(output, 'context') ? { context: output.context! } : {}),
                });
            }
            return { views };
        }

        try {
            const pending = initializeAuthor({
                appId, desktopId, signal,
                ...(launchConfig === undefined ? {} : { launchConfig }),
                defineViewTypes(declarations) {
                    if (!initializing)
                        throw new SnapshotDataError('VIEW_TYPE_INVALID', 'viewTypes', 'Declare ViewTypes during initialize');
                    if (types !== undefined || defining)
                        throw Object.assign(new TypeError('Define ViewTypes once per App instance'),
                            { code: 'VIEW_TYPE_DUPLICATE', path: 'viewTypes' });
                    defining = true;
                    try {
                        const captured = captureViewTypes(declarations);
                        context.defineViewTypes([...captured.values()].map(({ definition }) => definition));
                        types = captured;
                    } finally { defining = false; }
                },
                registerLifecycle(callbacks) {
                    const lifecycle = dataFields(callbacks, ['close'], '$.lifecycle');
                    if (lifecycle.close !== undefined && typeof lifecycle.close !== 'function')
                        invalid('$.lifecycle.close', 'Expected a close callback');
                    appLifecycle.register(lifecycle as AppLifecycleCallbacks);
                },
                publish(builder) {
                    const count = arguments.length;
                    return context.publishFrame(() => {
                        if (count !== 1) invalid('$.build', 'Pass one synchronous builder to publish');
                        return build(builder);
                    });
                },
                readViewId: handle => context.readViewId(handle),
                requestAttention: () => context.requestAttention(),
            });
            const result = pending === undefined ? undefined : await pending;
            if (result !== undefined)
                throw Object.assign(new Error('App initialize must return void; use registerLifecycle'),
                    { code: 'APP_INVALID_INSTANCE', path: 'initialize' });
            if (types === undefined)
                throw new SnapshotDataError('VIEW_TYPE_INVALID', 'viewTypes', 'Call app.defineViewTypes during initialize');
        } finally { initializing = false; }
    }
}
