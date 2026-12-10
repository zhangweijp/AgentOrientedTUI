import {
    APP_PROTOCOL, APP_PROTOCOL_MAJOR, checkJsonLimits, checkWireJson, copyJson, isInstanceName, isSnapshotDataError, isToolName, isViewTypeName, sanitizeDiagnosticText, SnapshotDataError,
    type AppCapability, type AppID, type AppLaunchConfig, type DesktopID, type Issue, type JsonObject, type JsonValue,
    type TUIAppFactory, type ViewToolInvocationTerminal,
} from '@aotui/core';
import {
    AppProducer, appWireFrame, APP_WIRE_REPLY_ENVELOPE_LIMITS, captureSnapshotPrepareIssue, publicFrameIssue,
    type ExecutionDiagnostic,
} from '@aotui/core/producer';
import type { AppAuthorContext } from './createApp.js';
import { dataFields, invalid } from './data-fields.js';
import { ignoreNativePromiseRejection } from './frames.js';

type Send = Parameters<TUIAppFactory['connect']>[0];
type Identity = { appId: string; instanceId: string };
export type AuthorServices = Pick<AppAuthorContext, 'appId' | 'desktopId' | 'launchConfig' | 'signal' |
    'capabilities' | 'registerLifecycle' | 'requestAttention'> & { producer: AppProducer };
type Author = (services: AuthorServices) => Promise<void>;
type Cleanup = { status: 'completed' | 'not-required' } | { status: 'failed'; issue: Issue };

const limits = { maxDepth: 164, maxNodes: 1_048_576, nodeBytes: 48, maxApproxBytes: 48 * 1024 * 1024 };
const invalidPacket = { code: 'APP_PROTOCOL_INVALID', message: 'The request does not match the App protocol.' };
const stopped = { code: 'APP_STOPPED', message: 'The App is stopping.' };
const unavailable = { code: 'TOOL_EXECUTION_UNAVAILABLE', message: 'The App is not accepting business operations.' };
const unknown = { status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN',
    message: 'The final business outcome could not be established.' } } as const;

const object = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const names = (value: JsonValue | undefined): value is readonly string[] =>
    Array.isArray(value) && value.every(text) && new Set(value).size === value.length;
const exact = (value: JsonObject, required: readonly string[], optional: readonly string[] = []): boolean =>
    required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));

function handshake(packet: JsonObject, capabilities: readonly AppCapability[], requires: readonly AppCapability[]): { agreed: readonly AppCapability[]; requiresStatic: boolean } | { issue: Issue } {
    if (!exact(packet, ['type', 'protocol', 'major'], ['capabilities', 'requires']) ||
        !text(packet.protocol) || !Number.isSafeInteger(packet.major)) return { issue: invalidPacket };
    if (packet.protocol !== APP_PROTOCOL || packet.major !== APP_PROTOCOL_MAJOR)
        return { issue: { code: 'PROTOCOL_UNSUPPORTED', message: `The App requires ${APP_PROTOCOL} major ${APP_PROTOCOL_MAJOR}.` } };
    const offered = packet.capabilities === undefined ? [] : packet.capabilities;
    const required = packet.requires === undefined ? [] : packet.requires;
    if (!names(offered) || !names(required) || required.some(name => !offered.includes(name)))
        return { issue: invalidPacket };
    if (required.some(name => !capabilities.some(capability => capability === name)) || requires.some(name => !offered.includes(name)))
        return { issue: { code: 'CAPABILITY_REQUIRED', message: 'The App does not support a required capability.' } };
    return { agreed: Object.freeze(capabilities.filter(name => offered.includes(name))),
        requiresStatic: [...required, ...requires].includes('versioned-static-view') };
}

