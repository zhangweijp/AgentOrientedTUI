import { expect, it, vi } from 'vitest';
import type { RuntimeContext } from '@aotui/core/producer';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import { AppKernel } from './AppKernel.js';

function fixture(initialize: (context: RuntimeContext) => void, launchConfig?: RuntimeContext['launchConfig']) {
    return new AppKernel({
        appId: createAppId('test_app'), desktopId: createDesktopId('test-desktop'), instanceId: 'kernel-test',
        factory: { initialize }, ...(launchConfig === undefined ? {} : { launchConfig }),
        toolsEnabled: true, requestAttention() {},
    });
}

const configurations: RuntimeContext['launchConfig'][] = [undefined, {}, { foo: 'bar' }];
it.each(configurations)('captures optional launch configuration %j', async config => {
    const initialize = vi.fn((context: RuntimeContext) => {
        expect(Object.hasOwn(context, 'launchConfig')).toBe(config !== undefined);
        expect(context.launchConfig).toEqual(config);
        if (config !== undefined) expect(Object.isFrozen(context.launchConfig)).toBe(true);
        context.defineViewTypes([]);
        expect(context.publishFrame(() => ({ views: [] })).ok).toBe(true);
    });
    const kernel = fixture(initialize, config);
    try {
        await kernel.onOpen();
        expect(initialize).toHaveBeenCalledTimes(1);
    } finally { await kernel.onClose(); }
});

it('captures an independent deeply frozen configuration before entering a direct factory', async () => {
    const input = { nested: { list: ['original'] } };
    const kernel = fixture(context => {
        expect(context.launchConfig).not.toBe(input);
        const nested = context.launchConfig?.nested as typeof input.nested;
        expect(nested).not.toBe(input.nested);
        expect(Object.isFrozen(nested)).toBe(true);
        expect(Object.isFrozen(nested.list)).toBe(true);
        input.nested.list[0] = 'later';
        expect(nested.list).toEqual(['original']);
        context.defineViewTypes([]);
        expect(context.publishFrame(() => ({ views: [] })).ok).toBe(true);
    }, input);
    try { await kernel.onOpen(); }
    finally { await kernel.onClose(); }
});

it('rejects a nested accessor before invoking any factory code', async () => {
    const getter = vi.fn(() => 'unsafe');
    const initialize = vi.fn();
    const kernel = fixture(initialize, { nested: Object.defineProperty({}, 'field', { enumerable: true, get: getter }) });
    try {
        await expect(kernel.onOpen()).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
        expect(initialize).not.toHaveBeenCalled();
        expect(getter).not.toHaveBeenCalled();
    } finally { await kernel.onClose(); }
});
