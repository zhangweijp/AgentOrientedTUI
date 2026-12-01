import { expect, it, vi } from 'vitest';
import type { RuntimeContext, ViewToolInvocationTerminal } from '@aotui/core/producer';
import { createAppId, createDesktopId } from '../spi/core/id-factory.js';
import type { AppExecutionRequest } from '../spi/runtime/execution-backend.js';
import { AppKernel } from './app-kernel/AppKernel.js';

it.each([false, true])('validates the shared schema and uses the original Context across updates (Ref=%s)', async typed => {
    let context!: RuntimeContext;
    let owner = {};
    const execute = vi.fn(() => ({ success: true as const }));
    const type = { type: 'object' };
    const property = typed
        ? { 'x-aotui-ref-kind': 'File', 'x-aotui-ref-value': type }
        : { type: 'string' };
    const inputSchema = { type: 'object', properties: { file: property }, required: ['file'] };
    const publish = (enabled = true) => context.publishFrame(() => ({ views: [{
        owner, type: 'Detail', body: 'Detail', refs: [], context: { enabled },
    }] }));
    const kernel = new AppKernel({
        appId: createAppId('example'), desktopId: createDesktopId('desktop'), instanceId: 'registered-parameters',
        toolsEnabled: true, requestAttention() {}, factory: { initialize(runtime) {
            context = runtime;
            context.defineViewTypes([{ name: 'Detail', multiplicity: 'single', id: 'detail', contextual: true,
                tools: [{ name: 'read', description: 'Read', inputSchema, enabled: value => value?.enabled === true, execute }] }]);
            expect(publish().ok).toBe(true);
        } },
    });
    try {
        await kernel.onOpen();
        function opening() {
            const publication = kernel.projection.nextPublication();
            if (!('draft' in publication)) throw Error(publication.failure.issue.message);
            return { viewInstanceId: publication.draft.views[0]!.viewInstanceId, context: publication.draft.viewContexts!.detail };
        }
        const original = opening();
        const input = { file: typed ? { path: 'a.txt' } : 'a.txt' };
        const request: Extract<AppExecutionRequest, { kind: 'invoke'; operation: 'tool' }> = {
            kind: 'invoke', operation: 'tool', id: 'invoke', viewId: 'detail', viewType: 'Detail',
            tool: 'read', input, ...original,
        };
        const results: ViewToolInvocationTerminal[] = [];
        const invoke = (sample = original, args = input) =>
            kernel.invoke({ ...request, ...sample, input: args }, terminal => results.push(terminal));
        function issue(code: string) {
            expect(results.at(-1)).toMatchObject({ status: 'rejected', issue: { code } });
        }

        await kernel.invoke({ ...request, input: { file: 1 } }, result => results.push(result));
        issue('E_INVALID_ARGS');
        expect(execute).not.toHaveBeenCalled();
        await invoke();
        expect(results.at(-1)).toEqual({ status: 'completed', result: { success: true } });

        expect(publish(false).ok).toBe(true);
        const disabled = opening();
        expect(disabled.viewInstanceId).toBe(original.viewInstanceId);
        const current = kernel.projection.nextPublication();
        expect(current).toMatchObject({ draft: { views: [{ toolIds: [] }] } });
        await invoke();
        expect(results.at(-1)).toEqual({ status: 'completed', result: { success: true } });

        owner = {};
        expect(publish().ok).toBe(true);
        const replacement = opening();
        expect(replacement.viewInstanceId).not.toBe(original.viewInstanceId);
        await invoke();
        issue('VIEW_INSTANCE_REVOKED');
        await invoke(replacement);
        expect(results.at(-1)).toEqual({ status: 'completed', result: { success: true } });
        expect(execute).toHaveBeenCalledTimes(3);
    } finally { await kernel.onClose(); }
});
