import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonSchema, toolModelMessageSchema, type ModelMessage } from 'ai';
import { anthropic } from '@ai-sdk/anthropic';
import { fixtureProvider, watchUntil } from '../../../tests/fixtures/batch-two-support.mjs';
import { CLAUDE, REGEX_SEARCH, claudeTurn, failedToolSearch, wireBlocks } from '../../../tests/fixtures/claude-tool-search.mjs';
import {
    AgentDriverV2,
    attachTrustedToolOutcomes,
    compactToolResultPartForHistory,
    MAX_MODEL_TOOL_RESULT_BYTES,
    ModelInputError,
    NEUTRAL_TOOL_RESULT_OMITTED,
    readTrustedToolOutcome,
    type ContextDrivenSource,
    type DrivenSourceContext,
    type LLMConfig,
    type MessageWithTimestamp,
} from '../../src/index.js';
import {
    applyToolResultBudget,
    measureSingleToolResultBytes,
    stripInternalProviderOptions,
    trimToolResultPart,
} from '../../src/core/tool-result-budget.js';
import { LLMClient } from '../../src/core/llm-client.js';

interface CapturedHttp {
    readonly path: string;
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
                path: req.url ?? '/',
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
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected numeric port');
    const baseURL = `http://127.0.0.1:${address.port}/v1`;
    return {
        baseURL,
        captured,
        close: () => new Promise<void>(resolve => server.close(() => resolve())),
    };
}

function sendOpenAISse(
    res: ServerResponse,
    spec: { text?: string; toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }> },
) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (spec.toolCalls?.length) {
        const chunk = {
            id: 'chatcmpl-test',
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
            id: 'chatcmpl-test',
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
            id: 'msg_test',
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
            usage: { output_tokens: 12 },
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

async function waitUntil(check: () => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!check()) {
        if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
        await cleanup();
    }
    vi.restoreAllMocks();
});

const basicToolSchema = jsonSchema({
    type: 'object',
    properties: { tag: { type: 'string' } },
    required: ['tag'],
    additionalProperties: false,
});

describe('tool-result-budget unit fidelity (AC-GC-2)', () => {
    it('preserves trusted outcomes and exact error codes and keeps unattributed results neutral', () => {
        // 1. Trusted succeeded whose business payload mischievously contains `{ success: false }`.
        const trickySuccessMsg = attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: 'c1',
                    toolName: 'biz_tool',
                    output: { type: 'json', value: { success: false, blob: 'x'.repeat(50_000) } },
                }],
            },
            [{ toolCallId: 'c1', toolName: 'biz_tool', outcomeStatus: 'succeeded', result: { success: false } }],
        );
        const trimmedSuccess = applyToolResultBudget([trickySuccessMsg], MAX_MODEL_TOOL_RESULT_BYTES);
        const part1 = (trimmedSuccess[0]!.content as any[])[0];
        expect(measureSingleToolResultBytes(part1)).toBeLessThanOrEqual(MAX_MODEL_TOOL_RESULT_BYTES);
        expect(part1.output).toMatchObject({
            type: 'json',
            value: { status: 'succeeded', payload_omitted: true },
        });

        // 2. Trusted failed with huge details & adversarial `data.success: true` keeps exact error.code.
        const failedMsg = attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: 'c2',
                    toolName: 'biz_tool',
                    output: {
                        type: 'error-json',
                        value: { code: 'E_BIZ_CONFLICT', message: 'detail '.repeat(10_000), result: { success: true } },
                    },
                }],
            },
            [{ toolCallId: 'c2', toolName: 'biz_tool', outcomeStatus: 'failed', error: { code: 'E_BIZ_CONFLICT', message: 'x' } }],
        );
        const trimmedFail = applyToolResultBudget([failedMsg], MAX_MODEL_TOOL_RESULT_BYTES);
        const part2 = (trimmedFail[0]!.content as any[])[0];
        expect(measureSingleToolResultBytes(part2)).toBeLessThanOrEqual(MAX_MODEL_TOOL_RESULT_BYTES);
        expect(part2.output).toMatchObject({
            type: 'error-json',
            value: { status: 'failed', code: 'E_BIZ_CONFLICT', payload_omitted: true },
        });

        // 3. Trusted accepted/unknown preserves uncertainty and retryable: false.
        for (const status of ['accepted', 'unknown'] as const) {
            const unconfirmed = attachTrustedToolOutcomes(
                {
                    role: 'tool',
                    content: [{
                        type: 'tool-result',
                        toolCallId: `c-${status}`,
                        toolName: 'biz_tool',
                        output: { type: 'error-json', value: { code: 'E_PENDING', message: 'm'.repeat(50_000) } },
                    }],
                },
                [{ toolCallId: `c-${status}`, toolName: 'biz_tool', outcomeStatus: status, error: { code: 'E_PENDING', message: 'm' } }],
            );
            const trimmed = applyToolResultBudget([unconfirmed], MAX_MODEL_TOOL_RESULT_BYTES);
            const part = (trimmed[0]!.content as any[])[0];
            expect(measureSingleToolResultBytes(part)).toBeLessThanOrEqual(MAX_MODEL_TOOL_RESULT_BYTES);
            expect(part.output).toMatchObject({
                type: 'error-json',
                value: { status, code: 'E_PENDING', retryable: false },
            });
        }

        // 4. 40 KiB error.code is NEVER truncated -> throws MODEL_INPUT_BUDGET_EXCEEDED.
        const hugeCode = 'E_' + 'K'.repeat(40 * 1024);
        const oversizedCodeMsg = attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: 'c40',
                    toolName: 'biz_tool',
                    output: { type: 'error-json', value: { code: hugeCode, message: 'failed' } },
                }],
            },
            [{ toolCallId: 'c40', toolName: 'biz_tool', outcomeStatus: 'failed', error: { code: hugeCode, message: 'failed' } }],
        );
        expect(() => applyToolResultBudget([oversizedCodeMsg], MAX_MODEL_TOOL_RESULT_BYTES))
            .toThrowError(ModelInputError);
        try {
            applyToolResultBudget([oversizedCodeMsg], MAX_MODEL_TOOL_RESULT_BYTES);
        } catch (err) {
            expect((err as ModelInputError).code).toBe('MODEL_INPUT_BUDGET_EXCEEDED');
        }

        // 5. Results without trusted execution metadata keep a neutral omission.
        const unattributedJson = {
            type: 'tool-result' as const,
            toolCallId: 'unattributed-1',
            toolName: 'biz_tool',
            output: { type: 'json' as const, value: { ok: true, big: 'y'.repeat(50_000) } },
        };
        const trimmed = trimToolResultPart(unattributedJson, MAX_MODEL_TOOL_RESULT_BYTES);
        expect(trimmed.output).toEqual({ type: 'text', value: NEUTRAL_TOOL_RESULT_OMITTED });

        const unattributedError = {
            type: 'tool-result' as const,
            toolCallId: 'unattributed-2',
            toolName: 'biz_tool',
            output: { type: 'error-json' as const, value: { code: 'E_SOURCE', message: 'y'.repeat(50_000) } },
        };
        const trimmedError = trimToolResultPart(unattributedError, MAX_MODEL_TOOL_RESULT_BYTES);
        expect(trimmedError.output).toEqual({
            type: 'error-json',
            value: { code: 'E_SOURCE', message: NEUTRAL_TOOL_RESULT_OMITTED },
        });

        // 6. Short succeeded JSON preserves trustedOutcome across multi-turn history compaction.
        const shortSuccess = attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: 'short-1',
                    toolName: 'save_item',
                    output: { type: 'json', value: { saved: true } },
                }],
            },
            [{ toolCallId: 'short-1', toolName: 'save_item', outcomeStatus: 'succeeded', result: { saved: true } }],
        );
        const shortPart = (shortSuccess.content as any[])[0];
        expect(readTrustedToolOutcome(shortPart)).toEqual({ outcomeStatus: 'succeeded' });
        const compacted = compactToolResultPartForHistory(shortPart);
        expect(compacted.changed).toBe(true);
        expect(compacted.part.output).toMatchObject({
            type: 'json',
            value: { status: 'succeeded', payload_omitted: true },
        });

        // 7. stripInternalProviderOptions strips ONLY trustedOutcome and preserves sibling providerOptions.
        const mixedMsg: ModelMessage = {
            role: 'tool',
            content: [{
                type: 'tool-result',
                toolCallId: 'm1',
                toolName: 'search',
                output: { type: 'json', value: { ok: true } },
                providerOptions: {
                    aotui: {
                        trustedOutcome: { outcomeStatus: 'succeeded' },
                        anthropicSearchTools: ['save_note'],
                    },
                },
            }],
        };
        const stripped = stripInternalProviderOptions([mixedMsg]);
        const strippedPart = (stripped[0]!.content as any[])[0];
        expect(strippedPart.providerOptions).toEqual({
            aotui: { anthropicSearchTools: ['save_note'] },
        });

        // 8. REF_INSPECT_TOO_LARGE + large window_budget stays strictly < 2 KiB while preserving report_id.
        const inspectGuardWithBudget: ModelMessage = {
            role: 'tool',
            content: [{
                type: 'tool-result',
                toolCallId: 'call_escaped-keys',
                toolName: 'system-inspect_ref',
                output: {
                    type: 'error-json',
                    value: {
                        code: 'REF_INSPECT_TOO_LARGE',
                        message: 'Direct system-inspect_ref(mode="value") reply exceeds 32 KiB. ' + 'k'.repeat(1200),
                        window_budget: {
                            report_id: 'rep-budget-123',
                            method: 'utf8-bytes',
                            input_available: 20200,
                            output_reserved: 800,
                            complete: { estimated: 23109, margin: 1238, window_bytes: 5264 },
                            presented: { estimated: 15868, margin: 878, window_bytes: 275 },
                            short_by: 2909,
                            mode: 'window_hints',
                            actions: ['system-collapse_view', 'system-collapse_app', 'system-close_app'],
                            page: 1,
                            windows: [{ app_id: 'waveguard', view_id: 'File', full: 5264, presented: 275, presentation: 'hint' }],
                        },
                    },
                },
            }],
        };
        const boundedGuard = applyToolResultBudget([inspectGuardWithBudget], MAX_MODEL_TOOL_RESULT_BYTES);
        const guardPart = (boundedGuard[0]!.content as any[])[0];
        expect(measureSingleToolResultBytes(guardPart)).toBeLessThan(2048);
        expect(guardPart.output).toMatchObject({
            type: 'error-json',
            value: {
                code: 'REF_INSPECT_TOO_LARGE',
                window_budget: { report_id: 'rep-budget-123' },
            },
        });

        // 9. Ordinary business App tool returning business error code `REF_INSPECT_TOO_LARGE` (< 32 KiB)
        // must NOT trigger the < 2 KiB system-inspect_ref guard limit — its full business diagnostic stays intact.
        const bizMsgText = 'BIZ_DETAIL_HEAD_' + 'd'.repeat(4250) + '_BIZ_DETAIL_TAIL';
        const bizSameCodeMsg = attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: 'call_biz_same_code',
                    toolName: 'waveguard-File-action',
                    output: {
                        type: 'error-json',
                        value: {
                            code: 'REF_INSPECT_TOO_LARGE',
                            message: bizMsgText,
                        },
                    },
                }],
            },
            [{
                toolCallId: 'call_biz_same_code',
                toolName: 'waveguard-File-action',
                outcomeStatus: 'failed',
                error: { code: 'REF_INSPECT_TOO_LARGE', message: bizMsgText },
            }],
        );
        const bizPreserved = applyToolResultBudget([bizSameCodeMsg], MAX_MODEL_TOOL_RESULT_BYTES);
        const bizPart = (bizPreserved[0]!.content as any[])[0];
        expect(bizPart.output).toEqual({
            type: 'error-json',
            value: {
                code: 'REF_INSPECT_TOO_LARGE',
                message: bizMsgText,
            },
        });
    });
});

