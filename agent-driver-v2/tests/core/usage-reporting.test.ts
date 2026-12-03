import { describe, expect, it } from 'vitest';
import { AgentDriverV2, type ContextDrivenSource, type LanguageModelUsage } from '../../src/index.js';
import { fixtureProvider, watchUntil } from '../../../tests/fixtures/batch-two-support.mjs';

const responsesUsage = {
    input_tokens: 11,
    input_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
    output_tokens: 7,
    output_tokens_details: { reasoning_tokens: 2 },
    total_tokens: 18,
    vendor: { values: [0, null, false] },
};

const googleUsage = {
    promptTokenCount: 11,
    candidatesTokenCount: 4,
    thoughtsTokenCount: 3,
    totalTokenCount: 18,
    cachedContentTokenCount: 3,
    promptTokensDetails: [{ modality: 'TEXT', tokenCount: 8 }, { modality: 'IMAGE', tokenCount: 3 }],
    candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 3 }, { modality: 'TEXT', tokenCount: 1 }],
    vendor: { values: [0, null, false] },
};

const googleZero = {
    promptTokenCount: 0,
    candidatesTokenCount: 0,
    thoughtsTokenCount: 0,
    totalTokenCount: 0,
    promptTokensDetails: [{ modality: 'TEXT', tokenCount: 0 }],
};

const chatUsage = {
    prompt_tokens: 11,
    completion_tokens: 7,
    total_tokens: 18,
    prompt_cache_hit_tokens: 4,
    prompt_cache_miss_tokens: 7,
    prompt_tokens_details: { cached_tokens: 4, vendor: { input: [false, 0, 'cache'] } },
    completion_tokens_details: { reasoning_tokens: 3, vendor: { output: [1, null, 'reasoning'] } },
    vendor_details: { tier: 'fixture', sample: [0, null, false] },
};

const chatZero = {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 0 },
};

function responsesFrames(terminal: 'response.completed' | 'response.incomplete', text: string) {
    const item = { type: 'message', id: 'message-1' };
    return [
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.output_text.delta', item_id: item.id, delta: text },
        { type: 'response.output_item.done', output_index: 0, item },
        {
            type: terminal,
            response: {
                usage: responsesUsage,
                ...(terminal === 'response.incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
            },
        },
    ];
}

function googleFrames(usage: Record<string, unknown> | undefined, text: string) {
    return [
        ...(usage ? [{ usageMetadata: { promptTokenCount: 1 } }, { usageMetadata: usage }] : []),
        { usageMetadata: null },
        { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }] },
    ];
}

