import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { jsonSchema } from '@aotui/agent-driver-v2';
import { startLoopbackLLMProvider } from './fixtures/loopback-llm-provider.js';
import type { ModelMessage } from 'ai';
import { LLMConfigService } from '../src/core/llm-config-service.js';
import { MessageService } from '../src/core/message-service.js';
import { HostDrivenSourceV2 } from '../src/adapters/host-driven-source.js';
import { IMDrivenSource } from '../src/im/im-driven-source.js';
import { appendIMMessage, listIMMessages } from '../src/im/message-store.js';
import * as db from '../src/db/index.js';
import { createHostV2Core } from '../src/server/host-v2.js';
import { ModelRegistry } from '../src/services/model-registry.js';
import { appRouter } from '../src/trpc/router.js';
import type { GuiUpdateEvent } from '../src/types/session.js';

it('writes and reloads ModelMessage history through the current Host while leaving retired tables readable', async () => {
    const home = await mkdtemp(join(tmpdir(), 'host-chat-history-'));
    const location = join(home, 'host.sqlite');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('DB_PATH', location);
    const loopback = await startLoopbackLLMProvider(() => ({
        frames: [
            {
                type: 'message_start',
                message: {
                    type: 'message', role: 'assistant', id: 'msg_chat_storage', model: 'claude-sonnet-4-5',
                    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 8, output_tokens: 0 },
                },
            },
            { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reasoned' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srvtoolu_failed', name: 'tool_search_tool_regex', input: {} } },
            { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ pattern: '(' }) } },
            { type: 'content_block_stop', index: 1 },
            {
                type: 'content_block_start',
                index: 2,
                content_block: {
                    type: 'tool_search_tool_result',
                    tool_use_id: 'srvtoolu_failed',
                    content: {
                        type: 'tool_search_tool_result_error',
                        error_code: 'invalid_pattern',
                        error_message: 'Unclosed group: 蓝色.',
                    },
                },
            },
            { type: 'content_block_stop', index: 2 },
            { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: 'Stored answer' } },
            { type: 'content_block_stop', index: 3 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } },
            { type: 'message_stop' },
        ],
    }));
    vi.spyOn(LLMConfigService.prototype, 'resolveLLMConfig').mockResolvedValue({
        model: 'claude-sonnet-4-5',
        provider: { id: 'anthropic', baseURL: loopback.url },
        apiKey: 'loopback-only',
        modelCapabilities: { input: { pdf: true } },
    });
    vi.spyOn(LLMConfigService.prototype, 'withModelInputBudget').mockImplementation(config => config);
    const providerSearch: ModelMessage = { role: 'assistant', content: [
        { type: 'reasoning', text: 'reasoned' },
        { type: 'tool-call', toolCallId: 'srvtoolu_failed', toolName: 'tool_search_tool_regex', input: { pattern: '(' }, providerExecuted: true },
        { type: 'tool-result', toolCallId: 'srvtoolu_failed', toolName: 'tool_search_tool_regex',
            output: { type: 'error-json', value: { type: 'tool_search_tool_result_error', errorCode: 'invalid_pattern' } },
            providerOptions: { aotui: { anthropicSearchError: {
                type: 'tool_search_tool_result_error', error_code: 'invalid_pattern', error_message: 'Unclosed group: 蓝色.',
            } } },
        },
        { type: 'text', text: 'Stored answer' },
    ] };
    let host: Awaited<ReturnType<typeof createHostV2Core>> | undefined;
    let off: { unsubscribe(): void } | undefined;
    try {
        await db.initDatabase();
        db.closeDatabase();
        const initial = await db.initDatabase();
        const tableNames = () => db.getDb().exec("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")[0].values.flat();
        expect(tableNames()).toEqual(expect.arrayContaining(['messages_v2', 'llm_configs']));
        expect(tableNames()).not.toContain('messages');
        expect(tableNames()).not.toContain('message_parts');

        db.createTopic({ id: 'archive', title: 'Archive', createdAt: 1, updatedAt: 1 });
        initial.run(`
            CREATE TABLE messages (id TEXT PRIMARY KEY, topic_id TEXT REFERENCES topics(id) ON DELETE CASCADE, content TEXT);
            CREATE TABLE message_parts (id TEXT PRIMARY KEY, message_id TEXT REFERENCES messages(id) ON DELETE CASCADE, text_content TEXT);
            INSERT INTO messages VALUES ('historical-message', 'archive', 'old text');
            INSERT INTO message_parts VALUES ('historical-part', 'historical-message', 'old part');
        `);
        const messages = new MessageService();
        messages.addMessage('archive', { role: 'assistant', content: 'V2 archive' });
        const legacyRows = () => db.getDb().exec('SELECT * FROM messages; SELECT * FROM message_parts;');
        const archive = legacyRows();
        db.closeDatabase();
        const beforeStartup = await readFile(location);
        await db.initDatabase();
        expect(legacyRows()).toEqual(archive);
        expect(await readFile(location)).toEqual(beforeStartup);

        const registry = new ModelRegistry();
        host = await createHostV2Core(registry);
        const caller = appRouter.createCaller({
            hostManager: host.hostManager, llmConfigService: host.llmConfigService, modelRegistry: registry, messageService: messages,
        });
        const topic = await caller.db.createTopic({ title: 'Current history' });
        await caller.session.create({ id: topic.id });
        const session = host.hostManager.getSessionManager()?.getSession(topic.id);
        expect(session).toBeDefined();
        vi.spyOn(session!.sources.skill, 'getContext').mockResolvedValue({
            messages: [],
            tools: {
                tool_search_tool_regex: {
                    type: 'provider',
                    id: 'anthropic.tool_search_regex_20251119',
                    args: {},
                    inputSchema: jsonSchema({}),
                },
            },
        });
        const events: GuiUpdateEvent[] = [];
        off = (await caller.session.events({ id: topic.id })).subscribe({ next: event => events.push(event) });

        await caller.chat.send({ id: topic.id, content: 'Read this', messageId: 'client-id',
            attachments: [{ id: 'attachment', mime: 'application/pdf', filename: 'sample.pdf', url: 'data:application/pdf;base64,YQ==' }],
        });
        await vi.waitFor(() => expect(events.some(event => event.type === 'assistant')).toBe(true));
        expect(loopback.requests).toHaveLength(1);
        const streamedUser = events.find(event => event.type === 'user')?.message;
        expect(streamedUser).toMatchObject({ id: 'client-id', role: 'user', content: [
            { type: 'text', text: 'Read this' },
            { type: 'file', data: 'YQ==', mediaType: 'application/pdf', filename: 'sample.pdf' },
        ] });
        const part: ModelMessage = { role: 'tool', content: [
            { type: 'tool-result', toolCallId: 'receipt', toolName: 'verify', output: { type: 'json', value: { saved: true } } },
        ], providerOptions: { fixture: { request: 'recorded' } } };
        messages.addMessage(topic.id, part);
        const stored = await caller.db.getMessages({ id: topic.id });
        expect(stored.map(message => message.role)).toEqual(['user', 'assistant', 'tool']);
        expect(stored[0]).toEqual(streamedUser);
        expect(stored[1]).toMatchObject(providerSearch);
        expect(stored.at(-1)).toMatchObject(part);

        off.unsubscribe();
        off = undefined;
        await host.hostManager.dispose();
        db.closeDatabase();
        await db.initDatabase();
        expect(await caller.db.getMessages({ id: topic.id })).toEqual(stored);
        expect(await caller.db.getMessages({ id: 'archive' })).toEqual([expect.objectContaining({ content: 'V2 archive' })]);
        await caller.db.deleteTopic({ id: topic.id });
        expect(await caller.db.getMessages({ id: topic.id })).toEqual([]);
        expect(legacyRows()).toEqual(archive);
    } finally {
        off?.unsubscribe();
        await host?.imRuntimeBridge.stop();
        await host?.hostManager.dispose();
        await loopback.close();
        db.closeDatabase();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true });
    }
});

