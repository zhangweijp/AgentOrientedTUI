import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

const mockRef = vi.hoisted(() => ({
    bridge: null as any,
}));

function createMockBridge() {
    const state = {
        activeTopicId: null as string | null,
        topics: new Map<string, any>([
            ['topic_legacy', {
                id: 'topic_legacy',
                title: 'Legacy Topic',
                createdAt: Date.now(),
                updatedAt: Date.now(),
                projectId: 'p1',
            }],
        ]),
    };

    const trpc = {
        prompts: { getTemplates: { query: vi.fn().mockResolvedValue([]) } },
        modelRegistry: { getModels: { query: vi.fn().mockResolvedValue([]) } },
        llmConfig: {
            getInputCapabilities: {
                query: vi.fn().mockResolvedValue({ image: true, pdf: true }),
            },
        },
        sourceControl: {
            getDraft: {
                query: vi.fn().mockResolvedValue({
                    apps: { enabled: true, items: [] },
                    mcp: { enabled: true, groups: [] },
                    skill: { enabled: true, items: [] },
                }),
            },
            getTopic: {
                query: vi.fn().mockResolvedValue({
                    apps: { enabled: true, items: [] },
                    mcp: { enabled: true, groups: [] },
                    skill: { enabled: true, items: [] },
                }),
            },
            setSourceEnabled: { mutate: vi.fn().mockResolvedValue(undefined) },
            setItemEnabled: { mutate: vi.fn().mockResolvedValue(undefined) },
        },
        db: {
            updateTopicConfig: { mutate: vi.fn().mockResolvedValue(undefined) },
        },
    };

    return {
        connect: vi.fn().mockResolvedValue(undefined),
        subscribe: vi.fn().mockImplementation(() => () => { }),
        getTrpcClient: vi.fn().mockReturnValue(trpc),
        getAllLLMConfigs: vi.fn().mockResolvedValue([
            { id: 'cfg1', providerId: 'openai', model: 'gpt-4.1' },
        ]),
        getActiveLLMConfig: vi.fn().mockResolvedValue({ id: 'cfg1', providerId: 'openai', model: 'gpt-4.1' }),
        listCustomProviders: vi.fn().mockResolvedValue([]),
        getProjects: vi.fn().mockReturnValue([
            { id: 'p1', path: '/tmp/p1', name: 'P1', createdAt: Date.now() },
        ]),
        getTopics: vi.fn().mockImplementation(() => Array.from(state.topics.values())),
        getActiveTopicId: vi.fn().mockImplementation(() => state.activeTopicId),
        getTopic: vi.fn().mockImplementation((id: string) => state.topics.get(id)),
        setActiveTopic: vi.fn().mockImplementation((id: string) => {
            state.activeTopicId = id;
            return Promise.resolve();
        }),
        clearActiveTopic: vi.fn().mockImplementation(() => {
            state.activeTopicId = null;
        }),
        getMessages: vi.fn().mockReturnValue([]),
        getDesktopPreview: vi.fn().mockReturnValue(undefined),
        getAgentThinking: vi.fn().mockReturnValue(''),
        getAgentReasoning: vi.fn().mockReturnValue(''),
        getDisplayAgentState: vi.fn().mockReturnValue('sleeping'),
        requestDesktopPreview: vi.fn().mockResolvedValue(undefined),
        pauseAgent: vi.fn(),
        resumeAgent: vi.fn(),
        deleteTopic: vi.fn(async (topicId: string) => {
            state.topics.delete(topicId);
            if (state.activeTopicId === topicId) state.activeTopicId = null;
        }),
        renameTopic: vi.fn().mockResolvedValue(undefined),
        getAgents: vi.fn().mockResolvedValue({
            list: [
                {
                    id: 'agent_1',
                    name: 'Agent One',
                    prompt: '',
                    modelId: 'openai:gpt-4.1',
                    enabledApps: [],
                    enabledSkills: {},
                    enabledMCPs: [],
                    disabledMcpTools: [],
                },
                {
                    id: 'agent_2',
                    name: 'Agent Two',
                    prompt: '',
                    modelId: 'openai:gpt-4.1-mini',
                    enabledApps: [],
                    enabledSkills: {},
                    enabledMCPs: [],
                    disabledMcpTools: [],
                },
            ],
            activeAgentId: 'agent_1',
        }),
        createTopic: vi.fn().mockImplementation((title: string, projectId?: string, options?: any) => {
            const topic = {
                id: 'topic_new',
                title,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                projectId,
                agentId: options?.agentId,
            };
            state.topics.set(topic.id, topic);
            state.activeTopicId = topic.id;
            return Promise.resolve(topic);
        }),
        sendMessage: vi.fn().mockResolvedValue(undefined),
    };
}

