import { expect, it, vi } from 'vitest';
import type { RuntimeContext, ViewToolInvocationTerminal } from '@aotui/core/producer';
import { createAppId, createDesktopId } from '../spi/core/id-factory.js';
import type { AppExecutionRequest } from '../spi/runtime/execution-backend.js';
import { AppKernel } from './app-kernel/AppKernel.js';

it.each([false, true])('validates the shared schema and uses the original binding across updates (Ref=%s)', async typed => {
    let context!: RuntimeContext;
    let owner = {};
    const execute = vi.fn(() => ({ success: true as const }));
    const type = { type: 'object' };
    const property = typed
        ? { 'x-aotui-ref-kind': 'File', 'x-aotui-ref-value': type }
        : { type: 'string' };
    const inputSchema = { type: 'object', properties: { file: property }, required: ['file'] };
    const publish = (enabled = true) => context.publishFrame(() => ({ views: [{
        owner, type: 'Detail', body: 'Detail', refs: [], bindings: [{ name: 'read', enabled: () => enabled, execute }],
    }] }));
    const kernel = new AppKernel({
        appId: createAppId('example'), desktopId: createDesktopId('desktop'), instanceId: 'registered-parameters',
        toolsEnabled: true, requestAttention() {}, factory: { initialize(runtime) {
            context = runtime;
            context.defineViewTypes([{ name: 'Detail', multiplicity: 'single', id: 'detail',
                tools: [{ name: 'read', description: 'Read', inputSchema }] }]);
            expect(publish().ok).toBe(true);
        } },
    });
    try {
        await kernel.onOpen();
        const original = kernel.retainExecution();
        const input = { file: typed ? { path: 'a.txt' } : 'a.txt' };
        const request: Extract<AppExecutionRequest, { kind: 'invoke'; operation: 'tool' }> = {
            kind: 'invoke', operation: 'tool', id: 'invoke', sampleId: 'sample', viewId: 'detail',
            tool: { viewType: 'Detail', name: 'read' }, input,
        };
        const results: ViewToolInvocationTerminal[] = [];
        const invoke = (sample = original, args = input) =>
            kernel.invoke({ ...request, input: args }, sample, terminal => results.push(terminal));
        function issue(code: string) {
            expect(results.at(-1)).toMatchObject({ status: 'rejected', issue: { code } });
        }

        await kernel.invoke({ ...request, input: { file: 1 } }, original, result => results.push(result));
        issue('E_INVALID_ARGS');
        expect(execute).not.toHaveBeenCalled();
        await invoke();
        expect(results.at(-1)).toEqual({ status: 'completed', result: { success: true } });

        expect(publish(false).ok).toBe(true);
        const disabled = kernel.retainExecution();
        expect(disabled.getView('detail')?.viewInstanceId).toBe(original.getView('detail')?.viewInstanceId);
        await invoke(disabled);
        issue('TOOL_UNAVAILABLE');
        await invoke();
        expect(results.at(-1)).toEqual({ status: 'completed', result: { success: true } });

        owner = {};
        expect(publish().ok).toBe(true);
        const replacement = kernel.retainExecution();
        expect(replacement.getView('detail')?.viewInstanceId).not.toBe(original.getView('detail')?.viewInstanceId);
        await invoke();
        issue('VIEW_INSTANCE_REVOKED');
        await invoke(replacement);
        expect(results.at(-1)).toEqual({ status: 'completed', result: { success: true } });
        expect(execute).toHaveBeenCalledTimes(3);
        original.release();
        disabled.release();
        replacement.release();
    } finally { await kernel.onClose(); }
});
