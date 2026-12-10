import {
    SnapshotDataError, captureAppCapabilities, captureAppMetadata,
    type AppCapability, type VersionedStaticSnapshot, type AppID, type AppLaunchConfig, type DesktopID, type JsonObject, type PublishResult as CorePublishResult, type TUIAppFactory,
} from '@aotui/core';
import type { AppFrameRef, AppProjectionFrame, ExecutionDiagnostic } from '@aotui/core/producer';
import { captureViewTypes, type ViewIdQuery, type ViewType } from '../tools/view-type-tool.js';
import { connectApp, type AuthorServices } from './connect-app.js';
import { dataFields, invalid } from './data-fields.js';
import { capturePublication, checkKey, enterFrameCapture, ignoreNativePromiseRejection, isAsyncFunction, type ViewFrame } from './frames.js';

export type PublishResult = Readonly<{ ok: true; sourceEpoch?: number; viewId: ViewIdQuery }> | Extract<CorePublishResult, { ok: false }>;

export type AppExecutionDiagnostic = ExecutionDiagnostic;

export interface AppLifecycleCallbacks {
    close?(this: void): void | Promise<void>;
    onDiagnostic?(this: void, diagnostic: AppExecutionDiagnostic): void;
}

export interface VersionedAppFrame {
    readonly views: readonly ViewFrame[];
    readonly vstatic?: VersionedStaticSnapshot;
}
export interface AppAuthorContext {
    readonly capabilities: readonly AppCapability[];
    readonly appId: AppID;
    readonly desktopId: DesktopID;
    readonly launchConfig?: AppLaunchConfig;
    readonly signal: AbortSignal;
    defineViewTypes(types: readonly ViewType[]): void;
    registerLifecycle(callbacks: AppLifecycleCallbacks): void;
    /** Commit one complete local frame synchronously. */
    publish(build: (this: void) => readonly ViewFrame[]): PublishResult;
    publish(build: (this: void) => VersionedAppFrame): PublishResult;
    /** Read the type and key's routing ID from the current healthy local frame. */
    readonly readViewId: ViewIdQuery;
    requestAttention(): void;
}

export interface CreateAppConfig {
    readonly capabilities?: readonly AppCapability[];
    readonly requires?: readonly AppCapability[];
    readonly app_name: string;
    initialize(this: void, app: AppAuthorContext): void | Promise<void>;
}

type RegisteredTypes = Pick<WeakMap<ViewType, Readonly<{ name: string; mode: 'static' | 'single' | 'multiple' }>>, 'get'>;

function readType(registered: RegisteredTypes | undefined, viewType: ViewType, path: string) {
    const type = registered?.get(viewType);
    if (!type) throw new SnapshotDataError('VIEW_TYPE_INVALID', path, 'Use the ViewType definition registered by this App instance');
    return type;
}

function viewQuery(registered: RegisteredTypes | undefined, viewType: ViewType, args: readonly unknown[]) {
    const { name, mode } = readType(registered, viewType, 'ViewType');
    if (args.length > 1) invalid('ViewType.key', 'A ViewType accepts at most one key');
    if (mode === 'static' && args.length !== 0) invalid('ViewType.key', 'Query a static ViewType without a key');
    return { name, key: checkKey(args[0], mode === 'multiple', 'ViewType.key') };
}

function lookup(registered: RegisteredTypes | undefined, get: (type: string, key?: string) => string | undefined): ViewIdQuery {
    return (viewType: ViewType, ...args: readonly unknown[]) => {
        const { name, key } = viewQuery(registered, viewType, args);
        return get(name, key);
    };
}

function buildFrame(builder: () => readonly ViewFrame[] | VersionedAppFrame, registered: RegisteredTypes | undefined): AppProjectionFrame {
    if (registered === undefined)
        throw new SnapshotDataError('VIEW_TYPE_INVALID', 'viewTypes', 'Call app.defineViewTypes before publishing');
    if (typeof builder !== 'function' || isAsyncFunction(builder))
        invalid('$.build', 'Projection builder must be synchronous');
    const result = builder();
    if (ignoreNativePromiseRejection(result)) invalid('$.build', 'Projection builder must be synchronous');
    const envelope = Array.isArray(result) ? undefined : dataFields(result, ['views', 'vstatic'], '$');
    const frames = envelope ? envelope.views : result;
    if (!Array.isArray(frames) || Object.getPrototypeOf(frames) !== Array.prototype) {
        ignoreNativePromiseRejection(frames);
        invalid('$.views', 'Expected a dense synchronous array');
    }
    const descriptors = Object.getOwnPropertyDescriptors(frames);
    const length = Object.getOwnPropertyDescriptor(frames, 'length')?.value;
    if (!Number.isSafeInteger(length) || length < 0 || Reflect.ownKeys(descriptors).length !== length + 1)
        invalid('$.views', 'Expected only array elements');
    return { ...(envelope && Object.hasOwn(envelope, 'vstatic') ? { vstatic: envelope.vstatic as VersionedStaticSnapshot } : {}),
        views: Array.from({ length }, (_, index) => {
        const path = '$.views[' + index + ']';
        const field = descriptors[String(index)];
        if (!field?.enumerable || !('value' in field)) invalid(path, 'Expected a ViewFrame data element');
        const data = dataFields(field.value, ['viewType', 'key', 'body', 'name', 'context', 'refs'], path);
        const { name: type, mode } = readType(registered, data.viewType as ViewType, path + '.viewType');
        if (mode === 'static') {
            if (Object.keys(data).length !== 1) invalid(path, 'A static ViewFrame carries only its ViewType');
            return { type };
        }
        const key = checkKey(data.key, mode === 'multiple', path + '.key');
        return {
            type, body: data.body as string, refs: data.refs as readonly AppFrameRef[],
            ...(key === undefined ? {} : { key }),
            ...(data.name === undefined ? {} : { name: data.name as string }),
            ...(Object.hasOwn(data, 'context') ? { context: data.context as JsonObject } : {}),
        };
    }) };
}

