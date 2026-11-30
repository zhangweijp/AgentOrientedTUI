import { AOTUIError } from '@aotui/core';
import type { AppInteractionPolicy } from '@aotui/core/host';
import { captureJsonOption, captureLaunchConfig, isRecord } from './launch-config.js';

export const registerAppFields = {
    installationId: 'string', name: 'string', description: 'string', whatItIs: 'string', whenToUse: 'string',
    modulePath: 'string', command: 'array', backend: 'string', config: 'object', toolsEnabled: 'boolean',
} as const;

function invalidToolsEnabled(): Error {
    return Object.assign(new Error('toolsEnabled must be an own enumerable boolean data property.'), { code: 'TOOLS_ENABLED_INVALID' });
}

/** Validate and capture Host options before allocating or transferring ownership. */
export function captureOptions<T extends object>(
    options: T | undefined,
    fields: OptionFields,
    path = 'options',
): T | undefined {
    if (options === undefined) return undefined;
    if (!isRecord(options)) throw new AOTUIError('CONFIG_INVALID', { path, reason: 'Expected a plain object' });
    const descriptors = Object.getOwnPropertyDescriptors(options);
    const captured: Record<string, unknown> = Object.create(null);
    for (const [key, expected] of Object.entries(fields)) {
        if (Object.hasOwn(descriptors, key) || !(key in options)) continue;
        if (key === 'toolsEnabled') throw invalidToolsEnabled();
        throw new AOTUIError('CONFIG_INVALID', { path: `${path}.${key}`, reason: `Expected an own enumerable ${expected} data property` });
    }
    for (const key of Reflect.ownKeys(descriptors)) {
        const fieldPath = `${path}.${String(key)}`;
        if (typeof key !== 'string' || !Object.hasOwn(fields, key)) {
            throw new AOTUIError('CONFIG_INVALID', { path: fieldPath, reason: 'Unknown field ' + String(key) });
        }
        const descriptor = descriptors[key]!;
        const expected = fields[key];
        if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value') || (descriptor.value !== undefined &&
            (expected === 'object' ? !isRecord(descriptor.value)
                : expected === 'array' ? !Array.isArray(descriptor.value) : typeof descriptor.value !== expected))) {
            if (key === 'toolsEnabled') throw invalidToolsEnabled();
            throw new AOTUIError('CONFIG_INVALID', { path: fieldPath, reason: `Expected an enumerable ${expected} data property` });
        }
        const value = descriptor.value;
        captured[key] = key === 'config' ? captureLaunchConfig(value, fieldPath) :
            key === 'command' && value !== undefined ? captureJsonOption(value, fieldPath) : value;
    }
    return captured as T;
}

type OptionFields = Readonly<Record<string, 'boolean' | 'string' | 'object' | 'function' | 'array'>>;

export function capturePolicy(policy: AppInteractionPolicy | undefined): AppInteractionPolicy | undefined {
    if (policy === undefined) return;
    try {
        const captured = captureOptions(policy, { project: 'function', authorize: 'function', canReadReceipt: 'function' }, 'options.policy');
        if (captured && typeof captured.project === 'function' && typeof captured.authorize === 'function' &&
            typeof captured.canReadReceipt === 'function') {
            return Object.freeze({
                project: captured.project.bind(policy),
                authorize: captured.authorize.bind(policy),
                canReadReceipt: captured.canReadReceipt.bind(policy),
            });
        }
    } catch { /* Report the invalid policy at the lifecycle boundary. */ }
    throw Object.assign(new TypeError('Provide project, authorize and canReadReceipt policy functions.'), { code: 'APP_INTERACTION_POLICY_INVALID' });
}
