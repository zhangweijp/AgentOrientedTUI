import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface LoopbackToolCall {
    toolCallId: string;
    toolName: string;
    args: unknown;
}

export interface LoopbackLLMRequest {
    path: string;
    headers: IncomingHttpHeaders;
    body: Record<string, any>;
    messages: any[];
    toolNames: string[];
}

export interface LoopbackLLMTurn {
    text?: string;
    toolCalls?: LoopbackToolCall[];
    reasoning?: string;
    usage?: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
    };
    frames?: object[];
    status?: number;
    errorBody?: unknown;
}

export type LoopbackLLMHandler = (
    request: LoopbackLLMRequest,
    index: number,
) => LoopbackLLMTurn | void | Promise<LoopbackLLMTurn | void>;

export interface LoopbackLLMProvider {
    url: string;
    origin: string;
    requests: LoopbackLLMRequest[];
    setHandler(next?: LoopbackLLMHandler): void;
    replyNext(turn: LoopbackLLMTurn): void;
    close(): Promise<void>;
}

function extractToolNames(body: Record<string, any>): string[] {
    const tools = Array.isArray(body.tools) ? body.tools : [];
    return tools
        .map((tool: any) => tool?.function?.name ?? tool?.name)
        .filter((name: unknown): name is string => typeof name === 'string')
        .sort();
}

function encodeOpenAIChatSSE(body: Record<string, any>, turn: LoopbackLLMTurn, requestIndex: number): string {
    const calls = (turn.toolCalls ?? []).map((call, index) => ({
        index,
        id: call.toolCallId,
        type: 'function',
        function: {
            name: call.toolName,
            arguments: JSON.stringify(call.args ?? {}),
        },
    }));
    const finishReason = calls.length > 0 ? 'tool_calls' : 'stop';
    const delta: Record<string, unknown> = { role: 'assistant' };
    if (calls.length > 0) {
        delta.tool_calls = calls;
        if (turn.text !== undefined) delta.content = turn.text;
    } else {
        delta.content = turn.text ?? '';
    }

    const chunk = (d: Record<string, unknown>, finish_reason: string | null) => ({
        id: `loopback-${requestIndex}`,
        object: 'chat.completion.chunk',
        created: 1,
        model: typeof body.model === 'string' ? body.model : 'loopback-model',
        choices: [{ index: 0, delta: d, finish_reason }],
    });

    const finished = chunk({}, finishReason);
    const frames: object[] = [
        ...(turn.reasoning ? [chunk({ reasoning_content: turn.reasoning }, null)] : []),
        chunk(delta, null),
        finished,
        ...(turn.usage ? [{ ...finished, choices: [], usage: turn.usage }] : []),
    ];
    return frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
}

export async function startLoopbackLLMProvider(initialHandler?: LoopbackLLMHandler): Promise<LoopbackLLMProvider> {
    let handler = initialHandler;
    const queue: LoopbackLLMTurn[] = [];
    const requests: LoopbackLLMRequest[] = [];

    const server = createServer(async (req, res) => {
        try {
            const chunks: Buffer[] = [];
            for await (const chunk of req) {
                chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
            }
            const rawBody = Buffer.concat(chunks).toString('utf8');
            const body = rawBody ? JSON.parse(rawBody) : {};
            const recorded: LoopbackLLMRequest = {
                path: req.url ?? '/',
                headers: req.headers,
                body,
                messages: Array.isArray(body.messages) ? body.messages : (Array.isArray(body.input) ? body.input : []),
                toolNames: extractToolNames(body),
            };
            const index = requests.length;
            requests.push(recorded);

            const turn = queue.length > 0
                ? queue.shift()!
                : ((await handler?.(recorded, index)) ?? {});

            if (turn.status && turn.status >= 400) {
                res.writeHead(turn.status, {
                    'content-type': 'application/json',
                    connection: 'close',
                });
                res.end(JSON.stringify(turn.errorBody ?? { error: { message: 'Loopback error' } }));
                return;
            }

            if (turn.frames) {
                res.writeHead(200, {
                    'content-type': 'text/event-stream',
                    connection: 'close',
                });
                const payload = turn.frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('');
                res.end(recorded.path.endsWith('/messages') ? payload : `${payload}data: [DONE]\n\n`);
                return;
            }

            res.writeHead(200, {
                'content-type': 'text/event-stream',
                connection: 'close',
            });
            res.end(encodeOpenAIChatSSE(body, turn, index + 1));
        } catch (error) {
            res.writeHead(500, { 'content-type': 'application/json', connection: 'close' });
            res.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
        }
    });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
    });

    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    return {
        url: `${origin}/v1`,
        origin,
        requests,
        setHandler(next?: LoopbackLLMHandler) {
            handler = next;
        },
        replyNext(turn: LoopbackLLMTurn) {
            queue.push(turn);
        },
        close() {
            return new Promise<void>((resolve) => {
                server.closeAllConnections?.();
                server.close(() => resolve());
            });
        },
    };
}