function diagnostic(error: unknown): Issue {
    const fallback = { code: 'E_OPEN_FAILED', message: 'App initialization did not complete with a healthy first Frame.' };
    if (text(error)) return { ...fallback, message: sanitizeDiagnosticText(error, 4096) };
    try {
        if (isSnapshotDataError(error)) {
            const { code, message, path } = error;
            return publicFrameIssue({
                code: sanitizeDiagnosticText(code, 128) || fallback.code,
                message: sanitizeDiagnosticText(message, 4096),
                ...(text(path) ? { path: sanitizeDiagnosticText(path, 2048) } : {}),
            });
        }
        if (error && typeof error === 'object') {
            const data = (key: string): unknown => Object.getOwnPropertyDescriptor(error, key)?.value;
            const message = data('message'), path = data('path');
            return publicFrameIssue({
                code: fallback.code,
                message: typeof message === 'string' ? sanitizeDiagnosticText(message, 4096) : fallback.message,
                ...(text(path) ? { path: sanitizeDiagnosticText(path, 2048) } : {}),
            });
        }
    } catch { /* An author exception still needs a bounded diagnostic. */ }
    return fallback;
}

export function connectApp(appName: string, send: Send, runAuthor: Author, capabilities: readonly AppCapability[], requires: readonly AppCapability[]): Send {
    const hello = Object.freeze({ type: 'hello', protocol: APP_PROTOCOL, major: APP_PROTOCOL_MAJOR, capabilities, requires });
    let greeting: ReturnType<typeof handshake> | undefined;
    let initializeAttempted = false;
    let instance: ReturnType<typeof createInstance> | undefined;
    return receive;

    function receive(input: JsonObject) {
        let packet: JsonValue;
        try { packet = copyJson(input, limits); }
        catch { return; }
        if (!object(packet)) return;
        if (packet.type === 'hello') {
            if (greeting || initializeAttempted) return;
            greeting = handshake(packet, capabilities, requires);
            send(hello);
            return;
        }
        const { type, id } = packet;
        if (!text(id)) return;
        if (type === 'initialize') {
            if (instance) return instance.fail(id, invalidPacket);
            const { appId, instanceId, desktopId, name, config, toolsEnabled, capabilities: negotiated } = packet;
            if (!text(appId) || !text(instanceId)) return;
            const identity = { appId, instanceId };
            const fail = (issue: Issue) => send({ type: 'reply', id, ...identity, status: 'failed', issue: { ...issue } });
            if (initializeAttempted) return fail(invalidPacket);
            initializeAttempted = true;
            if (!greeting) return fail(invalidPacket);
            if ('issue' in greeting) return fail(greeting.issue);
            const { agreed } = greeting;
            if (!exact(packet, ['type', 'id', 'appId', 'instanceId', 'desktopId', 'name', 'toolsEnabled', 'capabilities'], ['config']) ||
                !isInstanceName(appId) || !text(desktopId) || typeof toolsEnabled !== 'boolean' || !text(name) ||
                !names(negotiated) || negotiated.length !== agreed.length || negotiated.some(name => !agreed.some(value => value === name)))
                return fail(invalidPacket);
            if (appName !== name)
                return fail({ code: 'APP_IDENTITY_MISMATCH', message: 'The registered name differs from the App name.', path: 'name' });
            if (config !== undefined && !validConfig(config))
                return fail({ code: 'CONFIG_INVALID', message: 'Expected bounded JSON launch configuration.', path: 'config' });
            instance = createInstance(identity, desktopId as DesktopID, config as AppLaunchConfig | undefined,
                toolsEnabled, agreed, greeting.requiresStatic, send, runAuthor);
            send({ type: 'reply', id, ...identity, status: 'ready' });
            return;
        }
        instance?.receive(type, id, packet);
    }
}

function validConfig(value: JsonValue): value is AppLaunchConfig {
    if (!object(value)) return false;
    try {
        checkJsonLimits(value, { maxDepth: 48, maxNodes: 100_000, maxApproxBytes: 4 * 1024 * 1024 });
        return true;
    } catch { return false; }
}

