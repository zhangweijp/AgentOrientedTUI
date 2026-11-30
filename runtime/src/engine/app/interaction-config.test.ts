import { expect, it, vi } from 'vitest';
import type { AppInteractionPolicy } from '@aotui/core/host';
import { captureOptions, capturePolicy, registerAppFields } from './interaction-config.js';
import type { RegisterAppOptions } from '../../spi/runtime/kernel.interface.js';

const options = { installationId: 'fixture', name: 'files', modulePath: '/test/files.mjs' };

it('rejects malformed, hidden and accessor Tool settings without reading their values', () => {
    const getter = vi.fn(() => false);
    for (const value of [null, 1, 'false', [], {}]) {
        expect(() => captureOptions({ ...options, toolsEnabled: value }, registerAppFields)).toThrow(
            expect.objectContaining({ code: 'TOOLS_ENABLED_INVALID' }));
    }
    for (const field of [{ value: false, enumerable: false }, { get: getter, enumerable: true }]) {
        const input = Object.defineProperty({ ...options }, 'toolsEnabled', field);
        expect(() => captureOptions(input, registerAppFields)).toThrow(expect.objectContaining({ code: 'TOOLS_ENABLED_INVALID' }));
    }
    expect(getter).not.toHaveBeenCalled();
    expect(captureOptions({ ...options, toolsEnabled: false }, registerAppFields)?.toolsEnabled).toBe(false);
});

it('rejects inherited Tool options without invoking prototype getters', () => {
    const original = Object.getOwnPropertyDescriptor(Object.prototype, 'toolsEnabled');
    const getter = vi.fn(() => true);
    try {
        Object.defineProperty(Object.prototype, 'toolsEnabled', { configurable: true, get: getter });
        expect(() => captureOptions(options, registerAppFields)).toThrow(expect.objectContaining({ code: 'TOOLS_ENABLED_INVALID' }));
    } finally {
        if (original) Object.defineProperty(Object.prototype, 'toolsEnabled', original);
        else Reflect.deleteProperty(Object.prototype, 'toolsEnabled');
    }
    expect(getter).not.toHaveBeenCalled();
});

it.each(['projectionLimits', 'interactionLimits', 'interactionModes'])('rejects retired option %s without reading an accessor', key => {
    const getter = vi.fn(() => ({}));
    const input = Object.defineProperty({ ...options }, key, { enumerable: true, get: getter });
    expect(() => captureOptions(input, registerAppFields)).toThrow(expect.objectContaining({
        code: 'CONFIG_INVALID', context: expect.objectContaining({ path: 'options.' + key }),
    }));
    expect(getter).not.toHaveBeenCalled();
});

it('detaches and freezes command data and JSON config before launch', () => {
    const command = ['local-app', '--flag'];
    const config = { preferences: { theme: 'dark' } };
    const supplied = { installationId: 'c', name: 'files', command, config } satisfies RegisterAppOptions;
    const captured = captureOptions(supplied, registerAppFields);
    command[0] = 'replacement';
    config.preferences.theme = 'light';
    expect(captured).toMatchObject({ command: ['local-app', '--flag'], config: { preferences: { theme: 'dark' } } });
    expect(Object.isFrozen(captured?.command)).toBe(true);
    expect(Object.isFrozen(captured?.config?.preferences)).toBe(true);
});

it('rejects non-JSON launch config with a located error', () => {
    const getter = vi.fn(() => 'private');
    const config = { entry: Object.defineProperty({}, 'hidden', { enumerable: true, get: getter }) };
    expect(() => captureOptions({ ...options, config }, registerAppFields)).toThrow(expect.objectContaining({
        code: 'CONFIG_INVALID', context: expect.objectContaining({ path: 'options.config["entry"]["hidden"]' }),
    }));
    expect(getter).not.toHaveBeenCalled();
});

it('captures callable policies once without freezing their business service', async () => {
    let allow = true;
    const policy = { project: () => ({ refs: [], toolIds: [], closeViewIds: [] }),
        authorize: () => allow, canReadReceipt: () => allow } satisfies AppInteractionPolicy;
    const captured = capturePolicy(policy);
    policy.canReadReceipt = () => false;
    const signal = new AbortController().signal;
    const receipt = { invocationId: 'call', appId: 'files' as Parameters<AppInteractionPolicy['canReadReceipt']>[0]['appId'],
        instanceId: 'run', snapshotId: 'sample', operation: { kind: 'closeView', viewId: 'file', viewInstanceId: 'm:1' } } as const;
    expect(await captured?.canReadReceipt(receipt, signal)).toBe(true);
    allow = false;
    expect(await captured?.canReadReceipt(receipt, signal)).toBe(false);
    expect(Object.isFrozen(captured)).toBe(true);
    expect(Object.isFrozen(policy)).toBe(false);
});

it('rejects non-functions and accessors in trusted policy without calling them', () => {
    const getter = vi.fn(() => () => true);
    const malformed = Object.defineProperty({ authorize: () => true, canReadReceipt: () => true },
        'project', { get: getter, enumerable: true });
    expect(() => capturePolicy(malformed as AppInteractionPolicy)).toThrow(expect.objectContaining({ code: 'APP_INTERACTION_POLICY_INVALID' }));
    expect(() => capturePolicy({ project: () => ({ refs: [], toolIds: [], closeViewIds: [] }) } as AppInteractionPolicy))
        .toThrow(expect.objectContaining({ code: 'APP_INTERACTION_POLICY_INVALID' }));
    expect(getter).not.toHaveBeenCalled();
});
