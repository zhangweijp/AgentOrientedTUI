import { sanitizeDiagnosticText, type CancellationSignal } from '@aotui/core';
import type { AppID, AppLaunchConfig, CloseHandle, CloseReport, IDesktop, Invocation, Issue, ReceiptAccess,
    RegisterAppOptions, RunningApp, Turn, TurnSelection, UpdateSignal } from './index.js';
import type { StdioOptions } from './stdio-api.js';
import { readRuntimeProtocolIssue } from './transport/initialization-error.js';
import { createStdioConnection, stdioLimits, type StdioLimits } from './transport/stdio-connection.js';
import { error, only, optionalBoolean, optionalText, record, strings, text, waitOptions,
    type RecordValue } from './transport/stdio-request.js';

type NativeRequest = (params: RecordValue, signal: CancellationSignal) => Promise<{ readonly kind: string }>;
type StdioAdoption = Readonly<{ status: 'adopted'; cleanupIssues: readonly Issue[]; invokeNative: NativeRequest }> |
    Readonly<{ status: 'rejected'; issue: Issue }>;

export interface StandardStdio {
    readonly openToolName: string;
    present(desktop: IDesktop, turn: Turn<RunningApp>, id: string, params: RecordValue): unknown;
    adopt(desktop: IDesktop, turn: Turn<RunningApp>, id: string, input: unknown): StdioAdoption;
}

const protocol = 'aotui-stdio';
const majorVersion = 10;
const outputEvents = 'output-events';
const commandApps = 'command-apps';
const standardPresentation = 'standard-presentation';

type WireTurn = Readonly<{ id: string; turn: Turn<RunningApp> }>;
const connectionClosing = { code: 'CONNECTION_CLOSING', message: 'This Runtime connection is closing.' };
const inactiveTurn = { code: 'TURN_NOT_ACTIVE', message: 'Use the currently adopted Desktop turn.' };
const receiptUnavailable: ReceiptAccess = { status: 'unavailable',
    issue: { code: 'RESULT_UNAVAILABLE', message: 'The original receipt is unavailable.' } };

const own = (value: unknown, key: string): unknown => {
    if (!value || typeof value !== 'object') return undefined;
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field && 'value' in field ? field.value : undefined;
};
const clip = (value: string, limit: number): string => sanitizeDiagnosticText(value, limit);
function issueFrom(cause: unknown): Issue {
    const verified = readRuntimeProtocolIssue(cause);
    if (verified) return verified;
    const code = own(cause, 'code'), message = own(cause, 'message');
    const path = own(cause, 'path') ?? own(own(cause, 'context'), 'path');
    if (typeof code === 'string' && code.length <= 128 && typeof message === 'string') {
        const safeCode = clip(code, 128);
        return { code: safeCode || 'REQUEST_FAILED', message: clip(message, 2048),
            ...(typeof path === 'string' && path.length <= 512 ? { path: clip(path, 512) } : {}) };
    }
    return { code: 'REQUEST_FAILED', message: 'The Runtime could not complete this request.' };
}

/** Startup diagnostics come from the Runtime's failed open and its original close owner. */
function openAppIssue(cause: unknown): Issue {
    const plain = issueFrom(cause);
    if (own(cause, 'code') !== 'INSTALL_FAILED') return plain;
    const original = own(cause, 'cause');
    const phase = own(original, 'phase');
    const diagnostic = own(original, 'cause');
    const raw = (phase === 'INIT' || phase === 'OPEN') && own(diagnostic, 'phase') === phase ? diagnostic : original;
    const msg = own(raw, 'message');
    const code = own(raw, 'code'), path = own(raw, 'path');
    const startup = typeof msg !== 'string' ? undefined : {
        ...(phase === 'INIT' || phase === 'OPEN' ? { phase } : {}),
        ...(typeof code === 'string' && code.length <= 128 ? { code } : {}),
        message: clip(msg, 2048),
        ...(typeof path === 'string' && path.length <= 512 ? { path } : {}),
        ...(own(raw, 'truncated') === true || msg.length > 2048 || typeof path === 'string' && path.length > 512 ||
            typeof code === 'string' && code.length > 128 ? { truncated: true as const } : {}),
    };
    const report = own(cause, 'closeReport') as CloseReport | undefined;
    const cleanupError = own(cause, 'cleanupError');
    const extension = { ...(startup ? { startup } : {}),
        ...(report?.scope === 'app' ? { closeReport: report } : {}),
        ...(cleanupError === undefined ? {} : { cleanupIssue: issueFrom(cleanupError) }) };
    const size = () => Buffer.byteLength(JSON.stringify(extension));
    if (size() > 16 * 1024 && extension.closeReport) {
        const short = <T extends Issue>({ message, path: _path, ...rest }: T) => ({ ...rest, message: clip(message, 128) });
        extension.closeReport = { ...extension.closeReport,
            appCleanup: extension.closeReport.appCleanup.map(item => item.issue ? { ...item, issue: short(item.issue) } : item),
            failures: extension.closeReport.failures.map(short),
        };
    }
    if (size() > 16 * 1024) {
        delete extension.cleanupIssue;
        if (startup) Object.assign(startup, { message: clip(startup.message, 128), truncated: true });
    }
    return { ...plain, ...extension };
}

