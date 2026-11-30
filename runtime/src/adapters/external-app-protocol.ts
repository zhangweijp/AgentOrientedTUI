import { checkWireJson, type JsonObject, type JsonValue } from '@aotui/core';
import { TOOL_REQUEST_LIMITS } from '@aotui/core/producer';
import {
    captureExecutionUpdate, exact, EXECUTION_MESSAGE_LIMITS, invocationObject, readExecutionReply, text,
} from './worker-message-capture.js';
import type { TransportEvents } from './execution-transport.js';
import { runtimeProtocolError } from './initialization-error.js';
import type { AppExecutionLaunch, AppExecutionRequest } from '../spi/runtime/execution-backend.js';

const protocol = 'aotui-app';
const major = 3;
const supported = ['attention'] as const;
const names = (value: JsonValue | undefined): value is readonly string[] =>
    Array.isArray(value) && value.every(text) && new Set(value).size === value.length;

/** Translate JSONL envelopes. The execution owner correlates each request and reply. */
export function externalAppProtocol(launch: AppExecutionLaunch, write: (packet: object) => void,
    emit: TransportEvents) {
    const { appId, instanceId, desktopId, name, config, toolsEnabled } = launch;
    const identity = { appId, instanceId };
    let greeting: string | undefined;
    let capabilities: readonly string[] = [];
    let initializeAttempted = false;
    let startupSealed = false;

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
            checkWireJson(packet, kind === 'invoke' ? TOOL_REQUEST_LIMITS : EXECUTION_MESSAGE_LIMITS);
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
        const missing = required.find(name => !supported.some(known => known === name));
        if (missing) {
            fail('CAPABILITY_REQUIRED', 'App requires unsupported capability ' + missing.slice(0, 128) + '.', '$.requires');
            return;
        }
        capabilities = supported.filter(name => offered.includes(name));
        const packetForInitialize = { type: 'initialize', id, ...identity, desktopId, name, toolsEnabled, capabilities,
            ...(config === undefined ? {} : { config }) };
        try {
            checkWireJson(packetForInitialize, EXECUTION_MESSAGE_LIMITS);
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
            negotiate(id, value);
            return;
        }
        if (value.type === 'hello' && startupSealed) return;
        if (!initializeAttempted) throw new Error('Received an App packet before initialize.');
        if (value.type === 'reply') {
            if (value.appId !== appId || value.instanceId !== instanceId) return;
            const reply = readExecutionReply(value, 'type');
            if (reply) emit(reply);
            return;
        }
        if (value.type === 'update') {
            if (value.appId !== appId || value.instanceId !== instanceId) return;
            const update = captureExecutionUpdate(value, 'type');
            if (update && update.reason !== 'attention_requested') emit(update);
            return;
        }
        if (value.type === 'attention') {
            if (value.appId === appId && value.instanceId === instanceId && capabilities.includes('attention') &&
                exact(value, ['type', 'appId', 'instanceId'])) {
                emit({ kind: 'update', ...identity, reason: 'attention_requested' });
            }
            return;
        }
        throw new Error('Unknown external App protocol packet.');
    }

    return { send, receive, sealStartup, get cleanupRequired() { return initializeAttempted; } };
}
