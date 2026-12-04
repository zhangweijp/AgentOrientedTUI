import { sanitizeDiagnosticText } from '@aotui/core';
import { types } from 'node:util';
import type { AppID, AppLaunchConfig, CloseHandle, CloseReport, IDesktop, Invocation, Issue, ReceiptAccess,
    RegisterAppOptions, RunningApp, Turn, TurnSelection, UpdateSignal } from './index.js';
import type { StdioOptions } from './stdio-api.js';
import { readRuntimeProtocolIssue } from './transport/initialization-error.js';
import { parseStrictJsonLine } from './transport/strict-jsonl.js';
import { WORKER_MESSAGE_LIMITS } from './transport/worker-message-capture.js';
import { error, maxRequestBytes, only, optionalBoolean, optionalText, record, strings, text, waitOptions,
    type RecordValue } from './transport/stdio-request.js';

type NativeRequest = (params: RecordValue) => Promise<{ readonly kind: string }>;
type StdioAdoption = Readonly<{ status: 'adopted'; cleanupIssues: readonly Issue[]; invokeNative: NativeRequest }> |
    Readonly<{ status: 'rejected'; issue: Issue }>;

export interface StandardStdio {
    readonly openToolName: string;
    present(desktop: IDesktop, turn: Turn<RunningApp>, id: string, params: RecordValue): unknown;
    adopt(desktop: IDesktop, turn: Turn<RunningApp>, id: string, input: unknown): StdioAdoption;
}

const protocol = 'aotui-stdio';
const majorVersion = 8;
const outputEvents = 'output-events';
const commandApps = 'command-apps';
const standardPresentation = 'standard-presentation';
const stdioJsonlLimits = { ...WORKER_MESSAGE_LIMITS, maxLineBytes: maxRequestBytes };

type WireTurn = Readonly<{ id: string; turn: Turn<RunningApp> }>;
type RequestId = string | number;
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