vi.mock('../../src/gui/ChatBridge.js', () => ({
    useChatBridge: () => mockRef.bridge,
}));

vi.mock('../../src/gui/components/ProjectSelector.js', () => ({
    ProjectSelector: ({ onSelectProject, theme, toggleTheme }: any) => (
        <>
            <button data-testid="select-project" onClick={() => onSelectProject('p1')}>Select Project</button>
            <button onClick={toggleTheme}>Current theme: {theme}</button>
        </>
    ),
}));

vi.mock('../../src/gui/components/Sidebar.js', () => ({
    Sidebar: ({ onNewChat, onSelectTopic }: any) => (
        <div>
            <button data-testid="open-legacy-topic" onClick={() => onSelectTopic('topic_legacy')}>Open Legacy</button>
            <button data-testid="new-session" onClick={onNewChat}>New Session</button>
        </div>
    ),
}));

vi.mock('../../src/gui/components/ChatArea.js', () => ({
    ChatArea: ({
        agents = [],
        selectedAgentId = null,
        selectedModel = null,
        selectedModelSupportsImage = true,
        selectedModelSupportsPdf = true,
        onSelectModel,
        onSelectAgent,
        onSendMessage,
        topicCapabilities,
    }: any) => {
        const currentName = agents.find((a: any) => a.id === selectedAgentId)?.name || 'No Agent';
        return (
            <div>
                <div data-testid="agent-pill">{currentName}</div>
                <div data-testid="selected-model">{selectedModel ?? ''}</div>
                <div data-testid="model-caps">{JSON.stringify({ image: selectedModelSupportsImage, pdf: selectedModelSupportsPdf })}</div>
                <div data-testid="app-capabilities">{JSON.stringify(topicCapabilities?.apps)}</div>
                <button data-testid="select-agent-2" onClick={() => onSelectAgent?.('agent_2')}>Select Agent Two</button>
                <button data-testid="select-model-text" onClick={() => onSelectModel?.('openai:text-only')}>Select Text Model</button>
                <button data-testid="select-model-vision" onClick={() => onSelectModel?.('openai:vision-only')}>Select Vision Model</button>
                <button data-testid="select-model-unknown" onClick={() => onSelectModel?.('custom:local-proxy:my-model')}>Select Custom Model</button>
                <button data-testid="send-message" onClick={() => onSendMessage?.('hello')}>Send</button>
            </div>
        );
    },
}));

vi.mock('../../src/gui/components/WorkspaceHeader.js', () => ({
    WorkspaceHeader: ({ activeTopic, onDeleteActiveTopic }: any) => (
        <button disabled={!activeTopic} onClick={onDeleteActiveTopic}>Delete Topic</button>
    ),
}));
vi.mock('../../src/gui/components/ConnectionScreen.js', () => ({ ConnectionScreen: () => <div data-testid="connection-screen" /> }));
vi.mock('../../src/gui/components/TuiDesktopViewer.js', () => ({ TuiDesktopViewer: () => <div data-testid="tui-viewer" /> }));
vi.mock('../../src/gui/components/DeleteConfirmModal.js', () => ({
    DeleteConfirmModal: ({ isOpen, onConfirm }: any) => isOpen
        ? <button onClick={onConfirm}>Confirm deletion</button>
        : null,
}));
vi.mock('../../src/gui/components/settings/SettingsPanel.js', () => ({ SettingsPanel: () => null }));

import { App } from '../../src/gui/App.js';

