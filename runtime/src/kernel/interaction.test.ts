import { expect, it, vi } from 'vitest';
import { createRuntime } from '../index.js';
import { createAppId, createDesktopId } from '../spi/core/id-factory.js';
import type { RegisterAppOptions } from '../spi/runtime/kernel.interface.js';

it('uses an explicit Desktop options object and does not create stale lifecycle authorities', async () => {
    const runtime = createRuntime(), id = createDesktopId('desk');
    expect(() => runtime.getDesktop(id)).toThrow(expect.objectContaining({ code: 'DESKTOP_NOT_FOUND' }));
    await expect(runtime.createDesktop(id as never)).rejects.toHaveProperty('code', 'CONFIG_INVALID');
    const desktop = await runtime.createDesktop({ id });
    try {
        expect(desktop.getRunningApp(createAppId('app'), 'run')).toMatchObject({ issue: { code: 'APP_INTERACTION_UNAVAILABLE' } });
        const receipt = { appId: createAppId('app'), instanceId: 'run', turnId: 'original', invocationId: 'one' };
        expect(await desktop.readReceipt(receipt)).toMatchObject({ status: 'unavailable' });
        const getter = vi.fn(() => 'run');
        expect(await desktop.readReceipt(Object.defineProperty(receipt, 'instanceId', { get: getter })))
            .toMatchObject({ status: 'unavailable' });
        expect(getter).not.toHaveBeenCalled();
    } finally { await runtime.beginClose().completion; }
});

it('validates each single registration source synchronously and leaves no partial directory entry', async () => {
    const runtime = createRuntime();
    const desktop = await runtime.createDesktop();
    const common = { installationId: 'local', name: 'files' };
    const getter = vi.fn(() => false);
    try {
        const invalidTools = Object.defineProperty({ ...common, modulePath: '/app' }, 'toolsEnabled', { get: getter, enumerable: true });
        expect(() => desktop.registerApp(invalidTools)).toThrow(expect.objectContaining({ code: 'TOOLS_ENABLED_INVALID' }));
        for (const bad of [
            { ...common }, { ...common, modulePath: './relative' }, { ...common, command: [] },
            { ...common, command: [''], backend: 'fallback' }, { ...common, command: ['program', 42] },
            { ...common, command: ['program'], modulePath: '/app' },
        ]) expect(() => desktop.registerApp(bad as RegisterAppOptions)).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
        expect(getter).not.toHaveBeenCalled();
        expect(desktop.listApps()).toEqual([]);
        expect(desktop.registerApp({ ...common, command: ['python3', '/path/to/app.py'] })).toBeUndefined();
        expect(desktop.listApps()[0]).toMatchObject({ installationId: 'local', status: 'registered' });
    } finally { await runtime.beginClose().completion; }
});
