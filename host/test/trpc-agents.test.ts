import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appRouter } from '../src/trpc/router.js';
import { Config } from '../src/config/config.js';

describe('tRPC agents router', () => {
    let caller: ReturnType<typeof appRouter.createCaller>;

    beforeEach(() => {
        caller = appRouter.createCaller({
            hostManager: {} as any,
            llmConfigService: {} as any,
            modelRegistry: {} as any,
            messageService: {} as any,
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    it('reports legacy MCP permissions so the Agent can be reconfigured', async () => {
        vi.spyOn(Config, 'getGlobal').mockResolvedValue({
            agents: {
                list: [
                    {
                        id: 'agent_1',
                        name: 'Agent 1',
                        prompt: '',
                        modelId: 'openai:gpt-4.1',
                        enabledApps: [],
                        enabledSkills: {},
                        enabledMCPs: ['server-a'],
                        disabledMcpTools: ['server-a::search'],
                    },
                ],
                activeAgentId: 'agent_1',
            },
        } as any);

        const result = await caller.agents.getAgents();
        expect(result.list[0]).toMatchObject({
            disabledMcpTools: ['server-a::search'],
            mcpPermissionIssue: expect.stringContaining('Select servers and tools again and save.'),
        });
    });

    it('loads legacy agent config containing retired skin fields cleanly without losing other settings', async () => {
        const home = await mkdtemp(join(tmpdir(), 'host-legacy-agent-skin-'));
        const configDir = join(home, '.agentina');
        vi.stubEnv('HOME', home);
        vi.stubEnv('USERPROFILE', home);
        try {
            await mkdir(configDir, { recursive: true });
            await writeFile(join(configDir, 'mcp.json'), JSON.stringify({
                agents: {
                    activeAgentId: 'agent_legacy_skin',
                    list: [{
                        id: 'agent_legacy_skin',
                        name: 'Legacy Skinned Agent',
                        prompt: 'Keep my prompt',
                        modelId: 'openai:gpt-4.1',
                        enabledApps: ['system_ide'],
                        enabledSkills: { __global__: ['research'] },
                        enabledMCPs: ['server-a'],
                        disabledMcpTools: ['mcp-server-a-delete'],
                        skin: {
                            idle: '<svg><script>alert(1)</script></svg>',
                            working: '<svg></svg>',
                        },
                    }],
                },
            }));

            const loaded = await caller.agents.getAgents();
            expect(loaded.activeAgentId).toBe('agent_legacy_skin');
            expect(loaded.list).toEqual([{
                id: 'agent_legacy_skin',
                name: 'Legacy Skinned Agent',
                prompt: 'Keep my prompt',
                modelId: 'openai:gpt-4.1',
                enabledApps: ['system_ide'],
                enabledSkills: { __global__: ['research'] },
                enabledMCPs: ['server-a'],
                disabledMcpTools: ['mcp-server-a-delete'],
                mcpPermissionIssue: undefined,
            }]);
            expect('skin' in loaded.list[0]).toBe(false);
        } finally {
            await rm(home, { recursive: true, force: true });
        }
    });

    it('saveAgents accepts and persists disabledMcpTools', async () => {
        const updateSpy = vi.spyOn(Config, 'updateGlobal').mockResolvedValue(undefined);

        await caller.agents.saveAgents({
            list: [
                {
                    id: 'agent_1',
                    name: 'Agent 1',
                    prompt: '',
                    modelId: 'openai:gpt-4.1',
                    enabledApps: [],
                    enabledSkills: {},
                    enabledMCPs: ['server-a'],
                    disabledMcpTools: ['mcp-server-a-search'],
                },
            ],
            activeAgentId: 'agent_1',
        });

        expect(updateSpy).toHaveBeenCalledWith({
            agents: {
                list: [
                    expect.objectContaining({
                        id: 'agent_1',
                        disabledMcpTools: ['mcp-server-a-search'],
                    }),
                ],
                activeAgentId: 'agent_1',
            },
        });
    });
});