it('rejects a retired schema before changing the database file', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'host-retired-schema-'));
    const location = join(folder, 'retired.sqlite');
    vi.stubEnv('DB_PATH', location);
    try {
        const initial = await db.initDatabase();
        initial.run('ALTER TABLE im_sessions DROP COLUMN source_controls');
        db.persistDatabase();
        db.closeDatabase();
        const original = await readFile(location);

        await expect(db.initDatabase()).rejects.toThrow('Use a current database or a new DB_PATH.');
        expect(() => db.getDb()).toThrow('Database not initialized');
        expect(await readFile(location)).toEqual(original);
    } finally {
        db.closeDatabase();
        vi.unstubAllEnvs();
        await rm(folder, { recursive: true, force: true });
    }
});

it('fails to prepare Topic and IM history in a retired tool format without rewriting it', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'host-retired-tool-message-'));
    const location = join(folder, 'retired-tool-message.sqlite');
    vi.stubEnv('DB_PATH', location);
    try {
        const initial = await db.initDatabase();
        db.createTopic({ id: 'topic', title: 'Topic', createdAt: 1, updatedAt: 1 });
        const content = JSON.stringify([{ type: 'tool-result', toolCallId: 'call', toolName: 'test', result: 'obsolete' }]);
        initial.run("INSERT INTO messages_v2 (id, topic_id, role, content, timestamp) VALUES ('topic-result', 'topic', 'tool', ?, 1)", [content]);
        initial.run("INSERT INTO im_messages (id, session_key, role, content, timestamp) VALUES ('im-result', 'im', 'tool', ?, 1)", [content]);
        db.persistDatabase();
        const original = await readFile(location);

        const topic = new HostDrivenSourceV2(new MessageService(), 'topic');
        const im = new IMDrivenSource({ sessionKey: 'im', loadHistory: async key => listIMMessages(key) });
        await expect(topic.getContext()).rejects.toThrow('Stored tool message topic-result uses an unsupported format.');
        await expect(im.getContext()).rejects.toThrow('Stored tool message im-result uses an unsupported format.');
        expect(await readFile(location)).toEqual(original);
    } finally {
        db.closeDatabase();
        vi.unstubAllEnvs();
        await rm(folder, { recursive: true, force: true });
    }
});