/** Create a managed App factory. */
export function createApp(config: CreateAppConfig): TUIAppFactory {
    const { app_name } = captureAppMetadata({ app_name: Object.getOwnPropertyDescriptor(config, 'app_name')?.value });
    const initializeField = Object.getOwnPropertyDescriptor(config, 'initialize');
    if (!initializeField?.enumerable || !('value' in initializeField) || typeof initializeField.value !== 'function')
        throw Object.assign(new TypeError('App requires an initialize function'), { code: 'APP_INVALID_EXPORT', path: 'initialize' });
    for (const key of Reflect.ownKeys(config)) {
        if (!['app_name', 'initialize', 'capabilities', 'requires'].some(field => field === key))
            throw Object.assign(new TypeError('Unknown App configuration field'), { code: 'APP_INVALID_EXPORT', path: String(key) });
    }
    const capabilityField = (key: 'capabilities' | 'requires', fallback: readonly AppCapability[]) => {
        const field = Object.getOwnPropertyDescriptor(config, key);
        if (!field) return fallback;
        if (!field.enumerable || !('value' in field)) invalid(key, 'Expected an own array of App capabilities.');
        return field.value === undefined ? fallback : captureAppCapabilities(field.value);
    };
    const capabilities = capabilityField('capabilities', Object.freeze(['attention']));
    const requires = capabilityField('requires', Object.freeze([]));
    if (requires.some(name => !capabilities.includes(name))) invalid('requires', 'Every required capability must be offered by this App.');
    const initialize: CreateAppConfig['initialize'] = initializeField.value;
    return Object.freeze({
        app_name,
        connect: send => connectApp(app_name, send, runAuthor, capabilities, requires),
    } satisfies TUIAppFactory);

    async function runAuthor({ producer, ...services }: AuthorServices) {
        let registered: RegisteredTypes | undefined;
        const captureScopes = new Set([enterFrameCapture]);
        let initializing = true;
        let defining = false;
        const app: AppAuthorContext = {
            ...services,
            defineViewTypes(declarations) {
                if (!initializing)
                    throw new SnapshotDataError('VIEW_TYPE_INVALID', 'viewTypes', 'Declare ViewTypes during initialize');
                if (registered !== undefined || defining)
                    throw new SnapshotDataError('VIEW_TYPE_DUPLICATE', 'viewTypes', 'Define ViewTypes once per App instance');
                defining = true;
                try {
                    const captured = captureViewTypes(declarations);
                    producer.defineViewTypes(captured.map(({ definition }) => definition));
                    for (const { capture } of captured) captureScopes.add(capture);
                    registered = new WeakMap(captured.map(({ reference, definition }) => [reference, {
                        name: definition.name,
                        mode: 'staticText' in definition ? 'static' : definition.multiplicity,
                    }]));
                } finally { defining = false; }
            },
            publish(builder) {
                const count = arguments.length;
                const committed = producer.commit(() => {
                    if (count !== 1) invalid('$.build', 'Pass one synchronous builder to publish');
                    return buildFrame(builder, registered);
                }, (build, copy) => capturePublication(captureScopes, build, copy));
                if (!committed.ok) return committed;
                return Object.freeze({ ok: true, sourceEpoch: committed.sourceEpoch, viewId: lookup(registered, committed.viewId) });
            },
            readViewId(viewType: ViewType, ...args: readonly unknown[]) {
                const { name, key } = viewQuery(registered, viewType, args);
                return producer.readViewId(name, key);
            },
        };
        try {
            const result = await initialize(Object.freeze(app));
            if (result !== undefined)
                throw new SnapshotDataError('APP_INVALID_INSTANCE', 'initialize', 'App initialize must return void; use registerLifecycle');
            if (registered === undefined)
                throw new SnapshotDataError('VIEW_TYPE_INVALID', 'viewTypes', 'Call app.defineViewTypes during initialize');
        } finally { initializing = false; }
    }
}
