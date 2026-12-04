/**
 * @aotui/host - SessionManager V3 Integration Tests
 * 
 * 测试 SessionManagerV3 的完整功能：
 * - Topic-Desktop-AgentDriver 生命周期
 * - 多 Session 并发支持
 * - 消息流完整性（SystemPrompt + AOTUI Instruction + Desktop State）
 * - Session 清理和资源管理
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, afterEach } from 'vitest';
import type { ModelMessage } from 'ai';
import { SessionManagerV3 } from '../src/core/session-manager-v3.js';
import { MessageService } from '../src/core/message-service.js';
import { LLMConfigService } from '../src/core/llm-config-service.js';
import { appRouter } from '../src/trpc/router.js';
import { createDesktopId, createRuntime } from '@aotui/runtime';
import type { DesktopManager } from '../src/core/desktop-manager.js';
import type { DrivenSourceContext, LLMConfig } from '@aotui/agent-driver-v2';
import { startLoopbackLLMProvider, type LoopbackLLMProvider } from './fixtures/loopback-llm-provider.js';
import type { ModelRegistry } from '../src/services/model-registry.js';
import { getTopic } from '../src/db/index.js';
import * as messageDb from '../src/db/messages.js';

// Mock database
const mockDb = {
    run: vi.fn(),
    prepare: vi.fn(() => ({
        bind: vi.fn(),
        step: vi.fn(() => false),
        getAsObject: vi.fn(),
        free: vi.fn()
    })),
    exec: vi.fn()
} as any;

const mockMessages: any[] = [];

vi.mock('../src/db/index.js', () => ({
    getDb: () => mockDb,
    persistDatabase: vi.fn(),
    getTopic: vi.fn(() => undefined),
    updateTopic: vi.fn()
}));

vi.mock('../src/config/config.js', () => ({ Config: { get: async () => ({
    agents: { list: [] }, mcp: {}, experimental: { contextCompaction: { enabled: false } },
}), getTuiConfig: async () => ({}) } }));
vi.mock('../src/mcp/index.js', () => ({ MCP: { tools: async () => ({}) } }));
vi.mock('../src/skills/skill-driven-source.js', () => ({ SkillDrivenSource: class {
    name = 'Skill'; setEnabled() {} setSkillEnabled() {}
    onUpdate() { return () => {}; }
    async getContext(): Promise<DrivenSourceContext> { return { messages: [], tools: {} }; }
} }));
vi.mock('@aotui/agent-driver-adapter', () => ({ SemanticAOTUIDrivenSource: class {
    name = 'AOTUI'; setAppsEnabled() {} setAppEnabled() {} resetStaticPresentation() {}
    onUpdate() { return () => {}; }
    async getContext(): Promise<DrivenSourceContext> { return {
        messages: [
            { role: 'system', content: 'AOTUI Instruction', timestamp: 1, region: 'static' },
            { role: 'user', content: 'Desktop State', timestamp: 2, region: 'projection' },
        ], tools: {}, release: vi.fn(),
    }; }
    async dispose() {}
} }));

// Mock ModelRegistry
const createMockModelRegistry = (): ModelRegistry => ({
    getProviders: vi.fn().mockResolvedValue([]),
    getProviderConfig: vi.fn().mockResolvedValue({}),
    getModels: vi.fn().mockResolvedValue([]),
} as any);

// Exercise the real empty Runtime while recording the assembly call.
const createMockKernel = () => {
    const runtime = createRuntime();
    vi.spyOn(runtime, 'createDesktop');
    return runtime;
};

describe('SessionManager V3 Integration', () => {
    let loopback: LoopbackLLMProvider;
    let sessionManager: SessionManagerV3;
    let messageService: MessageService;
    let llmConfigService: LLMConfigService;
    let mockKernel: ReturnType<typeof createMockKernel>;
    let mockModelRegistry: ModelRegistry;

    beforeAll(async () => {
        loopback = await startLoopbackLLMProvider(() => ({ text: 'ok' }));
    });

    afterAll(async () => {
        await loopback.close();
    });

    beforeEach(() => {
        vi.clearAllMocks();
        mockMessages.length = 0;
        loopback.requests.length = 0;
        loopback.setHandler(() => ({ text: 'ok' }));

        // Mock DB calls
        vi.spyOn(messageDb, 'createMessage').mockImplementation((db, topicId, message) => {
            mockMessages.push({ ...message, topic_id: topicId });
        });

        vi.spyOn(messageDb, 'getMessages').mockImplementation((db, topicId) => {
            return mockMessages
                .filter(m => m.topic_id === topicId)
                .sort((a, b) => a.timestamp - b.timestamp);
        });

        // Create services
        messageService = new MessageService();
        mockModelRegistry = createMockModelRegistry();
        llmConfigService = new LLMConfigService(mockModelRegistry);
        
        // ✅ Mock resolveLLMConfig to return a valid loopback config
        vi.spyOn(llmConfigService, 'resolveLLMConfig').mockResolvedValue({
            model: 'gpt-4',
            provider: { id: 'openai', baseURL: loopback.url },
            apiKey: 'test-key',
            inputBudget: () => ({ contextWindow: 32_000, maxOutputTokens: 1_000 }),
        });

        mockKernel = createMockKernel();

        // Create SessionManager
        const desktopManager = { createDesktop: vi.fn(async (id: string) => {
            const key = (await mockKernel.createDesktop({ id: createDesktopId(id) })).id;
            return mockKernel.getDesktop(key);
        }) };
        sessionManager = new SessionManagerV3(
            desktopManager as unknown as DesktopManager,
            llmConfigService,
            messageService
        );
    });

    afterEach(async () => {
        // Clean up
        if (sessionManager) {
            await sessionManager.cleanup();
            await mockKernel.beginClose().completion;
        }
    });

    describe('Session Lifecycle', () => {
        it('should create a new session for a topic', async () => {
            const topicId = 'topic_test_1';

            // Act
            const session = await sessionManager.ensureSession(topicId);

            // Assert
            expect(session).toBeDefined();
            expect(session.topicId).toBe(topicId);
            expect(session.desktop).toBeDefined();
            expect(session.agentDriver).toBeDefined();
            expect(session.state).toBe('active');
            expect(mockKernel.createDesktop).toHaveBeenCalledWith({ id: topicId });
        });

        it.each(['agent_state', 'snapshot'] as const)('releases a Topic owner after its %s notification fails', async fault => {
            const topicId = 'topic_startup_failure';
            const startupError = new Error('startup observer failed');
            const cleanupError = new Error('source cleanup failed');
            const desktopId = createDesktopId(topicId);
            let releases = 0;
            const fail = (event: { topicId: string; type: string }) => {
                if (event.topicId !== topicId || event.type !== fault) return;
                const session = sessionManager.getSession(topicId);
                if (!session) throw new Error('The Topic owner must be visible during startup notification.');
                expect(session.desktop).toBe(mockKernel.getDesktop(desktopId));
                vi.spyOn(session.sources.aotui, 'dispose').mockImplementation(async () => {
                    releases++;
                    if (fault === 'snapshot') throw cleanupError;
                });
                throw startupError;
            };
            sessionManager.on('message', fail);
            try {
                const opening = sessionManager.ensureSession(topicId);
                if (fault === 'snapshot') {
                    await expect(opening).rejects.toMatchObject({ cause: startupError, errors: [startupError, cleanupError] });
                } else {
                    await expect(opening).rejects.toBe(startupError);
                }
            } finally {
                sessionManager.off('message', fail);
            }

            expect(releases).toBe(1);
            expect(sessionManager.getSession(topicId)).toBeUndefined();
            expect(() => mockKernel.getDesktop(desktopId)).toThrow(expect.objectContaining({ code: 'DESKTOP_NOT_FOUND' }));
            const reopened = await sessionManager.ensureSession(topicId);
            expect(reopened.desktop).toBe(mockKernel.getDesktop(desktopId));
            expect(reopened.state).toBe('active');
        });

        it('configures the request budget for the effective Topic model override', async () => {
            vi.mocked(getTopic).mockReturnValueOnce({ modelOverride: 'openai:topic-model' } as ReturnType<typeof getTopic>);
            vi.mocked(mockModelRegistry.getModels).mockResolvedValueOnce([{
                id: 'topic-model', limit: { context: 12_000, input: 9_000, output: 2_000 }, tool_call: true,
            }] as Awaited<ReturnType<ModelRegistry['getModels']>>);
            vi.mocked(llmConfigService.resolveLLMConfig).mockResolvedValueOnce({ model: 'topic-model', provider: { id: 'openai' } });
            const budget = vi.spyOn(llmConfigService, 'withModelInputBudget');
            await sessionManager.ensureSession('topic-budget');
            expect(llmConfigService.resolveLLMConfig).toHaveBeenCalledWith('openai:topic-model');
            expect(budget).toHaveBeenCalledWith(expect.objectContaining({ model: 'topic-model' }));
            expect(await budget.mock.results[0]!.value.inputBudget({ providerId: 'openai', modelId: 'topic-model' }))
                .toMatchObject({ contextWindow: 12_000, maxInputTokens: 9_000, maxOutputTokens: 2_000 });
        });

        it('should reuse existing session for the same topic', async () => {
            const topicId = 'topic_test_2';

            // Act
            const session1 = await sessionManager.ensureSession(topicId);
            const session2 = await sessionManager.ensureSession(topicId);

            // Assert
            expect(session1).toBe(session2);
            expect(mockKernel.createDesktop).toHaveBeenCalledTimes(1);
        });

        it('should create separate sessions for different topics', async () => {
            const topic1 = 'topic_test_3a';
            const topic2 = 'topic_test_3b';

            // Act
            const session1 = await sessionManager.ensureSession(topic1);
            const session2 = await sessionManager.ensureSession(topic2);

            // Assert
            expect(session1).not.toBe(session2);
            expect(session1.topicId).toBe(topic1);
            expect(session2.topicId).toBe(topic2);
            expect(mockKernel.createDesktop).toHaveBeenCalledTimes(2);
        });

        it('should enforce max concurrent sessions limit', async () => {
            // Create sessions up to the limit (10)
            const sessions: any[] = [];
            for (let i = 0; i < 11; i++) {
                const topicId = `topic_test_limit_${i}`;
                const session = await sessionManager.ensureSession(topicId);
                sessions.push(session);
            }

            // Assert: Should have evicted the oldest session
            // The first session should no longer exist
            expect(sessions[0].state).toBe('destroyed');
        });
    });

    describe('Message Flow', () => {
        it('should include system prompt in message flow', async () => {
            const topicId = 'topic_test_message_1';

            // Act
            await sessionManager.ensureSession(topicId);
            
            // Get messages through DrivenSources
            const session = (sessionManager as any).sessions.get(topicId);
            const allMessages: ModelMessage[] = [];
            
            // Iterate over sources object properties
            const sources = [session.sources.systemPrompt, session.sources.aotui, session.sources.host];
            for (const source of sources) {
                const messages = (await source.getContext()).messages;
                allMessages.push(...messages as ModelMessage[]);
            }

            // Assert: Should have SystemPrompt, AOTUI Instruction, and Desktop State
            expect(allMessages.length).toBeGreaterThanOrEqual(2);
            
            // Find SystemPrompt (timestamp=0)
            const systemPromptMsg = allMessages.find(m => 
                (m as any).timestamp === 0 && m.role === 'system'
            );
            expect(systemPromptMsg).toBeDefined();
            expect(systemPromptMsg?.content).toContain('AI assistant');

            // Find AOTUI Instruction (timestamp=1)
            const aotuiMsg = allMessages.find(m => 
                (m as any).timestamp === 1 && m.role === 'system'
            );
            expect(aotuiMsg).toBeDefined();
        });

        it('saves the user message and forwards the completed request usage', async () => {
            const topicId = 'topic_test_message_2';
            const content = 'Hello, AI!';
            const listener = vi.fn();
            sessionManager.on('model-usage', listener);
            loopback.replyNext({
                text: 'Hello back!',
                usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
            });

            // Act
            await sessionManager.ensureSession(topicId);
            await sessionManager.sendMessage(topicId, content);

            // Assert
            expect(messageDb.createMessage).toHaveBeenCalledWith(
                expect.anything(),
                topicId,
                expect.objectContaining({
                    role: 'user',
                    content,
                })
            );
            await vi.waitFor(() => expect(listener).toHaveBeenCalledExactlyOnceWith({
                kind: 'topic',
                sessionId: topicId,
                providerId: 'openai',
                modelId: 'gpt-4',
                usage: expect.objectContaining({
                    inputTokens: 11,
                    outputTokens: 7,
                    totalTokens: 18,
                    inputTokenDetails: expect.objectContaining({ noCacheTokens: 11 }),
                    outputTokenDetails: expect.objectContaining({ textTokens: 7 }),
                }),
            }));
        });

        it('delivers a structured budget diagnostic without writing it to Topic history', async () => {
            const topicId = 'topic_budget_error', content = 'This input still needs a response';
            const listener = vi.fn();
            sessionManager.on('message', listener);
            vi.mocked(llmConfigService.resolveLLMConfig).mockResolvedValueOnce({
                model: 'gpt-4',
                provider: { id: 'openai', baseURL: loopback.url },
                apiKey: 'test-key',
                inputBudget: () => ({ contextWindow: 120, maxOutputTokens: 100 }),
            });
            const session = await sessionManager.ensureSession(topicId);
            await sessionManager.sendMessage(topicId, content);
            await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(expect.objectContaining({
                topicId, type: 'assistant', message: expect.objectContaining({
                    content: expect.stringContaining('20'),
                    metadata: expect.objectContaining({
                        errorCode: 'MODEL_INPUT_BUDGET_EXCEEDED',
                        errorDetails: expect.objectContaining({ inputLimit: 20, outputReserved: 100 }),
                    }),
                }),
            })));
            expect(loopback.requests).toHaveLength(0);
            expect(messageService.getMessages(topicId)).toMatchObject([{ role: 'user', content }]);
            expect((await session.sources.host.getContext()).messages).toMatchObject([{ role: 'user', content }]);
        });

        it('shows an upstream OpenRouter shared limit as a rate limit to the Topic', async () => {
            const topicId = 'topic_openrouter_rate_limit';
            const listener = vi.fn();
            sessionManager.on('message', listener);
            vi.mocked(llmConfigService.resolveLLMConfig).mockResolvedValue({
                model: 'google/gemma-4-31b-it:free',
                provider: { id: 'openrouter' },
                apiKey: 'test-key',
                inputBudget: () => ({ contextWindow: 262_144, maxOutputTokens: 4_096 }),
            });
            const transport = vi.fn(async () => Response.json({
                error: {
                    code: 429, message: 'Provider returned error',
                    metadata: { limit_source: 'upstream_provider_shared_pool', provider_name: 'Google AI Studio' },
                },
            }, { status: 429 }));
            vi.stubGlobal('fetch', transport);
            try {
                await sessionManager.ensureSession(topicId);
                await sessionManager.sendMessage(topicId, 'Reply with a confirmation.');
                await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(expect.objectContaining({
                    topicId,
                    type: 'assistant',
                    message: expect.objectContaining({
                        content: expect.stringContaining('Google AI Studio'),
                        metadata: expect.objectContaining({ isAgentError: true, errorCategory: 'rate_limit' }),
                    }),
                })));
                expect(transport).toHaveBeenCalledOnce();
            } finally {
                vi.unstubAllGlobals();
            }
        });

        it('should emit GUI update event on message send', async () => {
            const topicId = 'topic_test_message_3';
            const content = 'Test message';
            
            // Promise to wait for event
            const eventPromise = new Promise<any>((resolve) => {
                sessionManager.on('message', (event) => {
                    if (event.type === 'user') resolve(event);
                });
            });

            // Act
            await sessionManager.ensureSession(topicId);
            await sessionManager.sendMessage(topicId, content);

            // Wait for event with timeout
            const event = await Promise.race([
                eventPromise,
                new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), 1000))
            ]);

            // Assert
            expect(event).toBeDefined();
            expect(event.topicId).toBe(topicId);
            expect(event.type).toBe('user');
            expect(event.message.content).toBe(content);
        });
    });

    describe('Session Cleanup', () => {
        it('should destroy session and clean up resources', async () => {
            const topicId = 'topic_test_cleanup_1';

            // Act
            const session = await sessionManager.ensureSession(topicId);
            await sessionManager.destroySession(topicId);

            // Assert
            expect(session.state).toBe('destroyed');
            expect(() => mockKernel.getDesktop(createDesktopId(topicId))).toThrow(expect.objectContaining({ code: 'DESKTOP_NOT_FOUND' }));
            
            // Verify session is removed from map
            expect((sessionManager as any).sessions.has(topicId)).toBe(false);
        });

        it('should handle destroy of non-existent session', async () => {
            // Act & Assert - should not throw
            await expect(
                sessionManager.destroySession('non_existent_topic')
            ).resolves.not.toThrow();
        });
    });

    describe('Independent Session Shutdown & Reopen', () => {
        it('shuts down one session cleanly without affecting another, preserves history on reopen, and blocks closed previews', async () => {
            const topic1 = 'topic_shutdown_1';
            const topic2 = 'topic_shutdown_2';

            const first = await sessionManager.ensureSession(topic1);
            const second = await sessionManager.ensureSession(topic2);
            expect(mockKernel.createDesktop).toHaveBeenCalledTimes(2);
            expect(first.desktop.id).toBe(topic1);
            expect(second.desktop.id).toBe(topic2);

            messageService.addMessage(topic1, { role: 'user', content: 'Persisted before shutdown' });
            await sessionManager.shutdownSession(topic1);

            // 1 & 2: topic1 is truly released while topic2 stays active and independent
            expect(first.state).toBe('destroyed');
            expect(sessionManager.getSession(topic1)).toBeUndefined();
            expect(() => mockKernel.getDesktop(createDesktopId(topic1))).toThrow(expect.objectContaining({ code: 'DESKTOP_NOT_FOUND' }));
            expect(sessionManager.getSession(topic2)).toBe(second);
            expect(second.state).toBe('active');
            expect(mockKernel.getDesktop(createDesktopId(topic2))).toBe(second.desktop);

            // 3: persisted history survives shutdown and is available after reopening topic1
            const reopened = await sessionManager.ensureSession(topic1);
            expect(reopened).not.toBe(first);
            expect(reopened.state).toBe('active');
            expect(messageService.getMessages(topic1)).toEqual(
                expect.arrayContaining([expect.objectContaining({ role: 'user', content: 'Persisted before shutdown' })])
            );
        });

        it('emits sleeping agent_state through session.events on idle reap and refreshes capabilities without recreating the session', async () => {
            const topicId = 'topic_idle_reap_caps';
            const createDesktop = vi.fn(async (id: string) => {
                const key = (await mockKernel.createDesktop({ id: createDesktopId(id) })).id;
                return mockKernel.getDesktop(key);
            });
            const localManager = new SessionManagerV3(
                { createDesktop } as unknown as DesktopManager,
                llmConfigService,
                messageService,
                { idleTimeoutMs: 40, cleanupIntervalMs: 15 },
            );
            vi.mocked(llmConfigService.resolveLLMConfig).mockImplementation(async (selection?: string) => {
                if (selection === 'openai:vision-pdf') {
                    return {
                        model: 'vision-pdf',
                        provider: { id: 'openai', baseURL: loopback.url },
                        apiKey: 'test-key',
                        inputBudget: () => ({
                            contextWindow: 32_000,
                            maxOutputTokens: 1_000,
                            capabilities: { input: { image: true, pdf: true } },
                        }),
                    };
                }
                return {
                    model: 'text-only',
                    provider: { id: 'openai', baseURL: loopback.url },
                    apiKey: 'test-key',
                    inputBudget: () => ({
                        contextWindow: 32_000,
                        maxOutputTokens: 1_000,
                        capabilities: { input: { image: false, pdf: false } },
                    }),
                };
            });

            const caller = appRouter.createCaller({
                llmConfigService,
                hostManager: {
                    getSessionManager: () => localManager,
                    onGuiUpdate: (listener: (event: any) => void) => {
                        localManager.on('message', listener);
                        return () => localManager.off('message', listener);
                    },
                } as any,
                modelRegistry: mockModelRegistry,
                messageService,
            });

            const streamedStates: string[] = [];
            let off: { unsubscribe(): void } | undefined;
            try {
                await localManager.ensureSession(topicId);
                expect(createDesktop).toHaveBeenCalledTimes(1);

                off = (await caller.session.events({ id: topicId })).subscribe({
                    next: (event: any) => {
                        if (event.type === 'agent_state' && event.state) streamedStates.push(event.state);
                    },
                });

                // While the text-only Session is alive, querying with a newly saved multimodal model stays bound to the running Driver
                // and must NOT extend idle lifetime (getSessionLLMConfig is read-only).
                expect(await caller.llmConfig.getInputCapabilities({ topicId, model: 'openai:vision-pdf' }))
                    .toEqual({ image: false, pdf: false });

                // Wait for the real idle cleanup task to reap the Session and emit sleeping over session.events.
                await vi.waitFor(() => {
                    expect(streamedStates).toContain('sleeping');
                    expect(localManager.getSession(topicId)).toBeUndefined();
                }, { timeout: 2_000 });

                // After idle reap, querying capabilities uses the newly selected model and does NOT recreate the Session.
                expect(await caller.llmConfig.getInputCapabilities({ topicId, model: 'openai:vision-pdf' }))
                    .toEqual({ image: true, pdf: true });
                expect(localManager.getSession(topicId)).toBeUndefined();
                expect(createDesktop).toHaveBeenCalledTimes(1);
            } finally {
                off?.unsubscribe();
                await localManager.cleanup();
            }
        });
    });

    describe('Concurrent Sessions', () => {
        it('should handle multiple concurrent sessions', async () => {
            const topicIds = ['topic_concurrent_1', 'topic_concurrent_2', 'topic_concurrent_3'];

            // Act - Create sessions concurrently
            await Promise.all(
                topicIds.map(id => sessionManager.ensureSession(id))
            );

            // Assert
            for (const topicId of topicIds) {
                const session = (sessionManager as any).sessions.get(topicId);
                expect(session).toBeDefined();
                expect(session.state).toBe('active');
            }
        });

        it('should isolate messages between different sessions', async () => {
            const topic1 = 'topic_isolate_1';
            const topic2 = 'topic_isolate_2';
            const message1 = 'Message for topic 1';
            const message2 = 'Message for topic 2';

            // Act
            await sessionManager.ensureSession(topic1);
            await sessionManager.ensureSession(topic2);
            await sessionManager.sendMessage(topic1, message1);
            await sessionManager.sendMessage(topic2, message2);

            // Assert
            const topic1Messages = messageService.getMessages(topic1);
            const topic2Messages = messageService.getMessages(topic2);

            expect(topic1Messages.find(m => m.content === message1)).toBeDefined();
            expect(topic1Messages.find(m => m.content === message2)).toBeUndefined();
            
            expect(topic2Messages.find(m => m.content === message2)).toBeDefined();
            expect(topic2Messages.find(m => m.content === message1)).toBeUndefined();
        });
    });
});
