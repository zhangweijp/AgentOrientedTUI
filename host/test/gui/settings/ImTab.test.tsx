import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ImTab } from '../../../src/gui/components/settings/im/ImTab.js';

const mockBridge = vi.hoisted(() => ({
    getImConfig: vi.fn(),
    getAgents: vi.fn(),
    getImRuntime: vi.fn(),
    saveImConfig: vi.fn(),
}));

vi.mock('../../../src/gui/ChatBridge.js', () => ({
    useChatBridge: () => mockBridge,
}));

describe('ImTab manual migration safety', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockBridge.getAgents.mockResolvedValue({ list: [], activeAgentId: null });
        mockBridge.getImRuntime.mockResolvedValue({ started: false, channels: [] });
        mockBridge.saveImConfig.mockResolvedValue({ success: true });
    });

    afterEach(() => {
        cleanup();
    });

    it('blocks saving over an unmigrated im.json, displays the exact file path, and reloads after migration', async () => {
        const configPath = '/Users/example/.agentina/im.json';
        mockBridge.getImConfig.mockResolvedValueOnce({
            im: { enabled: false },
            configPath,
            requiresManualMigration: true,
            issue: `Invalid ${configPath} configuration at im.channels.lark: separate channels.lark is unsupported.`,
        });

        render(<ImTab />);

        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent('im.channels.lark');
        expect(alert).toHaveTextContent(configPath);

        const saveButton = screen.getByRole('button', { name: '保存配置' });
        expect(saveButton).toBeDisabled();
        fireEvent.click(saveButton);
        expect(mockBridge.saveImConfig).not.toHaveBeenCalled();

        // Simulate user editing im.json in place and clicking Reload
        mockBridge.getImConfig.mockResolvedValueOnce({
            im: {
                enabled: true,
                channels: {
                    feishu: {
                        enabled: true,
                        appId: 'cli_preserved',
                        appSecret: 'sec_preserved',
                    },
                },
            },
        });

        fireEvent.click(screen.getByRole('button', { name: '重新读取配置' }));

        await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
        expect(screen.getByRole('button', { name: '保存配置' })).toBeEnabled();
        expect(screen.getByDisplayValue('cli_preserved')).toBeInTheDocument();
    });
});
