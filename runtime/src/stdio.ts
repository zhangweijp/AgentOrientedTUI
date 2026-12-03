#!/usr/bin/env node
import type { AppID, AppLaunchConfig, CloseReport, Invocation, Issue, ReceiptAccess,
    RegisterAppOptions, RunningApp, Turn, TurnSelection, UpdateSignal, ViewGrant } from './index.js';
import type { BoundPresentation, DesktopCapability, PresentationAdoption, ToolEntrance, ViewPresentation, WindowState } from './adapters/index.js';

// Keep protocol frames on stdout while the App and Runtime can log to stderr.
const protocolWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
const { createRuntime } = await import('./index.js');
const { adoptPresentation, projectDesktop, DESKTOP_TOOL_NAMES } = await import('./adapters/index.js');
const { readRuntimeProtocolIssue } = await import('./adapters/initialization-error.js');
const { parseStrictJsonLine } = await import('./adapters/strict-jsonl.js');
const { WORKER_MESSAGE_LIMITS } = await import('./adapters/worker-message-capture.js');
const { sanitizeDiagnosticText } = await import('@aotui/core');

const runtime = createRuntime();
const desktop = await runtime.createDesktop();
const protocol = 'aotui-stdio';
const majorVersion = 7;
const maxRequestBytes = 1024 * 1024;
const outputEvents = 'output-events';
const commandApps = 'command-apps';
const supportedCapabilities = [outputEvents, commandApps];

type WireTurn = Readonly<{ id: string; turn: Turn<RunningApp> }>;
let preparing: WireTurn | undefined;
let active: (WireTurn & Readonly<{ presentation?: BoundPresentation }>) | undefined;
const subscribed = new Map<string, AppID>();
let capabilities: ReadonlySet<string> | undefined;
let closing = false;
let inputStopped = false;
let outputBroken = false;
let lastWrite = Promise.resolve();
let finishInput!: () => void;
const inputClosed = new Promise<void>(resolve => { finishInput = resolve; });

type RecordValue = Record<string, unknown>;
type RequestId = string | number;
const requests = new Set<RequestId>();
const inFlight = new Set<Promise<void>>();
const connectionClosing = { code: 'CONNECTION_CLOSING', message: 'This Runtime connection is closing.' };
const inactiveTurn = { code: 'TURN_NOT_ACTIVE', message: 'Use the currently adopted Desktop turn.' };
const receiptUnavailable: ReceiptAccess = { status: 'unavailable',
    issue: { code: 'RESULT_UNAVAILABLE', message: 'The original receipt is unavailable.' } };

function error(code: string, message: string, path?: string): never {
    throw Object.assign(new Error(message), { code, ...(path === undefined ? {} : { path }) });
}
function record(value: unknown, label: string): RecordValue {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) error('INVALID_REQUEST', `Provide ${label} as a JSON object.`);
    return value as RecordValue;
}
function only(params: RecordValue, fields: readonly string[], code = 'INVALID_REQUEST', path = '$') {
    const unknown = Object.keys(params).find(key => !fields.includes(key));
    if (unknown !== undefined) error(code, 'Unexpected request field.', path + '.' + unknown);
}
function text(params: RecordValue, key: string): string {
    const value = params[key];
    if (typeof value !== 'string' || !value.length) error('INVALID_REQUEST', `Provide a non-empty ${key}.`);
    return value;
}
function strings(value: unknown, label: string): string[] {
    if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || !entry.length))
        error('INVALID_REQUEST', `Provide ${label} as an array of non-empty strings.`);
    return value;
}
function optionalText(params: RecordValue, key: string): string | undefined {
    const value = params[key];
    if (value === undefined || typeof value === 'string') return value;
    return error('INVALID_REQUEST', `Provide ${key} as a string.`);
}
function optionalBoolean(params: RecordValue, key: string): boolean | undefined {
    const value = params[key];
    if (value === undefined || typeof value === 'boolean') return value;
    return error('INVALID_REQUEST', `Provide ${key} as a boolean.`);
}
function waitOptions(params: RecordValue) {
    const timeoutMs = params.timeoutMs;
    if (timeoutMs === undefined) return undefined;
    if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)
        error('INVALID_REQUEST', 'timeoutMs must be a safe non-negative platform timer value.', '$.timeoutMs');
    return { timeoutMs };
}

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

