import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appRouter } from '../src/trpc/router.js';
import { Config } from '../src/config/config.js';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('tRPC im router', () => {
    let caller: ReturnType<typeof appRouter.createCaller>;
    let hostManager: {
        getIMRuntime: ReturnType<typeof vi.fn>;
    };

    let configDir: string;
    let home: string;

    beforeEach(async () => {
        home = await mkdtemp(join(tmpdir(), 'host-im-config-'));
        vi.stubEnv('HOME', home);
        vi.stubEnv('USERPROFILE', home);
        configDir = join(home, '.agentina');
        await mkdir(configDir);

        hostManager = {
            getIMRuntime: vi.fn(() => ({})),
        };
        caller = appRouter.createCaller({
            hostManager: hostManager as any,
            llmConfigService: {} as any,
            modelRegistry: {} as any,
            messageService: {} as any,
        });
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true });
    });

    it('keeps IM in mcp.json inactive and leaves the file intact', async () => {
        const mcpFile = join(configDir, 'mcp.json');
        const legacy = '{"im":{"enabled":true,"channels":{"feishu":{"enabled":true}}}}';
        await writeFile(mcpFile, legacy);
        expect(await caller.im.getConfig()).toEqual({ im: {} });
        expect((await Config.get()).im).toEqual({});
        expect((await Config.getGlobal()).im).toBeUndefined();
        expect(await readFile(mcpFile, 'utf8')).toBe(legacy);
    });

    it.each([
        { disabled: true, channels: { feishu: { enabled: true } } },
        { channels: { feishu: { enabled: true, disabled: true } } },
        { channels: { feishu: { enabled: true, accounts: { main: { enabled: true, disabled: true } } } } },
    ])('rejects retired disabled flags on read and write', async im => {
        const file = join(configDir, 'im.json');
        const legacy = JSON.stringify({ im });
        await writeFile(file, legacy);
        expect(await caller.im.getConfig()).toMatchObject({ im: { enabled: false }, issue: expect.stringContaining('Reconfigure IM') });
        expect((await Config.get()).im?.enabled).toBe(false);
        await expect(caller.im.updateConfig({ im })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(await readFile(file, 'utf8')).toBe(legacy);
    });

    it('replaces retired IM settings with the current switches and session policies', async () => {
        const file = join(configDir, 'im.json');
        await writeFile(file, '{"im":{"disabled":true}}');
        const im = {
            enabled: false,
            channels: {
                feishu: {
                    enabled: true, sessionScope: 'peer_sender', groupPolicy: 'disabled', allowFrom: ['someone'],
                    accounts: { main: { enabled: false, sessionScope: 'peer_thread_sender', appId: 'synthetic' } },
                },
            },
        } as const;
        await expect(caller.im.updateConfig({ im: { ...im, channels: { feishu: { ...im.channels.feishu, allowFrom: ['someone'] } } } }))
            .resolves.toEqual({ success: true });
        expect(await caller.im.getConfig()).toEqual({ im });
        expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ im });
    });

    it('rejects legacy channels.lark with a locatable diagnostic without merging or overwriting feishu, and blocks empty-form save', async () => {
        const file = join(configDir, 'im.json');
        const legacy = JSON.stringify({
            im: {
                enabled: true,
                channels: {
                    feishu: { enabled: true, appId: 'cli_feishu', appSecret: 'sec_feishu' },
                    lark: { enabled: true, appId: 'cli_lark', appSecret: 'sec_lark' },
                },
            },
        });
        await writeFile(file, legacy);

        const loaded = await caller.im.getConfig();
        expect(loaded.im).toEqual({ enabled: false });
        expect(loaded.configPath).toBe(file);
        expect(loaded.writeBlocked).toBe(true);
        expect(loaded.issue).toContain('im.channels.lark');
        expect(loaded.issue).toContain('existing channel accounts are preserved');
        expect(loaded.issue).toContain(file);
        expect((await Config.get()).im).toEqual({ enabled: false });
        // Attempting to save the fallback empty form must refuse to overwrite existing Feishu accounts on disk
        await expect(caller.im.updateConfig({ im: loaded.im })).rejects.toMatchObject({ code: 'CONFLICT' });
        expect(await readFile(file, 'utf8')).toBe(legacy);
        expect(JSON.parse(await readFile(file, 'utf8')).im.channels.feishu.appId).toBe('cli_feishu');
    });

    it.each([
        {
            label: 'root dmPolicy=pairing',
            im: { enabled: true, channels: { feishu: { enabled: true, dmPolicy: 'pairing' } } },
            expectedPath: 'im.channels.feishu.dmPolicy',
        },
        {
            label: 'account dmPolicy=pairing',
            im: { enabled: true, channels: { feishu: { enabled: true, accounts: { bot1: { enabled: true, dmPolicy: 'pairing' } } } } },
            expectedPath: 'im.channels.feishu.accounts.bot1.dmPolicy',
        },
    ])('rejects unsupported $label with a locatable diagnostic without loosening policy', async ({ im, expectedPath }) => {
        const file = join(configDir, 'im.json');
        const legacy = JSON.stringify({ im });
        await writeFile(file, legacy);

        const loaded = await caller.im.getConfig();
        expect(loaded.im).toEqual({ enabled: false });
        expect(loaded.configPath).toBe(file);
        expect(loaded.writeBlocked).toBe(true);
        expect(loaded.issue).toContain(expectedPath);
        expect(loaded.issue).toContain('existing channel accounts are preserved');
        expect((await Config.get()).im).toEqual({ enabled: false });
        await expect(caller.im.updateConfig({ im: im as any })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        await expect(caller.im.updateConfig({ im: loaded.im })).rejects.toMatchObject({ code: 'CONFLICT' });
        expect(await readFile(file, 'utf8')).toBe(legacy);
    });

    it('accepts channels.feishu with domain=lark and webhook verificationToken', async () => {
        const im = {
            enabled: true,
            channels: {
                feishu: {
                    enabled: true,
                    domain: 'lark',
                    connectionMode: 'webhook' as const,
                    verificationToken: 'verify_lark_token',
                    dmPolicy: 'allowlist' as const,
                    allowFrom: ['ou_allowed'],
                },
            },
        };
        await expect(caller.im.updateConfig({ im })).resolves.toEqual({ success: true });
        expect(await caller.im.getConfig()).toEqual({ im });
    });

    it('getRuntime delegates to hostManager runtime surface', async () => {
        hostManager.getIMRuntime.mockReturnValue({
            started: true,
            channels: [
                {
                    id: 'feishu',
                    meta: { label: 'Feishu' },
                    capabilities: { chatTypes: ['direct', 'group'], threads: true },
                    active: true,
                    runtime: {
                        started: true,
                        connectionMode: 'websocket',
                        accountIds: ['default'],
                        sessionScopes: ['peer', 'peer_thread'],
                    },
                },
            ],
        });

        const result = await caller.im.getRuntime();
        expect(hostManager.getIMRuntime).toHaveBeenCalledTimes(1);
        expect(result).toEqual({
            started: true,
            channels: [
                {
                    id: 'feishu',
                    meta: { label: 'Feishu' },
                    capabilities: { chatTypes: ['direct', 'group'], threads: true },
                    active: true,
                    runtime: {
                        started: true,
                        connectionMode: 'websocket',
                        accountIds: ['default'],
                        sessionScopes: ['peer', 'peer_thread'],
                    },
                },
            ],
        });
    });
});
