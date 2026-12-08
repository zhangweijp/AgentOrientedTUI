import { expect, it, vi } from 'vitest';
import { AgentDriver, jsonSchema, type ContextDrivenSource, type ModelFinish } from '../../src/index.js';
import { fixtureProvider, modelCall } from '../../../tests/fixtures/batch-two-support.mjs';

it.each(['deepseek', 'compatible'])('observes actual response termination independently of text and usage (%s)', async id => {
    const provider = await fixtureProvider();
    const events: ModelFinish[] = [];
    const onAssistantMessage = vi.fn();
    const onLLMUsage = vi.fn();
    const onRunError = vi.fn();
    let revision = 0;
    const source: ContextDrivenSource = {
        name: 'history',
        onUpdate: () => () => {},
        async getContext() {
            return { messages: [{ role: 'user', content: 'Request ' + ++revision, timestamp: revision }], tools: {} };
        },
    };
    const driver = new AgentDriver({
        sources: [source],
        llm: { provider: { id, baseURL: provider.url }, model: id === 'deepseek' ? 'deepseek-flash' : 'fixture', apiKey: 'test-only',
            inputBudget: () => ({ contextWindow: 128000, maxOutputTokens: 2048 }) },
        onModelFinish: f => events.push(f),
        onAssistantMessage, onLLMUsage, onRunError,
    });
    async function run(turn: object) {
        provider.replyNext(turn);
        await driver.trigger();
        await driver['runInFlight'];
        expect(driver.getState()).toBe('idle');
    }
    try {
        await run({ label: 'normal-no-usage', text: 'Done.', finishReason: 'stop' });
        expect(events).toEqual([{ finishReason: 'stop', rawFinishReason: 'stop' }]);
        expect(onLLMUsage).not.toHaveBeenCalled();

        await run({ label: 'reasoning-only-limit', text: '', reasoning: 'Private reasoning fixture', finishReason: 'length',
            usage: { prompt_tokens: 50, completion_tokens: 2048, total_tokens: 2098 } });
        expect(events[1]).toEqual({ finishReason: 'length', rawFinishReason: 'length' });
        expect(onLLMUsage).toHaveBeenCalledWith(expect.objectContaining({ outputTokens: 2048 }));

        await run({ label: 'partial-text-limit', text: 'Partial', finishReason: 'length' });
        expect(events[2]).toEqual({ finishReason: 'length', rawFinishReason: 'length' });

        await run({ label: 'empty-stop', text: '', finishReason: 'stop' });
        expect(events[3]).toEqual({ finishReason: 'stop', rawFinishReason: 'stop' });

        await run({ label: 'filtered', text: 'Partial', finishReason: 'content_filter' });
        expect(events[4]).toEqual({ finishReason: 'content-filter', rawFinishReason: 'content_filter' });
        expect(onRunError).not.toHaveBeenCalled();

        await run({ label: 'rejected-request', errorStatus: 400 });
        expect(events).toHaveLength(5);
        expect(onRunError).toHaveBeenCalledTimes(1);
        expect(provider.requests).toHaveLength(6);
        expect(provider.failures).toEqual([]);
    } finally {
        driver.dispose();
        await provider.close();
    }
}, 15000);

it('a finish observer cannot cancel successful tool dispatch or change tool receipts', async () => {
    const provider = await fixtureProvider();
    const invoke = vi.fn(async (toolName, _args, toolCallId) => ({ toolName, toolCallId, outcomeStatus: 'succeeded' as const, result: { saved: true } }));
    const onModelFinish = vi.fn(() => { throw new Error('observer-only failure'); });
    const onToolResult = vi.fn();
    const onRunError = vi.fn();
    const driver = new AgentDriver({
        sources: [{ name: 'tools', onUpdate: () => () => {}, async getContext() {
            return { messages: [{ role: 'user', content: 'Save.', timestamp: 1 }],
                tools: { save: { inputSchema: jsonSchema({ type: 'object', properties: {}, additionalProperties: false }) } }, executeTool: invoke };
        } }],
        llm: { provider: { id: 'compatible', baseURL: provider.url }, model: 'fixture', apiKey: 'test-only' },
        onModelFinish, onToolResult, onRunError,
    });
    try {
        provider.replyNext({ calls: [modelCall('call-save', 'save', {})] });
        await driver.trigger(); await driver['runInFlight'];
        expect(onModelFinish).toHaveBeenCalledExactlyOnceWith({ finishReason: 'tool-calls', rawFinishReason: 'tool_calls' });
        expect(invoke).toHaveBeenCalledTimes(1);
        expect(onToolResult.mock.calls[0]?.[1]).toMatchObject([{ outcomeStatus: 'succeeded', result: { saved: true } }]);
        expect(onRunError).not.toHaveBeenCalled();
        expect(provider.failures).toEqual([]);
    } finally {
        driver.dispose();
        await provider.close();
    }
}, 15000);