function reportCleanup(issues: readonly Issue[]) {
    if (!issues.length) return;
    console.error('Runtime turn cleanup failed', issues);
    process.exitCode = 1;
}
function forwardOutput(signal: UpdateSignal) {
    if (closing) return;
    if (subscribed.get(signal.instanceId) === signal.appId) void sendFrame({ event: 'output', signal });
    if ((signal.reason === 'app_closed' || signal.reason === 'app_runtime_changed') && !identity(signal.instanceId))
        subscribed.delete(signal.instanceId);
}

function beginClose() {
    if (!closing) {
        closing = true;
        desktop.output.unsubscribe(forwardOutput);
        subscribed.clear();
        const abandoned = preparing, retired = active;
        preparing = undefined;
        active = undefined;
        if (abandoned) reportCleanup(abandoned.turn.release());
        if (retired) reportCleanup(retired.turn.release());
    }
    return runtime.beginClose();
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

function present(params: RecordValue) {
    only(params, ['turnId', 'apps', 'catalog', 'capabilities', 'entrances', 'compact', 'excludedTools']);
    const id = text(params, 'turnId');
    const candidate = preparing;
    if (candidate?.id !== id) return { status: 'rejected', issue: inactiveTurn };
    if (!Array.isArray(params.apps)) error('INVALID_REQUEST', 'Provide apps as an array.');
    const caps = strings(params.capabilities, 'capabilities').map(key => {
        if (!Object.hasOwn(DESKTOP_TOOL_NAMES, key)) error('INVALID_REQUEST', 'Unknown Desktop capability.');
        return key as DesktopCapability;
    });
    const selected = params.apps.map((value: unknown, index) => {
        const item = record(value, 'an App layout');
        only(item, ['appId', 'instanceId', 'views', 'viewGrants'], 'TURN_SELECTION_INVALID', `$.apps[${index}]`);
        const appId = text(item, 'appId') as AppID, instanceId = text(item, 'instanceId');
        const layout = new Map<string, ViewPresentation>();
        if (!Array.isArray(item.views)) error('INVALID_REQUEST', 'Provide a views layout array.');
        for (const value of item.views) {
            const view = record(value, 'a View layout');
            const id = text(view, 'viewInstanceId');
            if (layout.has(id)) error('INVALID_REQUEST', 'Choose each original opening once.');
            switch (view.kind) {
                case 'body': case 'omitted':
                    only(view, ['viewInstanceId', 'kind']);
                    layout.set(id, { kind: view.kind });
                    break;
                case 'hint': {
                    only(view, ['viewInstanceId', 'kind', 'text']);
                    const text = optionalText(view, 'text');
                    layout.set(id, { kind: 'hint', ...(text === undefined ? {} : { text }) });
                    break;
                }
                case 'collapsed': {
                    only(view, ['viewInstanceId', 'kind', 'note']);
                    const note = optionalText(view, 'note');
                    layout.set(id, { kind: 'collapsed', ...(note === undefined ? {} : { note }) });
                    break;
                }
                default: error('INVALID_REQUEST', 'Choose body, hint, collapsed or omitted.');
            }
        }
        return { appId, instanceId, layout, viewGrants: item.viewGrants as readonly ViewGrant[] | undefined };
    });
    const installed = new Map(desktop.listApps().map(app => [app.installationId, app]));
    if (!Array.isArray(params.catalog)) error('INVALID_REQUEST', 'Provide catalog as an array.');
    const catalog = params.catalog.map(value => {
        const item = record(value, 'an App catalog entry');
        only(item, ['installationId', 'collapsed', 'note']);
        const installationId = text(item, 'installationId');
        const app = installed.get(installationId) ?? error('INVALID_REQUEST', 'Select an installed application.');
        const collapsed = optionalBoolean(item, 'collapsed');
        return { app, expanded: collapsed === undefined ? undefined : !collapsed, note: optionalText(item, 'note') };
    });
    const result = projectDesktop({ turn: candidate.turn, apps: selected, catalog, capabilities: caps,
        entrances: params.entrances as readonly ToolEntrance[] | undefined,
        compact: optionalBoolean(params, 'compact') === true,
        excludedTools: params.excludedTools as Parameters<typeof projectDesktop>[0]['excludedTools'] });
    if (result.status === 'rejected') return { status: 'rejected', issues: result.issues, systemIssues: result.systemIssues };
    const adoption = { turnId: id, ...result.adoption };
    // Reserve the bridge fields for a subsequent adoption request before returning the candidate.
    if (Buffer.byteLength(JSON.stringify({ id: 0, method: 'adoptTurn', params: { turnId: id, presentation: adoption } })) > maxRequestBytes)
        return { status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID', message: 'The candidate exceeds the stdio adoption request limit.' } };
    return { status: 'ready', views: result.views, desktop: result.desktop, instruction: result.instruction, adoption,
        ptcTools: result.ptcTools, refs: result.refs,
        tools: result.tools.map(({ name, description, inputSchema: schema, route }) => ({
            name, description, schema, ...route,
        })), issues: result.issues, systemIssues: result.systemIssues };
}

function adoptTurn(params: RecordValue) {
    only(params, ['turnId', 'selection', 'presentation']);
    const id = text(params, 'turnId');
    const candidate = preparing;
    if (candidate?.id !== id) return { status: 'rejected', issue: inactiveTurn };
    const standard = Object.hasOwn(params, 'presentation');
    if (standard === Object.hasOwn(params, 'selection'))
        return { status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID', message: 'Provide either presentation or selection.' } };
    let result: ReturnType<typeof adoptPresentation> | ReturnType<WireTurn['turn']['adopt']>;
    if (standard) {
        const { turnId, ...adoption } = record(params.presentation, 'presentation');
        if (turnId !== id) return { status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID',
            message: 'The presentation belongs to another turn.', path: '$.presentation.turnId' } };
        result = adoptPresentation(desktop, candidate.turn, { status: 'ready', turn: candidate.turn,
            adoption: adoption as unknown as PresentationAdoption });
    } else {
        const selection = record(params.selection, 'selection');
        only(selection, ['apps']);
        result = candidate.turn.adopt({ apps: selection.apps as TurnSelection['apps'] });
    }
    if (result.status === 'rejected') return result;
    preparing = undefined;
    active = { ...candidate, ...('invokeNative' in result ? { presentation: result } : {}) };
    return { status: 'adopted', turnId: id, cleanupIssues: result.cleanupIssues };
}

function readReceipt(params: RecordValue) {
    only(params, ['app', 'appId', 'instanceId', 'invocationId', 'timeoutMs']);
    const invocationId = text(params, 'invocationId');
    const wait = waitOptions(params);
    if (Object.hasOwn(params, 'app')) {
        if (Object.hasOwn(params, 'appId') || Object.hasOwn(params, 'instanceId'))
            error('INVALID_REQUEST', 'Choose either app, or appId and instanceId.');
        const original = identity(text(params, 'app'));
        return original ? desktop.readReceipt({ appId: original.appId, instanceId: original.instanceId, invocationId }, wait) : receiptUnavailable;
    }
    return desktop.readReceipt({ appId: text(params, 'appId') as AppID, instanceId: text(params, 'instanceId'), invocationId }, wait);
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
        case 'openApp': {
            only(params, ['installationId']);
            const result = await desktop.openApp(text(params, 'installationId'));
            if (closing || inputStopped) error(connectionClosing.code, connectionClosing.message);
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
            const id = desktop.getTurnScope(turn)!;
            preparing = { id, turn };
            return { turnId: id };
        }
        case 'observe': return observe(params);
        case 'presentTurn': return present(params);
        case 'adoptTurn': return adoptTurn(params);
        case 'invokeNative': {
            only(params, ['turnId', 'name', 'args', 'callId', 'timeoutMs', 'windowState']);
            if (!currentTurn(params)) return { kind: 'rejected', issue: inactiveTurn };
            const presentation = active?.presentation;
            if (!presentation) return { kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE',
                message: 'This Turn was adopted without a standard presentation.' } };
            const result = await presentation.invokeNative(text(params, 'name'), params.args, text(params, 'callId'), {
                ...waitOptions(params), windowState: params.windowState as WindowState | undefined,
            });
            if (result.kind !== 'openApp') return result;
            if (closing || inputStopped) error(connectionClosing.code, connectionClosing.message);
            return { kind: 'openApp', result: opened(result.result) };
        }
        case 'invoke': {
            const { turnId: _turnId, timeoutMs: _timeout, ...invocation } = params;
            const current = currentTurn(params);
            if (!current) return { status: 'rejected', admitted: false, issue: inactiveTurn };
            return current.invoke(invocation as Invocation, waitOptions(params));
        }
        case 'readPublicRefs': {
            only(params, ['turnId', 'addresses']);
            const current = currentTurn(params);
            return current ? current.readPublicRefs(params.addresses as readonly string[] | undefined) :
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
            const attempt = beginClose();
            const result = await attempt.wait(wait);
            if (result.report.resourcesReleased) stop();
            return result;
        }
        default: return error('METHOD_NOT_FOUND', 'Unknown Runtime stdio method.');
    }
}

