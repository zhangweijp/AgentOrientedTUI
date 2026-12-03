import {
    SnapshotDataError, captureAppMetadata,
    type AppID, type AppLaunchConfig, type DesktopID, type JsonObject, type PublishResult as CorePublishResult, type TUIAppFactory,
} from '@aotui/core';
import { commitAppFrame, type AppFrameRef, type AppProjectionFrame, type ExecutionDiagnostic } from '@aotui/core/producer';
import { captureViewTypes, type ViewIdQuery, type ViewType } from '../tools/view-type-tool.js';
import { connectApp, type AuthorServices } from './connect-app.js';
import { dataFields, invalid } from './data-fields.js';
import { capturePublication, checkKey, enterFrameCapture, ignoreNativePromiseRejection, isAsyncFunction, type ViewFrame } from './frames.js';

export type PublishResult = Readonly<{ ok: true; viewId: ViewIdQuery }> | Extract<CorePublishResult, { ok: false }>;

export type AppExecutionDiagnostic = ExecutionDiagnostic;

export interface AppLifecycleCallbacks {
    close?(): void | Promise<void>;
    onDiagnostic?(diagnostic: AppExecutionDiagnostic): void;
}

export interface AppAuthorContext {
    readonly appId: AppID;
    readonly desktopId: DesktopID;
    readonly launchConfig?: AppLaunchConfig;
    readonly signal: AbortSignal;
    defineViewTypes(types: readonly ViewType[]): void;
    registerLifecycle(callbacks: AppLifecycleCallbacks): void;
    /** Commit one complete local frame synchronously. */
    publish(build: () => readonly ViewFrame[]): PublishResult;
    /** Read the type and key's routing ID from the current healthy local frame. */
    readonly readViewId: ViewIdQuery;
    requestAttention(): void;
}

export interface CreateAppConfig {
    readonly app_name: string;
    initialize(app: AppAuthorContext): void | Promise<void>;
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

function buildFrame(builder: () => readonly ViewFrame[], registered: RegisteredTypes | undefined): AppProjectionFrame {
    if (registered === undefined)
        throw new SnapshotDataError('VIEW_TYPE_INVALID', 'viewTypes', 'Call app.defineViewTypes before publishing');
    if (typeof builder !== 'function' || isAsyncFunction(builder))
        invalid('$.build', 'Projection builder must be synchronous');
    const frames = builder();
    if (!Array.isArray(frames) || Object.getPrototypeOf(frames) !== Array.prototype) {
        ignoreNativePromiseRejection(frames);
        invalid('$.views', 'Expected a dense synchronous array');
    }
    const descriptors = Object.getOwnPropertyDescriptors(frames);
    const length = Object.getOwnPropertyDescriptor(frames, 'length')?.value;
    if (!Number.isSafeInteger(length) || length < 0 || Reflect.ownKeys(descriptors).length !== length + 1)
        invalid('$.views', 'Expected only array elements');
    return { views: Array.from({ length }, (_, index) => {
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
        if (key !== 'app_name' && key !== 'initialize')
            throw Object.assign(new TypeError('App configuration accepts app_name and initialize'), { code: 'APP_INVALID_EXPORT', path: String(key) });
    }
    const initialize: CreateAppConfig['initialize'] = initializeField.value;
    return Object.freeze({
        app_name,
        connect: send => connectApp(app_name, send, runAuthor),
    } satisfies TUIAppFactory);

    async function runAuthor({ projection, registry, ...services }: AuthorServices) {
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
                projection.assertWritable();
                defining = true;
                try {
                    const captured = captureViewTypes(declarations);
                    registry.defineViewTypes(captured.map(({ definition }) => definition));
                    for (const { capture } of captured) captureScopes.add(capture);
                    registered = new WeakMap(captured.map(({ reference, definition }) => [reference, {
                        name: definition.name,
                        mode: 'staticText' in definition ? 'static' : definition.multiplicity,
                    }]));
                } finally { defining = false; }
            },
            publish(builder) {
                const count = arguments.length;
                const committed = commitAppFrame(projection, registry, () => {
                    if (count !== 1) invalid('$.build', 'Pass one synchronous builder to publish');
                    return buildFrame(builder, registered);
                }, (build, copy) => capturePublication(captureScopes, build, copy));
                if (!committed.ok) return committed;
                return Object.freeze({ ok: true, viewId: lookup(registered, committed.viewId) });
            },
            readViewId(viewType: ViewType, ...args: readonly unknown[]) {
                const { name, key } = viewQuery(registered, viewType, args);
                return projection.readViewId(registry, name, key);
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
