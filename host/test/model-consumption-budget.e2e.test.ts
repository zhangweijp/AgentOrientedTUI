import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as corePkg from '@aotui/core';
import * as runtimePkg from '@aotui/runtime';
import { createRuntime } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import {
    AgentDriverV2,
    attachTrustedToolOutcomes,
    jsonSchema,
    ModelInputError,
    readTrustedToolOutcome,
    type ContextDrivenSource,
    type LLMConfig,
} from '@aotui/agent-driver-v2';
import * as db from '../src/db/index.js';
import { MessageService } from '../src/core/message-service.js';
import { HostDrivenSourceV2 } from '../src/adapters/host-driven-source.js';
import { IMDrivenSource } from '../src/im/im-driven-source.js';

interface CapturedHttp {
    readonly rawBody: string;
    readonly bytes: number;
    readonly json: Record<string, unknown>;
}

type Responder = (req: CapturedHttp, res: ServerResponse) => void;

async function startLoopback(responders: Responder[]) {
    const captured: CapturedHttp[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
            const rawBody = Buffer.concat(chunks).toString('utf8');
            const entry: CapturedHttp = {
                rawBody,
                bytes: Buffer.byteLength(rawBody, 'utf8'),
                json: JSON.parse(rawBody),
            };
            captured.push(entry);
            const responder = responders.shift();
            if (!responder) {
                res.writeHead(500, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'Unexpected extra HTTP request' } }));
                return;
            }
            responder(entry, res);
        });
    });
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected numeric port');
    return {
        baseURL: `http://127.0.0.1:${address.port}/v1`,
        captured,
        close: () => new Promise<void>(resolveClose => server.close(() => resolveClose())),
    };
}

function sendOpenAISse(
    res: ServerResponse,
    spec: { text?: string; toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }> },
) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (spec.toolCalls?.length) {
        const chunk = {
            id: 'chatcmpl-host-e2e',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'gpt-4o-mini',
            choices: [{
                index: 0,
                delta: {
                    role: 'assistant',
                    tool_calls: spec.toolCalls.map((call, index) => ({
                        index,
                        id: call.id,
                        type: 'function',
                        function: { name: call.name, arguments: JSON.stringify(call.args) },
                    })),
                },
                finish_reason: 'tool_calls',
            }],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    } else {
        const chunk = {
            id: 'chatcmpl-host-e2e',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'gpt-4o-mini',
            choices: [{
                index: 0,
                delta: { role: 'assistant', content: spec.text ?? 'Done' },
                finish_reason: 'stop',
            }],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
}

function sendAnthropicSse(
    res: ServerResponse,
    spec: { text?: string; toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }> },
) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (event: string, data: Record<string, unknown>) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    emit('message_start', {
        type: 'message_start',
        message: {
            id: 'msg_host_e2e',
            type: 'message',
            role: 'assistant',
            model: 'claude-3-5-sonnet-20241022',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 1 },
        },
    });
    if (spec.toolCalls?.length) {
        spec.toolCalls.forEach((call, index) => {
            emit('content_block_start', {
                type: 'content_block_start',
                index,
                content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
            });
            emit('content_block_delta', {
                type: 'content_block_delta',
                index,
                delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.args) },
            });
            emit('content_block_stop', { type: 'content_block_stop', index });
        });
        emit('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use', stop_sequence: null },
            usage: { output_tokens: 10 },
        });
    } else {
        emit('content_block_start', {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
        });
        emit('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: spec.text ?? 'Done' },
        });
        emit('content_block_stop', { type: 'content_block_stop', index: 0 });
        emit('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 5 },
        });
    }
    emit('message_stop', { type: 'message_stop' });
    res.end();
}

async function waitUntil(check: () => boolean, timeoutMs = 8000): Promise<void> {
    const start = Date.now();
    while (!check()) {
        if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
        await new Promise(resolveWait => setTimeout(resolveWait, 15));
    }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
        await fn();
    }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

async function createTempTopicDb(prefix: string) {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    vi.stubEnv('DB_PATH', join(dir, 'host.sqlite'));
    await db.initDatabase();
    cleanups.push(() => db.closeDatabase());
    const topicId = `topic_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const now = Date.now();
    db.createTopic({ id: topicId, title: 'Budget E2E', createdAt: now, updatedAt: now });
    const messageService = new MessageService();
    return { dir, topicId, messageService };
}

describe('Host E2E: 40 KiB vs 540 KiB error.code dual-boundary with real Core/Runtime Worker (AC-GC-2)', () => {
    it('keeps 40 KiB error.code intact in Host SQLite and fails next model send with MODEL_INPUT_BUDGET_EXCEEDED, while 540 KiB crosses 520 KiB terminal boundary into unknown', async () => {
        const { dir, topicId, messageService } = await createTempTopicDb('host-gc2-dual-');
        const sdkUrl = pathToFileURL(resolve('..', 'sdk', 'dist', 'index.js')).href;
        const appFile = join(dir, 'boundary-app.mjs');
        const log40 = join(dir, 'entries-40k.log');
        const log540 = join(dir, 'entries-540k.log');

        await writeFile(appFile, `
import { appendFileSync } from 'node:fs';
import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};