describe('Driver HTTP usage reporting across providers', () => {
    it('reports reported/zero/absent/null usage consistently across 38 loopback HTTP turns with and without delta callbacks', async () => {
        const provider = await fixtureProvider();
        const source: ContextDrivenSource = {
            name: 'conversation',
            async getContext() {
                return { messages: [{ role: 'user', content: 'Reply once.', timestamp: 1 }], tools: {} };
            },
            onUpdate() { return () => {}; },
        };
        const local = new URL(provider.url);
        const origFetch = globalThis.fetch;
        globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : input);
            if (url.origin === 'https://api.openai.com') return origFetch(new URL(url.pathname + url.search, local), init);
            expect(url.origin).toBe(local.origin);
            return origFetch(input, init);
        }) as typeof globalThis.fetch;

        const cases = [
            { label: 'reported', wire: { usage: chatUsage }, counts: [11, 7, 18] as const, cache: 4, reasoning: 3 },
            { label: 'zero', wire: { usage: chatZero }, counts: [0, 0, 0] as const, cache: 0, reasoning: 0 },
            { label: 'absent', wire: {} },
            { label: 'null', wire: { usage: null } },
        ] as const;

        async function runTurn(opts: {
            id: string;
            baseURL?: string;
            model: string;
            deltas: boolean;
            label: string;
            text: string;
            reasoning?: string;
            wire: Record<string, unknown>;
        }) {
            const usageEvents: LanguageModelUsage[] = [];
            const assistants: unknown[] = [];
            const textDeltas: string[] = [];
            const reasoningDeltas: string[] = [];
            const errors: string[] = [];
            const driver = new AgentDriverV2({
                sources: [source],
                llm: { provider: { id: opts.id, baseURL: opts.baseURL ?? provider.url }, model: opts.model, apiKey: 'test-only' },
                onLLMUsage: event => { usageEvents.push(event); },
                onAssistantMessage: message => { assistants.push(message); },
                onRunError: error => { errors.push(String(error)); },
                ...(opts.deltas ? {
                    onTextDelta: delta => textDeltas.push(delta),
                    onReasoningDelta: delta => reasoningDeltas.push(delta),
                } : {}),
            });
            try {
                const start = provider.requests.length;
                provider.replyNext({ label: opts.label, text: opts.text, reasoning: opts.reasoning, ...opts.wire });
                await driver.trigger();
                await watchUntil(() => driver.getState() === 'idle' && (assistants.length || errors.length));
                expect(errors).toEqual([]);
                expect(provider.requests).toHaveLength(start + 1);
                expect(assistants).toHaveLength(1);
                expect(JSON.stringify(assistants[0])).toContain(opts.text);
                expect(textDeltas).toEqual(opts.deltas ? [opts.text] : []);
                expect(reasoningDeltas).toEqual(opts.deltas && opts.reasoning ? [opts.reasoning] : []);
                return { request: provider.requests[start]!, usageEvents };
            } finally {
                driver.dispose();
            }
        }

        function checkUsage(usageEvents: readonly LanguageModelUsage[], raw: unknown, counts?: readonly [number, number, number]) {
            expect(usageEvents).toHaveLength(raw === undefined ? 0 : 1);
            if (raw === undefined) return undefined;
            const [reported] = usageEvents;
            expect(reported!.raw).toEqual(raw);
            expect([reported!.inputTokens, reported!.outputTokens, reported!.totalTokens]).toEqual(counts);
            return reported!;
        }

        try {
            for (const id of ['deepseek', 'custom-chat', 'openai']) {
                for (const deltas of [false, true]) {
                    for (const testCase of cases) {
                        const model = 'batch-six/' + id;
                        const label = [id, deltas ? 'with-deltas' : 'without-deltas', testCase.label].join('/');
                        const { request: { body, response }, usageEvents } = await runTurn({
                            id, model, deltas, label,
                            text: 'Fixture reply.', reasoning: 'Fixture reasoning.', wire: testCase.wire,
                        });
                        expect(body.model).toBe(model);
                        expect(body.stream_options).toEqual(id === 'deepseek' ? { include_usage: true } : undefined);
                        const lastFrame = response.at(-1) as { usage?: unknown; choices?: unknown };
                        const reported = checkUsage(
                            usageEvents,
                            lastFrame.usage ?? undefined,
                            'counts' in testCase ? testCase.counts : undefined,
                        );
                        if (reported && 'cache' in testCase) {
                            expect(lastFrame.choices).toEqual([]);
                            expect(reported.inputTokenDetails.cacheReadTokens).toBe(testCase.cache);
                            expect(reported.outputTokenDetails.reasoningTokens).toBe(testCase.reasoning);
                        }
                    }
                }
            }

            const model = 'batch-six-native';
            const text = 'Native fixture reply.';
            for (const deltas of [false, true]) {
                for (const id of ['openai', 'xai']) {
                    for (const terminal of ['response.completed', 'response.incomplete'] as const) {
                        const baseURL = id === 'openai' ? 'https://api.openai.com/v1' : provider.url;
                        const label = [id, terminal, deltas ? 'with-deltas' : 'without-deltas'].join('/');
                        const { request, usageEvents } = await runTurn({
                            id, baseURL, model, deltas, label, text,
                            wire: { path: '/v1/responses', frames: responsesFrames(terminal, text) },
                        });
                        expect(request.body.model).toBe(model);
                        checkUsage(usageEvents, (request.response.at(-1) as { response: { usage: unknown } }).response.usage, [11, 7, 18]);
                    }
                }
                for (const [scenario, usage, counts] of [
                    ['reported', googleUsage, [11, 7, 18] as const],
                    ['zero', googleZero, [0, 0, 0] as const],
                    ['absent', undefined, undefined],
                ] as const) {
                    const label = ['google', scenario, deltas ? 'with-deltas' : 'without-deltas'].join('/');
                    const { request, usageEvents } = await runTurn({
                        id: 'google', model, deltas, label, text,
                        wire: { path: '/v1/models/' + model + ':streamGenerateContent?alt=sse', frames: googleFrames(usage, text) },
                    });
                    expect(Object.hasOwn(request.response.at(-1) as object, 'usageMetadata')).toBe(false);
                    const reported = [...request.response].reverse().find(
                        (frame): frame is { usageMetadata: Record<string, unknown> } =>
                            Boolean((frame as { usageMetadata?: unknown }).usageMetadata),
                    )?.usageMetadata;
                    expect(reported).toEqual(usage);
                    checkUsage(usageEvents, reported, counts);
                }
            }
            expect(provider.failures).toEqual([]);
            expect(provider.requests).toHaveLength(38);
        } finally {
            globalThis.fetch = origFetch;
            await provider.close();
        }
    });
});
