import { expect, it, vi } from 'vitest';
import type { ToolResult } from '@aotui/core';
import { createAppId, createDesktopId } from '../spi/core/id-factory.js';
import { AppKernel } from './app-kernel/AppKernel.js';

async function execute(execute: () => ToolResult) {
    const kernel = new AppKernel({
        appId: createAppId('app'), desktopId: createDesktopId('desktop'), instanceId: 'run',
        toolsEnabled: true, requestAttention() {}, factory: { initialize(context) {
            context.defineViewTypes([{ name: 'File', multiplicity: 'single', id: 'file', tools: [{
                name: 'write', description: 'Write', inputSchema: { type: 'object', properties: {} },
            }] }]);
            expect(context.publishFrame(() => ({ views: [{
                owner: {}, type: 'File', body: 'File', refs: [], bindings: [{ name: 'write', execute }],
            }] })).ok).toBe(true);
        } },
    });
    await kernel.onOpen();
    const sampled = kernel.retainExecution();
    const report = vi.fn();
    try {
        await kernel.invoke({
            kind: 'invoke', operation: 'tool', id: 'write', sampleId: 'sample', viewId: 'file', input: {},
            tool: { viewType: 'File', name: 'write' },
        }, sampled, report);
        expect(report).toHaveBeenCalledOnce();
        return report.mock.calls[0][0];
    } finally {
        sampled.release();
        await kernel.onClose();
    }
}

it('keeps a normal business failure even when its error code matches a Runtime refusal', async () => {
    const result = { success: false, error: { code: 'E_INVALID_ARGS', message: 'The business rule rejected this request' } } as const;
    expect(await execute(() => result)).toEqual({ status: 'completed', result });
});

it('reports a thrown handler as unknown after actual entry', async () => {
    expect(await execute(() => { throw new Error('business callback threw'); })).toMatchObject({
        status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN' },
    });
});

it('rejects an unrepresentable ToolResult without running its getter', async () => {
    const getter = vi.fn(() => 'not JSON data');
    const result = { success: true, data: Object.defineProperty({}, 'value', { enumerable: true, get: getter }) } as const;
    expect(await execute(() => result)).toMatchObject({
        status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN' },
    });
    expect(getter).not.toHaveBeenCalled();
});
