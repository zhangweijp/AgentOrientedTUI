import { APP_PROTOCOL as protocol, APP_PROTOCOL_MAJOR as major, checkJsonLimits, checkWireJson, isInstanceName, isViewTypeName, sanitizeDiagnosticText, type Issue, type JsonObject, type JsonValue } from '@aotui/core';
import {
    captureExecutionUpdate, exact, EXECUTION_MESSAGE_LIMITS, invocationObject, isSourceEpoch, readExecutionReply, text, WORKER_MESSAGE_LIMITS,
} from './worker-message-capture.js';
import type { ControlWrite, StaticMode, TransportEvents } from './execution-transport.js';
import { runtimeProtocolError } from './initialization-error.js';
import type { AppExecutionLaunch, AppExecutionRequest } from '../spi/runtime/execution-backend.js';

const supported = ['attention', 'versioned-static-view'] as const;
const names = (value: JsonValue | undefined): value is readonly string[] =>
    Array.isArray(value) && value.every(text) && new Set(value).size === value.length;

function validRequest(packet: JsonObject): boolean {
    if (!text(packet.id) || packet.id.length > 256) return false;
    if (packet.type === 'observe') {
        return exact(packet, ['type', 'id'], ['knownSourceEpoch']) &&
            (!Object.hasOwn(packet, 'knownSourceEpoch') || isSourceEpoch(packet.knownSourceEpoch));
    }
    if (packet.type !== 'invoke') {
        return (packet.type === 'open' || packet.type === 'stop' || packet.type === 'close') &&
            exact(packet, ['type', 'id']);
    }
    if (!isInstanceName(packet.viewId) || !text(packet.viewInstanceId) || !isViewTypeName(packet.viewType) ||
        (Object.hasOwn(packet, 'context') && !invocationObject(packet.context))) return false;
    const fields = ['type', 'id', 'appId', 'instanceId', 'viewId', 'viewInstanceId', 'viewType', 'operation'];
    return packet.operation === 'tool' ?
        exact(packet, [...fields, 'tool', 'input'], ['context']) && text(packet.tool) && invocationObject(packet.input) :
        packet.operation === 'closeView' && exact(packet, fields, ['context']);
}

