import { checkJsonLimits, checkWireJson, type JsonObject, type JsonValue } from '@aotui/core';
import { APP_PROTOCOL, APP_PROTOCOL_MAJOR } from '@aotui/core/producer';
import {
    captureExecutionUpdate, exact, EXECUTION_MESSAGE_LIMITS, invocationObject, readExecutionReply, text, WORKER_MESSAGE_LIMITS,
} from './worker-message-capture.js';
import type { TransportEvents } from './execution-transport.js';
import { runtimeProtocolError } from './initialization-error.js';
import type { AppExecutionLaunch, AppExecutionRequest } from '../spi/runtime/execution-backend.js';

const protocol = APP_PROTOCOL;
const major = APP_PROTOCOL_MAJOR;
const supported = ['attention'] as const;
const names = (value: JsonValue | undefined): value is readonly string[] =>
    Array.isArray(value) && value.every(text) && new Set(value).size === value.length;

/** Both transports speak the App protocol. The execution owner correlates replies. */
export function externalAppProtocol(
    launch: Pick<AppExecutionLaunch, 'appId' | 'instanceId' | 'desktopId' | 'name' | 'config' | 'toolsEnabled'>,
    write: (packet: JsonObject) => void, emit: TransportEvents, maxLineBytes?: number,
) {
    const { appId, instanceId, desktopId, name, config, toolsEnabled } = launch;
    const identity = { appId, instanceId };
    const lineLimits = maxLineBytes === undefined ? undefined : { ...EXECUTION_MESSAGE_LIMITS, maxCanonicalBytes: maxLineBytes };
    let greeting: string | undefined;
    let capabilities: readonly string[] = [];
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

    function send(request: AppExecutionRequest): void {
        const { kind, id, ...details } = request;
        if (kind === 'initialize') {
            if (startupSealed || greeting !== undefined || initializeAttempted)
                throw new Error('The external App cannot start another handshake.');
            greeting = id;
            write({ type: 'hello', protocol, major, capabilities: supported, requires: [] });
            return;
        }
        const packet = { type: kind, id, ...(kind === 'invoke' ? identity : {}), ...details };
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
        write(packet);
    }

    function negotiate(id: string, packet: JsonObject): void {
        function fail(code: string, message: string, path: string): void {
            emit({ kind: 'waitFailed', id, error: runtimeProtocolError({ code, message, path }) });
        }
        if (packet.type !== 'hello') {
            fail('APP_PROTOCOL_INVALID', 'The first App packet must be hello.', '$.type');
            return;
        }
        if (packet.protocol !== protocol || packet.major !== major) {
            fail('PROTOCOL_UNSUPPORTED', `This Runtime supports ${protocol} major ${major}. App offered ${
                text(packet.protocol) ? packet.protocol.slice(0, 128) : '<invalid identity>'} major ${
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
            fail('CAPABILITY_REQUIRED', 'App requires unsupported capability ' + missing.slice(0, 128) + '.', '$.requires');
            return;
        }
        capabilities = supported.filter(name => offered.includes(name));
        const packetForInitialize = { type: 'initialize', id, ...identity, desktopId, name, toolsEnabled, capabilities,
            ...(config === undefined ? {} : { config }) };
        try {
            checkPacket(packetForInitialize);
            // Even a thrown write can precede delivery of the initialize packet.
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
            if (!lineLimits) checkJsonLimits(value, WORKER_MESSAGE_LIMITS);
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

    return { send, receive, sealStartup, get cleanupRequired() { return initializeAttempted; } };
}
