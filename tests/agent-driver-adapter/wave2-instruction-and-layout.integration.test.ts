import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createRuntime } from '@aotui/runtime';
import { DEFAULT_AOTUI_SYSTEM_INSTRUCTION } from '@aotui/runtime/adapters';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { AgentDriverV2, type ContextDrivenSource, type LLMConfig, type ToolResult } from '@aotui/agent-driver-v2';

interface CapturedHttp {
    readonly rawBody: string;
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
            const entry: CapturedHttp = { rawBody, json: JSON.parse(rawBody) };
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
            id: 'chatcmpl-w2',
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
            id: 'chatcmpl-w2',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'gpt-4o-mini',
            choices: [{ index: 0, delta: { role: 'assistant', content: spec.text ?? 'done' }, finish_reason: 'stop' }],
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
            id: 'msg_w2',
            type: 'message',
            role: 'assistant',
            model: 'claude-3-7-sonnet',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 100, output_tokens: 1 },
        },
    });
    if (spec.toolCalls?.length) {
        for (const [index, call] of spec.toolCalls.entries()) {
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
        }
        emit('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } });
    } else {
        emit('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        emit('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: spec.text ?? 'done' } });
        emit('content_block_stop', { type: 'content_block_stop', index: 0 });
        emit('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
    }
    emit('message_stop', { type: 'message_stop' });
    res.end();
}

function userMessageTexts(body: Record<string, unknown>): string[] {
    const messages = (body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
    return messages
        .filter(message => message.role === 'user')
        .flatMap(message => typeof message.content === 'string'
            ? [message.content]
            : Array.isArray(message.content)
                ? message.content.flatMap(part => typeof (part as { text?: unknown }).text === 'string'
                    ? [(part as { text: string }).text]
                    : [])
                : []);
}

function encodedTools(body: Record<string, unknown>, protocol: 'openai' | 'anthropic'): Array<{ name: string; description: string; schema: Record<string, unknown> }> {
    const tools = (body.tools ?? []) as Array<Record<string, any>>;
    if (protocol === 'openai') {
        return tools.map(tool => ({
            name: tool.function.name,
            description: tool.function.description ?? '',
            schema: tool.function.parameters ?? {},
        }));
    }
    return tools.map(tool => ({
        name: tool.name,
        description: tool.description ?? '',
        schema: tool.input_schema ?? {},
    }));
}

async function createTestApp(folder: string) {
    const entry = join(folder, 'notes-app.mjs');
    const savedPath = join(folder, 'saved.txt');
    const observeLogPath = join(folder, 'observe-wire.log');
    await writeFile(savedPath, 'initial', 'utf8');
    await writeFile(observeLogPath, '', 'utf8');
    await writeFile(entry, `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createApp, defineViewType } from ${JSON.stringify(pathToFileURL(resolve('sdk/dist/index.js')).href)};
const factory = createApp({
    app_name: 'notes',
    initialize(app) {
        const savedPath = ${JSON.stringify(savedPath)};
        let open = true;
        let revision = 1;
        const Hub = defineViewType({
            name: 'Hub',
            id: 'hub',
            multiplicity: 'single',
            tools: {
                reopen_doc: {
                    description: 'Close and reopen single View doc with a fresh opening',
                    execute() {
                        open = false;
                        const first = publish();
                        if (!first.ok) return { success: false, error: { code: 'PUBLISH_FAIL', message: first.issue.message } };
                        revision += 1;
                        open = true;
                        const second = publish();
                        if (!second.ok) return { success: false, error: { code: 'PUBLISH_FAIL', message: second.issue.message } };
                        return { success: true, data: { revision } };
                    },
                },
            },
        });
        const Doc = defineViewType({
            name: 'Doc',
            id: 'doc',
            multiplicity: 'single',
            tools: {
                save: {
                    description: 'Save updated text to disk',
                    inputSchema: {
                        type: 'object',
                        properties: { text: { type: 'string' } },
                        required: ['text'],
                        additionalProperties: false,
                    },
                    execute({ input }) {
                        writeFileSync(savedPath, input.text, 'utf8');
                        const res = publish();
                        if (!res.ok) return { success: false, error: { code: 'PUBLISH_FAIL', message: res.issue.message } };
                        return { success: true, data: { saved: input.text } };
                    },
                },
            },
            onClose: {
                execute() {
                    open = false;
                    return { success: publish().ok };
                },
            },
        });
        app.defineViewTypes([Hub, Doc]);
        function publish() {
            const current = readFileSync(savedPath, 'utf8');
            return app.publish(() => [
                Hub.frame({ body: 'Hub rev ' + revision }),
                ...(open ? [Doc.frame(({ ref }) => {
                    const draft = ref('draft', { text: current, revision }, {
                        schema: {
                            type: 'object',
                            properties: { text: { type: 'string' }, revision: { type: 'integer' } },
                            required: ['text', 'revision'],
                            additionalProperties: false,
                        },
                    });
                    return { key: 'open-' + revision, body: 'Doc body: ' + current + ' ' + draft.link('Draft') };
                })] : []),
            ]);
        }
        const initial = publish();
        if (!initial.ok) throw new Error(initial.issue.message);
    },
});
export default {
    app_name: factory.app_name,
    connect(send) {
        const receive = factory.connect(send);
        return packet => {
            if (packet && packet.type === 'observe') {
                appendFileSync(${JSON.stringify(observeLogPath)}, 'observe\\n', 'utf8');
            }
            return receive(packet);
        };
    },
};
`, 'utf8');
    return { entry, savedPath, observeLogPath };
}

async function runDriverUntilIdle(
    source: SemanticAOTUIDrivenSource,
    llm: LLMConfig,
    prompt: string,
    turns = 1,
): Promise<{ results: ToolResult[]; error?: unknown }> {
    const history: Array<{ role: 'user' | 'assistant' | 'tool'; content: unknown; timestamp: number }> = [
        { role: 'user', content: prompt, timestamp: 10 },
    ];
    const results: ToolResult[] = [];
    let runError: unknown;
    const historySource: ContextDrivenSource = {
        name: 'history',
        onUpdate: () => () => {},
        getContext: () => ({ messages: history as any, tools: {} }),
    };
    let idleResolve: (() => void) | undefined;
    const driver = new AgentDriverV2({
        sources: [historySource, source],
        llm,
        workLoop: { debounceMs: 0 },
        onAssistantMessage: msg => { history.push({ ...msg, timestamp: Date.now() }); },
        onToolResult: (msg, batch) => {
            results.push(...batch);
            history.push({ ...msg, timestamp: Date.now() });
        },
        onRunError: error => { runError = error; },
        onStateChange: (_prev, next) => {
            if (next === 'idle' && idleResolve) {
                const resolve = idleResolve;
                idleResolve = undefined;
                resolve();
            }
        },
    });
    const runOneTurn = () => new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(runError ?? new Error('driver timed out')), 15_000);
        idleResolve = () => { clearTimeout(timer); resolve(); };
        void driver.trigger().catch(err => { clearTimeout(timer); reject(err); });
    });
    try {
        for (let i = 0; i < turns; i++) {
            await runOneTurn();
            if (runError) break;
        }
    } finally {
        driver.stop();
    }
    return { results, error: runError };
}