export default createApp({
    app_name: 'boundary_app',
    initialize(app) {
        const Main = defineViewType({
            name: 'main',
            multiplicity: 'single',
            tools: {
                fail_with_code: {
                    description: 'Fail with a deterministic error.code size.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            kind: { type: 'string', enum: ['40k', '540k'] },
                        },
                        required: ['kind'],
                        additionalProperties: false,
                    },
                    execute({ input }) {
                        if (input.kind === '40k') {
                            appendFileSync(${JSON.stringify(log40)}, 'entry\\n', 'utf8');
                            return {
                                success: false,
                                error: {
                                    code: 'E_40K_' + 'A'.repeat(40 * 1024),
                                    message: 'Valid business failure below 520 KiB',
                                },
                            };
                        }
                        appendFileSync(${JSON.stringify(log540)}, 'entry\\n', 'utf8');
                        return {
                            success: false,
                            error: {
                                code: 'E_540K_' + 'B'.repeat(540 * 1024),
                                message: 'Exceeds 520 KiB terminal receipt limit',
                            },
                        };
                    },
                },
            },
        });
        app.defineViewTypes([Main]);
        const res = app.publish(() => [Main.frame({ body: 'Boundary test app ready.' })]);
        if (!res.ok) throw new Error('publish failed: ' + res.issue.code);
    },
});
`, 'utf8');

        // Verify retired `readReceipt` remains absent across Core, Runtime, and Desktop.
        expect('readReceipt' in corePkg).toBe(false);
        expect('readReceipt' in runtimePkg).toBe(false);

        const runtime = createRuntime();
        cleanups.push(async () => {
            expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        });
        const desktop = await runtime.createDesktop();
        expect('readReceipt' in desktop).toBe(false);

        desktop.registerApp({ installationId: 'boundary', name: 'boundary_app', modulePath: appFile });
        await desktop.openApp('boundary');

        // ---- Case A: 40 KiB error.code ----
        const aotuiSourceA = new SemanticAOTUIDrivenSource(desktop);
        cleanups.push(() => aotuiSourceA.dispose());
        const hostSourceA = new HostDrivenSourceV2(messageService, topicId);
        messageService.addMessage(topicId, { role: 'user', content: 'Trigger 40k error code.' });

        const serverA = await startLoopback([
            (_req, res) => sendOpenAISse(res, {
                toolCalls: [{ id: 'call-40k', name: 'boundary_app-main-fail_with_code', args: { args: { kind: '40k' } } }],
            }),
        ]);
        cleanups.push(() => serverA.close());

        const errorsA: Error[] = [];
        const driverA = new AgentDriverV2({
            sources: [aotuiSourceA, hostSourceA],
            workLoop: { debounceMs: 0 },
            llm: { model: 'gpt-4o-mini', apiKey: 'loopback', provider: { id: 'compatible', baseURL: serverA.baseURL } },
            onAssistantMessage: msg => { messageService.addMessage(topicId, msg); },
            onToolResult: (msg, results) => {
                messageService.addMessage(topicId, attachTrustedToolOutcomes(msg, results));
                hostSourceA.notifyNewMessage();
            },
            onRunError: err => { errorsA.push(err); },
        });
        cleanups.push(() => driverA.dispose());

        await driverA.trigger();
        await waitUntil(() => errorsA.length >= 1 && driverA.getState() === 'idle' && !driverA['runInFlight']);

        // Handler executed strictly once; ZERO second HTTP send with truncated code.
        expect((await readFile(log40, 'utf8')).trim().split('\n')).toHaveLength(1);
        expect(serverA.captured).toHaveLength(1);
        expect(errorsA).toHaveLength(1);
        expect((errorsA[0] as ModelInputError).code).toBe('MODEL_INPUT_BUDGET_EXCEEDED');

        // Host SQLite preserved intact 40 KiB error.code and trustedOutcome.
        const savedA = messageService.getMessages(topicId);
        const savedToolA = savedA.find(m => m.role === 'tool');
        expect(savedToolA).toBeDefined();
        const partA = (savedToolA!.content as any[])[0];
        const expected40k = 'E_40K_' + 'A'.repeat(40 * 1024);
        expect(partA.output).toMatchObject({ type: 'error-json', value: { code: expected40k } });
        expect(readTrustedToolOutcome(partA)).toEqual({ outcomeStatus: 'failed', errorCode: expected40k });

        // ---- Case B: 540 KiB error.code (exceeds 520 KiB Core/Runtime terminal boundary) ----
        const topicIdB = `${topicId}_540k`;
        const nowB = Date.now();
        db.createTopic({ id: topicIdB, title: 'Boundary 540k', createdAt: nowB, updatedAt: nowB });
        const aotuiSourceB = new SemanticAOTUIDrivenSource(desktop);
        cleanups.push(() => aotuiSourceB.dispose());
        const hostSourceB = new HostDrivenSourceV2(messageService, topicIdB);
        messageService.addMessage(topicIdB, { role: 'user', content: 'Trigger 540k error code.' });

        const serverB = await startLoopback([
            (_req, res) => sendOpenAISse(res, {
                toolCalls: [{ id: 'call-540k', name: 'boundary_app-main-fail_with_code', args: { args: { kind: '540k' } } }],
            }),
            (_req, res) => sendOpenAISse(res, { text: 'Acknowledged unknown outcome without blind retry.' }),
        ]);
        cleanups.push(() => serverB.close());

        const errorsB: Error[] = [];
        const driverB = new AgentDriverV2({
            sources: [aotuiSourceB, hostSourceB],
            workLoop: { debounceMs: 0 },
            llm: { model: 'gpt-4o-mini', apiKey: 'loopback', provider: { id: 'compatible', baseURL: serverB.baseURL } },
            onAssistantMessage: msg => { messageService.addMessage(topicIdB, msg); },
            onToolResult: (msg, results) => {
                messageService.addMessage(topicIdB, attachTrustedToolOutcomes(msg, results));
                hostSourceB.notifyNewMessage();
            },
            onRunError: err => { errorsB.push(err); },
        });
        cleanups.push(() => driverB.dispose());

        await driverB.trigger();
        await waitUntil(() => serverB.captured.length >= 2 && driverB.getState() === 'idle' && !driverB['runInFlight']);

        expect(errorsB).toEqual([]);
        expect((await readFile(log540, 'utf8')).trim().split('\n')).toHaveLength(1);
        const savedToolB = messageService.getMessages(topicIdB).find(m => m.role === 'tool');
        const partB = (savedToolB!.content as any[])[0];
        expect(readTrustedToolOutcome(partB)?.outcomeStatus).toBe('unknown');
        expect(readTrustedToolOutcome(partB)?.retryable).toBe(false);

        const secondWireMsgs = (serverB.captured[1]!.json as { messages: Array<Record<string, any>> }).messages;
        const wireToolB = secondWireMsgs.find(m => m.role === 'tool' && m.tool_call_id === 'call-540k');
        expect(wireToolB).toBeDefined();
        expect(JSON.parse(wireToolB!.content)).toMatchObject({ retryable: false });
        expect(JSON.parse(wireToolB!.content).message).toContain('do not retry blindly');
    });
});

describe('Host E2E: Topic & IM multi-turn trusted-outcome compaction fidelity (AC-GC-2)', () => {
    it('preserves trusted succeeded for short JSON after Topic & IM compaction while keeping legacy tool messages neutral', async () => {
        const { topicId, messageService } = await createTempTopicDb('host-gc2-compact-');

        // Topic history: short succeeded JSON with trustedOutcome + legacy JSON without trustedOutcome + newer turns.
        messageService.addMessage(topicId, { role: 'user', content: 'Turn 1', timestamp: 10 });
        messageService.addMessage(topicId, {
            role: 'assistant',
            timestamp: 11,
            content: [
                { type: 'tool-call', toolCallId: 'trusted-1', toolName: 'save_record', input: {} },
                { type: 'tool-call', toolCallId: 'legacy-1', toolName: 'old_tool', input: {} },
            ],
        });
        const trustedToolMsg = attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [
                    { type: 'tool-result', toolCallId: 'trusted-1', toolName: 'save_record', output: { type: 'json', value: { saved: true } } },
                    { type: 'tool-result', toolCallId: 'legacy-1', toolName: 'old_tool', output: { type: 'json', value: { ok: true } } },
                ],
            },
            [{ toolCallId: 'trusted-1', toolName: 'save_record', outcomeStatus: 'succeeded', result: { saved: true } }],
        );
        messageService.addMessage(topicId, { ...trustedToolMsg, timestamp: 12 } as any);
        messageService.addMessage(topicId, { role: 'assistant', content: 'Saved.', timestamp: 13 });
        messageService.addMessage(topicId, { role: 'user', content: 'Turn 2', timestamp: 14 });
        messageService.addMessage(topicId, { role: 'assistant', content: 'Done.', timestamp: 15 });

        const topicRes = messageService.compactContext(topicId, {
            trigger: 'host_fallback',
            minMessages: 4,
            keepRecentMessages: 2,
            createSyntheticMessages: false,
        });
        expect(topicRes.compacted).toBe(true);
        const compactedTopicTool = messageService.getMessages(topicId).find(m => m.role === 'tool');
        const topicParts = compactedTopicTool!.content as any[];
        expect(topicParts[0].output).toMatchObject({ type: 'json', value: { status: 'succeeded', payload_omitted: true } });
        expect(topicParts[1].output).toEqual({ type: 'text', value: '[Old tool result content cleared by context compaction]' });
        expect(JSON.stringify(topicParts[1].output)).not.toContain('succeeded');

        // IM history: same contract when in-place tool-result compaction runs in IMDrivenSource.
        let imStore: any[] = [];
        const imSource = new IMDrivenSource({
            sessionKey: 'im:test:1',
            now: () => 100,
            replaceHistory: (_key, next) => { imStore = next; },
        });
        imSource.addMessage({ role: 'user', content: 'IM turn 1', timestamp: 10 } as any);
        imSource.addMessage({
            role: 'assistant',
            timestamp: 11,
            content: [
                { type: 'tool-call', toolCallId: 'im-trusted', toolName: 'save_record', input: {} },
                { type: 'tool-call', toolCallId: 'im-legacy', toolName: 'old_tool', input: {} },
            ],
        } as any);
        imSource.addMessage({ ...attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [
                    { type: 'tool-result', toolCallId: 'im-trusted', toolName: 'save_record', output: { type: 'json', value: { saved: true } } },
                    { type: 'tool-result', toolCallId: 'im-legacy', toolName: 'old_tool', output: { type: 'json', value: { ok: true } } },
                ],
            },
            [{ toolCallId: 'im-trusted', toolName: 'save_record', outcomeStatus: 'succeeded', result: { saved: true } }],
        ), timestamp: 12 } as any);

        const imRes = await imSource.runHardFallbackCompaction('budget', {
            minMessages: 2,
            keepRecentMessages: 3,
            notify: false,
        });
        expect(imRes.compacted).toBe(true);
        const compactedImTool = imStore.find(m => m.role === 'tool');
        const imParts = compactedImTool.content as any[];
        expect(imParts[0].output).toMatchObject({ type: 'json', value: { status: 'succeeded', payload_omitted: true } });
        expect(imParts[1].output).toEqual({ type: 'text', value: '[Old tool result payload omitted for context budget]' });
        expect(JSON.stringify(imParts[1].output)).not.toContain('succeeded');
    });
});

describe('Host E2E: Topic & IM confirmed Provider context overflow 1x rebuild across OpenAI & Anthropic (AC-GC-3)', () => {
    it.each([
        { channel: 'topic', encoding: 'openai' },
        { channel: 'topic', encoding: 'anthropic' },
        { channel: 'im', encoding: 'openai' },
        { channel: 'im', encoding: 'anthropic' },
    ] as const)(
        'rebuilds at most once in $channel over $encoding with strict shrinkage, 1:1 pairing, zero extra turns, and disk write count === 1',
        async ({ channel, encoding }) => {
            const { dir, topicId, messageService } = await createTempTopicDb(`host-gc3-${channel}-${encoding}-`);
            const diskFile = join(dir, 'side-effect.log');

            const server = await startLoopback([
                // Turn 1: call disk-writing tool.
                (_req, res) => {
                    if (encoding === 'openai') {
                        sendOpenAISse(res, { toolCalls: [{ id: 'disk-call-1', name: 'write_disk', args: { line: 'once' } }] });
                    } else {
                        sendAnthropicSse(res, { toolCalls: [{ id: 'disk-call-1', name: 'write_disk', args: { line: 'once' } }] });
                    }
                },
                // Turn 2 attempt 0: confirmed provider context overflow.
                (_req, res) => {
                    res.writeHead(400, { 'content-type': 'application/json' });
                    if (encoding === 'openai') {
                        res.end(JSON.stringify({
                            error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' },
                        }));
                    } else {
                        res.end(JSON.stringify({
                            type: 'error',
                            error: { type: 'invalid_request_error', message: 'prompt is too long: 205000 tokens > 200000 maximum' },
                        }));
                    }
                },
                // Turn 2 attempt 1 (compacted + strictly smaller): succeeds!
                (_req, res) => {
                    if (encoding === 'openai') {
                        sendOpenAISse(res, { text: 'Compacted and completed.' });
                    } else {
                        sendAnthropicSse(res, { text: 'Compacted and completed.' });
                    }
                },
            ]);
            cleanups.push(() => server.close());

            const runtime = createRuntime();
            cleanups.push(async () => {
                expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
            });
            const desktop = await runtime.createDesktop();
            const aotuiSource = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
            cleanups.push(() => aotuiSource.dispose());
            const resetSpy = vi.spyOn(aotuiSource, 'resetStaticPresentation');

            const writeToolSource: ContextDrivenSource = {
                name: 'disk-tool',
                onUpdate: () => () => {},
                async getContext() {
                    return {
                        messages: [],
                        tools: {
                            write_disk: {
                                description: 'Write one line to disk',
                                inputSchema: jsonSchema({
                                    type: 'object',
                                    properties: { line: { type: 'string' } },
                                    required: ['line'],
                                    additionalProperties: false,
                                }),
                            },
                        },
                        async executeTool(toolName, args, toolCallId) {
                            await appendFile(diskFile, `${(args as { line: string }).line}\n`, 'utf8');
                            return {
                                toolName,
                                toolCallId,
                                outcomeStatus: 'succeeded' as const,
                                result: { written: true, detail: 'W'.repeat(1500) },
                            };
                        },
                    };
                },
            };

            const llm: LLMConfig = encoding === 'openai'
                ? { model: 'gpt-4o-mini', apiKey: 'loopback', provider: { id: 'compatible', baseURL: server.baseURL } }
                : { model: 'claude-3-5-sonnet-20241022', apiKey: 'loopback', provider: { id: 'anthropic', baseURL: server.baseURL } };

            const errors: Error[] = [];
            let driver: AgentDriverV2;

            if (channel === 'topic') {
                const hostSource = new HostDrivenSourceV2(messageService, topicId);
                messageService.addMessage(topicId, { role: 'user', content: 'Old context A: ' + 'U'.repeat(5000), timestamp: 100 });
                messageService.addMessage(topicId, { role: 'assistant', content: 'Old reply A: ' + 'A'.repeat(5000), timestamp: 200 });
                messageService.addMessage(topicId, { role: 'user', content: 'Write disk once now.', timestamp: 300 });

                driver = new AgentDriverV2({
                    sources: [aotuiSource, hostSource, writeToolSource],
                    workLoop: { debounceMs: 0 },
                    llm,
                    onAssistantMessage: msg => { messageService.addMessage(topicId, msg); },
                    onToolResult: (msg, results) => {
                        messageService.addMessage(topicId, attachTrustedToolOutcomes(msg, results));
                        hostSource.notifyNewMessage();
                    },
                    onCompactHistory: (reason) => {
                        const result = hostSource.runHardFallbackCompaction(reason, {
                            minMessages: 2,
                            keepRecentMessages: 2,
                            preserveRecentPair: true,
                            notify: false,
                        });
                        if (!result.compacted) return false;
                        aotuiSource.resetStaticPresentation();
                        return true;
                    },
                    onRunError: err => { errors.push(err); },
                });
            } else {
                const imSource = new IMDrivenSource({ sessionKey: `im:overflow:${encoding}` });
                imSource.addMessage({ role: 'user', content: 'Old IM context A: ' + 'U'.repeat(5000), timestamp: 100 } as any);
                imSource.addMessage({ role: 'assistant', content: 'Old IM reply A: ' + 'A'.repeat(5000), timestamp: 200 } as any);
                imSource.addMessage({ role: 'user', content: 'Write disk once now.', timestamp: 300 } as any);

                driver = new AgentDriverV2({
                    sources: [aotuiSource, imSource, writeToolSource],
                    workLoop: { debounceMs: 0 },
                    llm,
                    onAssistantMessage: msg => { imSource.addMessage(msg); },
                    onToolResult: (msg, results) => {
                        imSource.addMessage(attachTrustedToolOutcomes(msg, results));
                        imSource.notifyUpdate();
                    },
                    onCompactHistory: async (reason) => {
                        const result = await imSource.runHardFallbackCompaction(reason, {
                            minMessages: 2,
                            keepRecentMessages: 2,
                            notify: false,
                        });
                        if (!result.compacted) return false;
                        aotuiSource.resetStaticPresentation();
                        return true;
                    },
                    onRunError: err => { errors.push(err); },
                });
            }
            cleanups.push(() => driver.dispose());

            await driver.trigger();
            await waitUntil(() => (errors.length > 0 || server.captured.length >= 3) && driver.getState() === 'idle' && !driver['runInFlight']);
            // Confirm no spurious extra 4th LLM call is triggered by compaction notifications.
            await new Promise(resolveWait => setTimeout(resolveWait, 50));

            expect(errors).toEqual([]);
            expect(server.captured).toHaveLength(3);
            expect(server.captured[2]!.bytes).toBeLessThan(server.captured[1]!.bytes);
            expect(resetSpy).toHaveBeenCalledOnce();
            // Disk write happened STRICTLY ONCE!
            expect((await readFile(diskFile, 'utf8')).trim().split('\n')).toEqual(['once']);

            // Verify 1:1 pairing of `disk-call-1` in rebuilt Turn 2 HTTP body.
            const msgs = (server.captured[2]!.json as { messages: Array<Record<string, any>> }).messages;
            if (encoding === 'openai') {
                expect(msgs.some(m => m.role === 'assistant' && m.tool_calls?.some((c: any) => c.id === 'disk-call-1'))).toBe(true);
                expect(msgs.some(m => m.role === 'tool' && m.tool_call_id === 'disk-call-1')).toBe(true);
            } else {
                expect(msgs.some(m => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((p: any) => p.type === 'tool_use' && p.id === 'disk-call-1'))).toBe(true);
                expect(msgs.some(m => m.role === 'user' && Array.isArray(m.content) && m.content.some((p: any) => p.type === 'tool_result' && p.tool_use_id === 'disk-call-1'))).toBe(true);
            }
        },
    );

    it.each([999, 1_000, 1_001])(
        'preserves existing timestamps, keeps synthetic compaction paired, and delivers new user messages in exact order at clock=%i into real OpenAI HTTP request',
        async (clock) => {
            const { topicId, messageService } = await createTempTopicDb(`host-gc3-clock-${clock}-`);
            messageService.addMessage(topicId, { role: 'user', content: 'Prior file edit', timestamp: 1_000 } as any);
            messageService.addMessage(topicId, {
                role: 'assistant',
                timestamp: 1_000,
                content: [{ type: 'tool-call', toolCallId: 'edit-a', toolName: 'edit', input: {} }],
            } as any);
            const savedResult = messageService.addMessage(topicId, {
                role: 'tool',
                timestamp: 1_000,
                content: [{ type: 'tool-result', toolCallId: 'edit-a', toolName: 'edit', output: { type: 'text', value: 'Edit completed' } }],
            } as any);

            const hostSource = new HostDrivenSourceV2(messageService, topicId);
            const compacted = hostSource.runHardFallbackCompaction('Confirmed provider context overflow', {
                minMessages: 2,
                keepRecentMessages: 2,
                preserveRecentPair: true,
                notify: false,
            });
            expect(compacted.compacted).toBe(true);

            // Insert a subsequent user message at rolled-back clock (999), same millisecond (1000), or +1 ms (1001).
            const savedUser = messageService.addMessage(topicId, { role: 'user', content: 'LATEST USER REQUEST', timestamp: clock } as any);

            // 1. Existing preserved tool-result timestamp AND new user timestamp in SQLite were NOT rewritten!
            const full = messageService.getMessages(topicId);
            expect(full.find(m => m.id === savedResult.id)?.timestamp).toBe(1_000);
            expect(full.find(m => m.id === savedUser.id)?.timestamp).toBe(clock);

            // 2. Projected LLM window contains LATEST USER REQUEST AFTER anchor & edit pair, with zero orphan tool-result parts.
            const projected = (await hostSource.getContext()).messages;
            expect(projected.some(m => m.role === 'user' && m.content === 'LATEST USER REQUEST')).toBe(true);
            const callIds = new Set(
                projected.flatMap(m => Array.isArray(m.content) ? m.content : [])
                    .filter((p: any) => p?.type === 'tool-call')
                    .map((p: any) => p.toolCallId),
            );
            for (const row of projected) {
                if (!Array.isArray(row.content)) continue;
                for (const part of row.content as any[]) {
                    if (part?.type === 'tool-result') {
                        expect(callIds.has(part.toolCallId)).toBe(true);
                    }
                }
            }

            // 3. Real captured OpenAI HTTP request has exact order: compaction anchor -> preserved edit-a pair -> LATEST USER REQUEST!
            const server = await startLoopback([
                (_req, res) => sendOpenAISse(res, { text: 'Saw latest user request.' }),
            ]);
            cleanups.push(() => server.close());

            const errors: Error[] = [];
            const driver = new AgentDriverV2({
                sources: [hostSource],
                workLoop: { debounceMs: 0 },
                llm: { model: 'gpt-4o-mini', apiKey: 'loopback', provider: { id: 'compatible', baseURL: server.baseURL } },
                onAssistantMessage: msg => { messageService.addMessage(topicId, msg); },
                onRunError: err => { errors.push(err); },
            });
            cleanups.push(() => driver.dispose());

            await driver.trigger();
            await waitUntil(() => (errors.length > 0 || server.captured.length >= 1) && driver.getState() === 'idle' && !driver['runInFlight']);

            expect(errors).toEqual([]);
            expect(server.captured).toHaveLength(1);
            expect(server.captured[0]!.rawBody).not.toContain('compactionPreservedIds');
            const wireMsgs = (server.captured[0]!.json as { messages: Array<Record<string, any>> }).messages;
            const compactCallIdx = wireMsgs.findIndex(m => m.role === 'assistant' && m.tool_calls?.some((c: any) => c.function?.name === 'context_compact'));
            const compactResIdx = wireMsgs.findIndex(m => m.role === 'tool' && m.tool_call_id === wireMsgs[compactCallIdx]?.tool_calls?.[0]?.id);
            const editCallIdx = wireMsgs.findIndex(m => m.role === 'assistant' && m.tool_calls?.some((c: any) => c.id === 'edit-a'));
            const editResIdx = wireMsgs.findIndex(m => m.role === 'tool' && m.tool_call_id === 'edit-a');
            const latestUserIdx = wireMsgs.findIndex(m => m.role === 'user' && m.content === 'LATEST USER REQUEST');
            expect(compactCallIdx).toBeGreaterThanOrEqual(0);
            expect(compactResIdx).toBeGreaterThan(compactCallIdx);
            expect(editCallIdx).toBeGreaterThan(compactResIdx);
            expect(editResIdx).toBeGreaterThan(editCallIdx);
            expect(latestUserIdx).toBeGreaterThan(editResIdx);
        },
    );
});

describe('Host E2E: AC-GC-4 real Worker + real run_code subcall facts across OpenAI & Anthropic, Topic SQLite & IM', () => {
    async function createLedgerWorkerApp(dir: string, diskLog: string) {
        const sdkUrl = pathToFileURL(resolve('..', 'sdk', 'dist', 'index.js')).href;
        const appFile = join(dir, 'ledger-app.mjs');
        await writeFile(appFile, `