/** Both transports speak the App protocol. The execution owner correlates replies. */
export function externalAppProtocol(
    launch: Pick<AppExecutionLaunch, 'appId' | 'instanceId' | 'desktopId' | 'name' | 'config' | 'toolsEnabled' | 'requires'>,
    write: (packet: JsonObject) => void, emit: TransportEvents, maxLineBytes?: number,
) {
    const { appId, instanceId, desktopId, name, config, toolsEnabled } = launch;
    const identity = { appId, instanceId };
    const lineLimits = maxLineBytes === undefined ? undefined : { ...EXECUTION_MESSAGE_LIMITS, maxCanonicalBytes: maxLineBytes };
    let greeting: string | undefined;
    let capabilities: readonly string[] = [];
    let versionedStatic: StaticMode = 'disabled';
    let beforeControlWrite: ControlWrite | undefined;
    let initializeAttempted = false;
    let startupSealed = false;

    function checkPacket(packet: JsonObject) {
        if (lineLimits) checkWireJson(packet, lineLimits);
        else checkJsonLimits(packet, WORKER_MESSAGE_LIMITS);
    }

    function sealStartup(): 'not-dispatched' | 'cleanup-required' {
        startupSealed = true;
        greeting = undefined;
        return initializeAttempted ? 'cleanup-required' : 'not-dispatched';
    }

    function startupFailed(issue: Issue) {
        if (greeting === undefined) return;
        const id = greeting;
        sealStartup();
        emit({ kind: 'waitFailed', id, error: Object.assign(new Error(issue.message), issue) });
    }

    function requestDeliveryFailed(id: string, issue: Issue) {
        emit({ kind: 'waitFailed', ...identity, id, issue, requestUncertain: true });
    }

    function replyDeliveryFailed(id: string, issue: Issue) {
        emit({ kind: 'waitFailed', ...identity, id, issue });
    }

    function send(request: AppExecutionRequest): void {
        const { kind, id, ...details } = request;
        if (kind === 'initialize') {
            if (!text(id) || id.length > 256 || Object.keys(details).length ||
                startupSealed || greeting !== undefined || initializeAttempted)
                throw new Error('The external App cannot start another handshake.');
            greeting = id;
            write({ type: 'hello', protocol, major, capabilities: supported, requires: launch.requires ?? [] });
            return;
        }
        const packet = { type: kind, id, ...(kind === 'invoke' ? identity : {}), ...details };
        if (Object.hasOwn(details, 'type') || Object.hasOwn(details, 'appId') || Object.hasOwn(details, 'instanceId') ||
            !validRequest(packet)) {
            const issue = { code: kind === 'invoke' ? 'E_INVALID_ARGS' : 'APP_PROTOCOL_INVALID', message: 'Expected a bounded App request.' };
            if (kind === 'invoke') emit({ kind: 'reply', id, ...identity, status: 'tool', terminal: { status: 'rejected', issue } });
            else emit({ kind: 'reply', id, ...identity, status: 'failed', issue });
            return;
        }
        if ((kind === 'stop' || kind === 'close') && sealStartup() === 'not-dispatched') {
            emit({ kind: 'reply', id, ...identity, status: 'done', ...(kind === 'close' ? { cleanup: { status: 'not-required' } } : {}) });
            return;
        }
        try {
            checkPacket(packet);
        } catch (error) {
            if (kind !== 'invoke') throw error;
            emit({ kind: 'reply', id, ...identity, status: 'tool', terminal: {
                status: 'rejected', issue: {
                    code: 'REF_ARGUMENT_BUDGET_EXCEEDED', message: 'The complete operation exceeds the App message budget.',
                },
            } });
            return;
        }
        if (kind === 'open' || kind === 'stop' || kind === 'close') beforeControlWrite?.(kind, id);
        write(packet);
    }

    function negotiate(id: string, packet: JsonObject): void {
        function fail(code: string, message: string, path: string): void {
            sealStartup();
            emit({ kind: 'waitFailed', id, error: runtimeProtocolError({ code, message, path }) });
        }
        if (packet.type !== 'hello') {
            fail('APP_PROTOCOL_INVALID', 'The first App packet must be hello.', '$.type');
            return;
        }
        if (packet.protocol !== protocol || packet.major !== major) {
            fail('PROTOCOL_UNSUPPORTED', `This Runtime supports ${protocol} major ${major}. App offered ${
                text(packet.protocol) ? sanitizeDiagnosticText(packet.protocol, 128) : '<invalid identity>'} major ${
                typeof packet.major === 'number' ? packet.major : '<invalid version>'}.`,
                packet.protocol === protocol ? '$.major' : '$.protocol');
            return;
        }
        if (!exact(packet, ['type', 'protocol', 'major'], ['capabilities', 'requires'])) {
            fail('APP_PROTOCOL_INVALID', 'The App hello contains an unknown field.', '$');
            return;
        }
        const offered = packet.capabilities === undefined ? [] : packet.capabilities;
        const required = packet.requires === undefined ? [] : packet.requires;
        if (!names(offered) || !names(required)) {
            fail('APP_PROTOCOL_INVALID', 'Expected a list of distinct capability names.', !names(offered) ? '$.capabilities' : '$.requires');
            return;
        }
        const missing = required.find(name => !offered.includes(name) || !supported.some(known => known === name));
        if (missing) {
            fail('CAPABILITY_REQUIRED', 'App requires unsupported capability ' + sanitizeDiagnosticText(missing, 128) + '.', '$.requires');
            return;
        }
        capabilities = supported.filter(name => offered.includes(name));
        const missingHostRequirement = launch.requires?.find(name => !capabilities.includes(name));
        if (missingHostRequirement) {
            fail('CAPABILITY_REQUIRED', 'The App does not offer required capability ' + missingHostRequirement + '.', '$.capabilities');
            return;
        }
        if (capabilities.includes('versioned-static-view'))
            versionedStatic = required.includes('versioned-static-view') || launch.requires?.includes('versioned-static-view') ? 'required' : 'optional';
        const packetForInitialize = { type: 'initialize', id, ...identity, desktopId, name, toolsEnabled, capabilities,
            ...(config === undefined ? {} : { config }) };
        try {
            checkPacket(packetForInitialize);
            if (startupSealed) return;
            // Even a thrown write can precede delivery of the initialize packet.
            beforeControlWrite?.('initialize', id);
            if (startupSealed) return;
            initializeAttempted = true;
            write(packetForInitialize);
        } catch (error) {
            emit({ kind: 'waitFailed', id, error: error instanceof Error ? error : new Error('Initialize delivery failed') });
        }
    }

    function receive(value: unknown): void {
        if (!invocationObject(value)) throw new Error('Expected an App protocol JSON object.');
        if (greeting !== undefined) {
            const id = greeting;
            greeting = undefined;
            checkJsonLimits(value, WORKER_MESSAGE_LIMITS);
            negotiate(id, value);
            return;
        }
        const field = (name: string): unknown => Object.getOwnPropertyDescriptor(value, name)?.value;
        const type = field('type');
        if (type === 'hello' && startupSealed) return;
        if (!initializeAttempted) throw new Error('Received an App packet before initialize.');
        if (type === 'reply') {
            if (field('appId') !== appId || field('instanceId') !== instanceId) return;
            const reply = readExecutionReply(value, 'type');
            if (reply) emit(reply);
            return;
        }
        if (type === 'update') {
            if (field('appId') !== appId || field('instanceId') !== instanceId) return;
            const update = captureExecutionUpdate(value, 'type');
            if (update && update.reason !== 'attention_requested') emit(update);
            return;
        }
        if (type === 'attention') {
            if (field('appId') === appId && field('instanceId') === instanceId && capabilities.includes('attention') &&
                exact(value, ['type', 'appId', 'instanceId'])) {
                emit({ kind: 'update', ...identity, reason: 'attention_requested' });
            }
            return;
        }
        throw new Error('Unknown external App protocol packet.');
    }

    return { send, receive, sealStartup, setControlGate(gate: ControlWrite) { beforeControlWrite = gate; }, startupFailed, requestDeliveryFailed, replyDeliveryFailed,
        get versionedStatic() { return versionedStatic; },
        get cleanupRequired() { return initializeAttempted; } };
}
