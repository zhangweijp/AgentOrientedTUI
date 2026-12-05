
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HostManagerV2 } from '../src/core/host-manager-v2';
import type { ModelMessage } from 'ai';
import type { ModelRegistry } from '../src/services/model-registry.js';

// Mock MessageService
const mockAddMessage = vi.fn();
const mockGetMessages = vi.fn();

vi.mock('../src/core/message-service', () => ({
    MessageService: vi.fn(function () {
        return {
            addMessage: mockAddMessage,
            getMessages: mockGetMessages
        };
    })
}));

let sessionManagerMock: {
    on: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
    ensureSession: ReturnType<typeof vi.fn>;
    cleanup: ReturnType<typeof vi.fn>;
    emitMessage: (event: any) => void;
};

let imSessionManagerMock: {
    ensureSession: ReturnType<typeof vi.fn>;
    dispatch: ReturnType<typeof vi.fn>;
    destroyAllSessions: ReturnType<typeof vi.fn>;
};

const createSessionManagerMock = () => {
    let messageHandler: ((event: any) => void) | null = null;
    return {
        on: vi.fn((event: string, handler: (event: any) => void) => {
            if (event === 'message') {
                messageHandler = handler;
            }
        }),
        sendMessage: vi.fn().mockResolvedValue(undefined),
        ensureSession: vi.fn().mockResolvedValue(undefined),
        cleanup: vi.fn().mockResolvedValue(undefined),
        emitMessage: (event: any) => {
            if (messageHandler) {
                messageHandler(event);
            }
        }
    };
};

vi.mock('../src/core/session-manager-v3.js', () => ({
    SessionManagerV3: vi.fn(function () { return sessionManagerMock; })
}));

vi.mock('../src/im/im-session-manager.js', () => ({
    IMSessionManager: vi.fn(function () { return imSessionManagerMock; }),
}));

const configGetMock = vi.fn();
vi.mock('../src/config/config.js', () => ({
    Config: {
        get: (...args: unknown[]) => configGetMock(...args),
    },
}));

// Mock ModelRegistry
const createMockModelRegistry = (): ModelRegistry => ({
    getProviders: vi.fn().mockResolvedValue([]),
    getProviderConfig: vi.fn().mockResolvedValue({}),
    getModels: vi.fn().mockResolvedValue([]),
} as any);

