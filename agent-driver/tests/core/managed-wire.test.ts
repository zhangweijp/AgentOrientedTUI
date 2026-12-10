import { describe, expect, it } from 'vitest';
import type { ModelMessage } from 'ai';
import { LLMClient } from '../../src/core/llm-client.js';
import { verifyManagedInput } from '../../src/core/managed-wire.js';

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