it('reads and writes Topics cleanly on both fresh and legacy status-column SQLite databases', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'host-topic-status-compat-'));
    const freshPath = join(folder, 'fresh.sqlite');
    const legacyPath = join(folder, 'legacy.sqlite');
    try {
        vi.stubEnv('DB_PATH', freshPath);
        await db.initDatabase();
        const freshCols = db.getDb().exec('PRAGMA table_info(topics)')[0].values.map(row => row[1]);
        expect(freshCols).not.toContain('status');
        db.createTopic({ id: 'fresh-1', title: 'Fresh', createdAt: 10, updatedAt: 10 });
        db.updateTopic('fresh-1', { title: 'Fresh Updated', updatedAt: 20 });
        expect(db.getTopic('fresh-1')).toEqual({
            id: 'fresh-1', title: 'Fresh Updated', createdAt: 10, updatedAt: 20,
            projectId: undefined, modelOverride: undefined, promptOverride: undefined,
            agentId: undefined, sourceControls: undefined, contextCompaction: undefined,
        });
        db.closeDatabase();

        // Build a legacy SQLite database that still has topics.status NOT NULL DEFAULT 'hot'
        vi.stubEnv('DB_PATH', legacyPath);
        const legacy = await db.initDatabase();
        legacy.run("ALTER TABLE topics ADD COLUMN status TEXT NOT NULL DEFAULT 'hot'");
        legacy.run("INSERT INTO topics (id, title, created_at, updated_at, status) VALUES ('legacy-cold', 'Legacy Cold', 1, 2, 'cold')");
        db.persistDatabase();
        db.closeDatabase();

        await db.initDatabase();
        const legacyCols = db.getDb().exec('PRAGMA table_info(topics)')[0].values.map(row => row[1]);
        expect(legacyCols).toContain('status');
        expect(db.getTopic('legacy-cold')).toMatchObject({ id: 'legacy-cold', title: 'Legacy Cold', createdAt: 1, updatedAt: 2 });
        expect('status' in (db.getTopic('legacy-cold') as Record<string, unknown>)).toBe(false);

        db.createTopic({ id: 'legacy-new', title: 'Created on Legacy', createdAt: 3, updatedAt: 4 });
        db.updateTopic('legacy-cold', { title: 'Legacy Renamed', updatedAt: 5 });
        expect(db.getTopic('legacy-new')).toMatchObject({ id: 'legacy-new', title: 'Created on Legacy' });
        expect(db.getTopic('legacy-cold')).toMatchObject({ id: 'legacy-cold', title: 'Legacy Renamed', updatedAt: 5 });
        expect(db.getAllTopics().map(t => t.id)).toEqual(['legacy-cold', 'legacy-new']);
    } finally {
        db.closeDatabase();
        vi.unstubAllEnvs();
        await rm(folder, { recursive: true, force: true });
    }
});

