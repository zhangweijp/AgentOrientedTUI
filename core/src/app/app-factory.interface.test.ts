import { expect, it, vi } from 'vitest';
import { APP_PROTOCOL, APP_PROTOCOL_MAJOR, readAppFactory, type TUIAppFactory } from './app-factory.interface.js';

it('accepts a Node App export before entering the App connection', () => {
    const factory: TUIAppFactory = { app_name: 'test', connect: vi.fn(() => () => {}) };
    expect([APP_PROTOCOL, APP_PROTOCOL_MAJOR]).toEqual(['aotui-app', 5]);
    expect(readAppFactory(factory)).toBe(factory);
    expect(factory.connect).not.toHaveBeenCalled();
    const read = vi.fn(() => 'test');
    for (const invalid of [
        () => ({}), {}, [], Object.create(factory), { ...factory, app_name: '123' }, { ...factory, connect: undefined },
        Object.defineProperty({ ...factory }, 'app_name', { get: read }),
        Object.defineProperty({ ...factory }, 'connect', { get: read }),
        { app_name: 'test', initialize() {}, toolAuthoringProtocol: 'view-type-tools-v11', appLifecycleSupport: 'app-lifecycle-v4' },
    ]) expect(readAppFactory(invalid)).toBe('APP_INVALID_EXPORT');
    expect(read).not.toHaveBeenCalled();
});