describe('Wave 2 G-D HTTP & Layout End-to-End', () => {
    it.each(['openai', 'anthropic'] as const)(
        'AC-GD-1 (%s): separates default instruction, tool definitions, and console bindings; runs run_code under both replaced and disabled instruction modes',
        async protocol => {
            const folder = await mkdtemp(join(tmpdir(), `aotui-gd1-${protocol}-`));
            const runtime = createRuntime();
            const desktop = await runtime.createDesktop();
            try {
                const { entry, savedPath } = await createTestApp(folder);
                desktop.registerApp({ installationId: 'notes', name: 'notes', modulePath: entry });
                await desktop.openApp('notes');

                const customPath = join(folder, 'custom-instruction.md');
                const customText = 'CUSTOM HOST SYSTEM PROMPT ONLY (zero AOTUI default).';
                await writeFile(customPath, customText, 'utf8');
                const missingPath = join(folder, 'does-not-exist.md');

                const send = protocol === 'openai' ? sendOpenAISse : sendAnthropicSse;
                const makeLlm = (baseURL: string, strictMode = false): LLMConfig => protocol === 'openai'
                    ? {
                        model: 'gpt-4o-mini',
                        apiKey: 'test-key',
                        provider: strictMode
                            ? { id: 'openai', baseURL, toolSchemaMode: 'strict' }
                            : { id: 'openai-compat', baseURL },
                    }
                    : {
                        model: 'claude-3-7-sonnet',
                        apiKey: 'test-key',
                        provider: { id: 'anthropic', baseURL },
                    };

                // 1. Default mode: check all three HTTP surfaces (instruction, tools, <console_bindings>).
                const defaultServer = await startLoopback([(_req, res) => send(res, { text: 'ok-default' })]);
                const defaultSource = new SemanticAOTUIDrivenSource(desktop);
                try {
                    const outcome = await runDriverUntilIdle(defaultSource, makeLlm(defaultServer.baseURL), 'Check surfaces');
                    expect(outcome.error).toBeUndefined();
                    const req = defaultServer.captured[0]!.json;
                    const users = userMessageTexts(req);
                    const instructionMsg = users.find(text => text === DEFAULT_AOTUI_SYSTEM_INSTRUCTION);
                    expect(instructionMsg).toBe(DEFAULT_AOTUI_SYSTEM_INSTRUCTION);
                    expect(instructionMsg).not.toMatch(/run_code|\bimports\b|refs\.|system-inspect_ref|system-collapse_|system-expand_/);

                    const tools = encodedTools(req, protocol);
                    const runCodeDef = tools.find(t => t.name === 'run_code');
                    expect(runCodeDef).toBeDefined();
                    expect(runCodeDef!.description).toContain('imports');
                    expect(runCodeDef!.description).toContain('refs.');
                    expect(runCodeDef!.description).toContain('ToolCallError');
                    expect(runCodeDef!.schema.properties).toHaveProperty('code');
                    expect(runCodeDef!.schema.properties).toHaveProperty('imports');
                    expect(runCodeDef!.schema.properties).toHaveProperty('reset');

                    const inspectDef = tools.find(t => t.name === 'system-inspect_ref');
                    expect(inspectDef).toBeDefined();
                    expect(inspectDef!.description).toContain('schema');
                    expect(inspectDef!.description).toContain('value');
                    expect(inspectDef!.description).toContain('32 KiB');

                    const projection = users.find(text => text.includes('<aotui_projection>'))!;
                    expect(projection).toContain('<console_bindings>');
                    expect(projection).toContain('notes-Doc-save');
                    expect(projection).toContain('draft');
                } finally {
                    await defaultSource.dispose();
                    await defaultServer.close();
                }

                // 2. Native-only (strict provider excludes run_code) on OpenAI: no run_code tutorial in fixed instruction,
                //    no run_code in tools, no <console_bindings> (even if <aotui_diagnostic> explains exclusion).
                if (protocol === 'openai') {
                    const strictServer = await startLoopback([(_req, res) => send(res, { text: 'ok-strict' })]);
                    const strictSource = new SemanticAOTUIDrivenSource(desktop);
                    try {
                        const outcome = await runDriverUntilIdle(strictSource, makeLlm(strictServer.baseURL, true), 'Strict mode');
                        expect(outcome.error).toBeUndefined();
                        const req = strictServer.captured[0]!.json;
                        const users = userMessageTexts(req);
                        const instructionMsg = users.find(text => text === DEFAULT_AOTUI_SYSTEM_INSTRUCTION);
                        expect(instructionMsg).toBe(DEFAULT_AOTUI_SYSTEM_INSTRUCTION);
                        expect(instructionMsg).not.toMatch(/run_code|\bimports\b|refs\./);
                        const tools = encodedTools(req, 'openai');
                        expect(tools.some(t => t.name === 'run_code')).toBe(false);
                        const projection = users.find(text => text.includes('<aotui_projection>'))!;
                        expect(projection).not.toContain('<console_bindings>');
                        expect(projection).toContain('<aotui_diagnostic>');
                    } finally {
                        await strictSource.dispose();
                        await strictServer.close();
                    }
                }

                // 3. Full replacement via instructionPath + real end-to-end run_code (read Ref + call business Tool).
                const replacedServer = await startLoopback([
                    (_req, res) => send(res, {
                        toolCalls: [{
                            id: 'call-replace-ptc',
                            name: 'run_code',
                            args: {
                                imports: ['notes.doc.draft'],
                                code: 'const next = refs.notes.doc.draft.text + "+replaced"; const r = await tools["notes-Doc-save"]({ args: { text: next } }); inspect(JSON.stringify(r));',
                            },
                        }],
                    }),
                    (_req, res) => send(res, { text: 'replaced-done' }),
                ]);
                const replacedSource = new SemanticAOTUIDrivenSource(desktop, { instructionPath: customPath });
                try {
                    const outcome = await runDriverUntilIdle(replacedSource, makeLlm(replacedServer.baseURL), 'Run PTC under replaced instruction', 2);
                    expect(outcome.error).toBeUndefined();
                    expect(replacedServer.captured).toHaveLength(2);
                    const req = replacedServer.captured[0]!.json;
                    const users = userMessageTexts(req);
                    expect(users).toContain(customText);
                    expect(users.some(t => t.includes('# AOTUI Desktop'))).toBe(false);
                    expect(encodedTools(req, protocol).some(t => t.name === 'run_code')).toBe(true);
                    expect(outcome.results[0]).toMatchObject({ toolName: 'run_code', outcomeStatus: 'succeeded' });
                    expect(await readFile(savedPath, 'utf8')).toBe('initial+replaced');
                } finally {
                    await replacedSource.dispose();
                    await replacedServer.close();
                }

                // 3b. Inline instruction preserves leading/trailing whitespace & newlines verbatim across initial and follow-up turns.
                const inlineVerbatim = '  \nCUSTOM INLINE VERBATIM PROMPT\n  ';
                const inlineServer = await startLoopback([
                    (_req, res) => send(res, {
                        toolCalls: [{
                            id: 'call-inline-ptc',
                            name: 'run_code',
                            args: {
                                imports: ['notes.doc.draft'],
                                code: 'const next = refs.notes.doc.draft.text + "+inline"; const r = await tools["notes-Doc-save"]({ args: { text: next } }); inspect(JSON.stringify(r));',
                            },
                        }],
                    }),
                    (_req, res) => send(res, { text: 'inline-done' }),
                ]);
                const inlineSource = new SemanticAOTUIDrivenSource(desktop, { instruction: inlineVerbatim, instructionPath: missingPath });
                try {
                    const outcome = await runDriverUntilIdle(inlineSource, makeLlm(inlineServer.baseURL), 'Run PTC under verbatim inline instruction', 2);
                    expect(outcome.error).toBeUndefined();
                    expect(inlineServer.captured).toHaveLength(2);
                    for (const capturedReq of inlineServer.captured) {
                        const users = userMessageTexts(capturedReq.json);
                        expect(users).toContain(inlineVerbatim);
                        expect(users.some(t => t.includes('# AOTUI Desktop'))).toBe(false);
                    }
                    expect(outcome.results[0]).toMatchObject({ toolName: 'run_code', outcomeStatus: 'succeeded' });
                    expect(await readFile(savedPath, 'utf8')).toBe('initial+replaced+inline');
                } finally {
                    await inlineSource.dispose();
                    await inlineServer.close();
                }

                // 4. Disabled instruction (includeInstruction: false + missing instructionPath confirms zero disk read)
                //    + real end-to-end run_code (read Ref + call business Tool).
                const disabledServer = await startLoopback([
                    (_req, res) => send(res, {
                        toolCalls: [{
                            id: 'call-disabled-ptc',
                            name: 'run_code',
                            args: {
                                imports: ['notes.doc.draft'],
                                code: 'const next = refs.notes.doc.draft.text + "+disabled"; const r = await tools["notes-Doc-save"]({ args: { text: next } }); inspect(JSON.stringify(r));',
                            },
                        }],
                    }),
                    (_req, res) => send(res, { text: 'disabled-done' }),
                ]);
                const disabledSource = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false, instructionPath: missingPath });
                try {
                    const outcome = await runDriverUntilIdle(disabledSource, makeLlm(disabledServer.baseURL), 'Run PTC with instruction disabled', 2);
                    expect(outcome.error).toBeUndefined();
                    expect(disabledServer.captured).toHaveLength(2);
                    const req = disabledServer.captured[0]!.json;
                    const users = userMessageTexts(req);
                    expect(users.some(t => t.includes('# AOTUI Desktop'))).toBe(false);
                    expect(users.some(t => t.includes(customText))).toBe(false);
                    expect(encodedTools(req, protocol).some(t => t.name === 'run_code')).toBe(true);
                    expect(outcome.results[0]).toMatchObject({ toolName: 'run_code', outcomeStatus: 'succeeded' });
                    expect(await readFile(savedPath, 'utf8')).toBe('initial+replaced+inline+disabled');
                } finally {
                    await disabledSource.dispose();
                    await disabledServer.close();
                }
            } finally {
                await runtime.beginClose().completion;
                await rm(folder, { recursive: true, force: true });
            }
        },
        30_000,
    );

    it('AC-GD-2: executes collapse/expand with zero preview and zero extra observe, and never inherits old preference across single-View reopen (m:1 -> m:2)', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'aotui-gd2-layout-'));
        const runtime = createRuntime();
        const desktop = await runtime.createDesktop();
        try {
            const { entry, savedPath, observeLogPath } = await createTestApp(folder);
            desktop.registerApp({ installationId: 'notes', name: 'notes', modulePath: entry });
            await desktop.openApp('notes');

            const readWireObserveCount = async () => {
                const text = await readFile(observeLogPath, 'utf8');
                return text ? text.trim().split('\n').filter(Boolean).length : 0;
            };

            const source = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
            try {
                // Turn 1: observe once, collapse single View `doc` (m:1), confirm 0 wire observe/preview IPCs.
                const turn1 = await source.getContext();
                await turn1.adopt!();
                const afterTurn1 = await readWireObserveCount();
                expect(afterTurn1).toBe(1);

                const foldRes = await turn1.executeTool!('system-collapse_view', { app_id: 'notes', view_id: 'doc', note: 'folded-m1' }, 'fold-1');
                expect(foldRes).toMatchObject({ outcomeStatus: 'succeeded' });
                // Duplicate collapse conflicts with updated windowState -> VIEW_STATE_CHANGED, still 0 wire observe/preview.
                const conflictRes = await turn1.executeTool!('system-collapse_view', { app_id: 'notes', view_id: 'doc', note: 'again' }, 'fold-conflict');
                expect(conflictRes).toMatchObject({ outcomeStatus: 'rejected', error: { code: 'VIEW_STATE_CHANGED' } });
                expect(await readWireObserveCount()).toBe(afterTurn1);
                expect(await readFile(savedPath, 'utf8')).toBe('initial');

                await turn1.release!();

                // Turn 2: `doc` is collapsed; reopen single View `doc` (m:1 -> m:2) via business Hub tool.
                const turn2 = await source.getContext();
                await turn2.adopt!();
                expect(JSON.stringify(turn2.messages)).toContain('folded-m1');
                expect(turn2.tools['notes-Doc-save']).toBeUndefined();
                expect(await turn2.executeTool!('notes-Hub-reopen_doc', { args: {} }, 'reopen-doc')).toMatchObject({ outcomeStatus: 'succeeded' });
                // Pure-layout expand on old Turn still triggers 0 wire observe/preview IPCs.
                const beforeExpand = await readWireObserveCount();
                const expandOld = await turn2.executeTool!('system-expand_view', { app_id: 'notes', view_id: 'doc' }, 'expand-old');
                expect(expandOld).toMatchObject({ outcomeStatus: 'succeeded' });
                expect(await readWireObserveCount()).toBe(beforeExpand);
                await turn2.release!();

                // Turn 3: fold m:2, then reopen m:2 -> m:3 WITHOUT expanding m:2, and verify next turn shows m:3 OPEN (does NOT inherit m:2 fold!).
                const turn3 = await source.getContext();
                await turn3.adopt!();
                expect(JSON.stringify(turn3.messages)).not.toContain('folded-m1');
                expect(turn3.tools['notes-Doc-save']).toBeDefined();
                const beforeFold2 = await readWireObserveCount();
                expect(await turn3.executeTool!('system-collapse_view', { app_id: 'notes', view_id: 'doc', note: 'folded-m2' }, 'fold-m2'))
                    .toMatchObject({ outcomeStatus: 'succeeded' });
                expect(await readWireObserveCount()).toBe(beforeFold2);
                expect(await turn3.executeTool!('notes-Hub-reopen_doc', { args: {} }, 'reopen-m3')).toMatchObject({ outcomeStatus: 'succeeded' });
                await turn3.release!();

                const turn4 = await source.getContext();
                await turn4.adopt!();
                expect(JSON.stringify(turn4.messages)).not.toContain('folded-m2');
                expect(turn4.tools['notes-Doc-save']).toBeDefined();
                await turn4.release!();
            } finally {
                await source.dispose();
            }
        } finally {
            await runtime.beginClose().completion;
            await rm(folder, { recursive: true, force: true });
        }
    }, 20_000);
});