it('preserves insertion order for same-millisecond tool-call and tool-result messages in Topic and IM stores', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'host-same-ms-order-'));
    const location = join(folder, 'order.sqlite');
    vi.stubEnv('DB_PATH', location);
    try {
        await db.initDatabase();
        db.createTopic({ id: 'topic-order', title: 'Order', createdAt: 1, updatedAt: 1 });
        const messages = new MessageService();
        const ts = 1_700_000_000_000;
        // Deliberately choose lexicographically descending IDs (z > a) with identical timestamp
        // to prove ordering follows insertion (rowid) rather than random/lexical id order.
        messages.addMessage('topic-order', {
            id: 'msg_zzzz_call',
            role: 'assistant',
            timestamp: ts,
            content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'ping', input: {} }],
        });
        messages.addMessage('topic-order', {
            id: 'msg_aaaa_result',
            role: 'tool',
            timestamp: ts,
            content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'ping', output: { type: 'text', value: 'pong' } }],
        });
        expect(messages.getMessages('topic-order').map(m => m.id)).toEqual(['msg_zzzz_call', 'msg_aaaa_result']);

        const firstImId = appendIMMessage('im-order', {
            role: 'assistant',
            timestamp: ts,
            content: [{ type: 'tool-call', toolCallId: 'c2', toolName: 'ping', input: {} }],
        });
        const secondImId = appendIMMessage('im-order', {
            role: 'tool',
            timestamp: ts,
            content: [{ type: 'tool-result', toolCallId: 'c2', toolName: 'ping', output: { type: 'text', value: 'pong' } }],
        });
        expect(listIMMessages('im-order').map(m => m.id)).toEqual([firstImId, secondImId]);

        // Also prove SQL ORDER BY timestamp ASC, rowid ASC beats lexicographically descending IDs
        db.getDb().run(
            "INSERT INTO im_messages (id, session_key, role, content, timestamp) VALUES ('msg_zzzz_im_call', 'im-lexical', 'assistant', ?, ?)",
            [JSON.stringify([{ type: 'tool-call', toolCallId: 'c3', toolName: 'ping', input: {} }]), ts],
        );
        db.getDb().run(
            "INSERT INTO im_messages (id, session_key, role, content, timestamp) VALUES ('msg_aaaa_im_result', 'im-lexical', 'tool', ?, ?)",
            [JSON.stringify([{ type: 'tool-result', toolCallId: 'c3', toolName: 'ping', output: { type: 'text', value: 'pong' } }]), ts],
        );
        expect(listIMMessages('im-lexical').map(m => m.id)).toEqual(['msg_zzzz_im_call', 'msg_aaaa_im_result']);
    } finally {
        db.closeDatabase();
        vi.unstubAllEnvs();
        await rm(folder, { recursive: true, force: true });
    }
});