export async function runStdioConnection(options: StdioOptions, standard?: StandardStdio,
    limits: StdioLimits = stdioLimits): Promise<CloseReport> {
    const { runtime } = options;
    const supportedCapabilities = standard ? [outputEvents, commandApps, standardPresentation] : [outputEvents, commandApps];
    let desktop: IDesktop;
    let preparing: WireTurn | undefined;
    let active: (WireTurn & Readonly<{ invokeNative?: NativeRequest }>) | undefined;
    const subscribed = new Map<string, AppID>();
    let capabilities: ReadonlySet<string> | undefined;
    let closing = false;
    let closeHandle: CloseHandle | undefined;
    const connection = createStdioConnection(options, respond, limits);
    const connectionWait = (params: RecordValue) => ({ ...waitOptions(params), signal: connection.signal });

    function identity(handle: string) {
        const owner = desktop.listApps().find(entry => entry.instanceId === handle);
        return owner?.status === 'registered' ? undefined : owner;
    }
    function runningApp(original: ReturnType<typeof identity>): RunningApp {
        if (!original) error('APP_HANDLE_UNAVAILABLE', 'Open or find the expected App instance first.');
        const result = desktop.getRunningApp(original.appId, original.instanceId);
        if (result.status === 'rejected') error(result.issue.code, result.issue.message, result.issue.path);
        return result.app;
    }
    function opened(app: RunningApp) {
        return { app: app.instanceId, appId: app.appId, instanceId: app.instanceId };
    }
    function currentTurn(params: RecordValue): Turn<RunningApp> | undefined {
        const id = text(params, 'turnId');
        return active?.id === id && active.turn.isCurrent ? active.turn : undefined;
    }

    function forwardOutput(signal: UpdateSignal) {
        if (closing || connection.signal.aborted) return;
        if (subscribed.get(signal.instanceId) === signal.appId) connection.notify({ event: 'output', signal });
        if ((signal.reason === 'app_closed' || signal.reason === 'app_runtime_changed') && !identity(signal.instanceId))
            subscribed.delete(signal.instanceId);
    }

    function beginClose(retry = false) {
        if (!closing) {
            closing = true;
            desktop?.output.unsubscribe(forwardOutput);
            subscribed.clear();
            preparing = undefined;
            active = undefined;
        }
        if (!closeHandle || retry) closeHandle = runtime.beginClose();
        return closeHandle;
    }

    function requirePresentation(): StandardStdio {
        if (!standard || !capabilities?.has(standardPresentation))
            error('PROTOCOL_UNSUPPORTED', 'Negotiate standard-presentation before using the standard Desktop routes.');
        return standard;
    }

    function adoptTurn(params: RecordValue) {
        only(params, ['turnId', 'selection', 'presentation']);
        const usesPresentation = Object.hasOwn(params, 'presentation');
        const presentation = usesPresentation ? requirePresentation() : undefined;
        const id = text(params, 'turnId');
        const candidate = preparing;
        if (candidate?.id !== id) return { status: 'rejected', issue: inactiveTurn };
        if (usesPresentation === Object.hasOwn(params, 'selection'))
            return { status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID', message: 'Provide either presentation or selection.' } };
        let result: StdioAdoption | ReturnType<WireTurn['turn']['adopt']>;
        if (presentation) {
            result = presentation.adopt(desktop, candidate.turn, id, params.presentation);
        } else {
            const selection = record(params.selection, 'selection');
            only(selection, ['apps']);
            result = candidate.turn.adopt({ apps: selection.apps as TurnSelection['apps'] });
        }
        if (result.status === 'rejected') return result;
        preparing = undefined;
        active = { ...candidate, ...('invokeNative' in result ? { invokeNative: result.invokeNative } : {}) };
        return { status: 'adopted', turnId: id, cleanupIssues: result.cleanupIssues };
    }

    function initialize(params: RecordValue) {
        if (capabilities) error('ALREADY_INITIALIZED', 'The protocol was already initialized.');
        only(params, ['protocol', 'majorVersion', 'capabilities']);
        if (params.protocol !== protocol || params.majorVersion !== majorVersion)
            error('PROTOCOL_UNSUPPORTED', `Supported: ${protocol} major ${majorVersion}.`,
                params.protocol === protocol ? '$.majorVersion' : '$.protocol');
        const requested = params.capabilities === undefined ? {} : record(params.capabilities, 'capabilities');
        only(requested, ['required', 'optional']);
        const required = requested.required === undefined ? [] : strings(requested.required, 'required capabilities');
        const optional = requested.optional === undefined ? [] : strings(requested.optional, 'optional capabilities');
        const missing = [...new Set(required.filter(name => !supportedCapabilities.includes(name)))];
        if (missing.length) error('PROTOCOL_UNSUPPORTED', 'Required Host capabilities are unavailable: ' + missing.join(', ') + '.', '$.capabilities.required');
        capabilities = new Set(supportedCapabilities.filter(name => required.includes(name) || optional.includes(name)));
        return { protocol, majorVersion, capabilities: [...capabilities] };
    }

    function subscribeOutput(params: RecordValue) {
        only(params, ['apps']);
        if (!capabilities?.has(outputEvents)) error('PROTOCOL_UNSUPPORTED', 'Negotiate output-events before subscribing to App updates.');
        const instances = strings(params.apps, 'apps').map(handle => {
            const original = identity(handle);
            if (!original) error('APP_HANDLE_UNAVAILABLE', 'Subscribe to an owned App instance.');
            return [original.instanceId, original.appId] as const;
        });
        subscribed.clear();
        for (const [instanceId, appId] of instances) subscribed.set(instanceId, appId);
        return null;
    }

    function registerApp(params: RecordValue) {
        only(params, ['installationId', 'name', 'modulePath', 'command', 'backend', 'description', 'whatItIs', 'whenToUse', 'config', 'toolsEnabled']);
        const config = params.config === undefined ? undefined : record(params.config, 'config') as AppLaunchConfig;
        const description = optionalText(params, 'description');
        const whatItIs = optionalText(params, 'whatItIs');
        const whenToUse = optionalText(params, 'whenToUse');
        const toolsEnabled = optionalBoolean(params, 'toolsEnabled');
        const metadata = {
            installationId: text(params, 'installationId'), name: text(params, 'name'),
            ...(description === undefined ? {} : { description }), ...(whatItIs === undefined ? {} : { whatItIs }),
            ...(whenToUse === undefined ? {} : { whenToUse }), ...(config === undefined ? {} : { config }),
            ...(toolsEnabled === undefined ? {} : { toolsEnabled }),
        };
        const backend = params.backend === undefined ? undefined : text(params, 'backend');
        let options: RegisterAppOptions;
        if (params.command !== undefined) {
            if (!capabilities?.has(commandApps)) error('PROTOCOL_UNSUPPORTED', 'Negotiate command-apps before registering a command application.');
            if (params.modulePath !== undefined || backend !== undefined)
                error('INVALID_REQUEST', 'Choose a command without a modulePath or backend.');
            const command = params.command;
            if (!Array.isArray(command) || !command[0] || command.some(value => typeof value !== 'string'))
                error('INVALID_REQUEST', 'Provide a command as an executable and a list of string arguments.');
            options = { ...metadata, command };
        } else if (params.modulePath !== undefined) {
            options = { ...metadata, modulePath: text(params, 'modulePath'), ...(backend === undefined ? {} : { backend }) };
        } else if (backend !== undefined) {
            options = { ...metadata, backend };
        } else return error('INVALID_REQUEST', 'Choose a modulePath, command or configured backend.');
        desktop.registerApp(options);
        return null;
    }

    function observe(params: RecordValue) {
        only(params, ['turnId', 'apps']);
        const id = text(params, 'turnId');
        if (preparing?.id !== id) return { status: 'rejected', issue: inactiveTurn };
        const handles = strings(params.apps, 'apps');
        if (new Set(handles).size !== handles.length)
            return { status: 'rejected', issue: { code: 'TURN_OBSERVE_INVALID', message: 'Choose each original App instance once.' } };
        const running = new Map(desktop.listApps().flatMap(entry => entry.status === 'registered' ? [] : [[entry.instanceId, entry] as const]));
        return preparing.turn.observe(handles.map(handle => runningApp(running.get(handle))));
    }

    function readReceipt(params: RecordValue) {
        only(params, ['app', 'appId', 'instanceId', 'turnId', 'invocationId', 'timeoutMs']);
        const turnId = text(params, 'turnId');
        const invocationId = text(params, 'invocationId');
        const wait = connectionWait(params);
        if (Object.hasOwn(params, 'app')) {
            if (Object.hasOwn(params, 'appId') || Object.hasOwn(params, 'instanceId'))
                error('INVALID_REQUEST', 'Choose either app, or appId and instanceId.');
            const original = identity(text(params, 'app'));
            return original ? desktop.readReceipt({ appId: original.appId, instanceId: original.instanceId, turnId, invocationId }, wait) : receiptUnavailable;
        }
        return desktop.readReceipt({ appId: text(params, 'appId') as AppID, instanceId: text(params, 'instanceId'), turnId, invocationId }, wait);
    }

    async function dispatch(method: string, params: RecordValue): Promise<unknown> {
        if (closing && method !== 'shutdown') error(connectionClosing.code, connectionClosing.message);
        if (method === 'initialize') return initialize(params);
        if (!capabilities) error('PROTOCOL_UNSUPPORTED', `Initialize ${protocol} major ${majorVersion} before calling Runtime methods.`);
        switch (method) {
            case 'desktop': only(params, []); return { id: desktop.id };
            case 'listApps': only(params, []); return desktop.listApps();
            case 'subscribeOutput': return subscribeOutput(params);
            case 'registerApp': return registerApp(params);
            case 'unregisterApp':
                only(params, ['installationId']);
                desktop.unregisterApp(text(params, 'installationId'));
                return null;
            case 'openApp': {
                only(params, ['installationId', 'registrationId']);
                const registrationId = params.registrationId === undefined ? undefined : text(params, 'registrationId');
                const result = await desktop.openApp(text(params, 'installationId'), { registrationId });
                if (closing || connection.signal.aborted) error(connectionClosing.code, connectionClosing.message);
                return opened(result);
            }
            case 'getRunningApp': {
                only(params, ['appId', 'instanceId']);
                const result = desktop.getRunningApp(text(params, 'appId') as AppID, text(params, 'instanceId'));
                return result.status === 'ready' ? { status: 'ready', ...opened(result.app) } : result;
            }
            case 'preview': only(params, ['app']); return runningApp(identity(text(params, 'app'))).preview();
            case 'beginTurn': {
                only(params, []);
                const turn = desktop.beginTurn();
                const id = turn.id;
                preparing = { id, turn };
                return { turnId: id };
            }
            case 'observe': return observe(params);
            case 'presentTurn': {
                const presentation = requirePresentation();
                const id = text(params, 'turnId');
                const candidate = preparing;
                return candidate?.id === id ? presentation.present(desktop, candidate.turn, id, params) :
                    { status: 'rejected', issue: inactiveTurn };
            }
            case 'adoptTurn': return adoptTurn(params);
            case 'invokeNative': {
                requirePresentation();
                only(params, ['turnId', 'name', 'args', 'callId', 'timeoutMs', 'windowState']);
                if (!currentTurn(params)) return { kind: 'rejected', issue: inactiveTurn };
                const invoke = active?.invokeNative;
                if (!invoke) return { kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE',
                    message: 'This Turn was adopted without a standard presentation.' } };
                const result = await invoke(params, connection.signal);
                if (result.kind === 'openApp' && (closing || connection.signal.aborted))
                    error(connectionClosing.code, connectionClosing.message);
                return result;
            }
            case 'invoke': {
                const { turnId: _turnId, timeoutMs: _timeout, ...invocation } = params;
                const current = currentTurn(params);
                if (!current) return { status: 'rejected', admitted: false, issue: inactiveTurn };
                return current.invoke(invocation as Invocation, connectionWait(params));
            }
            case 'readRefs': {
                only(params, ['turnId', 'addresses']);
                const current = currentTurn(params);
                return current ? current.readRefs(params.addresses as readonly string[] | undefined) :
                    { status: 'rejected', issue: inactiveTurn };
            }
            case 'inspectRef': {
                only(params, ['turnId', 'address', 'mode']);
                const turnId = text(params, 'turnId');
                if (typeof params.address !== 'string') error('INVALID_REQUEST', 'Provide address as a string.', '$.address');
                if (typeof params.mode !== 'string') error('INVALID_REQUEST', 'Provide mode as a string.', '$.mode');
                const current = active?.id === turnId && active.turn.isCurrent ? active.turn : undefined;
                return current ? current.inspectRef(params.address, params.mode as 'schema' | 'value') :
                    { status: 'rejected', issue: inactiveTurn };
            }
            case 'readReceipt': return readReceipt(params);
            case 'releaseTurn': {
                only(params, ['turnId']);
                const id = text(params, 'turnId');
                if (preparing?.id === id) {
                    const original = preparing;
                    preparing = undefined;
                    return { cleanupIssues: original.turn.release() };
                }
                if (active?.id === id) {
                    const original = active;
                    active = undefined;
                    return { cleanupIssues: original.turn.release() };
                }
                return { cleanupIssues: [] };
            }
            case 'closeApp': {
                only(params, ['appId', 'instanceId', 'timeoutMs']);
                const appId = text(params, 'appId') as AppID, instanceId = text(params, 'instanceId');
                const wait = waitOptions(params);
                return desktop.beginCloseApp(appId, instanceId).wait(wait);
            }
            case 'shutdown': {
                only(params, ['timeoutMs']);
                const wait = waitOptions(params);
                const attempt = beginClose(true);
                const result = await attempt.wait(wait);
                if (result.report.resourcesReleased) connection.seal();
                return result;
            }
            default: return error('METHOD_NOT_FOUND', 'Unknown Runtime stdio method.');
        }
    }

    async function respond(raw: unknown): Promise<{ result: unknown } | { error: Issue }> {
        let method: string | undefined;
        let nativeOpen = false;
        try {
            const request = record(raw, 'request');
            only(request, ['id', 'method', 'params']);
            method = text(request, 'method');
            nativeOpen = method === 'invokeNative' && standard !== undefined && own(request.params, 'name') === standard.openToolName;
            return { result: await dispatch(method, request.params === undefined ? {} : record(request.params, 'params')) };
        } catch (cause) {
            return { error: method === 'openApp' || nativeOpen ? openAppIssue(cause) : issueFrom(cause) };
        }
    }

    try {
        desktop = await runtime.createDesktop();
        if (!connection.signal.aborted) desktop.output.subscribe(forwardOutput);
        connection.start();
        await connection.inputClosed;
        const handle = beginClose();
        let report = await Promise.race([handle.completion, connection.abandoned]);
        if (!report) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                report = await Promise.race([handle.completion, new Promise<CloseReport>(resolve => {
                    timer = setTimeout(() => resolve(handle.inspect()), Math.min(limits.progressMs, limits.finalMs));
                })]);
            } finally { clearTimeout(timer); }
        }
        await connection.closed;
        return report;
    } catch (cause) {
        connection.abort();
        if (!closing) await beginClose().completion;
        throw cause;
    }
}