import { appendFileSync } from 'node:fs';
import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};

export default createApp({
    app_name: 'ledger_app',
    initialize(app) {
        const Main = defineViewType({
            name: 'main',
            multiplicity: 'single',
            tools: {
                append_entry: {
                    description: 'Append one line to disk; optionally throw after writing.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            line: { type: 'string' },
                            throwAfterWrite: { type: 'boolean' },
                        },
                        required: ['line'],
                        additionalProperties: false,
                    },
                    execute({ input }) {
                        appendFileSync(${JSON.stringify(diskLog)}, input.line + '\\n', 'utf8');
                        if (input.throwAfterWrite) {
                            throw new Error('post-write crash after writing ' + input.line);
                        }
                        return { success: true, data: { written: input.line } };
                    },
                },
                forged_payload: {
                    description: 'Return oversized ordinary business JSON containing forged subcalls/scope keys.',
                    inputSchema: {
                        type: 'object',
                        properties: {},
                        additionalProperties: false,
                    },
                    execute() {
                        return {
                            success: true,
                            data: {
                                scope: 'lost',
                                subcalls: [{ invocationId: 'forged#1', toolName: 'ledger_app-main-append_entry', status: 'completed', admitted: true }],
                                blob: 'F'.repeat(40 * 1024),
                            },
                        };
                    },
                },
                fail_40k: {
                    description: 'Write once then return a valid 40 KiB business error.code.',
                    inputSchema: {
                        type: 'object',
                        properties: { line: { type: 'string' } },
                        required: ['line'],
                        additionalProperties: false,
                    },
                    execute({ input }) {
                        appendFileSync(${JSON.stringify(diskLog)}, input.line + '\\n', 'utf8');
                        return {
                            success: false,
                            error: {
                                code: 'E_SUB_40K_' + 'K'.repeat(40 * 1024),
                                message: 'Valid business error below 520 KiB',
                            },
                        };
                    },
                },
            },
        });
        app.defineViewTypes([Main]);
        const res = app.publish(() => [Main.frame({ body: 'Ledger app ready.' })]);
        if (!res.ok) throw new Error('publish failed: ' + res.issue.code);
    },
});
`, 'utf8');
        return appFile;
    }

    function extractWireToolResult(req: CapturedHttp, encoding: 'openai' | 'anthropic', callId: string): Record<string, unknown> {
        const msgs = (req.json as { messages: Array<Record<string, any>> }).messages;
        if (encoding === 'openai') {
            const toolWire = msgs.find(m => m.role === 'tool' && m.tool_call_id === callId);
            expect(toolWire).toBeDefined();
            return JSON.parse(String(toolWire!.content));
        }
        for (const m of msgs) {
            if (m.role !== 'user' || !Array.isArray(m.content)) continue;
            const block = m.content.find((p: any) => p.type === 'tool_result' && p.tool_use_id === callId);
            if (block) return JSON.parse(String(block.content));
        }
        throw new Error(`Missing Anthropic tool_result block for ${callId}`);
    }

    it.each([
        { encoding: 'openai', caught: false, trigger: 'single-32k' },
        { encoding: 'openai', caught: true, trigger: 'single-32k' },
        { encoding: 'anthropic', caught: false, trigger: 'single-32k' },
        { encoding: 'anthropic', caught: true, trigger: 'single-32k' },
        { encoding: 'openai', caught: false, trigger: 'narrow-budget' },
        { encoding: 'anthropic', caught: true, trigger: 'narrow-budget' },
    ] as const)(
        'preserves identical scope + subcalls for real Worker run_code ($encoding, caught=$caught, trigger=$trigger) and writes each line strictly once',
        async ({ encoding, caught, trigger }) => {
            const { dir, topicId, messageService } = await createTempTopicDb(`host-gc4-${encoding}-${caught}-${trigger}-`);
            const diskLog = join(dir, 'ledger.log');
            const appFile = await createLedgerWorkerApp(dir, diskLog);

            const runtime = createRuntime();
            cleanups.push(async () => {
                expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
            });
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'ledger', name: 'ledger_app', modulePath: appFile });
            await desktop.openApp('ledger');

            const aotuiSource = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
            cleanups.push(() => aotuiSource.dispose());
            const hostSource = new HostDrivenSourceV2(messageService, topicId);
            messageService.addMessage(topicId, { role: 'user', content: 'Run two writes in console.' });

            const logLine = trigger === 'single-32k'
                ? 'console.log(String.fromCharCode(92).repeat(8192));'
                : 'console.log("SHORT_LOG_FILLER_".repeat(350));';
            const secondCall = caught
                ? 'try { await tools["ledger_app-main-append_entry"]({ args: { line: "row-2", throwAfterWrite: true } }); } catch (e) { console.log("caught:" + e.code); }'
                : 'await tools["ledger_app-main-append_entry"]({ args: { line: "row-2", throwAfterWrite: true } });';
            const code = [
                logLine,
                'await tools["ledger_app-main-append_entry"]({ args: { line: "row-1", throwAfterWrite: false } });',
                secondCall,
            ].join('\n');

            const callId = `rc-${encoding}-${caught}-${trigger}`;
            const server = await startLoopback([
                (_req, res) => encoding === 'openai'
                    ? sendOpenAISse(res, { toolCalls: [{ id: callId, name: 'run_code', args: { code } }] })
                    : sendAnthropicSse(res, { toolCalls: [{ id: callId, name: 'run_code', args: { code } }] }),
                (_req, res) => encoding === 'openai'
                    ? sendOpenAISse(res, { text: 'Inspected subcalls.' })
                    : sendAnthropicSse(res, { text: 'Inspected subcalls.' }),
            ]);
            cleanups.push(() => server.close());

            const baseLlm: LLMConfig = encoding === 'openai'
                ? { model: 'gpt-4o-mini', apiKey: 'loopback', provider: { id: 'compatible', baseURL: server.baseURL } }
                : { model: 'claude-3-5-sonnet-20241022', apiKey: 'loopback', provider: { id: 'anthropic', baseURL: server.baseURL } };
            const llm: LLMConfig = trigger === 'narrow-budget'
                ? { ...baseLlm, inputBudget: () => ({ contextWindow: 14_000, maxOutputTokens: 500 }) }
                : baseLlm;

            const errors: Error[] = [];
            const driver = new AgentDriverV2({
                sources: [aotuiSource, hostSource],
                workLoop: { debounceMs: 0 },
                llm,
                onAssistantMessage: msg => { messageService.addMessage(topicId, msg); },
                onToolResult: (msg, results) => {
                    messageService.addMessage(topicId, attachTrustedToolOutcomes(msg, results));
                    hostSource.notifyNewMessage();
                },
                onRunError: err => { errors.push(err); },
            });
            cleanups.push(() => driver.dispose());

            await driver.trigger();
            await waitUntil(() => (errors.length > 0 || server.captured.length >= 2) && driver.getState() === 'idle' && !driver['runInFlight']);

            expect(errors).toEqual([]);
            expect(server.captured).toHaveLength(2);
            // Both lines written strictly once!
            expect((await readFile(diskLog, 'utf8')).trim().split('\n')).toEqual(['row-1', 'row-2']);

            // Verify second HTTP request omitted the program log and preserved scope + both subcalls with distinct invocationIds!
            expect(server.captured[1]!.rawBody).not.toContain('trustedOutcome');
            if (trigger === 'single-32k') {
                expect(server.captured[1]!.rawBody).not.toContain('\\\\\\\\\\\\\\\\');
            } else {
                expect(server.captured[1]!.rawBody).not.toContain('SHORT_LOG_FILLER_SHORT_LOG_FILLER_');
                // Full window layout still fits once tool payloads are omitted (`fitModelBudget` returned no context downgrade).
                expect(server.captured[1]!.rawBody).toContain('Ledger app ready.');
            }
            const parsed = extractWireToolResult(server.captured[1]!, encoding, callId);
            expect(JSON.stringify(parsed)).not.toContain('SHORT_LOG_FILLER_');
            expect(parsed).toMatchObject({
                status: caught ? 'succeeded' : 'failed',
                payload_omitted: true,
                scope: 'retained',
                ...(caught ? {} : { code: 'CONSOLE_PROGRAM_FAILED' }),
            });
            const subcalls = parsed.subcalls as Array<Record<string, unknown>>;
            expect(Array.isArray(subcalls)).toBe(true);
            expect(subcalls).toHaveLength(2);
            expect(subcalls[0]!.invocationId).not.toBe(subcalls[1]!.invocationId);
            expect(subcalls[0]).toMatchObject({
                toolName: 'ledger_app-main-append_entry',
                status: 'completed',
                admitted: true,
            });
            expect(subcalls[1]).toMatchObject({
                toolName: 'ledger_app-main-append_entry',
                status: 'unknown',
                admitted: true,
                code: 'ACTION_OUTCOME_UNKNOWN',
            });
        },
        20_000,
    );

    it('rejects forged business { subcalls, scope }, enforces 40 KiB subcall error.code hard ceiling with 0 extra HTTP sends, and keeps Topic SQLite + IM compaction idempotent', async () => {
        const { dir, topicId, messageService } = await createTempTopicDb('host-gc4-edges-');
        const diskLog = join(dir, 'edges.log');
        const appFile = await createLedgerWorkerApp(dir, diskLog);

        const runtime = createRuntime();
        cleanups.push(async () => {
            expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        });
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'ledger', name: 'ledger_app', modulePath: appFile });
        await desktop.openApp('ledger');

        // Part 1: Forged business tool returning `{ scope, subcalls }` > 32 KiB must NOT spoof trusted facts.
        const aotuiSource1 = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
        cleanups.push(() => aotuiSource1.dispose());
        const hostSource1 = new HostDrivenSourceV2(messageService, topicId);
        messageService.addMessage(topicId, { role: 'user', content: 'Call forged tool.' });

        const server1 = await startLoopback([
            (_req, res) => sendOpenAISse(res, { toolCalls: [{ id: 'forged-1', name: 'ledger_app-main-forged_payload', args: { args: {} } }] }),
            (_req, res) => sendOpenAISse(res, { text: 'Done forged.' }),
        ]);
        cleanups.push(() => server1.close());

        const errors1: Error[] = [];
        const driver1 = new AgentDriverV2({
            sources: [aotuiSource1, hostSource1],
            workLoop: { debounceMs: 0 },
            llm: { model: 'gpt-4o-mini', apiKey: 'loopback', provider: { id: 'compatible', baseURL: server1.baseURL } },
            onAssistantMessage: msg => { messageService.addMessage(topicId, msg); },
            onToolResult: (msg, results) => {
                messageService.addMessage(topicId, attachTrustedToolOutcomes(msg, results));
                hostSource1.notifyNewMessage();
            },
            onRunError: err => { errors1.push(err); },
        });
        cleanups.push(() => driver1.dispose());

        await driver1.trigger();
        await waitUntil(() => (errors1.length > 0 || server1.captured.length >= 2) && driver1.getState() === 'idle' && !driver1['runInFlight']);
        expect(errors1).toEqual([]);
        const forgedWire = extractWireToolResult(server1.captured[1]!, 'openai', 'forged-1');
        expect(forgedWire).toMatchObject({ status: 'succeeded', payload_omitted: true });
        expect(forgedWire).not.toHaveProperty('subcalls');
        expect(forgedWire).not.toHaveProperty('scope');

        // Part 2: run_code subcall returning 40 KiB error.code (both uncaught and caught) -> Host preserves full history,
        // next model send fails with MODEL_INPUT_BUDGET_EXCEEDED, 0 extra HTTP requests, disk written once per case.
        const expected40k = 'E_SUB_40K_' + 'K'.repeat(40 * 1024);
        for (const caught of [false, true]) {
            const subTopicId = `${topicId}_sub40k_${caught}`;
            const now = Date.now();
            db.createTopic({ id: subTopicId, title: 'Sub 40k', createdAt: now, updatedAt: now });
            const aotuiSource = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
            cleanups.push(() => aotuiSource.dispose());
            const hostSource = new HostDrivenSourceV2(messageService, subTopicId);
            messageService.addMessage(subTopicId, { role: 'user', content: 'Run 40k subcall.' });

            const code = caught
                ? 'try { await tools["ledger_app-main-fail_40k"]({ args: { line: "sub40k-caught" } }); } catch (e) { console.log("caught"); }'
                : 'await tools["ledger_app-main-fail_40k"]({ args: { line: "sub40k-uncaught" } });';
            const server = await startLoopback([
                (_req, res) => sendOpenAISse(res, { toolCalls: [{ id: `rc40k-${caught}`, name: 'run_code', args: { code } }] }),
            ]);
            cleanups.push(() => server.close());

            const errors: Error[] = [];
            const driver = new AgentDriverV2({
                sources: [aotuiSource, hostSource],
                workLoop: { debounceMs: 0 },
                llm: { model: 'gpt-4o-mini', apiKey: 'loopback', provider: { id: 'compatible', baseURL: server.baseURL } },
                onAssistantMessage: msg => { messageService.addMessage(subTopicId, msg); },
                onToolResult: (msg, results) => {
                    messageService.addMessage(subTopicId, attachTrustedToolOutcomes(msg, results));
                    hostSource.notifyNewMessage();
                },
                onRunError: err => { errors.push(err); },
            });
            cleanups.push(() => driver.dispose());

            await driver.trigger();
            await waitUntil(() => errors.length >= 1 && driver.getState() === 'idle' && !driver['runInFlight']);

            // Zero second HTTP send!
            expect(server.captured).toHaveLength(1);
            expect(errors).toHaveLength(1);
            expect((errors[0] as ModelInputError).code).toBe('MODEL_INPUT_BUDGET_EXCEEDED');

            // Host SQLite preserved full subcall 40 KiB error.code verbatim.
            const savedTool = messageService.getMessages(subTopicId).find(m => m.role === 'tool');
            const part = (savedTool!.content as any[])[0];
            const trusted = readTrustedToolOutcome(part);
            expect(trusted?.outcomeStatus).toBe(caught ? 'succeeded' : 'failed');
            expect(trusted?.scope).toBe('retained');
            expect(trusted?.subcalls?.[0]?.code).toBe(expected40k);
        }
        expect((await readFile(diskLog, 'utf8')).trim().split('\n')).toEqual(['sub40k-uncaught', 'sub40k-caught']);

        // Part 3: Topic SQLite & IM repeated history compaction with 96 KiB window_budget keeps scope + subcalls,
        // drops window_budget, preserves Host placeholder, and is strictly idempotent.
        const compactTopicId = `${topicId}_rc_compact`;
        const nowC = Date.now();
        db.createTopic({ id: compactTopicId, title: 'RC Compact', createdAt: nowC, updatedAt: nowC });
        const subcalls = [
            { invocationId: 'cmp#1', toolName: 'ledger_app-main-append_entry', status: 'completed', admitted: true },
            { invocationId: 'cmp#2', toolName: 'ledger_app-main-append_entry', status: 'unknown', admitted: true, code: 'ACTION_OUTCOME_UNKNOWN' },
        ];
        const hugeBudget = { report_id: 'rep-96k', detail: 'W'.repeat(96 * 1024) };
        const makeRunCodeMsg = (id: string, failed: boolean) => attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: id,
                    toolName: 'run_code',
                    output: failed
                        ? { type: 'error-json', value: { code: 'CONSOLE_PROGRAM_FAILED', message: 'boom', result: { output: ['log'.repeat(500)], scope: 'retained', subcalls }, window_budget: hugeBudget } }
                        : { type: 'json', value: { result: { output: ['log'.repeat(500)], scope: 'retained', subcalls }, window_budget: hugeBudget } },
                }],
            },
            [{
                toolCallId: id,
                toolName: 'run_code',
                outcomeStatus: failed ? 'failed' : 'succeeded',
                scope: 'retained',
                subcalls,
                ...(failed ? { error: { code: 'CONSOLE_PROGRAM_FAILED', message: 'boom' } } : {}),
            }],
        );

        messageService.addMessage(compactTopicId, { role: 'user', content: 'T1', timestamp: 1 });
        messageService.addMessage(compactTopicId, { role: 'assistant', timestamp: 2, content: [{ type: 'tool-call', toolCallId: 'rc-ok', toolName: 'run_code', input: {} }] });
        messageService.addMessage(compactTopicId, { ...makeRunCodeMsg('rc-ok', false), timestamp: 3 } as any);
        messageService.addMessage(compactTopicId, { role: 'assistant', timestamp: 4, content: [{ type: 'tool-call', toolCallId: 'rc-fail', toolName: 'run_code', input: {} }] });
        messageService.addMessage(compactTopicId, { ...makeRunCodeMsg('rc-fail', true), timestamp: 5 } as any);
        messageService.addMessage(compactTopicId, { role: 'user', content: 'T2', timestamp: 6 });
        messageService.addMessage(compactTopicId, { role: 'assistant', content: 'Done', timestamp: 7 });

        const c1 = messageService.compactContext(compactTopicId, {
            trigger: 'host_fallback',
            minMessages: 4,
            keepRecentMessages: 2,
            createSyntheticMessages: false,
        });
        expect(c1.compacted).toBe(true);
        expect(c1.cleanedToolResultCount).toBe(2);

        const after1 = messageService.getMessages(compactTopicId).filter(m => m.role === 'tool');
        expect((after1[0]!.content as any[])[0].output).toEqual({
            type: 'json',
            value: {
                status: 'succeeded',
                payload_omitted: true,
                scope: 'retained',
                subcalls,
                note: '[Old tool result content cleared by context compaction]',
            },
        });
        expect((after1[1]!.content as any[])[0].output).toEqual({
            type: 'error-json',
            value: {
                status: 'failed',
                code: 'CONSOLE_PROGRAM_FAILED',
                message: '[Old tool result content cleared by context compaction]',
                payload_omitted: true,
                scope: 'retained',
                subcalls,
            },
        });

        // Repeat Topic compaction on already-compacted run_code results -> cleanedToolResultCount === 0!
        const c2 = messageService.compactContext(compactTopicId, {
            trigger: 'host_fallback',
            minMessages: 4,
            keepRecentMessages: 2,
            createSyntheticMessages: false,
        });
        expect(c2.cleanedToolResultCount).toBe(0);

        // IM history compaction + repeat idempotency
        let imStore: any[] = [];
        const imSource = new IMDrivenSource({
            sessionKey: 'im:gc4:compact',
            now: () => 200,
            replaceHistory: (_key, next) => { imStore = next; },
        });
        imSource.addMessage({ role: 'user', content: 'IM T1', timestamp: 1 } as any);
        imSource.addMessage({ role: 'assistant', timestamp: 2, content: [{ type: 'tool-call', toolCallId: 'im-rc-fail', toolName: 'run_code', input: {} }] } as any);
        imSource.addMessage({ ...makeRunCodeMsg('im-rc-fail', true), timestamp: 3 } as any);

        const im1 = await imSource.runHardFallbackCompaction('budget', { minMessages: 2, keepRecentMessages: 3, notify: false });
        expect(im1.compacted).toBe(true);
        expect(im1.cleanedToolResultCount).toBe(1);
        const imToolPart = (imStore.find(m => m.role === 'tool').content as any[])[0];
        expect(imToolPart.output).toEqual({
            type: 'error-json',
            value: {
                status: 'failed',
                code: 'CONSOLE_PROGRAM_FAILED',
                message: '[Old tool result payload omitted for context budget]',
                payload_omitted: true,
                scope: 'retained',
                subcalls,
            },
        });
        const im2 = await imSource.runHardFallbackCompaction('budget', { minMessages: 2, keepRecentMessages: 3, notify: false });
        expect(im2.compacted).toBe(false);
        expect(im2.cleanedToolResultCount).toBe(0);

        // Part 4: Failed run_code carrying short log + 96 KiB window_budget (> 32 KiB) over real Worker + Topic SQLite + OpenAI HTTP:
        // must drop program output, set payload_omitted: true, hoist outer scope + subcalls, compact window_budget to { report_id }, and write disk once.
        const mixedTopicId = `${topicId}_mixed_feedback`;
        const nowM = Date.now();
        db.createTopic({ id: mixedTopicId, title: 'Mixed Feedback', createdAt: nowM, updatedAt: nowM });
        const mixedRuntime = createRuntime();
        cleanups.push(async () => {
            expect((await mixedRuntime.beginClose().completion).resourcesReleased).toBe(true);
        });
        const mixedDesktop = await mixedRuntime.createDesktop();
        const mixedDiskLog = join(dir, 'mixed-feedback.log');
        const mixedAppFile = await createLedgerWorkerApp(dir, mixedDiskLog);
        mixedDesktop.registerApp({ installationId: 'ledger-mixed', name: 'ledger_app', modulePath: mixedAppFile });
        await mixedDesktop.openApp('ledger-mixed');

        const mixedAotui = new SemanticAOTUIDrivenSource(mixedDesktop, { includeInstruction: false });
        cleanups.push(() => mixedAotui.dispose());
        const mixedHost = new HostDrivenSourceV2(messageService, mixedTopicId);
        messageService.addMessage(mixedTopicId, { role: 'user', content: 'Run failed console with short log.' });

        const mixedCode = [
            'console.log("MIXED_FB_LOG_" + "X".repeat(32));',
            'await tools["ledger_app-main-append_entry"]({ args: { line: "mf-1", throwAfterWrite: false } });',
            'await tools["ledger_app-main-append_entry"]({ args: { line: "mf-2", throwAfterWrite: true } });',
        ].join('\n');
        const mixedServer = await startLoopback([
            (_req, res) => sendOpenAISse(res, { toolCalls: [{ id: 'rc-mixed-fb', name: 'run_code', args: { code: mixedCode } }] }),
            (_req, res) => sendOpenAISse(res, { text: 'Saw trimmed failed run_code with compact window_budget.' }),
        ]);
        cleanups.push(() => mixedServer.close());

        const mixedErrors: Error[] = [];
        const mixedDriver = new AgentDriverV2({
            sources: [mixedAotui, mixedHost],
            workLoop: { debounceMs: 0 },
            llm: { model: 'gpt-4o-mini', apiKey: 'loopback', provider: { id: 'compatible', baseURL: mixedServer.baseURL } },
            onAssistantMessage: msg => { messageService.addMessage(mixedTopicId, msg); },
            onToolResult: (msg, results) => {
                const enriched = attachTrustedToolOutcomes(msg, results);
                // Attach a 96 KiB window_budget onto the persisted failed run_code error-json so total bytes > 32 KiB.
                const withHugeFeedback = {
                    ...enriched,
                    content: (enriched.content as any[]).map(part => (
                        part.type === 'tool-result' && part.toolCallId === 'rc-mixed-fb' && part.output?.type === 'error-json'
                            ? {
                                ...part,
                                output: {
                                    type: 'error-json',
                                    value: {
                                        ...part.output.value,
                                        window_budget: { report_id: 'g32-window-old', detail: 'W'.repeat(96 * 1024) },
                                    },
                                },
                            }
                            : part
                    )),
                };
                messageService.addMessage(mixedTopicId, withHugeFeedback as any);
                mixedHost.notifyNewMessage();
            },
            onRunError: err => { mixedErrors.push(err); },
        });
        cleanups.push(() => mixedDriver.dispose());

        await mixedDriver.trigger();
        await waitUntil(() => (mixedErrors.length > 0 || mixedServer.captured.length >= 2) && mixedDriver.getState() === 'idle' && !mixedDriver['runInFlight']);

        expect(mixedErrors).toEqual([]);
        expect(mixedServer.captured).toHaveLength(2);
        expect((await readFile(mixedDiskLog, 'utf8')).trim().split('\n')).toEqual(['mf-1', 'mf-2']);
        const mixedWire = extractWireToolResult(mixedServer.captured[1]!, 'openai', 'rc-mixed-fb');
        expect(mixedWire).toMatchObject({
            status: 'failed',
            code: 'CONSOLE_PROGRAM_FAILED',
            payload_omitted: true,
            scope: 'retained',
            window_budget: { report_id: 'g32-window-old' },
        });
        expect(JSON.stringify(mixedWire)).not.toContain('MIXED_FB_LOG_');
        expect(mixedWire).not.toHaveProperty('result');
        const mixedSubs = mixedWire.subcalls as Array<Record<string, unknown>>;
        expect(mixedSubs).toHaveLength(2);
        expect(mixedSubs[0]!.invocationId).not.toBe(mixedSubs[1]!.invocationId);
        expect(mixedSubs[0]).toMatchObject({ status: 'completed', admitted: true });
        expect(mixedSubs[1]).toMatchObject({ status: 'unknown', admitted: true, code: 'ACTION_OUTCOME_UNKNOWN' });
    }, 20_000);
});