describe('HostManagerV2 Integration', () => {
    let hostManager: HostManagerV2;
    let mockModelRegistry: ModelRegistry;
    const testTopicId = 'test-topic';

    beforeEach(() => {
        vi.clearAllMocks();
        sessionManagerMock = createSessionManagerMock();
        imSessionManagerMock = {
            ensureSession: vi.fn().mockResolvedValue({
                source: {
                    maybeCompactByThreshold: vi.fn().mockResolvedValue({
                        compacted: false,
                        syntheticMessages: [],
                        summary: '',
                        compactedMessageCount: 0,
                        cleanedToolResultCount: 0,
                        currentTokens: 0,
                        thresholdTokens: 4500,
                    }),
                },
            }),
            dispatch: vi.fn().mockResolvedValue(undefined),
            destroyAllSessions: vi.fn().mockResolvedValue(undefined),
        };
        configGetMock.mockResolvedValue({
            experimental: {
                contextCompaction: {
                    enabled: true,
                    minMessages: 14,
                    keepRecentMessages: 8,
                    hardFallbackThresholdTokens: 4500,
                },
            },
            agents: {
                list: [],
            },
        });
        mockModelRegistry = createMockModelRegistry();
        hostManager = new HostManagerV2(mockModelRegistry);
    });

    it('should initialize SessionManager and register message handler', async () => {
        const mockKernel = {} as any;
        const mockDesktopManager = {} as any;

        await hostManager.initAgentDriver(mockDesktopManager);

        expect(sessionManagerMock.on).toHaveBeenCalledWith('message', expect.any(Function));
    });

    it('should delegate sendUserMessage to SessionManager', async () => {
        const mockKernel = {} as any;
        const mockDesktopManager = {} as any;

        await hostManager.initAgentDriver(mockDesktopManager);

        await hostManager.sendUserMessage('Hello World', testTopicId);

        expect(sessionManagerMock.sendMessage).toHaveBeenCalledWith(testTopicId, 'Hello World', undefined, undefined);
    });

    it('should emit GUI update when session message is received', async () => {
        const mockKernel = {} as any;
        const mockDesktopManager = {} as any;

        await hostManager.initAgentDriver(mockDesktopManager);

        const assistantMessage: ModelMessage = {
            role: 'assistant',
            content: 'Hello World'
        };

        const onGuiUpdateSpy = vi.fn();
        hostManager.onGuiUpdate(onGuiUpdateSpy);

        sessionManagerMock.emitMessage({
            type: 'assistant',
            message: assistantMessage,
            topicId: testTopicId
        });

        expect(onGuiUpdateSpy).toHaveBeenCalledWith(expect.objectContaining({
            type: 'assistant',
            message: assistantMessage,
            topicId: testTopicId
        }));
    });

    it('should apply IM compaction policy before dispatching inbound IM message', async () => {
        const mockKernel = {} as any;
        const mockDesktopManager = {} as any;

        const maybeCompactByThreshold = vi.fn().mockResolvedValue({
            compacted: true,
            syntheticMessages: [
                { role: 'assistant', content: [], timestamp: 1_000 },
                { role: 'tool', content: [], timestamp: 1_001 },
            ],
            summary: 'compacted',
            compactedMessageCount: 5,
            cleanedToolResultCount: 2,
            currentTokens: 5_200,
            thresholdTokens: 3_200,
        });
        imSessionManagerMock.ensureSession.mockResolvedValue({
            source: {
                maybeCompactByThreshold,
            },
        });
        configGetMock.mockResolvedValue({
            experimental: {
                contextCompaction: {
                    enabled: true,
                    minMessages: 20,
                    keepRecentMessages: 6,
                    hardFallbackThresholdTokens: 3_200,
                },
            },
            agents: {
                list: [
                    { id: 'agent-main', modelId: 'openai:gpt-4o' },
                ],
            },
        });

        await hostManager.initAgentDriver(mockDesktopManager);

        const onGuiUpdateSpy = vi.fn();
        hostManager.onGuiUpdate(onGuiUpdateSpy);

        await hostManager.sendIMMessage({
            sessionKey: 'agent:agent-main:feishu:direct:ou_1',
            agentId: 'agent-main',
            channel: 'feishu',
            chatType: 'direct',
            peerId: 'ou_1',
            body: 'hello from feishu',
            messageId: 'om_1',
            senderId: 'ou_1',
            chatId: 'oc_1',
            timestamp: 1_234,
        });

        expect(imSessionManagerMock.ensureSession).toHaveBeenCalledWith('agent:agent-main:feishu:direct:ou_1', 'agent-main');
        expect(maybeCompactByThreshold).toHaveBeenCalledWith({
            enabled: true,
            maxContextTokens: 3_200,
            minMessages: 20,
            keepRecentMessages: 6,
            modelHint: 'openai:gpt-4o',
        });
        expect(imSessionManagerMock.dispatch).toHaveBeenCalledWith(expect.objectContaining({
            sessionKey: 'agent:agent-main:feishu:direct:ou_1',
            body: 'hello from feishu',
        }));
        expect(onGuiUpdateSpy.mock.calls.map((call) => call[0].type)).toEqual(['assistant', 'tool', 'user']);
    });

    it('resets IM AOTUI static presentation on fallback compaction via imAotuiSources and cleans up on disposeSources', async () => {
        const mockDesktopManager = {
            createDesktop: vi.fn(),
            getDesktop: vi.fn(),
            getAppsConfig: vi.fn().mockResolvedValue({}),
        } as any;
        const imSource = {
            name: 'im-source',
            maybeCompactByThreshold: vi.fn().mockResolvedValue({
                compacted: true,
                thresholdTokens: 3_200,
                currentTokens: 4_000,
                compactedMessageCount: 2,
                cleanedToolResultCount: 1,
                syntheticMessages: [{ role: 'assistant', content: 'Compacted summary' }],
            }),
            addMessage: vi.fn(),
            notifyUpdate: vi.fn(),
            getContext: vi.fn(),
            onUpdate: vi.fn(() => () => {}),
        };
        imSessionManagerMock.ensureSession.mockResolvedValue({ source: imSource });
        configGetMock.mockResolvedValue({
            experimental: {
                contextCompaction: {
                    enabled: true,
                    minMessages: 20,
                    keepRecentMessages: 6,
                    hardFallbackThresholdTokens: 3_200,
                },
            },
            agents: {
                list: [{ id: 'agent-main', modelId: 'openai:gpt-4o', prompt: 'IM test', enabledApps: [], enabledMCPs: [], enabledSkills: [] }],
            },
        });

        await hostManager.initAgentDriver(mockDesktopManager);
        vi.spyOn(hostManager.getLLMConfigService(), 'resolveLLMConfig').mockResolvedValue({
            model: 'gpt-4o', provider: { id: 'openai' }, apiKey: 'test',
        } as any);
        vi.spyOn(hostManager.getLLMConfigService(), 'withModelInputBudget').mockImplementation(cfg => cfg);

        const fakeDesktop = {
            id: 'im-desk',
            listApps: () => [],
            output: { subscribe: vi.fn(), unsubscribe: vi.fn() },
        } as any;
        const created = await (hostManager as any).createIMAgentDriver({
            sessionKey: 'agent:agent-main:feishu:direct:ou_compact',
            agentId: 'agent-main',
            desktop: fakeDesktop,
            source: imSource,
        });
        const boundAotui = (hostManager as any).imAotuiSources.get(imSource);
        expect(boundAotui).toBeDefined();
        const resetSpy = vi.spyOn(boundAotui, 'resetStaticPresentation');

        await hostManager.sendIMMessage({
            sessionKey: 'agent:agent-main:feishu:direct:ou_compact',
            agentId: 'agent-main',
            channel: 'feishu',
            chatType: 'direct',
            peerId: 'ou_compact',
            body: 'trigger fallback compaction',
            messageId: 'om_compact_1',
            senderId: 'ou_compact',
            chatId: 'oc_compact',
            timestamp: 2_000,
        });
        expect(resetSpy).toHaveBeenCalledTimes(1);

        await created.disposeSources();
        expect((hostManager as any).imAotuiSources.has(imSource)).toBe(false);
    });
});
