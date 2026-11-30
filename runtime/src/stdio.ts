#!/usr/bin/env node
import type { AppID, AppLaunchConfig, AppSnapshot, CloseReport, Invocation, Issue, ReceiptAccess, RefGrant,
    RegisterAppOptions, RunningApp, Turn, TurnSelection, UpdateSignal } from './index.js';
import type { DesktopCapability, ViewPresentation } from './adapters/index.js';

// Keep protocol frames on stdout while the App and Runtime can log to stderr.
const protocolWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
const { createRuntime } = await import('./index.js');
const { projectDesktop, DESKTOP_TOOL_NAMES, captureSystemInput, inspectRefSchema } = await import('./adapters/index.js');
const { readRuntimeProtocolIssue } = await import('./adapters/initialization-error.js');

const runtime = createRuntime();
const desktop = await runtime.createDesktop();
const protocol = 'aotui-stdio';
const majorVersion = 4;
const maxRequestBytes = 1024 * 1024;
const outputEvents = 'output-events';
const commandApps = 'command-apps';
const supportedCapabilities = [outputEvents, commandApps];

const samples = new Map<string, AppSnapshot>();
let active: { id: string; turn: Turn } | undefined;
let turnSequence = 0;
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
function only(params: RecordValue, fields: readonly string[]) {
    const unknown = Object.keys(params).find(key => !fields.includes(key));
    if (unknown !== undefined) error('INVALID_REQUEST', 'Unexpected request field.', '$.' + unknown);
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
function app(params: RecordValue): RunningApp {
    const original = identity(text(params, 'app'));
    if (!original) error('APP_HANDLE_UNAVAILABLE', 'Open or find the expected App instance first.');
    const result = desktop.getRunningApp(original.appId, original.instanceId);
    if (result.status === 'rejected') error(result.issue.code, result.issue.message, result.issue.path);
    return result.app;
}
function opened(app: RunningApp) {
    return { app: app.instanceId, appId: app.appId, instanceId: app.instanceId };
}
function currentTurn(params: RecordValue): Turn | undefined {
    const id = text(params, 'turn');
    return active?.id === id && active.turn.isCurrent ? active.turn : undefined;
}

const own = (value: unknown, key: string): unknown => {
    if (!value || typeof value !== 'object') return undefined;
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field && 'value' in field ? field.value : undefined;
};
const clip = (value: string, limit: number): string => {
    if (value.length <= limit) return value;
    const end = value.charCodeAt(limit - 1);
    return value.slice(0, end >= 0xd800 && end <= 0xdbff ? limit - 1 : limit);
};
function issueFrom(cause: unknown): Issue {
    const verified = readRuntimeProtocolIssue(cause);
    if (verified) return { ...verified, code: verified.code === 'APP_AUTHORING_PROTOCOL_UNSUPPORTED' ? 'PROTOCOL_UNSUPPORTED' : verified.code };
    const code = own(cause, 'code'), message = own(cause, 'message');
    const path = own(cause, 'path') ?? own(own(cause, 'context'), 'path');
    if (typeof code === 'string' && code.length <= 128 && typeof message === 'string')
        return { code, message: clip(message, 2048), ...(typeof path === 'string' && path.length <= 512 ? { path } : {}) };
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

function releaseSample(id: string): readonly Issue[] {
    const snapshot = samples.get(id);
    samples.delete(id);
    return snapshot?.release() ?? [];
}
function reportCleanup(issues: readonly Issue[]) {
    if (!issues.length) return;
    console.error('Runtime sample or turn cleanup failed', issues);
    process.exitCode = 1;
}
function releaseAppSamples(appId: AppID, instanceId: string) {
    for (const sample of samples.values())
        if (sample.appId === appId && sample.instanceId === instanceId) reportCleanup(releaseSample(sample.id));
}
function forwardOutput(signal: UpdateSignal) {
    if (closing) return;
    if (subscribed.get(signal.instanceId) === signal.appId) void sendFrame({ event: 'output', signal });
    if ((signal.reason === 'app_closed' || signal.reason === 'app_runtime_changed') && !identity(signal.instanceId)) {
        subscribed.delete(signal.instanceId);
        releaseAppSamples(signal.appId, signal.instanceId);
    }
}

function beginClose() {
    if (!closing) {
        closing = true;
        desktop.output.unsubscribe(forwardOutput);
        subscribed.clear();
        for (const id of samples.keys()) reportCleanup(releaseSample(id));
        if (active) reportCleanup(active.turn.release());
        active = undefined;
    }
    return runtime.beginClose();
}

async function observe(params: RecordValue) {
    only(params, ['app']);
    const running = app(params);
    const result = await running.observe();
    if (result.status === 'rejected') return result;
    const { snapshot } = result;
    if (closing || inputStopped || desktop.getRunningApp(running.appId, running.instanceId).status !== 'ready') {
        reportCleanup(snapshot.release());
        return { status: 'rejected', issue: closing || inputStopped ? connectionClosing :
            { code: 'APP_INTERACTION_UNAVAILABLE', message: 'The original App is closing or unavailable.' } };
    }
    samples.set(snapshot.id, snapshot);
    const { release: _release, ...metadata } = snapshot;
    return { status: 'observed', snapshot: metadata };
}

function present(params: RecordValue) {
    only(params, ['apps', 'catalog', 'capabilities', 'compact']);
    if (!Array.isArray(params.apps)) error('INVALID_REQUEST', 'Provide apps as an array.');
    const caps = strings(params.capabilities, 'capabilities').map(key => {
        if (!Object.hasOwn(DESKTOP_TOOL_NAMES, key)) error('INVALID_REQUEST', 'Unknown Desktop capability.');
        return key as DesktopCapability;
    });
    const seen = new Set<string>();
    const selected = params.apps.map((value: unknown) => {
        const item = record(value, 'an App layout');
        only(item, ['snapshotId', 'views', 'collapsed', 'note']);
        const snapshot = samples.get(text(item, 'snapshotId'));
        if (!snapshot) error('SNAPSHOT_UNAVAILABLE', 'Choose a retained sample from this connection.');
        if (seen.has(snapshot.appId)) error('INVALID_REQUEST', 'Choose one sample per App.');
        seen.add(snapshot.appId);
        const layout = new Map<string, ViewPresentation>();
        const mounts = new Set(snapshot.views.map(view => view.viewInstanceId));
        if (!Array.isArray(item.views)) error('INVALID_REQUEST', 'Provide a views layout array.');
        for (const value of item.views) {
            const view = record(value, 'a View layout');
            const id = text(view, 'viewInstanceId');
            if (layout.has(id) || !mounts.has(id))
                error('INVALID_REQUEST', 'Choose each opening once from the original sample.');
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
        return { snapshot, layout, collapsed: optionalBoolean(item, 'collapsed'), note: optionalText(item, 'note') };
    });
    const installed = new Map(desktop.listApps().map(app => [app.installationId, app]));
    const catalogIds = strings(params.catalog, 'catalog');
    if (new Set(catalogIds).size !== catalogIds.length) error('INVALID_REQUEST', 'Choose each catalog installation once.');
    const catalog = catalogIds.map(id => {
        const app = installed.get(id) ?? error('INVALID_REQUEST', 'Select an installed application.');
        const source = selected.find(({ snapshot }) => snapshot.appId === app.appId && snapshot.instanceId === app.instanceId);
        return { app, ...(source?.note === undefined ? {} : { note: source.note }),
            ...(source?.collapsed === undefined ? {} : { expanded: !source.collapsed }) };
    });
    const result = projectDesktop({ apps: selected, catalog, capabilities: caps,
        compact: optionalBoolean(params, 'compact') === true });
    if (result.status === 'rejected') return { status: 'rejected', issues: result.issues, systemIssues: result.systemIssues };
    return { status: 'ready', closeRoutes: result.closeRoutes, views: result.views, desktop: result.desktop, instruction: result.instruction,
        apps: result.selection.apps.map(({ snapshot, ...selection }) => ({ snapshotId: snapshot.id, ...selection })),
        tools: result.tools.map(({ name, description, inputSchema: schema, route }) => ({
            name, description, schema, ...(route ? { appId: route.appId, toolId: route.toolId, multiplicity: route.multiplicity } : {}),
        })), issues: result.issues, systemIssues: result.systemIssues };
}

function adoptTurn(params: RecordValue) {
    only(params, ['apps']);
    const reject = (code: string, message: string, path: string) => ({ status: 'rejected', issue: { code, message, path } });
    if (!Array.isArray(params.apps)) return reject('TURN_SELECTION_INVALID', 'Provide apps as an array of selections.', '$.apps');
    const chosen: TurnSelection['apps'][number][] = [];
    for (const [index, value] of params.apps.entries()) {
        const path = '$.apps[' + index + ']';
        if (!value || typeof value !== 'object' || Array.isArray(value))
            return reject('TURN_SELECTION_INVALID', 'Provide an App selection object.', path);
        const { snapshotId, viewIds, toolIds, refs, closeViewIds } = value as RecordValue;
        if (Object.keys(value).length !== 5 || typeof snapshotId !== 'string' || !Array.isArray(viewIds) ||
            !Array.isArray(toolIds) || !Array.isArray(refs) || !Array.isArray(closeViewIds))
            return reject('TURN_SELECTION_INVALID', 'Provide a snapshotId, viewIds, toolIds, refs and closeViewIds.', path);
        const snapshot = samples.get(snapshotId);
        if (!snapshot) return reject('SNAPSHOT_UNAVAILABLE', 'Choose a retained sample from this connection.', path + '.snapshotId');
        // Core owns membership and grant validation for these explicitly selected arrays.
        chosen.push({ snapshot, viewIds: viewIds as string[], toolIds: toolIds as string[], refs: refs as RefGrant[],
            closeViewIds: closeViewIds as string[] });
    }
    const result = desktop.adoptTurn({ apps: chosen });
    if (result.status === 'rejected') return result;
    for (const { snapshot } of chosen) samples.delete(snapshot.id);
    const id = 'turn-' + ++turnSequence;
    active = { id, turn: result.turn };
    return { status: 'adopted', turn: id, cleanupIssues: result.cleanupIssues };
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
        case 'preview': only(params, ['app']); return app(params).preview();
        case 'observe': return observe(params);
        case 'releaseSample': {
            only(params, ['snapshotId']);
            return { cleanupIssues: releaseSample(text(params, 'snapshotId')) };
        }
        case 'presentTurn': return present(params);
        case 'adoptTurn': return adoptTurn(params);
        case 'invoke': {
            const { turn: _turn, timeoutMs: _timeout, ...invocation } = params;
            const current = currentTurn(params);
            if (!current) return { status: 'rejected', admitted: false, issue: inactiveTurn };
            return current.invoke(invocation as Invocation, waitOptions(params));
        }
        case 'readPublicRefs': {
            only(params, ['turn', 'addresses']);
            const current = currentTurn(params);
            return current ? current.readPublicRefs(params.addresses as readonly string[] | undefined) :
                { status: 'rejected', issue: inactiveTurn };
        }
        case 'inspectRef': {
            const { turn: _turn, ...input } = params;
            const checked = captureSystemInput({ inputSchema: inspectRefSchema }, input);
            if (checked.status === 'rejected') error(checked.issue.code, checked.issue.message, checked.issue.path);
            const current = currentTurn(params);
            return current ? current.inspectRef(checked.value.address as string, checked.value.mode as 'schema' | 'value') :
                { status: 'rejected', issue: inactiveTurn };
        }
        case 'readReceipt': return readReceipt(params);
        case 'releaseTurn': {
            only(params, ['turn']);
            const id = text(params, 'turn');
            if (active?.id !== id) return { cleanupIssues: [] };
            const { turn } = active;
            active = undefined;
            return { cleanupIssues: turn.release() };
        }
        case 'closeApp': {
            only(params, ['appId', 'instanceId', 'timeoutMs']);
            const appId = text(params, 'appId') as AppID, instanceId = text(params, 'instanceId');
            const wait = waitOptions(params);
            const closing = desktop.beginCloseApp(appId, instanceId);
            releaseAppSamples(appId, instanceId);
            return closing.wait(wait);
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

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
async function respond(line: Buffer) {
    let id: RequestId | null = null;
    let method: string | undefined;
    let payload: { result: unknown } | { error: Issue };
    try {
        let parsed: unknown;
        try { parsed = JSON.parse(decoder.decode(line)); } catch { error('INVALID_JSON', 'Supply one UTF-8 JSON request per line.'); }
        const request = record(parsed, 'request');
        only(request, ['id', 'method', 'params']);
        if (typeof request.id !== 'string' && !Number.isSafeInteger(request.id)) error('INVALID_REQUEST', 'Provide a string or integer request id.');
        const requestId = request.id as RequestId;
        if (requests.has(requestId)) error('REQUEST_ID_IN_USE', 'Provide a different id for each in-flight request.');
        id = requestId;
        requests.add(id);
        method = text(request, 'method');
        payload = { result: await dispatch(method, request.params === undefined ? {} : record(request.params, 'params')) };
    } catch (cause) { payload = { error: method === 'openApp' ? openAppIssue(cause) : issueFrom(cause) }; }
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
                track(sendFrame({ id: null, error: { code: 'INVALID_REQUEST', message: 'A request may use at most 1 MiB of JSON.' } }));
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