describe('App agent flow around New Session', () => {
    beforeEach(() => {
        mockRef.bridge = createMockBridge();
    });

    it('persists a changed theme through the App and reads it after a remount', async () => {
        const key = 'aotui-theme', previous = localStorage.getItem(key);
        try {
            localStorage.setItem(key, 'dark');
            const original = render(<App />);
            fireEvent.click(await screen.findByRole('button', { name: 'Current theme: dark' }));
            expect(localStorage.getItem(key)).toBe('light');
            original.unmount();
            render(<App />);
            expect(await screen.findByRole('button', { name: 'Current theme: light' })).toBeInTheDocument();
        } finally {
            if (previous === null) localStorage.removeItem(key);
            else localStorage.setItem(key, previous);
        }
    });

    it('creates a Topic from registered App keys and preserves the Agent’s MCP server selection', async () => {
        const registry = Object.fromEntries(['system_ide', 'terminal', 'planning_app'].map(name => [name, { source: name, enabled: true }]));
        const stored = await mockRef.bridge.getAgents();
        stored.list[0].enabledApps = ['system_ide', 'planning_app'];
        stored.list[0].enabledMCPs = ['west'];
        mockRef.bridge.getAgents.mockResolvedValue(stored);
        mockRef.bridge.getTrpcClient().sourceControl.getDraft.query.mockResolvedValue({
            apps: { enabled: true, items: Object.keys(registry).map(name => ({ name, enabled: true })) },
            mcp: { enabled: true, groups: ['west', 'archive'].map(serverName => ({
                key: 'server:' + serverName, serverName, enabled: true, connected: true, items: [],
            })) }, skill: { enabled: true, items: [] },
        });
        render(<App />);
        await waitFor(() => expect(screen.getByTestId('select-project')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('select-project'));
        await waitFor(() => expect(screen.getByTestId('agent-pill')).toHaveTextContent('Agent One'));
        await waitFor(() => expect(JSON.parse(screen.getByTestId('app-capabilities').textContent!).items).toEqual([
            { name: 'system_ide', enabled: true }, { name: 'terminal', enabled: false }, { name: 'planning_app', enabled: true },
        ]));
        fireEvent.click(screen.getByTestId('send-message'));
        await waitFor(() => expect(mockRef.bridge.createTopic).toHaveBeenCalled());
        const controls = mockRef.bridge.createTopic.mock.calls.at(-1)[2].sourceControls;
        expect(controls.apps).toEqual({ enabled: true, disabledItems: ['terminal'] });
        expect(controls.mcp).toMatchObject({ enabled: true, allowedServers: ['west'] });
    });

    it('updates agent pill immediately before first send and persists selected agent into createTopic', async () => {
        render(<App />);

        await waitFor(() => expect(screen.getByTestId('select-project')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('select-project'));

        await waitFor(() => expect(screen.getByTestId('open-legacy-topic')).toBeInTheDocument());

        fireEvent.click(screen.getByTestId('open-legacy-topic'));
        await waitFor(() => expect(screen.getByTestId('agent-pill')).toHaveTextContent('No Agent'));

        fireEvent.click(screen.getByTestId('new-session'));
        await waitFor(() => expect(screen.getByTestId('agent-pill')).toHaveTextContent('Agent One'));

        fireEvent.click(screen.getByTestId('select-agent-2'));
        await waitFor(() => expect(screen.getByTestId('agent-pill')).toHaveTextContent('Agent Two'));

        fireEvent.click(screen.getByTestId('send-message'));
        await waitFor(() => expect(mockRef.bridge.createTopic).toHaveBeenCalled());

        const createTopicArgs = (mockRef.bridge.createTopic as any).mock.calls.at(-1);
        expect(createTopicArgs?.[2]?.agentId).toBe('agent_2');
    });
    it('shows an active Topic preview error through the existing toast without switching pages', async () => {
        render(<App />);
        await waitFor(() => expect(screen.getByTestId('select-project')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('select-project'));
        await waitFor(() => expect(screen.getByTestId('open-legacy-topic')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('open-legacy-topic'));
        await waitFor(() => expect(mockRef.bridge.getActiveTopicId()).toBe('topic_legacy'));
        const listener = mockRef.bridge.subscribe.mock.calls.at(-1)[0];
        act(() => listener({ type: 'snapshot_error', topicId: 'another_topic', data: 'Other preview' }));
        expect(screen.queryByText(/TUI preview failed:/)).toBeNull();
        act(() => listener({ type: 'snapshot_error', topicId: 'topic_legacy', data: 'Controlled capture failure' }));
        expect(screen.getByText('TUI preview failed: Controlled capture failure')).toBeInTheDocument();
        expect(mockRef.bridge.getActiveTopicId()).toBe('topic_legacy');
    });

    it('confirms deletion through the Topic action and clears the active Topic', async () => {
        render(<App />);
        fireEvent.click(await screen.findByTestId('select-project'));
        fireEvent.click(await screen.findByTestId('open-legacy-topic'));
        const remove = screen.getByRole('button', { name: 'Delete Topic' });
        await waitFor(() => expect(remove).toBeEnabled());
        fireEvent.click(remove);
        fireEvent.click(await screen.findByRole('button', { name: 'Confirm deletion' }));

        await waitFor(() => expect(remove).toBeDisabled());
        expect(mockRef.bridge.deleteTopic).toHaveBeenCalledExactlyOnceWith('topic_legacy');
        expect(mockRef.bridge.getActiveTopicId()).toBeNull();
        expect(screen.queryByRole('button', { name: 'Confirm deletion' })).toBeNull();
    });

    it('wires effective model image/pdf capabilities from Host llmConfig.getInputCapabilities across model, topic, and out-of-order responses', async () => {
        const capabilitiesByModel: Record<string, { image: boolean; pdf: boolean }> = {
            'openai:gpt-4.1': { image: true, pdf: true },
            'openai:gpt-4.1-mini': { image: false, pdf: false },
            'openai:text-only': { image: false, pdf: false },
            'openai:vision-only': { image: true, pdf: false },
            'custom:local-proxy:my-model': { image: true, pdf: true },
        };
        let releaseStaleTextOnly: ((value: { image: boolean; pdf: boolean }) => void) | undefined;
        let holdNextTextOnly = false;
        const getInputCapabilities = mockRef.bridge.getTrpcClient().llmConfig.getInputCapabilities.query;
        getInputCapabilities.mockImplementation(async (input?: { topicId?: string; model?: string }) => {
            if (holdNextTextOnly && input?.model === 'openai:text-only') {
                holdNextTextOnly = false;
                return new Promise<{ image: boolean; pdf: boolean }>((resolve) => {
                    releaseStaleTextOnly = resolve;
                });
            }
            return (input?.model && capabilitiesByModel[input.model]) ?? { image: true, pdf: true };
        });

        render(<App />);
        fireEvent.click(await screen.findByTestId('select-project'));

        // Default Agent One selects openai:gpt-4.1 (image + pdf)
        await waitFor(() => expect(screen.getByTestId('selected-model')).toHaveTextContent('openai:gpt-4.1'));
        await waitFor(() => expect(getInputCapabilities).toHaveBeenCalledWith({ topicId: undefined, model: 'openai:gpt-4.1' }));
        await waitFor(() => expect(JSON.parse(screen.getByTestId('model-caps').textContent!)).toEqual({ image: true, pdf: true }));

        // Switching to text-only model blocks both image and pdf
        fireEvent.click(screen.getByTestId('select-model-text'));
        await waitFor(() => expect(getInputCapabilities).toHaveBeenCalledWith({ topicId: undefined, model: 'openai:text-only' }));
        await waitFor(() => expect(JSON.parse(screen.getByTestId('model-caps').textContent!)).toEqual({ image: false, pdf: false }));

        // Switching to vision-only model allows image and blocks pdf
        fireEvent.click(screen.getByTestId('select-model-vision'));
        await waitFor(() => expect(getInputCapabilities).toHaveBeenCalledWith({ topicId: undefined, model: 'openai:vision-only' }));
        await waitFor(() => expect(JSON.parse(screen.getByTestId('model-caps').textContent!)).toEqual({ image: true, pdf: false }));

        // Out-of-order response guard: slow text-only response arriving after switching to multimodal must not overwrite current model
        holdNextTextOnly = true;
        fireEvent.click(screen.getByTestId('select-model-text'));
        await waitFor(() => expect(releaseStaleTextOnly).toBeDefined());
        fireEvent.click(screen.getByTestId('select-model-unknown'));
        await waitFor(() => expect(getInputCapabilities).toHaveBeenCalledWith({ topicId: undefined, model: 'custom:local-proxy:my-model' }));
        await waitFor(() => expect(JSON.parse(screen.getByTestId('model-caps').textContent!)).toEqual({ image: true, pdf: true }));
        act(() => { releaseStaleTextOnly?.({ image: false, pdf: false }); });
        await Promise.resolve();
        expect(JSON.parse(screen.getByTestId('model-caps').textContent!)).toEqual({ image: true, pdf: true });

        // Opening an existing Topic passes its topicId so Host resolves capabilities from any running Session
        let sessionRunning = true;
        mockRef.bridge.getDisplayAgentState.mockImplementation(() => (sessionRunning ? 'idle' : 'sleeping'));
        getInputCapabilities.mockImplementation(async (input?: { topicId?: string; model?: string }) => {
            if (input?.topicId === 'topic_legacy' && sessionRunning) {
                return { image: false, pdf: false };
            }
            return { image: true, pdf: true };
        });

        fireEvent.click(screen.getByTestId('open-legacy-topic'));
        await waitFor(() => expect(getInputCapabilities).toHaveBeenCalledWith(expect.objectContaining({ topicId: 'topic_legacy' })));
        await waitFor(() => expect(JSON.parse(screen.getByTestId('model-caps').textContent!)).toEqual({ image: false, pdf: false }));

        // When the running Session is closed/reaped and ChatBridge emits SLEEPING, App refreshes capabilities from the pending model
        const listener = mockRef.bridge.subscribe.mock.calls.at(-1)[0];
        sessionRunning = false;
        act(() => listener({ type: 'agent_state', topicId: 'topic_legacy', data: 'SLEEPING' }));
        await waitFor(() => expect(JSON.parse(screen.getByTestId('model-caps').textContent!)).toEqual({ image: true, pdf: true }));
    });
});