function stop() {
    if (inputStopped) return;
    inputStopped = true;
    process.stdin.pause();
    finishInput();
}

function outputFailed(cause: unknown) {
    if (outputBroken) return;
    outputBroken = true;
    if (!(cause instanceof Error && 'code' in cause && cause.code === 'EPIPE')) {
        console.error('Runtime protocol output failed', cause);
        process.exitCode = 1;
    }
    stop();
}

function sendFrame(frame: unknown): Promise<void> {
    if (outputBroken) return lastWrite;
    const line = JSON.stringify(frame) + '\n';
    const written = new Promise<void>((resolve, reject) =>
        protocolWrite(line, cause => cause ? reject(cause) : resolve()));
    lastWrite = written.catch(outputFailed);
    return lastWrite;
}

const stdioJsonlLimits = { ...WORKER_MESSAGE_LIMITS, maxLineBytes: maxRequestBytes };
async function respond(line: Buffer) {
    let id: RequestId | null = null;
    let method: string | undefined;
    let nativeName: unknown;
    let payload: { result: unknown } | { error: Issue };
    try {
        const scanned = parseStrictJsonLine(line, stdioJsonlLimits, { stdioMode: true });
        if (!scanned.ok) {
            if (scanned.id !== null) {
                if (requests.has(scanned.id)) {
                    error('REQUEST_ID_IN_USE', 'Provide a different id for each in-flight request.');
                }
                id = scanned.id;
                requests.add(id);
            }
            error(scanned.code, scanned.message);
        }
        const request = record(scanned.value, 'request');
        if (scanned.id !== null) {
            if (requests.has(scanned.id)) error('REQUEST_ID_IN_USE', 'Provide a different id for each in-flight request.');
            id = scanned.id;
            requests.add(id);
        } else {
            error('INVALID_REQUEST', 'Provide a string or exact safe integer request id.');
        }
        only(request, ['id', 'method', 'params']);
        method = text(request, 'method');
        if (method === 'invokeNative') nativeName = own(request.params, 'name');
        payload = { result: await dispatch(method, request.params === undefined ? {} : record(request.params, 'params')) };
    } catch (cause) { payload = { error: method === 'openApp' || nativeName === DESKTOP_TOOL_NAMES.open
        ? openAppIssue(cause) : issueFrom(cause) }; }
    try { await sendFrame({ id, ...payload }); }
    finally { if (id !== null) requests.delete(id); }
}

