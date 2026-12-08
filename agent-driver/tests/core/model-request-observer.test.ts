import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonSchema } from 'ai';
import { AgentDriver, type AdoptedModelRequest, type ContextDrivenSource, type DrivenSourceContext } from '../../src/index.js';
import { Logger } from '../../src/utils/logger.js';

const drivers: AgentDriver[] = [];

afterEach(() => {
    for (const driver of drivers.splice(0)) {
        driver.stop();
        driver.dispose();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function stubSSEProvider(onFetch?: () => void) {
    const fetchMock = vi.fn(async () => {
        onFetch?.();
        const frame = {
            id: 'obs-turn',
            model: 'test-model',
            created: 1,
            choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }],
        };
        return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', {
            headers: { 'content-type': 'text/event-stream' },
        });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

describe('AgentDriver onModelRequest observer', () => {
    it('fires once with converged source messages after fitModelBudget probing and adoption', async () => {
        const events: string[] = [];
        const observed: AdoptedModelRequest[] = [];
        const probeTool = {
            description: 'Probe tool',
            inputSchema: jsonSchema({ type: 'object', properties: {}, additionalProperties: false }),
        };

        const oversizedContext: DrivenSourceContext = {
            messages: [
                { role: 'user', region: 'projection', timestamp: 1, content: '<aotui_projection>\n' + 'X'.repeat(8_000) + '\n</aotui_projection>' },
            ],
            tools: { probe_tool: probeTool },
            adopt: () => { events.push('adopt:oversized'); },
        };
        const candidate1Context: DrivenSourceContext = {
            messages: [
                { role: 'user', region: 'projection', timestamp: 1, content: '<aotui_projection>\n' + 'Y'.repeat(6_000) + '\n</aotui_projection>' },
            ],
            tools: { probe_tool: probeTool },
            adopt: () => { events.push('adopt:candidate1'); },
        };
        const convergedContext: DrivenSourceContext = {
            messages: [
                { role: 'user', region: 'projection', timestamp: 1, content: '<aotui_projection>\n<desktop>converged</desktop>\n</aotui_projection>' },
            ],
            tools: { probe_tool: probeTool },
            adopt: () => { events.push('adopt:converged'); },
        };

        oversizedContext.fitModelBudget = async (measure) => {
            events.push('fit:start');
            const m1 = await measure(candidate1Context);
            expect(m1.estimated).toBeGreaterThan(m1.inputLimit);
            const m2 = await measure(convergedContext);
            expect(m2.estimated).toBeLessThanOrEqual(m2.inputLimit);
            events.push('fit:done');
            return { context: convergedContext, measurement: m2 };
        };

        const source: ContextDrivenSource = {
            name: 'AOTUI',
            onUpdate: () => () => {},
            getContext: vi.fn(async () => oversizedContext),
        };
        const onRunError = vi.fn();
        const fetchMock = stubSSEProvider(() => { events.push('fetch'); });

        const driver = new AgentDriver({
            sources: [source],
            llm: {
                model: 'test-model',
                provider: { id: 'compatible', baseURL: 'https://fixture.invalid/v1' },
                apiKey: 'unused',
                inputBudget: () => ({ contextWindow: 2_000, maxInputTokens: 1_500, maxOutputTokens: 100 }),
            },
            onModelRequest: (request) => {
                events.push('onModelRequest');
                observed.push(request);
            },
            onRunError,
        });
        drivers.push(driver);

        await driver['run']();

        expect(onRunError).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(observed).toHaveLength(1);
        expect(events).toEqual(['fit:start', 'fit:done', 'adopt:converged', 'onModelRequest', 'fetch']);
        expect(observed[0]!.toolNames).toEqual(['probe_tool']);
        expect(observed[0]!.sources).toEqual([
            { name: 'AOTUI', messages: convergedContext.messages },
        ]);
        expect(observed[0]!.messages).toEqual([
            { role: 'user', content: '<aotui_projection>\n<desktop>converged</desktop>\n</aotui_projection>' },
        ]);
    });

    it('fires zero times when a duplicate request signature is skipped (REQUEST_SKIPPED)', async () => {
        const adopt = vi.fn();
        const onModelRequest = vi.fn();
        const onRunError = vi.fn();
        const fetchMock = stubSSEProvider();

        const source: ContextDrivenSource = {
            name: 'AOTUI',
            onUpdate: () => () => {},
            getContext: vi.fn(async (): Promise<DrivenSourceContext> => ({
                messages: [{ role: 'user', region: 'projection', timestamp: 1, content: '<aotui_projection>same</aotui_projection>' }],
                tools: {},
                adopt,
            })),
        };

        const driver = new AgentDriver({
            sources: [source],
            llm: { model: 'test-model', provider: { id: 'compatible', baseURL: 'https://fixture.invalid/v1' }, apiKey: 'unused' },
            onModelRequest,
            onRunError,
        });
        drivers.push(driver);

        await driver['run']();
        expect(onModelRequest).toHaveBeenCalledTimes(1);
        expect(adopt).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Second run with identical input signature must be deduplicated without adopting or notifying observer.
        await driver['run']();
        expect(onModelRequest).toHaveBeenCalledTimes(1);
        expect(adopt).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(onRunError).not.toHaveBeenCalled();
    });

    it('isolates observer exceptions without blocking the adopted model request', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const onAssistantMessage = vi.fn();
        const onRunError = vi.fn();
        const fetchMock = stubSSEProvider();

        const source: ContextDrivenSource = {
            name: 'AOTUI',
            onUpdate: () => () => {},
            getContext: vi.fn(async (): Promise<DrivenSourceContext> => ({
                messages: [{ role: 'user', timestamp: 1, content: 'Hello' }],
                tools: {},
                adopt: vi.fn(),
            })),
        };

        const driver = new AgentDriver({
            sources: [source],
            llm: { model: 'test-model', provider: { id: 'compatible', baseURL: 'https://fixture.invalid/v1' }, apiKey: 'unused' },
            onModelRequest: () => {
                throw new Error('observer failure');
            },
            onAssistantMessage,
            onRunError,
        });
        drivers.push(driver);

        await driver['run']();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(onAssistantMessage).toHaveBeenCalledTimes(1);
        expect(onRunError).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
            '[AgentDriver] Model request observer failed',
            expect.objectContaining({ error: expect.any(Error) }),
        );
    });

    it('does not fire when source adoption throws', async () => {
        const onModelRequest = vi.fn();
        const onRunError = vi.fn();
        const fetchMock = stubSSEProvider();

        const source: ContextDrivenSource = {
            name: 'AOTUI',
            onUpdate: () => () => {},
            getContext: vi.fn(async (): Promise<DrivenSourceContext> => ({
                messages: [{ role: 'user', timestamp: 1, content: 'Hello' }],
                tools: {},
                adopt: () => { throw new Error('adopt failed'); },
            })),
        };

        const driver = new AgentDriver({
            sources: [source],
            llm: { model: 'test-model', provider: { id: 'compatible', baseURL: 'https://fixture.invalid/v1' }, apiKey: 'unused' },
            onModelRequest,
            onRunError,
        });
        drivers.push(driver);

        await driver['run']();

        expect(onModelRequest).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(onRunError).toHaveBeenCalledTimes(1);
    });

    it('emits no console.warn for trusted system messages across inputBudget probing and final streamText call', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const onRunError = vi.fn();
        const fetchMock = stubSSEProvider();

        const systemSource: ContextDrivenSource = {
            name: 'SystemPrompt',
            onUpdate: () => () => {},
            getContext: vi.fn(async (): Promise<DrivenSourceContext> => ({
                messages: [{ role: 'system', region: 'static', timestamp: 0, content: 'You are a helpful assistant.' }],
                tools: {},
            })),
        };
        const userSource: ContextDrivenSource = {
            name: 'AOTUI',
            onUpdate: () => () => {},
            getContext: vi.fn(async (): Promise<DrivenSourceContext> => {
                const ctx: DrivenSourceContext = {
                    messages: [{ role: 'user', region: 'projection', timestamp: 2, content: '<aotui_projection>ready</aotui_projection>' }],
                    tools: {},
                    fitModelBudget: async (measure) => {
                        const measurement = await measure(ctx);
                        return { measurement };
                    },
                };
                return ctx;
            }),
        };

        const driver = new AgentDriver({
            sources: [systemSource, userSource],
            llm: {
                model: 'test-model',
                provider: { id: 'compatible', baseURL: 'https://fixture.invalid/v1' },
                apiKey: 'unused',
                inputBudget: () => ({ contextWindow: 8_000, maxInputTokens: 6_000, maxOutputTokens: 200 }),
            },
            onRunError,
        });
        drivers.push(driver);

        await driver['run']();

        expect(onRunError).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(warnSpy).not.toHaveBeenCalled();
    });
});

describe('AgentDriver Logger DEBUG gating', () => {
    it('silences info/debug by default and enables them when DEBUG is set, while keeping warn/error active', () => {
        const prevDebug = process.env.DEBUG;
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const logger = new Logger('AgentDriver');

        try {
            delete process.env.DEBUG;
            logger.info('hidden info');
            logger.debug('hidden debug');
            logger.warn('visible warn');
            logger.error('visible error');

            expect(logSpy).not.toHaveBeenCalled();
            expect(debugSpy).not.toHaveBeenCalled();
            expect(warnSpy).toHaveBeenCalledWith('[AgentDriver] visible warn');
            expect(errorSpy).toHaveBeenCalledWith('[AgentDriver] visible error');

            process.env.DEBUG = '1';
            logger.info('shown info');
            logger.debug('shown debug');

            expect(logSpy).toHaveBeenCalledWith('[AgentDriver] shown info');
            expect(debugSpy).toHaveBeenCalledWith('[AgentDriver] shown debug');
        } finally {
            if (prevDebug === undefined) delete process.env.DEBUG;
            else process.env.DEBUG = prevDebug;
        }
    });
});