describe('AgentDriverV2 real HTTP capture: 32 KiB independent cap, multi-call pairing, and 1x confirmed overflow rebuild (AC-GC-2 & AC-GC-3)', () => {
    it.each([
        { label: 'without inputBudget configured', inputBudget: undefined },
        { label: 'with ample full-request inputBudget (200k)', inputBudget: () => ({ contextWindow: 200_000, maxOutputTokens: 1024 }) },
    ])('bounds each result and preserves its own outcome when the model reuses a call ID ($label)', async ({ inputBudget }) => {
        const callId = 'request-scoped-id';
        const server = await startLoopback([
            (_req, res) => sendOpenAISse(res, { toolCalls: [{ id: callId, name: 'dump_data', args: { tag: 'current' } }] }),
            (_req, res) => sendOpenAISse(res, { text: 'Received trimmed result.' }),
        ]);
        cleanups.push(() => server.close());

        const history: MessageWithTimestamp[] = [
            { role: 'user', content: 'Earlier request', timestamp: 1 },
            { role: 'assistant', timestamp: 2, content: [{ type: 'tool-call', toolName: 'dump_data', toolCallId: callId, input: { tag: 'previous' } }] },
            { role: 'tool', timestamp: 3, content: [{ type: 'tool-result', toolName: 'dump_data', toolCallId: callId,
                output: { type: 'json', value: { blob: 'A'.repeat(48 * 1024) } } }] },
            { role: 'user', content: 'Fetch data', timestamp: 4 },
        ];
        const newResult = { success: false, blob: 'B'.repeat(48 * 1024) };
        const fittedBatchBytes: number[] = [];
        let ts = 5;
        let executions = 0;
        const listeners = new Set<() => void>();
        const source: ContextDrivenSource = {
            name: 'host',
            onUpdate: cb => { listeners.add(cb); return () => listeners.delete(cb); },
            async getContext() {
                const context: DrivenSourceContext = {
                    messages: history.slice(),
                    tools: { dump_data: { description: 'Dump data', inputSchema: basicToolSchema } },
                    async executeTool(toolName, _args, toolCallId) {
                        executions += 1;
                        return {
                            toolName,
                            toolCallId,
                            outcomeStatus: 'succeeded' as const,
                            result: newResult,
                        };
                    },
                };
                if (inputBudget) context.fitModelBudget = async (measure, includeToolFeedback) => {
                    const measurement = await measure(context);
                    if (includeToolFeedback) fittedBatchBytes.push(measurement.inputBytes);
                    return { measurement };
                };
                return context;
            },
        };

        const errors: Error[] = [];
        const driver = new AgentDriverV2({
            sources: [source],
            workLoop: { debounceMs: 0 },
            llm: {
                model: 'gpt-4o-mini',
                apiKey: 'loopback',
                provider: { id: 'compatible', baseURL: server.baseURL },
                ...(inputBudget ? { inputBudget } : {}),
            },
            onAssistantMessage: msg => { history.push({ ...msg, timestamp: ts++, region: 'session' }); },
            onToolResult: (msg, results) => {
                expect(msg).toEqual({ role: 'tool', content: [{ type: 'tool-result', toolName: 'dump_data', toolCallId: callId,
                    output: { type: 'json', value: newResult } }] });
                history.push({ ...attachTrustedToolOutcomes(msg, results), timestamp: ts++, region: 'session' });
                for (const cb of listeners) cb();
            },
            onRunError: err => { errors.push(err); },
        });
        cleanups.push(() => driver.dispose());

        await driver.trigger();
        await waitUntil(() => server.captured.length >= 2 && driver.getState() === 'idle' && !driver['runInFlight']);

        expect(errors).toEqual([]);
        expect(executions).toBe(1);
        expect(server.captured).toHaveLength(2);

        const toolMessages = (request: CapturedHttp) =>
            (request.json as { messages: Array<Record<string, unknown>> }).messages.filter(message => message.role === 'tool');
        const first = toolMessages(server.captured[0]!);
        const second = toolMessages(server.captured[1]!);
        expect(first).toHaveLength(1);
        expect(first[0]).toMatchObject({ tool_call_id: callId, content: NEUTRAL_TOOL_RESULT_OMITTED });
        expect(second).toHaveLength(2);
        expect(second[0]).toEqual(first[0]);
        const toolWire = second[1]!;
        expect(toolWire.tool_call_id).toBe(callId);
        if (inputBudget) expect(fittedBatchBytes).toEqual([server.captured[1]!.bytes]);
        expect(Buffer.byteLength(JSON.stringify(toolWire), 'utf8')).toBeLessThanOrEqual(MAX_MODEL_TOOL_RESULT_BYTES);
        expect(server.captured[1]!.rawBody).not.toContain('trustedOutcome');
        expect(JSON.parse(String(toolWire!.content))).toMatchObject({
            status: 'succeeded',
            payload_omitted: true,
        });
    });

    it('preserves strict 1:1 tool-call/tool-result pairing when multiple <32 KiB tool results combine past inputLimit', async () => {
        const server = await startLoopback([
            (_req, res) => sendOpenAISse(res, {
                toolCalls: [
                    { id: 'c-1', name: 'read_part', args: { tag: '1' } },
                    { id: 'c-2', name: 'read_part', args: { tag: '2' } },
                    { id: 'c-3', name: 'read_part', args: { tag: '3' } },
                    { id: 'c-4', name: 'read_part', args: { tag: '4' } },
                ],
            }),
            (_req, res) => sendOpenAISse(res, { text: 'All 4 paired.' }),
        ]);
        cleanups.push(() => server.close());

        const history: MessageWithTimestamp[] = [{ role: 'user', content: 'Read 4 chunks', timestamp: 1, region: 'session' }];
        let ts = 2;
        const listeners = new Set<() => void>();
        const source: ContextDrivenSource = {
            name: 'host',
            onUpdate: cb => { listeners.add(cb); return () => listeners.delete(cb); },
            async getContext() {
                return {
                    messages: history.slice(),
                    tools: { read_part: { description: 'Read chunk', inputSchema: basicToolSchema } },
                    async executeTool(toolName, args, toolCallId) {
                        const tag = (args as { tag: string }).tag;
                        if (tag === '3') {
                            return {
                                toolName,
                                toolCallId,
                                outcomeStatus: 'failed' as const,
                                error: { code: 'E_PART_3', message: 'M'.repeat(8 * 1024) },
                            };
                        }
                        return {
                            toolName,
                            toolCallId,
                            outcomeStatus: 'succeeded' as const,
                            result: { tag, payload: 'P'.repeat(8 * 1024) },
                        };
                    },
                };
            },
        };

        const errors: Error[] = [];
        const driver = new AgentDriverV2({
            sources: [source],
            workLoop: { debounceMs: 0 },
            llm: {
                model: 'gpt-4o-mini',
                apiKey: 'loopback',
                provider: { id: 'compatible', baseURL: server.baseURL },
                // 4 * 8 KiB = 32 KiB exceeds 16,000 limit, forcing Step 2 multi-result omission.
                inputBudget: () => ({ contextWindow: 16_000, maxOutputTokens: 512 }),
            },
            onAssistantMessage: msg => { history.push({ ...msg, timestamp: ts++, region: 'session' }); },
            onToolResult: (msg, results) => {
                history.push({ ...attachTrustedToolOutcomes(msg, results), timestamp: ts++, region: 'session' });
                for (const cb of listeners) cb();
            },
            onRunError: err => { errors.push(err); },
        });
        cleanups.push(() => driver.dispose());

        await driver.trigger();
        await waitUntil(() => server.captured.length >= 2 && driver.getState() === 'idle' && !driver['runInFlight']);

        expect(errors).toEqual([]);
        expect(server.captured).toHaveLength(2);
        const secondMsgs = (server.captured[1]!.json as { messages: Array<Record<string, any>> }).messages;
        const assistantCallMsg = secondMsgs.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
        const toolResultMsgs = secondMsgs.filter(m => m.role === 'tool');
        expect(assistantCallMsg!.tool_calls.map((c: any) => c.id)).toEqual(['c-1', 'c-2', 'c-3', 'c-4']);
        expect(toolResultMsgs.map(m => m.tool_call_id)).toEqual(['c-1', 'c-2', 'c-3', 'c-4']);
        expect(JSON.parse(toolResultMsgs[0]!.content)).toMatchObject({ status: 'succeeded', payload_omitted: true });
        expect(JSON.parse(toolResultMsgs[2]!.content)).toMatchObject({ status: 'failed', code: 'E_PART_3' });
    });

    it('fails with MODEL_INPUT_BUDGET_EXCEEDED without sending truncated 40 KiB error.code and executes tool exactly once', async () => {
        const hugeCode = 'E_PRESERVE_' + 'C'.repeat(40 * 1024);
        const server = await startLoopback([
            (_req, res) => sendOpenAISse(res, { toolCalls: [{ id: 'call-40k', name: 'write_once', args: { tag: '40k' } }] }),
        ]);
        cleanups.push(() => server.close());

        const history: MessageWithTimestamp[] = [{ role: 'user', content: 'Run once', timestamp: 1, region: 'session' }];
        let ts = 2;
        let executions = 0;
        const persistedToolMsgs: ModelMessage[] = [];
        const listeners = new Set<() => void>();
        const source: ContextDrivenSource = {
            name: 'host',
            onUpdate: cb => { listeners.add(cb); return () => listeners.delete(cb); },
            async getContext() {
                return {
                    messages: history.slice(),
                    tools: { write_once: { description: 'Write once', inputSchema: basicToolSchema } },
                    async executeTool(toolName, _args, toolCallId) {
                        executions += 1;
                        return {
                            toolName,
                            toolCallId,
                            outcomeStatus: 'failed' as const,
                            error: { code: hugeCode, message: 'Business failed with huge code' },
                        };
                    },
                };
            },
        };

        const errors: Error[] = [];
        const driver = new AgentDriverV2({
            sources: [source],
            workLoop: { debounceMs: 0 },
            llm: {
                model: 'gpt-4o-mini',
                apiKey: 'loopback',
                provider: { id: 'compatible', baseURL: server.baseURL },
            },
            onAssistantMessage: msg => { history.push({ ...msg, timestamp: ts++, region: 'session' }); },
            onToolResult: (msg, results) => {
                const enriched = attachTrustedToolOutcomes(msg, results);
                persistedToolMsgs.push(enriched);
                history.push({ ...enriched, timestamp: ts++, region: 'session' });
                for (const cb of listeners) cb();
            },
            onRunError: err => { errors.push(err); },
        });
        cleanups.push(() => driver.dispose());

        await driver.trigger();
        await waitUntil(() => errors.length >= 1 && driver.getState() === 'idle' && !driver['runInFlight']);

        expect(executions).toBe(1);
        // Only the 1st model request was sent; the 2nd request was blocked locally before any HTTP send!
        expect(server.captured).toHaveLength(1);
        expect(persistedToolMsgs).toHaveLength(1);
        expect(readTrustedToolOutcome((persistedToolMsgs[0]!.content as any[])[0])?.errorCode).toBe(hugeCode);
        expect(errors).toHaveLength(1);
        expect((errors[0] as ModelInputError).code).toBe('MODEL_INPUT_BUDGET_EXCEEDED');
    });

    it.each(['openai', 'anthropic'] as const)(
        'rebuilds and retries at most once on confirmed %s context overflow with strict shrinkage and zero tool re-execution',
        async (encoding) => {
            const tmp = await mkdtemp(join(tmpdir(), `aotui-overflow-${encoding}-`));
            const sideEffectFile = join(tmp, 'writes.log');
            cleanups.push(() => rm(tmp, { recursive: true, force: true }));

            const server = await startLoopback([
                // Turn 1: model issues side-effecting tool call.
                (_req, res) => {
                    if (encoding === 'openai') {
                        sendOpenAISse(res, { toolCalls: [{ id: 'write-1', name: 'append_disk', args: { tag: 'once' } }] });
                    } else {
                        sendAnthropicSse(res, { toolCalls: [{ id: 'write-1', name: 'append_disk', args: { tag: 'once' } }] });
                    }
                },
                // Turn 2 attempt 0: Provider returns confirmed context overflow (HTTP 400).
                (_req, res) => {
                    res.writeHead(400, { 'content-type': 'application/json' });
                    if (encoding === 'openai') {
                        res.end(JSON.stringify({
                            error: {
                                message: 'This model\'s maximum context length is 8192 tokens. Please reduce the length of the messages.',
                                type: 'invalid_request_error',
                                code: 'context_length_exceeded',
                            },
                        }));
                    } else {
                        res.end(JSON.stringify({
                            type: 'error',
                            error: {
                                type: 'invalid_request_error',
                                message: 'prompt is too long: 210000 tokens > 200000 maximum',
                            },
                        }));
                    }
                },
                // Turn 2 attempt 1 (rebuilt & compacted): succeeds!
                (_req, res) => {
                    if (encoding === 'openai') {
                        sendOpenAISse(res, { text: 'Recovered after single rebuild.' });
                    } else {
                        sendAnthropicSse(res, { text: 'Recovered after single rebuild.' });
                    }
                },
            ]);
            cleanups.push(() => server.close());

            let history: MessageWithTimestamp[] = [
                { role: 'user', content: 'Earlier long context: ' + 'H'.repeat(4000), timestamp: 1, region: 'session' },
                { role: 'assistant', content: 'Earlier long reply: ' + 'R'.repeat(4000), timestamp: 2, region: 'session' },
                { role: 'user', content: 'Write the file once now.', timestamp: 3, region: 'session' },
            ];
            let ts = 4;
            let adoptions = 0;
            let releases = 0;
            let compactCalls = 0;
            const listeners = new Set<() => void>();

            const source: ContextDrivenSource = {
                name: 'host',
                onUpdate: cb => { listeners.add(cb); return () => listeners.delete(cb); },
                async getContext() {
                    return {
                        messages: history.slice(),
                        tools: { append_disk: { description: 'Append line to disk', inputSchema: basicToolSchema } },
                        adopt: () => { adoptions += 1; },
                        release: () => { releases += 1; },
                        async executeTool(toolName, args, toolCallId) {
                            await appendFile(sideEffectFile, `write:${(args as { tag: string }).tag}\n`, 'utf8');
                            return {
                                toolName,
                                toolCallId,
                                outcomeStatus: 'succeeded' as const,
                                result: { written: true, detail: 'D'.repeat(2000) },
                            };
                        },
                    };
                },
            };

            const errors: Error[] = [];
            const llm: LLMConfig = encoding === 'openai'
                ? { model: 'gpt-4o-mini', apiKey: 'loopback', provider: { id: 'compatible', baseURL: server.baseURL } }
                : { model: 'claude-3-5-sonnet-20241022', apiKey: 'loopback', provider: { id: 'anthropic', baseURL: server.baseURL } };

            const driver = new AgentDriverV2({
                sources: [source],
                workLoop: { debounceMs: 0 },
                llm,
                onAssistantMessage: msg => { history.push({ ...msg, timestamp: ts++, region: 'session' }); },
                onToolResult: (msg, results) => {
                    history.push({ ...attachTrustedToolOutcomes(msg, results), timestamp: ts++, region: 'session' });
                    for (const cb of listeners) cb();
                },
                onCompactHistory: () => {
                    compactCalls += 1;
                    // Compact older turns while keeping the latest paired assistant(tool-call) + tool(tool-result).
                    history = [
                        { role: 'user', content: 'Compacted summary.', timestamp: 1, region: 'session' },
                        ...history.slice(-2),
                    ];
                    return true;
                },
                onRunError: err => { errors.push(err); },
            });
            cleanups.push(() => driver.dispose());

            await driver.trigger();
            await waitUntil(() => (errors.length > 0 || server.captured.length >= 3) && driver.getState() === 'idle' && !driver['runInFlight']);
            // Allow any accidental extra debounced run to surface if it existed.
            await new Promise(resolve => setTimeout(resolve, 40));

            expect(errors).toEqual([]);
            expect(compactCalls).toBe(1);
            // Total HTTP requests: 1 (Turn 1) + 1 (Turn 2 overflow) + 1 (Turn 2 rebuilt) = 3!
            expect(server.captured).toHaveLength(3);
            // Strict encoded-byte shrinkage on rebuilt Turn 2 request.
            expect(server.captured[2]!.bytes).toBeLessThan(server.captured[1]!.bytes);
            // Fresh Turn adoption & release symmetry: 3 adoptions (Turn 1, Turn 2 attempt 0, Turn 2 attempt 1).
            expect(adoptions).toBe(3);
            expect(releases).toBe(3);

            // Business side effect executed STRICTLY ONCE!
            const diskLines = (await readFile(sideEffectFile, 'utf8')).trim().split('\n');
            expect(diskLines).toEqual(['write:once']);

            // Verify 1:1 tool-call / tool-result pairing in rebuilt wire body.
            if (encoding === 'openai') {
                const msgs = (server.captured[2]!.json as { messages: Array<Record<string, any>> }).messages;
                expect(msgs.some(m => m.role === 'assistant' && m.tool_calls?.some((c: any) => c.id === 'write-1'))).toBe(true);
                expect(msgs.some(m => m.role === 'tool' && m.tool_call_id === 'write-1')).toBe(true);
            } else {
                const msgs = (server.captured[2]!.json as { messages: Array<Record<string, any>> }).messages;
                const hasUse = msgs.some(m => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((p: any) => p.type === 'tool_use' && p.id === 'write-1'));
                const hasRes = msgs.some(m => m.role === 'user' && Array.isArray(m.content) && m.content.some((p: any) => p.type === 'tool_result' && p.tool_use_id === 'write-1'));
                expect(hasUse).toBe(true);
                expect(hasRes).toBe(true);
            }
        },
    );

    it('does NOT trigger overflow compaction on ordinary 429 rate-limit / 401 auth / network errors, and aborts with MODEL_INPUT_BUDGET_EXCEEDED if rebuild cannot shrink', async () => {
        // Part A: HTTP 401 auth error & HTTP 429 rate limit must NOT trigger onCompactHistory.
        const nonOverflowResponder: Responder = (_req, res) => {
            res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
            res.end(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Rate limit reached (tokens per minute)' } }));
        };
        const rateServer = await startLoopback([nonOverflowResponder, nonOverflowResponder, nonOverflowResponder, nonOverflowResponder]);
        cleanups.push(() => rateServer.close());

        let compactCount = 0;
        const rateErrors: Error[] = [];
        const rateDriver = new AgentDriverV2({
            sources: [{
                name: 'host',
                onUpdate: () => () => {},
                async getContext() {
                    return { messages: [{ role: 'user', content: 'Hi', timestamp: 1, region: 'session' }], tools: {} };
                },
            }],
            llm: { model: 'gpt-4o-mini', apiKey: 'loopback', provider: { id: 'compatible', baseURL: rateServer.baseURL } },
            onCompactHistory: () => { compactCount += 1; return true; },
            onRunError: err => { rateErrors.push(err); },
        });
        cleanups.push(() => rateDriver.dispose());
        await rateDriver.trigger();
        await rateDriver['runInFlight'];
        expect(compactCount).toBe(0);
        expect(rateErrors).toHaveLength(1);

        // Part B: Confirmed overflow where compaction cannot shrink request -> MODEL_INPUT_BUDGET_EXCEEDED, ZERO 2nd HTTP send.
        const noShrinkServer = await startLoopback([
            (_req, res) => {
                res.writeHead(400, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' } }));
            },
        ]);
        cleanups.push(() => noShrinkServer.close());

        let noShrinkCompact = 0;
        const noShrinkErrors: Error[] = [];
        const noShrinkDriver = new AgentDriverV2({
            sources: [{
                name: 'host',
                onUpdate: () => () => {},
                async getContext() {
                    return { messages: [{ role: 'user', content: 'Irreducible single message', timestamp: 1, region: 'session' }], tools: {} };
                },
            }],
            llm: { model: 'gpt-4o-mini', apiKey: 'loopback', provider: { id: 'compatible', baseURL: noShrinkServer.baseURL } },
            onCompactHistory: () => { noShrinkCompact += 1; return false; },
            onRunError: err => { noShrinkErrors.push(err); },
        });
        cleanups.push(() => noShrinkDriver.dispose());
        await noShrinkDriver.trigger();
        await waitUntil(() => noShrinkErrors.length >= 1 && noShrinkDriver.getState() === 'idle' && !noShrinkDriver['runInFlight']);
        expect(noShrinkCompact).toBe(1);
        // Zero 2nd HTTP request sent because rebuilt bytes >= previousSentBytes!
        expect(noShrinkServer.captured).toHaveLength(1);
        expect(noShrinkErrors).toHaveLength(1);
        expect((noShrinkErrors[0] as ModelInputError).code).toBe('MODEL_INPUT_BUDGET_EXCEEDED');
    }, 15_000);

    it.each(['openai', 'anthropic'] as const)(
        'does NOT rewrite or resend on generic HTTP 413 gateway payload rejection (%s)',
        async (encoding) => {
            const server = await startLoopback([
                (_req, res) => {
                    res.writeHead(413, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({
                        error: {
                            type: 'request_too_large',
                            message: 'Gateway payload too large for request serialization',
                        },
                    }));
                },
            ]);
            cleanups.push(() => server.close());

            let compactCount = 0;
            const errors: Error[] = [];
            const llm: LLMConfig = encoding === 'openai'
                ? { model: 'gpt-4o-mini', apiKey: 'loopback', provider: { id: 'compatible', baseURL: server.baseURL } }
                : { model: 'claude-3-5-sonnet-20241022', apiKey: 'loopback', provider: { id: 'anthropic', baseURL: server.baseURL } };

            const driver = new AgentDriverV2({
                sources: [{
                    name: 'host',
                    onUpdate: () => () => {},
                    async getContext() {
                        return {
                            messages: [
                                { role: 'user', content: 'Older context ' + 'X'.repeat(4000), timestamp: 1, region: 'session' },
                                { role: 'assistant', content: 'Older reply ' + 'Y'.repeat(4000), timestamp: 2, region: 'session' },
                                { role: 'user', content: 'Current request', timestamp: 3, region: 'session' },
                            ],
                            tools: {},
                        };
                    },
                }],
                workLoop: { debounceMs: 0 },
                llm,
                onCompactHistory: () => { compactCount += 1; return true; },
                onRunError: err => { errors.push(err); },
            });
            cleanups.push(() => driver.dispose());

            await driver.trigger();
            await waitUntil(() => errors.length >= 1 && driver.getState() === 'idle' && !driver['runInFlight']);

            expect(compactCount).toBe(0);
            expect(server.captured).toHaveLength(1);
            expect(errors).toHaveLength(1);
        },
    );

    it('bounds Anthropic provider-executed assistant tool_search_tool_result error replay to <= 32 KiB while preserving tool_use_id and error_code, and fails cleanly if error_code itself exceeds 32 KiB', async () => {
        const provider = await fixtureProvider({ captureRaw: true });
        cleanups.push(() => provider.close());

        const history: MessageWithTimestamp[] = [];
        const errors: Error[] = [];
        let sequence = 1;
        let business = 0;

        const driver = new AgentDriverV2({
            llm: { model: CLAUDE, provider: { id: 'anthropic', baseURL: provider.url }, apiKey: 'fixture-only' },
            workLoop: { debounceMs: 0 },
            sources: [{
                name: 'provider-only',
                onUpdate: () => () => {},
                async getContext() {
                    return {
                        messages: history.slice(),
                        tools: { [REGEX_SEARCH]: anthropic.tools.toolSearchRegex_20251119({}) },
                        executeTool: async () => { business += 1; throw new Error('Provider-run tool must not dispatch locally'); },
                    };
                },
            }],
            onAssistantMessage: msg => { history.push({ ...msg, timestamp: sequence++, region: 'session' }); },
            onToolResult: (msg, results) => { expect(results).toEqual([]); history.push({ ...msg, timestamp: sequence++, region: 'session' }); },
            onRunError: err => { errors.push(err); },
        });
        cleanups.push(() => driver.dispose());

        const runTurn = async (label: string, blocks: object[]) => {
            const previousReqs = provider.requests.length;
            const previousAssistants = history.filter(m => m.role === 'assistant').length;
            history.push({ role: 'user', content: label, timestamp: sequence++, region: 'session' });
            provider.replyNext(claudeTurn(label, blocks));
            await driver.trigger();
            await watchUntil(() => errors.length > 0 || (
                provider.requests.length === previousReqs + 1 &&
                history.filter(m => m.role === 'assistant').length === previousAssistants + 1 &&
                driver.getState() === 'idle'
            ));
            return provider.requests.at(-1)!;
        };

        // Case A: 40 KiB error_message detail with short error_code -> replayed block <= 32 KiB, preserves tool_use_id + error_code.
        const toolId = 'srvtoolu_bounded_large';
        await runTurn('Provider ran search', failedToolSearch(toolId, 'invalid_pattern', 'DETAIL_' + 'z'.repeat(40_000)));
        expect(errors).toEqual([]);

        const replay = await runTurn('Continue after provider search error', [{ type: 'text', text: 'Ready.' }]);
        expect(errors).toEqual([]);
        expect(business).toBe(0);
        const providerResult = wireBlocks(replay.body).find(
            (part: any) => part.type === 'tool_search_tool_result' && part.tool_use_id === toolId,
        );
        expect(providerResult).toBeDefined();
        expect(providerResult.content.error_code).toBe('invalid_pattern');
        expect(Buffer.byteLength(JSON.stringify(providerResult), 'utf8')).toBeLessThanOrEqual(MAX_MODEL_TOOL_RESULT_BYTES);

        // Case B: 40 KiB error_code itself cannot fit without truncation -> MODEL_INPUT_BUDGET_EXCEEDED, ZERO extra HTTP request.
        const hugeCodeId = 'srvtoolu_huge_code';
        const reqsBeforeHuge = provider.requests.length;
        await runTurn('Provider huge code search', failedToolSearch(hugeCodeId, 'E_' + 'c'.repeat(40_000), 'short'));
        expect(errors).toEqual([]);
        expect(provider.requests.length).toBe(reqsBeforeHuge + 1);

        history.push({ role: 'user', content: 'Must fail before replay', timestamp: sequence++, region: 'session' });
        await driver.trigger();
        await waitUntil(() => errors.length >= 1 && driver.getState() === 'idle' && !driver['runInFlight']);
        expect(provider.requests.length).toBe(reqsBeforeHuge + 1);
        expect((errors[0] as ModelInputError).code).toBe('MODEL_INPUT_BUDGET_EXCEEDED');
    });
});

describe('AC-GC-4: run_code subcall facts, history compaction, single-pass measure, and prepareConverged fidelity', () => {
    it('measureSingleToolResultBytes matches full dual-Provider JSON serialization across 96+ adversarial vectors', () => {
        const refMeasure = (toolCallId: string, toolName: string, output: { type: string; value: unknown }) => {
            const payloadStr = output.type === 'text' || output.type === 'error-text'
                ? String(output.value)
                : JSON.stringify(output.value);
            const isError = output.type === 'error-json' || output.type === 'error-text';
            const openai = JSON.stringify({ role: 'tool', tool_call_id: toolCallId, name: toolName, content: payloadStr });
            const anthropicObj = JSON.stringify({
                type: 'tool_result',
                tool_use_id: toolCallId,
                ...(isError ? { is_error: true } : {}),
                content: payloadStr,
            });
            return Math.max(Buffer.byteLength(openai, 'utf8'), Buffer.byteLength(anthropicObj, 'utf8'));
        };

        const ids = ['', 'c1', 'call_"\\\n\u0000\uD800中文😀', 'i'.repeat(2100)];
        const names = ['', 'run_code', 'tool"name\\n中文😀'];
        const outputs = [
            { type: 'text', value: '' },
            { type: 'error-text', value: 'boom\\"\n中文😀\u0007\uD800' },
            { type: 'json', value: { output: ['\\'.repeat(256)], text: '中文\n"😀', subcalls: [{ invocationId: 'id#1', toolName: 'w', status: 'completed' }] } },
            { type: 'error-json', value: { code: 'CONSOLE_PROGRAM_FAILED', message: 'fail\n"\\中文', result: { output: ['\\'.repeat(256)] } } },
        ];
        let checked = 0;
        for (const toolCallId of ids) {
            for (const toolName of names) {
                for (const output of outputs) {
                    expect(measureSingleToolResultBytes({ toolCallId, toolName, output })).toBe(refMeasure(toolCallId, toolName, output));
                    checked += 1;
                }
            }
        }
        expect(checked).toBe(48);
        // Also double-check 8,192 backslash Astra vectors cross 32,768 B accurately.
        const bs = '\\'.repeat(8192);
        const subcalls = [
            { invocationId: 'call_1#1', toolName: 'files-Page-write', status: 'completed', admitted: true },
            { invocationId: 'call_1#2', toolName: 'files-Page-write', status: 'unknown', admitted: true, code: 'ACTION_OUTCOME_UNKNOWN' },
        ];
        const okOutput = { type: 'json', value: { output: [bs], scope: 'retained', subcalls } };
        const failOutput = { type: 'error-json', value: { code: 'CONSOLE_PROGRAM_FAILED', message: 'Error: failed', result: { output: [bs], scope: 'retained', subcalls } } };
        expect(measureSingleToolResultBytes({ toolCallId: 'call_1', toolName: 'run_code', output: okOutput }))
            .toBe(refMeasure('call_1', 'run_code', okOutput));
        expect(measureSingleToolResultBytes({ toolCallId: 'call_1', toolName: 'run_code', output: okOutput }))
            .toBeGreaterThan(MAX_MODEL_TOOL_RESULT_BYTES);
        expect(measureSingleToolResultBytes({ toolCallId: 'call_1', toolName: 'run_code', output: failOutput }))
            .toBe(refMeasure('call_1', 'run_code', failOutput));
        expect(measureSingleToolResultBytes({ toolCallId: 'call_1', toolName: 'run_code', output: failOutput }))
            .toBeGreaterThan(MAX_MODEL_TOOL_RESULT_BYTES);
    });

    it('preserves trusted scope and deep-frozen subcalls on outer succeeded/failed trimming and history compaction while ignoring forged business fields', () => {
        const subcalls = [
            { invocationId: 'rc-1#1', toolName: 'notes-Page-write', status: 'completed', admitted: true },
            { invocationId: 'rc-1#2', toolName: 'notes-Page-write', status: 'unknown', admitted: true, code: 'ACTION_OUTCOME_UNKNOWN' },
        ];
        const backslashLog = '\\'.repeat(8192);

        // 1. Both outer succeeded (JS try/catch caught error) and outer failed (uncaught error) preserve exact scope + subcalls.
        for (const outerStatus of ['succeeded', 'failed'] as const) {
            const rawMsg: ModelMessage = {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: `rc-${outerStatus}`,
                    toolName: 'run_code',
                    output: outerStatus === 'succeeded'
                        ? { type: 'json', value: { output: [backslashLog], scope: 'retained', subcalls } }
                        : {
                            type: 'error-json',
                            value: {
                                code: 'CONSOLE_PROGRAM_FAILED',
                                message: 'ToolCallError: ACTION_OUTCOME_UNKNOWN',
                                result: { output: [backslashLog], scope: 'retained', subcalls },
                            },
                        },
                }],
            };
            const enriched = attachTrustedToolOutcomes(rawMsg, [{
                toolCallId: `rc-${outerStatus}`,
                toolName: 'run_code',
                outcomeStatus: outerStatus,
                scope: 'retained',
                subcalls,
                ...(outerStatus === 'failed' ? { error: { code: 'CONSOLE_PROGRAM_FAILED', message: 'ToolCallError: ACTION_OUTCOME_UNKNOWN' } } : {}),
            }]);

            // Must validate under AI SDK v6 toolModelMessageSchema both before and after JSON/SQLite roundtrip,
            // and keep written providerOptions.aotui.trustedOutcome + subcalls deep-frozen against mutation.
            expect(toolModelMessageSchema.safeParse(enriched).success).toBe(true);
            expect(toolModelMessageSchema.safeParse(JSON.parse(JSON.stringify(enriched))).success).toBe(true);
            const writtenOutcome = ((enriched.content as any[])[0].providerOptions as any).aotui.trustedOutcome;
            expect(Object.isFrozen(writtenOutcome)).toBe(true);
            expect(Object.isFrozen(writtenOutcome.subcalls)).toBe(true);
            expect(Object.isFrozen(writtenOutcome.subcalls[0])).toBe(true);
            expect(() => { writtenOutcome.subcalls[0].invocationId = 'tampered'; }).toThrow(TypeError);
            expect(() => { writtenOutcome.subcalls.push({ invocationId: 'extra', toolName: 'x', status: 'completed' }); }).toThrow(TypeError);
            expect(readTrustedToolOutcome((enriched.content as any[])[0])?.subcalls?.[0]?.invocationId).toBe('rc-1#1');

            const persistedPart = (JSON.parse(JSON.stringify(enriched)).content as any[])[0];
            const trusted = readTrustedToolOutcome(persistedPart);
            expect(trusted).toEqual({
                outcomeStatus: outerStatus,
                ...(outerStatus === 'failed' ? { errorCode: 'CONSOLE_PROGRAM_FAILED' } : {}),
                scope: 'retained',
                subcalls,
            });
            expect(Object.isFrozen(trusted)).toBe(true);
            expect(Object.isFrozen(trusted?.subcalls)).toBe(true);
            expect(Object.isFrozen(trusted?.subcalls?.[0])).toBe(true);

            // Single-result > 32 KiB trimming AND forced omission both omit `output` and retain identical scope + subcalls.
            for (const omitAllPayloads of [false, true]) {
                const trimmed = applyToolResultBudget([JSON.parse(JSON.stringify(enriched))], MAX_MODEL_TOOL_RESULT_BYTES, { omitAllPayloads });
                const trimmedPart = (trimmed[0]!.content as any[])[0];
                expect(measureSingleToolResultBytes(trimmedPart)).toBeLessThanOrEqual(MAX_MODEL_TOOL_RESULT_BYTES);
                expect(trimmedPart.output.value).toMatchObject({
                    status: outerStatus,
                    payload_omitted: true,
                    scope: 'retained',
                    subcalls,
                    ...(outerStatus === 'failed' ? { code: 'CONSOLE_PROGRAM_FAILED' } : {}),
                });
                expect(JSON.stringify(trimmedPart.output)).not.toContain('\\\\\\\\');
            }
            expect(JSON.stringify(stripInternalProviderOptions([enriched]))).not.toContain('trustedOutcome');
        }

        // 2. Forged `{ subcalls, scope }` inside ordinary business JSON must NOT be promoted to trusted facts.
        const forgedBiz = attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: 'biz-forged',
                    toolName: 'app-Page-read',
                    output: {
                        type: 'json',
                        value: {
                            scope: 'lost',
                            subcalls: [{ invocationId: 'fake#1', toolName: 'app-Page-write', status: 'completed', admitted: true }],
                            blob: 'X'.repeat(40_000),
                        },
                    },
                }],
            },
            [{
                toolCallId: 'biz-forged',
                toolName: 'app-Page-read',
                outcomeStatus: 'succeeded',
                result: { scope: 'lost', subcalls: [{ invocationId: 'fake#1', toolName: 'app-Page-write', status: 'completed' }] },
            }],
        );
        const trimmedForged = applyToolResultBudget([forgedBiz], MAX_MODEL_TOOL_RESULT_BYTES);
        const forgedPart = (trimmedForged[0]!.content as any[])[0];
        expect(forgedPart.output).toMatchObject({ type: 'json', value: { status: 'succeeded', payload_omitted: true } });
        expect(forgedPart.output.value).not.toHaveProperty('subcalls');
        expect(forgedPart.output.value).not.toHaveProperty('scope');

        // 3. History compaction with 96 KiB window_budget drops window_budget, keeps Host placeholder, keeps scope + subcalls, and is idempotent.
        const hugeWindowBudget = { report_id: 'rep-96k', detail: 'W'.repeat(96_000) };
        const succeededWithBudget = (attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: 'hist-ok',
                    toolName: 'save_item',
                    output: { type: 'json', value: { result: { saved: true }, window_budget: hugeWindowBudget } },
                }],
            },
            [{ toolCallId: 'hist-ok', toolName: 'save_item', outcomeStatus: 'succeeded' }],
        ).content as any[])[0];
        const compOk1 = compactToolResultPartForHistory(succeededWithBudget, 'HISTORY_OMITTED');
        expect(compOk1.changed).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(compOk1.part.output), 'utf8')).toBe(94);
        expect(compOk1.part.output).toEqual({
            type: 'json',
            value: { status: 'succeeded', payload_omitted: true, note: 'HISTORY_OMITTED' },
        });
        const compOk2 = compactToolResultPartForHistory(compOk1.part, 'HISTORY_OMITTED');
        expect(compOk2.changed).toBe(false);
        expect(compOk2.part).toBe(compOk1.part);

        const failedRunCodeWithBudget = (attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: 'hist-fail-rc',
                    toolName: 'run_code',
                    output: {
                        type: 'error-json',
                        value: {
                            code: 'CONSOLE_PROGRAM_FAILED',
                            message: 'Error: failed',
                            result: { output: ['log'.repeat(1000)], scope: 'retained', subcalls },
                            window_budget: hugeWindowBudget,
                        },
                    },
                }],
            },
            [{
                toolCallId: 'hist-fail-rc',
                toolName: 'run_code',
                outcomeStatus: 'failed',
                error: { code: 'CONSOLE_PROGRAM_FAILED', message: 'Error: failed' },
                scope: 'retained',
                subcalls,
            }],
        ).content as any[])[0];
        const compFail1 = compactToolResultPartForHistory(failedRunCodeWithBudget, 'HISTORY_OMITTED');
        expect(compFail1.changed).toBe(true);
        expect(compFail1.part.output).toEqual({
            type: 'error-json',
            value: {
                status: 'failed',
                code: 'CONSOLE_PROGRAM_FAILED',
                message: 'HISTORY_OMITTED',
                payload_omitted: true,
                scope: 'retained',
                subcalls,
            },
        });
        expect(JSON.stringify(compFail1.part.output)).not.toContain('window_budget');
        const compFail2 = compactToolResultPartForHistory(compFail1.part, 'HISTORY_OMITTED');
        expect(compFail2.changed).toBe(false);
        expect(compFail2.part).toBe(compFail1.part);

        // 3b. Failed & succeeded run_code with short log + 96 KiB window_budget (> 32 KiB, !forceOmit) MUST still
        // go through trusted Console essential-fact trimming (dropping program output, setting payload_omitted: true,
        // hoisting outer scope + subcalls, and compacting window_budget to { report_id }).
        for (const outerStatus of ['failed', 'succeeded'] as const) {
            const mixedBudgetMsg = attachTrustedToolOutcomes(
                {
                    role: 'tool',
                    content: [{
                        type: 'tool-result',
                        toolCallId: `rc-mixed-budget-${outerStatus}`,
                        toolName: 'run_code',
                        output: outerStatus === 'failed'
                            ? {
                                type: 'error-json',
                                value: {
                                    code: 'CONSOLE_PROGRAM_FAILED',
                                    message: 'The final business outcome could not be established',
                                    result: { output: ['SHORT_SECRET_PROGRAM_LOG'], scope: 'retained', subcalls },
                                    window_budget: hugeWindowBudget,
                                },
                            }
                            : {
                                type: 'json',
                                value: {
                                    result: { output: ['SHORT_SECRET_PROGRAM_LOG'], scope: 'retained', subcalls },
                                    window_budget: hugeWindowBudget,
                                },
                            },
                    }],
                },
                [{
                    toolCallId: `rc-mixed-budget-${outerStatus}`,
                    toolName: 'run_code',
                    outcomeStatus: outerStatus,
                    scope: 'retained',
                    subcalls,
                    ...(outerStatus === 'failed' ? { error: { code: 'CONSOLE_PROGRAM_FAILED', message: 'The final business outcome could not be established' } } : {}),
                }],
            );
            const trimmedMixed = applyToolResultBudget([mixedBudgetMsg], MAX_MODEL_TOOL_RESULT_BYTES);
            const mixedPart = (trimmedMixed[0]!.content as any[])[0];
            expect(measureSingleToolResultBytes(mixedPart)).toBeLessThanOrEqual(MAX_MODEL_TOOL_RESULT_BYTES);
            expect(mixedPart.output.value).toMatchObject({
                status: outerStatus,
                payload_omitted: true,
                scope: 'retained',
                subcalls,
                window_budget: { report_id: 'rep-96k' },
                ...(outerStatus === 'failed' ? { code: 'CONSOLE_PROGRAM_FAILED' } : {}),
            });
            expect(JSON.stringify(mixedPart.output)).not.toContain('SHORT_SECRET_PROGRAM_LOG');
            expect(mixedPart.output.value).not.toHaveProperty('result');
        }

        // 3c. Fast-path zero-freeze check: under-budget run_code with 64 subcalls must NOT call readTrustedToolOutcome
        // or Object.freeze during applyToolResultBudget.
        const manySubcalls = Array.from({ length: 64 }, (_, i) => ({
            invocationId: `fast#${i + 1}`,
            toolName: 'notes-Page-read',
            status: 'completed',
            admitted: true,
        }));
        const fastRunCodeMsg = attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: 'rc-fast-64',
                    toolName: 'run_code',
                    output: { type: 'json', value: { output: ['ok'], scope: 'retained', subcalls: manySubcalls } },
                }],
            },
            [{
                toolCallId: 'rc-fast-64',
                toolName: 'run_code',
                outcomeStatus: 'succeeded',
                scope: 'retained',
                subcalls: manySubcalls,
            }],
        );
        const freezeSpy = vi.spyOn(Object, 'freeze');
        const fastResult = applyToolResultBudget([fastRunCodeMsg], MAX_MODEL_TOOL_RESULT_BYTES);
        expect(freezeSpy).toHaveBeenCalledTimes(0);
        expect(fastResult[0]).toBe(fastRunCodeMsg);
        freezeSpy.mockRestore();

        // 4. 40 KiB subcall error.code: history compaction succeeds intact, model exit throws MODEL_INPUT_BUDGET_EXCEEDED (both succeeded & failed).
        const hugeSubCode = 'E_SUB_' + 'K'.repeat(40 * 1024);
        const hugeSubcalls = [{ invocationId: 'rc-40k#1', toolName: 'notes-Page-write', status: 'failed', admitted: true, code: hugeSubCode }];
        for (const outerStatus of ['succeeded', 'failed'] as const) {
            const part = (attachTrustedToolOutcomes(
                {
                    role: 'tool',
                    content: [{
                        type: 'tool-result',
                        toolCallId: `rc-40k-${outerStatus}`,
                        toolName: 'run_code',
                        output: outerStatus === 'succeeded'
                            ? { type: 'json', value: { output: ['caught'], scope: 'retained', subcalls: hugeSubcalls } }
                            : { type: 'error-json', value: { code: 'CONSOLE_PROGRAM_FAILED', message: 'failed', result: { output: [], scope: 'retained', subcalls: hugeSubcalls } } },
                    }],
                },
                [{
                    toolCallId: `rc-40k-${outerStatus}`,
                    toolName: 'run_code',
                    outcomeStatus: outerStatus,
                    scope: 'retained',
                    subcalls: hugeSubcalls,
                    ...(outerStatus === 'failed' ? { error: { code: 'CONSOLE_PROGRAM_FAILED', message: 'failed' } } : {}),
                }],
            ).content as any[])[0];
            const compacted = compactToolResultPartForHistory(part, 'HISTORY_OMITTED');
            expect(compacted.changed).toBe(true);
            expect((compacted.part.output as any).value.subcalls[0].code).toBe(hugeSubCode);
            expect(() => trimToolResultPart(compacted.part, MAX_MODEL_TOOL_RESULT_BYTES)).toThrowError(ModelInputError);
            try {
                trimToolResultPart(compacted.part, MAX_MODEL_TOOL_RESULT_BYTES);
            } catch (err) {
                expect((err as ModelInputError).code).toBe('MODEL_INPUT_BUDGET_EXCEEDED');
            }
        }

        // 5. Short REF_INSPECT_TOO_LARGE hint with 2,100-char toolCallId exceeds 2,000 B guard cap with exact requiredBytes = 2,251.
        const longIdPart = (attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: 'x'.repeat(2100),
                    toolName: 'system-inspect_ref',
                    output: { type: 'error-json', value: { code: 'REF_INSPECT_TOO_LARGE', message: 'Too large.' } },
                }],
            },
            [{
                toolCallId: 'x'.repeat(2100),
                toolName: 'system-inspect_ref',
                outcomeStatus: 'rejected',
                error: { code: 'REF_INSPECT_TOO_LARGE', message: 'Too large.' },
            }],
        ).content as any[])[0];
        let guardErr: ModelInputError | undefined;
        try {
            applyToolResultBudget([{ role: 'tool', content: [longIdPart] }], MAX_MODEL_TOOL_RESULT_BYTES);
        } catch (err) {
            guardErr = err as ModelInputError;
        }
        expect(guardErr).toBeInstanceOf(ModelInputError);
        expect(guardErr?.code).toBe('MODEL_INPUT_BUDGET_EXCEEDED');
        expect(guardErr?.details).toMatchObject({ limitBytes: 2000, requiredBytes: 2251 });
    });

    it('direct LLMClient enforces full-request narrow budget without clamping single-result 32 KiB cap to token limit', async () => {
        const server = await startLoopback([
            (_req, res) => sendOpenAISse(res, { text: 'ok' }),
        ]);
        cleanups.push(() => server.close());

        const twoKiBMsg = attachTrustedToolOutcomes(
            {
                role: 'tool',
                content: [{
                    type: 'tool-result',
                    toolCallId: 'call-2k',
                    toolName: 'read_note',
                    output: { type: 'json', value: { text: 'N'.repeat(2000) } },
                }],
            },
            [{ toolCallId: 'call-2k', toolName: 'read_note', outcomeStatus: 'succeeded' }],
        );
        const baseMessages: ModelMessage[] = [
            { role: 'user', content: 'Read note' },
            { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call-2k', toolName: 'read_note', input: { tag: 'a' } }] },
            twoKiBMsg,
        ];

        // Narrow budget (inputLimit = 1,000): tool result (< 32 KiB) is NOT silently trimmed to token limit;
        // full-request measureInput rejects cleanly before any HTTP request is sent.
        const narrowClient = new LLMClient({
            model: 'gpt-4o-mini',
            apiKey: 'loopback',
            provider: { id: 'compatible', baseURL: server.baseURL },
            inputBudget: () => ({ contextWindow: 1500, maxOutputTokens: 500 }),
        });
        await expect(narrowClient.call(baseMessages, {})).rejects.toMatchObject({ code: 'MODEL_INPUT_BUDGET_EXCEEDED' });
        expect(server.captured).toHaveLength(0);

        // Ample budget: same 2 KiB result is delivered verbatim.
        const ampleClient = new LLMClient({
            model: 'gpt-4o-mini',
            apiKey: 'loopback',
            provider: { id: 'compatible', baseURL: server.baseURL },
            inputBudget: () => ({ contextWindow: 16_000, maxOutputTokens: 500 }),
        });
        await ampleClient.call(baseMessages, {});
        expect(server.captured).toHaveLength(1);
        expect(server.captured[0]!.rawBody).toContain('N'.repeat(2000));
    });

    it.each(['openai', 'anthropic'] as const)(
        'prepareConverged rebuilds prepared.messages when omitAllToolPayloads flips even if fitModelBudget returns { measurement } without context (%s)',
        async (encoding) => {
            const server = await startLoopback([
                (_req, res) => encoding === 'openai'
                    ? sendOpenAISse(res, { text: 'Saw omitted run_code with subcalls.' })
                    : sendAnthropicSse(res, { text: 'Saw omitted run_code with subcalls.' }),
            ]);
            cleanups.push(() => server.close());

            const subcalls = [
                { invocationId: 'rc-narrow#1', toolName: 'files-Page-write', status: 'completed', admitted: true },
                { invocationId: 'rc-narrow#2', toolName: 'files-Page-write', status: 'unknown', admitted: true, code: 'ACTION_OUTCOME_UNKNOWN' },
            ];
            const logBody = 'LOG_PAYLOAD_'.repeat(300); // ~3,600 B, < 32 KiB single cap, triggers narrow full-request omitAllPayloads!
            const toolMsg = attachTrustedToolOutcomes(
                {
                    role: 'tool',
                    content: [{
                        type: 'tool-result',
                        toolCallId: 'rc-narrow',
                        toolName: 'run_code',
                        output: { type: 'json', value: { output: [logBody], scope: 'retained', subcalls } },
                    }],
                },
                [{
                    toolCallId: 'rc-narrow',
                    toolName: 'run_code',
                    outcomeStatus: 'succeeded',
                    scope: 'retained',
                    subcalls,
                }],
            );
            const history: MessageWithTimestamp[] = [
                { role: 'user', content: 'Run script', timestamp: 1, region: 'session' },
                { role: 'assistant', timestamp: 2, region: 'session', content: [{ type: 'tool-call', toolCallId: 'rc-narrow', toolName: 'run_code', input: { tag: 'x' } }] },
                { ...toolMsg, timestamp: 3, region: 'session' },
            ];

            let plannerCalls = 0;
            let plannerMeasuredBytes = 0;
            const source: ContextDrivenSource = {
                name: 'windowed',
                onUpdate: () => () => {},
                async getContext() {
                    const ctx: DrivenSourceContext = {
                        messages: history.slice(),
                        tools: {},
                        fitModelBudget: async (measure) => {
                            plannerCalls += 1;
                            const measurement = await measure(ctx);
                            plannerMeasuredBytes = measurement.inputBytes;
                            // Full window layout already fits once tool payloads are omitted -> return `{ measurement }` with NO `context`!
                            return { measurement };
                        },
                    };
                    return ctx;
                },
            };

            const errors: Error[] = [];
            const llm: LLMConfig = encoding === 'openai'
                ? {
                    model: 'gpt-4o-mini',
                    apiKey: 'loopback',
                    provider: { id: 'compatible', baseURL: server.baseURL },
                    inputBudget: () => ({ contextWindow: 2_500, maxOutputTokens: 500 }),
                }
                : {
                    model: 'claude-3-5-sonnet-20241022',
                    apiKey: 'loopback',
                    provider: { id: 'anthropic', baseURL: server.baseURL },
                    inputBudget: () => ({ contextWindow: 2_500, maxOutputTokens: 500 }),
                };

            const driver = new AgentDriverV2({
                sources: [source],
                workLoop: { debounceMs: 0 },
                llm,
                onRunError: err => { errors.push(err); },
            });
            cleanups.push(() => driver.dispose());

            await driver.trigger();
            await waitUntil(() => (errors.length > 0 || server.captured.length >= 1) && driver.getState() === 'idle' && !driver['runInFlight']);

            expect(errors).toEqual([]);
            expect(plannerCalls).toBe(1);
            expect(server.captured).toHaveLength(1);
            // Actual sent HTTP request bytes match the planner's post-omission measurement exactly!
            expect(server.captured[0]!.bytes).toBe(plannerMeasuredBytes);
            expect(server.captured[0]!.rawBody).not.toContain('LOG_PAYLOAD_');

            let parsedResult: Record<string, unknown>;
            if (encoding === 'openai') {
                const wireMsgs = (server.captured[0]!.json as { messages: Array<Record<string, any>> }).messages;
                const toolWire = wireMsgs.find(m => m.role === 'tool' && m.tool_call_id === 'rc-narrow');
                expect(toolWire).toBeDefined();
                parsedResult = JSON.parse(String(toolWire!.content));
            } else {
                const wireMsgs = (server.captured[0]!.json as { messages: Array<Record<string, any>> }).messages;
                const userToolMsg = wireMsgs.find(m => m.role === 'user' && Array.isArray(m.content) && m.content.some((p: any) => p.type === 'tool_result'));
                const block = userToolMsg!.content.find((p: any) => p.type === 'tool_result' && p.tool_use_id === 'rc-narrow');
                expect(block).toBeDefined();
                parsedResult = JSON.parse(String(block.content));
            }
            expect(parsedResult).toMatchObject({
                status: 'succeeded',
                payload_omitted: true,
                scope: 'retained',
                subcalls,
            });
        },
    );
});
