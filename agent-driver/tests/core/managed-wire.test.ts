import { describe, expect, it } from 'vitest';
import type { ModelMessage } from 'ai';
import { LLMClient } from '../../src/core/llm-client.js';
import { ManagedResponseWire, verifyManagedInput } from '../../src/core/managed-wire.js';

const args = { view_id: 'task-view', args: { title: 'Report', lines: [2, 1] }, refSlots: ['target'] };
const id = 'original-call', name = 'open_task';
const assistant: ModelMessage = { role: 'assistant', content: [
    { type: 'tool-call', toolCallId: id, toolName: name, input: args },
] };

describe('managed replay of client function arguments', () => {
    it('measures the genuine OpenRouter SDK encoding of a captured call and its original result', async () => {
        const client = new LLMClient({ model: 'fixture/replay:free', credentialMode: 'explicit', apiKey: 'offline-fixture',
            provider: { id: 'openrouter', baseURL: 'https://openrouter.ai/api/v1', openRouterFreeOnly: true },
            inputBudget: () => ({ contextWindow: 16000, maxOutputTokens: 256 }) });
        const measure = await client.createInputMeasurement('business');
        const measured = await measure!([{ role: 'user', content: 'Look up the task.' }, assistant,
            { role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: name,
                output: { type: 'json', value: { found: true } } }] }, { role: 'user', content: 'Continue.' }], {}, false);
        expect(measured).toBeDefined();
    });

    it.each(['chat','responses'] as const)('preserves names, IDs, values, array order and unambiguous JSON in %s', format => {
        const check = (encoded: string, callId = id, toolName = name) => verifyManagedInput(format,
            format === 'chat' ? { messages: [{ role: 'assistant', content: null, tool_calls: [
                { type: 'function', id: callId, function: { name: toolName, arguments: encoded } }] }] } :
                { input: [{ type: 'function_call', call_id: callId, name: toolName, arguments: encoded }] }, [assistant], false);
        const ordered = JSON.stringify({ args: { lines: [2, 1], title: 'Report' }, refSlots: ['target'], view_id: 'task-view' });
        expect(() => check(ordered)).not.toThrow();
        for (const changed of [ordered.replace('[2,1]', '[1,2]'), ordered.replace('"Report"', '"Other"'),
            ordered.replace('"title":"Report"', '"title":"Discarded","title":"Report"'), ordered.replace('"lines":','"extra":1,"lines":'),
            ordered.slice(1), '{}']) expect(() => check(changed)).toThrow(/captured message/);
        expect(() => check(ordered, 'other-call')).toThrow(/captured message/);
        expect(() => check(ordered, id, 'other_tool')).toThrow(/captured message/);
    });
});

describe('ManagedResponseWire security boundaries', () => {
    async function feedSingleCall(callId: string, toolName: string, argsJson: string) {
        const wire = new ManagedResponseWire('chat', false, () => {});
        const sse = [
            { id: 'r1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: toolName, arguments: argsJson } }] }, finish_reason: null }] },
            { id: 'r1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        ].map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n';
        const wrapped = wire.wrap(new Response(sse, { headers: { 'content-type': 'text/event-stream' } }), new AbortController().signal);
        await wrapped.text();
        return wire;
    }

    it('still rejects providerExecuted tool calls and unexpected SDK toolMessages', async () => {
        const wire1 = await feedSingleCall('tc_srv', 'web_search', '{}');
        const res1 = wire1.classify({
            finish: { finishReason: 'tool-calls' },
            toolCalls: [{ toolCallId: 'tc_srv', toolName: 'web_search', args: {} }],
            assistantMessage: { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'tc_srv', toolName: 'web_search', input: {}, providerExecuted: true }] },
        }, false);
        expect(res1.protocolIssue).toMatchObject({ code: 'E_MODEL_RESPONSE_INVALID', validationReason: 'normalized_calls_mismatch' });

        const wire2 = await feedSingleCall('tc_srv', 'web_search', '{}');
        const res2 = wire2.classify({
            finish: { finishReason: 'tool-calls' },
            toolCalls: [{ toolCallId: 'tc_srv', toolName: 'web_search', args: {} }],
            assistantMessage: { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'tc_srv', toolName: 'web_search', input: {} }] },
            toolMessages: [{ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'tc_srv', toolName: 'web_search', output: { type: 'json', value: { server: true } } }] }],
        }, false);
        expect(res2.protocolIssue).toMatchObject({ code: 'E_MODEL_RESPONSE_INVALID', validationReason: 'normalized_calls_mismatch' });
    });
});