function track(result: Promise<void>) {
    const task = result.catch(outputFailed);
    inFlight.add(task);
    void task.then(() => inFlight.delete(task));
}

let parts: Buffer[] = [];
let bytes = 0;
let oversized = false;
function deliver() {
    if (!oversized) track(respond(Buffer.concat(parts, bytes)));
    parts = [];
    bytes = 0;
    oversized = false;
}

function readInput(chunk: Buffer) {
    for (let start = 0; start < chunk.length && !inputStopped;) {
        const newline = chunk.indexOf(0x0a, start);
        const last = newline < 0 ? chunk.length : newline;
        if (!oversized) {
            bytes += last - start;
            if (bytes > maxRequestBytes) {
                oversized = true;
                parts = [];
                track(sendFrame({ id: null, error: { code: 'REQUEST_CAPACITY', message: 'A request may use at most 1 MiB of JSON.' } }));
            } else if (last > start) parts.push(chunk.subarray(start, last));
        }
        if (newline >= 0) deliver();
        start = last + 1;
    }
}

desktop.output.subscribe(forwardOutput);
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
process.stdout.on('error', outputFailed);
process.stdin.on('data', readInput);
process.stdin.once('end', () => {
    if (!inputStopped && bytes > 0) deliver();
    stop();
});
process.stdin.once('close', stop);
process.stdin.once('error', cause => {
    console.error('Runtime protocol input failed', cause);
    process.exitCode = 1;
    stop();
});
try {
    await inputClosed;
    const report = await beginClose().completion;
    await Promise.all(inFlight);
    await lastWrite;
    if (!report.ok || !report.resourcesReleased) {
        console.error('Runtime shutdown incomplete', report);
        process.exitCode = 1;
    }
} finally {
    process.stdin.off('data', readInput);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    process.stdout.off('error', outputFailed);
}
