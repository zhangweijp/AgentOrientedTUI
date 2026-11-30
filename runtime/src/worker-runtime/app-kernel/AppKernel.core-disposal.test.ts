import { expect, it, vi } from 'vitest';
import type { RuntimeContext } from '@aotui/core/producer';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import { AppKernel } from './AppKernel.js';

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(finish => { resolve = finish; });
    return { promise, resolve };
}

it.each(['normal', 'sync-throw', 'async-reject', 'async-held'] as const)(
    'disposes the original execution table after %s cleanup and an entered terminal', async mode => {
        const cleanupStarted = deferred();
        const cleanupGate = deferred();
        const handlerStarted = deferred();
        const handlerGate = deferred();
        const report = vi.fn();
        let context!: RuntimeContext;
        const cleanup = vi.fn(() => {
            cleanupStarted.resolve();
            expect(report).toHaveBeenCalledOnce();
            if (mode === 'sync-throw') throw Error('private cleanup details');
            if (mode === 'async-reject') return Promise.reject(Error('private cleanup details'));
            if (mode === 'async-held') return cleanupGate.promise;
        });
        const kernel = new AppKernel({
            appId: createAppId('app'), desktopId: createDesktopId('desk'), instanceId: 'run', toolsEnabled: true,
            requestAttention() {}, factory: { initialize(app) {
                context = app;
                const owner = {};
                app.appLifecycle.register({ close: cleanup });
                app.defineViewTypes([{
                    name: 'Detail', multiplicity: 'single', id: 'detail', tools: [{
                        name: 'held', description: 'Held', inputSchema: { type: 'object', properties: {} },
                    }],
                }]);
                expect(app.publishFrame(() => ({ views: [{
                    owner, type: 'Detail', body: 'Detail', bindings: [{
                        name: 'held', async execute() {
                            handlerStarted.resolve();
                            await handlerGate.promise;
                            return { success: true, data: { value: 19 } };
                        },
                    }], refs: [{
                        id: 'value', scope: 'protected', valueSchema: { type: 'object' }, value: { value: 19 },
                    }],
                }] })).ok).toBe(true);
            } },
        });
        await kernel.onOpen();
        const owned = kernel['viewOwnedTools'];
        const sampled = kernel.retainExecution();
        const request = { kind: 'invoke', operation: 'tool', id: 'invoke', sampleId: 'sample',
            viewId: 'detail', tool: { viewType: 'Detail', name: 'held' }, input: {} } as const;
        expect(sampled.getView('detail')).toBeDefined();
        const work = kernel.invoke(request, sampled, report);
        await handlerStarted.promise;
        sampled.release();
        const close = kernel.onClose();
        expect(kernel.onClose()).toBe(close);
        expect(sampled.getView('detail')).toBeDefined();
        expect(cleanup).not.toHaveBeenCalled();

        const afterStop = vi.fn();
        await kernel.invoke(request, sampled, afterStop);
        expect(afterStop).toHaveBeenCalledWith({ status: 'rejected', issue: expect.objectContaining({ code: 'TOOL_EXECUTION_UNAVAILABLE' }) });

        handlerGate.resolve();
        await work;
        expect(report).toHaveBeenCalledWith({ status: 'completed', result: { success: true, data: { value: 19 } } });
        await cleanupStarted.promise;
        if (mode === 'async-held') expect(owned.inspect()).toMatchObject({ views: 1, bindings: 1 });
        cleanupGate.resolve();
        if (mode === 'sync-throw' || mode === 'async-reject') {
            await expect(close).resolves.toMatchObject({ status: 'failed', issue: { code: 'APP_CLEANUP_FAILED' } });
        } else await expect(close).resolves.toEqual({ status: 'completed' });
        expect(owned.inspect()).toEqual({ state: 'disposed', views: 0, bindings: 0, retainedBytes: 0 });
        expect(sampled.getView('detail')).toBeUndefined();
        expect(() => kernel.retainExecution()).toThrow(expect.objectContaining({ code: 'VIEW_REGISTRY_CLOSED' }));
        expect(context.publishFrame(() => ({ views: [] }))).toMatchObject({ ok: false, issue: { code: 'APP_STOPPED' } });
        expect(cleanup).toHaveBeenCalledTimes(1);
    });