export async function runStdioConnection(options: StdioOptions, standard?: StandardStdio): Promise<CloseReport> {
    const { input, output, runtime, signal } = options;
    const supportedCapabilities = standard ? [outputEvents, commandApps, standardPresentation] : [outputEvents, commandApps];
    let desktop: IDesktop;
    let preparing: WireTurn | undefined;
    let active: (WireTurn & Readonly<{ invokeNative?: NativeRequest }>) | undefined;
    const subscribed = new Map<string, AppID>();
    let capabilities: ReadonlySet<string> | undefined;
    let closing = false;
    let closeHandle: CloseHandle | undefined;
    let inputStopped = false;
    let outputBroken = false;
    const pendingWrites = new Set<() => void>();
    let finishInput!: () => void;
    const inputClosed = new Promise<void>(resolve => { finishInput = resolve; });
    const requests = new Set<RequestId>();
    const inFlight = new Set<Promise<void>>();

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
        if (closing || inputStopped) return;
        if (subscribed.get(signal.instanceId) === signal.appId) track(sendFrame({ event: 'output', signal }));
        if ((signal.reason === 'app_closed' || signal.reason === 'app_runtime_changed') && !identity(signal.instanceId))
            subscribed.delete(signal.instanceId);
    }

    function beginClose() {
        if (closeHandle) return closeHandle;
        closing = true;
        desktop?.output.unsubscribe(forwardOutput);
        subscribed.clear();
        preparing = undefined;
        active = undefined;
        return closeHandle = runtime.beginClose();
    }

    function unsupportedPresentation(): never {
        return error('PROTOCOL_UNSUPPORTED', 'This connection does not provide standard-presentation.');
    }

    function adoptTurn(params: RecordValue) {
        only(params, ['turnId', 'selection', 'presentation']);
        const usesPresentation = Object.hasOwn(params, 'presentation');
        if (usesPresentation && !standard) return unsupportedPresentation();
        const id = text(params, 'turnId');
        const candidate = preparing;
        if (candidate?.id !== id) return { status: 'rejected', issue: inactiveTurn };
        if (usesPresentation === Object.hasOwn(params, 'selection'))
            return { status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID', message: 'Provide either presentation or selection.' } };
        let result: StdioAdoption | ReturnType<WireTurn['turn']['adopt']>;
        if (usesPresentation) {
            result = standard!.adopt(desktop, candidate.turn, id, params.presentation);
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
            case 'unregisterApp':
                only(params, ['installationId']);
                desktop.unregisterApp(text(params, 'installationId'));
                return null;
            case 'openApp': {
                only(params, ['installationId', 'registrationId']);
                const registrationId = params.registrationId === undefined ? undefined : text(params, 'registrationId');
                const result = await desktop.openApp(text(params, 'installationId'), { registrationId });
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
            case 'presentTurn': {
                if (!standard) return unsupportedPresentation();
                const id = text(params, 'turnId');
                const candidate = preparing;
                return candidate?.id === id ? standard.present(desktop, candidate.turn, id, params) :
                    { status: 'rejected', issue: inactiveTurn };
            }
            case 'adoptTurn': return adoptTurn(params);
            case 'invokeNative': {
                if (!standard) return unsupportedPresentation();
                only(params, ['turnId', 'name', 'args', 'callId', 'timeoutMs', 'windowState']);
                if (!currentTurn(params)) return { kind: 'rejected', issue: inactiveTurn };
                const invoke = active?.invokeNative;
                if (!invoke) return { kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE',
                    message: 'This Turn was adopted without a standard presentation.' } };
                const result = await invoke(params);
                if (result.kind === 'openApp' && (closing || inputStopped))
                    error(connectionClosing.code, connectionClosing.message);
                return result;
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
                if (result.status === 'settled' || result.report.resourcesReleased) stop();
                return result;
            }
            default: return error('METHOD_NOT_FOUND', 'Unknown Runtime stdio method.');
        }
    }

    function stop() {
        if (inputStopped) return;
        inputStopped = true;
        input.off('data', readInput);
        parts = [];
        finishInput();
    }

    function outputFailed() {
        if (outputBroken) return;
        outputBroken = true;
        for (const finish of pendingWrites) finish();
        stop();
    }

    function sendFrame(frame: unknown): Promise<void> {
        if (outputBroken) return Promise.resolve();
        const line = JSON.stringify(frame) + '\n';
        return new Promise<void>(resolve => {
            const finish = () => {
                pendingWrites.delete(finish);
                resolve();
            };
            pendingWrites.add(finish);
            try { output.write(line, cause => { if (cause) outputFailed(); else finish(); }); }
            catch { outputFailed(); }
        });
    }

    async function respond(line: Buffer) {
        let id: RequestId | null = null;
        let method: string | undefined;
        let nativeOpen = false;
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
            nativeOpen = method === 'invokeNative' && standard !== undefined && own(request.params, 'name') === standard.openToolName;
            payload = { result: await dispatch(method, request.params === undefined ? {} : record(request.params, 'params')) };
        } catch (cause) { payload = { error: method === 'openApp' || nativeOpen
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

    function readInput(value: Uint8Array) {
        if (!types.isUint8Array(value)) {
            track(sendFrame({ id: null, error: { code: 'INVALID_DATA', message: 'Use a readable stream of raw UTF-8 bytes.' } }));
            stop();
            return;
        }
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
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

    function endInput() {
        if (!inputStopped && bytes > 0) deliver();
        stop();
    }

    input.on('error', stop);
    input.once('end', endInput);
    input.once('close', stop);
    output.on('error', outputFailed);
    output.once('close', outputFailed);
    output.once('finish', outputFailed);
    signal?.addEventListener('abort', stop, { once: true });
    try {
        desktop = await runtime.createDesktop();
        if (input.readableEnded || input.destroyed || signal?.aborted) stop();
        if (output.writableEnded || output.destroyed) outputFailed();
        if (!inputStopped) {
            desktop.output.subscribe(forwardOutput);
            input.on('data', readInput);
        }
        await inputClosed;
        const report = await beginClose().completion;
        await Promise.all(inFlight);
        return report;
    } catch (cause) {
        if (!closing) await beginClose().completion;
        throw cause;
    } finally {
        input.off('data', readInput);
        input.off('error', stop);
        input.off('end', endInput);
        input.off('close', stop);
        output.off('error', outputFailed);
        output.off('close', outputFailed);
        output.off('finish', outputFailed);
        signal?.removeEventListener('abort', stop);
    }
}