function createInstance(identity: Identity, desktopId: DesktopID, launchConfig: AppLaunchConfig | undefined,
    toolsEnabled: boolean, capabilities: readonly AppCapability[], requiresStatic: boolean, send: Send, runAuthor: Author) {
    const attention = capabilities.includes('attention');
    const controller = new AbortController();
    const { signal } = controller;
    let lifecycle: { close?: () => void | Promise<void>; onDiagnostic?: (diagnostic: ExecutionDiagnostic) => void } | undefined;
    let diagnosticObserver: ((diagnostic: ExecutionDiagnostic) => void) | undefined;
    const notifyDiagnostic = (
        observer: ((diagnostic: ExecutionDiagnostic) => void) | undefined,
        details: Omit<ExecutionDiagnostic, 'cause'>,
        cause?: { readonly error: unknown },
    ) => {
        if (!observer) return;
        const record: ExecutionDiagnostic = {
            ...details,
            code: sanitizeDiagnosticText(details.code, 128) || 'ACTION_OUTCOME_UNKNOWN',
            message: sanitizeDiagnosticText(details.message, 2048),
            ...(details.path === undefined ? {} : { path: sanitizeDiagnosticText(details.path, 2048) }),
        };
        if (cause) Object.defineProperty(record, 'cause', { value: cause.error });
        try { ignoreNativePromiseRejection(observer(Object.freeze(record))); }
        catch { /* Local diagnostic observer errors never alter business outcomes or cleanup. */ }
    };
    const producer = new AppProducer(identity.appId, identity.instanceId, {
        signal,
        wireProfile: true,
        versionedStatic: requiresStatic ? 'required' : capabilities.includes('versioned-static-view') ? 'optional' : 'disabled',
        onDiagnostic: diagnostic => {
            const observer = diagnosticObserver;
            if (!observer) return;
            try { ignoreNativePromiseRejection(observer(diagnostic)); }
            catch { /* Local diagnostic observer errors never alter business outcomes or cleanup. */ }
        },
    });
    let opening: Promise<void> | undefined;
    let opened = false;
    let closing: Promise<Cleanup> | undefined;
    let activeBusiness: Promise<void> | undefined;
    let cleaning = false;
    let unsubscribe: (() => void) | undefined;
    let updateTimer: ReturnType<typeof setTimeout> | undefined;

    return { receive, fail };

    function reply(id: string, fields: JsonObject) { send({ type: 'reply', id, ...identity, ...fields }); }
    function fail(id: string, issue: Issue) { reply(id, { status: 'failed', issue: { ...issue } }); }
    function report(id: string, terminal: ViewToolInvocationTerminal) { reply(id, { status: 'tool', terminal: terminal as JsonValue }); }
    function refuse(id: string, issue: Issue) { report(id, { status: 'rejected', issue }); }

    function receive(type: JsonValue | undefined, id: string, packet: JsonObject) {
        if (type === 'invoke') {
            void invoke(id, packet).catch(() => {});
            return;
        }
        if (type === 'observe') {
            if (!exact(packet, ['type', 'id'], ['knownSourceEpoch'])) return fail(id, invalidPacket);
            const known = packet.knownSourceEpoch;
            if (known !== undefined && (typeof known !== 'number' || !Number.isSafeInteger(known) || known < 1))
                return fail(id, invalidPacket);
            return opened && !signal.aborted ? sample(id, false, known) : fail(id, signal.aborted ? stopped :
                { code: 'SNAPSHOT_UNAVAILABLE', message: 'The App has not opened.' });
        }
        if (!exact(packet, ['type', 'id'])) return fail(id, invalidPacket);
        switch (type) {
            case 'open': return open(id);
            case 'stop':
                stop();
                return reply(id, { status: 'done' });
            case 'close':
                void close().then(cleanup => {
                    if ('issue' in cleanup) {
                        const issue = { ...cleanup.issue };
                        reply(id, { status: 'failed', issue, cleanup: { status: cleanup.status, issue } });
                    } else reply(id, { status: 'done', cleanup });
                }).catch(() => {});
                return;
            default: return fail(id, invalidPacket);
        }
    }

    function stop() {
        if (signal.aborted) return;
        controller.abort();
        unsubscribe?.();
        unsubscribe = undefined;
        clearTimeout(updateTimer);
        updateTimer = undefined;
    }

    function open(id: string) {
        if (opening) return fail(id, invalidPacket);
        opening = Promise.resolve().then(async () => {
            if (signal.aborted) return fail(id, stopped);
            try {
                await runAuthor({
                    appId: identity.appId as AppID, desktopId, signal, capabilities, producer,
                    ...(launchConfig === undefined ? {} : { launchConfig }),
                    registerLifecycle(callbacks) {
                        const { close, onDiagnostic } = dataFields(callbacks, ['close', 'onDiagnostic'], '$.lifecycle');
                        if (Object.hasOwn(callbacks, 'close') && typeof close !== 'function')
                            invalid('$.lifecycle.close', 'Expected a close callback');
                        if (Object.hasOwn(callbacks, 'onDiagnostic') && typeof onDiagnostic !== 'function')
                            invalid('$.lifecycle.onDiagnostic', 'Expected an onDiagnostic callback');
                        if (lifecycle || cleaning)
                            throw new SnapshotDataError('APP_LIFECYCLE_REGISTRATION_CLOSED', '$.lifecycle', 'App cleanup registration is closed.');
                        lifecycle = {
                            ...(close === undefined ? {} : { close: close as NonNullable<typeof lifecycle>['close'] }),
                            ...(onDiagnostic === undefined ? {} : { onDiagnostic: onDiagnostic as NonNullable<typeof lifecycle>['onDiagnostic'] }),
                        };
                        diagnosticObserver = lifecycle.onDiagnostic;
                    },
                    requestAttention() {
                        if (opened && attention && !signal.aborted) send({ type: 'attention', ...identity });
                    },
                });
            } catch (error) {
                return fail(id, signal.aborted ? stopped : producer.failure ? captureSnapshotPrepareIssue(producer.failure) : diagnostic(error));
            }
            if (signal.aborted) return fail(id, stopped);
            sample(id, true);
        });
        void opening.catch(() => {});
    }

    function sample(id: string, first = false, knownSourceEpoch?: number) {
        const publication = producer.nextPublication({ includeViewTypes: first });
        if ('failure' in publication) {
            const { sourceEpoch, issue } = publication.failure;
            const diagnostic = captureSnapshotPrepareIssue(issue);
            return first ? fail(id, diagnostic) : reply(id, { status: 'projection_failed', sourceEpoch, issue: { ...diagnostic } });
        }
        if (!first && knownSourceEpoch !== undefined && publication.draft.sourceEpoch === knownSourceEpoch) {
            const unchanged = { status: 'unchanged', sourceEpoch: knownSourceEpoch };
            try {
                checkWireJson({ type: 'reply', id, ...identity, ...unchanged },
                    { ...APP_WIRE_REPLY_ENVELOPE_LIMITS, capacityLabel: 'App reply envelope' });
            } catch (error) {
                if (!isSnapshotDataError(error)) throw error;
                return fail(id, { code: 'TRANSPORT_MESSAGE_TOO_LARGE', message: error.message });
            }
            reply(id, unchanged);
            return;
        }
        const result = { status: 'done', frame: appWireFrame(publication.draft), ...(publication.viewTypes === undefined ? {} : { viewTypes: publication.viewTypes }) };
        try {
            checkWireJson({ type: 'reply', id, ...identity, status: 'done' },
                { ...APP_WIRE_REPLY_ENVELOPE_LIMITS, capacityLabel: 'App reply envelope' });
            checkJsonLimits({ type: 'reply', id, ...identity, ...result }, { ...limits, capacityLabel: 'App reply allocation' });
        }
        catch (error) {
            if (!isSnapshotDataError(error)) throw error;
            return fail(id, { code: 'TRANSPORT_MESSAGE_TOO_LARGE', message: error.message });
        }
        if (first) {
            opened = true;
            monitor();
        }
        reply(id, result as JsonObject);
    }

    function monitor() {
        let issue = producer.failure;
        let epoch = producer.token().epoch;
        const update = (fields: JsonObject) => {
            if (!signal.aborted) send({ type: 'update', ...identity, ...fields });
        };
        unsubscribe = producer.subscribe(token => {
            const nextIssue = producer.failure;
            if (nextIssue !== issue) {
                clearTimeout(updateTimer);
                updateTimer = undefined;
                if (nextIssue) update({ reason: 'projection_failed', sourceEpoch: token.epoch, issue: { ...captureSnapshotPrepareIssue(nextIssue) } });
                else update({ reason: 'projection_recovered' });
            } else if (!nextIssue && token.epoch !== epoch && !updateTimer) {
                updateTimer = setTimeout(() => {
                    updateTimer = undefined;
                    update({ reason: 'view_updated' });
                }, 16);
            }
            issue = nextIssue;
            epoch = token.epoch;
        });
    }

    function close(): Promise<Cleanup> {
        if (!closing) {
            closing = Promise.resolve().then(async () => {
                await opening?.catch(() => {});
                await activeBusiness;
                cleaning = true;
                const cleanup = lifecycle?.close;
                const reportCleanupDiagnostic = diagnosticObserver;
                lifecycle = undefined;
                try {
                    if (!cleanup) return { status: 'not-required' };
                    await cleanup();
                    return { status: 'completed' };
                } catch (error) {
                    notifyDiagnostic(reportCleanupDiagnostic, {
                        phase: 'close',
                        code: 'APP_CLEANUP_FAILED',
                        message: 'App close callback threw an error.',
                    }, { error });
                    return { status: 'failed', issue: { code: 'APP_CLEANUP_FAILED', message: 'The App close callback failed.' } };
                } finally {
                    diagnosticObserver = undefined;
                    producer.close();
                }
            });
            stop();
        }
        return closing;
    }

    async function invoke(id: string, packet: JsonObject) {
        const { appId, instanceId, viewId, viewInstanceId, viewType, operation, tool, input, context } = packet;
        if (appId !== identity.appId || instanceId !== identity.instanceId)
            return refuse(id, { code: 'APP_INSTANCE_MISMATCH', message: 'The request belongs to another App execution.' });
        const required = ['type', 'id', 'appId', 'instanceId', 'viewId', 'viewInstanceId', 'viewType', 'operation'];
        if (!isInstanceName(viewId) || !text(viewInstanceId) || !isViewTypeName(viewType) ||
            (context !== undefined && !object(context)) ||
            (operation === 'tool' ? !exact(packet, [...required, 'tool', 'input'], ['context']) || !isToolName(tool) || !object(input)
                : operation !== 'closeView' || !exact(packet, required, ['context'])))
            return refuse(id, invalidPacket);
        if (!opened || signal.aborted || !toolsEnabled) return refuse(id, unavailable);
        if (activeBusiness) return refuse(id, { code: 'INVOCATION_BUSY', message: 'Another business callback is still completing.' });

        let complete!: () => void;
        activeBusiness = new Promise<void>(resolve => { complete = resolve; });
        try {
            const receiver = { viewId, viewInstanceId };
            let terminal: ViewToolInvocationTerminal;
            try {
                terminal = operation === 'tool' && typeof tool === 'string'
                    ? await producer.invokeTypeTool({ id: JSON.stringify([identity.appId, viewType, tool]), viewType, name: tool },
                        receiver, input, context)
                    : await producer.closeView(viewType, receiver, context);
            } catch (error) {
                const phase = operation === 'tool' && typeof tool === 'string' ? 'tool' : 'closeView';
                notifyDiagnostic(diagnosticObserver, {
                    phase,
                    code: phase === 'tool' ? 'TOOL_EXECUTION_THREW' : 'VIEW_CLOSE_THREW',
                    message: phase === 'tool'
                        ? 'Tool handler threw an error; final business outcome is unknown.'
                        : 'View close handler threw an error; final business outcome is unknown.',
                    viewType, viewId,
                    ...(phase === 'tool' && typeof tool === 'string' ? { tool } : {}),
                }, { error });
                terminal = unknown;
            }
            report(id, terminal);
        } finally {
            activeBusiness = undefined;
            complete();
        }
    }
}
