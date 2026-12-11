import { isDeepStrictEqual } from 'node:util';
import { createParser } from 'eventsource-parser';
import type { ModelMessage } from 'ai';
import type { LLMResponse } from './interfaces.js';
import type { ModelAttemptUsage } from './managed-contracts.js';
import { modelResponseIssue, type ModelResponseValidationReason } from './model-validation.js';
import { fail } from './managed-execution.js';

export type ManagedWireFormat = 'chat' | 'responses';
type ObjectValue = Record<string, unknown>;
const record = (value: unknown): ObjectValue | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : undefined;

const wireMismatch = () => fail('E_WIRE_UNVERIFIED', 'The encoded input does not match the captured message roles, order and content.');

function matchesToolInput(encoded: unknown, input: unknown): boolean {
    const original = JSON.stringify(input);
    if (typeof encoded !== 'string' || original === undefined) return false;
    if (encoded === original) return true;
    // Some SDKs sort object properties when replaying a client call. Require an
    // unambiguous JSON encoding before comparing values; duplicate keys must fail.
    try {
        const decoded: unknown = JSON.parse(encoded);
        return JSON.stringify(decoded) === encoded && isDeepStrictEqual(decoded, JSON.parse(original));
    } catch {
        return false;
    }
}

function resultText(output: Extract<ModelMessage, {role: 'tool'}>['content'][number]) {
    if (output.type !== 'tool-result') return wireMismatch();
    switch (output.output.type) {
        case 'error-text': case 'text': return output.output.value;
        case 'execution-denied': return output.output.reason ?? 'Tool execution denied.';
        default: return JSON.stringify(output.output.value);
    }
}

/** The verified Native profile supports text and original client function-call/result history only. */
export function verifyManagedInput(format: ManagedWireFormat, body: ObjectValue, messages: readonly ModelMessage[], summary: boolean): void {
    const encoded = format === 'chat' ? body.messages : body.input;
    if (!Array.isArray(encoded)) return wireMismatch();
    if (body.previous_response_id || body.conversation || body.instructions || body.prompt || body.context_management ||
        body.additional_tools || body.functions || body.function_call || (body.tool_choice && body.tool_choice !== 'auto' && body.tool_choice !== 'none'))
        return wireMismatch();
    if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some(tool => record(tool)?.type !== 'function' || record(tool)?.defer_loading) ||
        (summary && body.tools.length))) return wireMismatch();
    const entries: unknown[] = encoded;
    let cursor = 0;
    function next(): ObjectValue {
        return record(entries[cursor++]) ?? wireMismatch();
    }
    for (const message of messages) {
        if (message.role === 'tool') {
            for (const part of message.content) {
                if (part.type !== 'tool-result') return wireMismatch();
                const actual = next(), content = resultText(part);
                if (format === 'chat' ? actual.role !== 'tool' || actual.tool_call_id !== part.toolCallId || actual.content !== content :
                    actual.type !== 'function_call_output' || actual.call_id !== part.toolCallId || actual.output !== content) return wireMismatch();
            }
            continue;
        }
        if (message.role === 'assistant' && Array.isArray(message.content)) {
            const clientCalls = message.content.filter(part => part.type === 'tool-call');
            if (clientCalls.some(call => call.providerExecuted) || message.content.some(part =>
                part.type !== 'text' && part.type !== 'reasoning' && part.type !== 'tool-call')) return wireMismatch();
            const narrative = message.content.filter(part => part.type === 'text').map(part => part.text).join('');
            const reasoning = message.content.filter(part => part.type === 'reasoning').map(part => part.text).join('');
            if (format === 'chat') {
                const actual = next();
                if (actual.role !== 'assistant' || (actual.content ?? '') !== narrative ||
                    (actual.reasoning_content !== undefined && actual.reasoning_content !== '' && actual.reasoning_content !== reasoning)) return wireMismatch();
                const encodedCalls = actual.tool_calls ?? [];
                if (!Array.isArray(encodedCalls) || encodedCalls.length !== clientCalls.length) return wireMismatch();
                for (const [index, call] of clientCalls.entries()) {
                    const encodedCall = encodedCalls[index], args = record(record(encodedCall)?.function)?.arguments;
                    if (!matchesToolInput(args, call.input) || !isDeepStrictEqual(encodedCall, { type: 'function',
                        id: call.toolCallId, function: { name: call.toolName, arguments: args } })) return wireMismatch();
                }
            } else {
                // Responses can group text into message items and serialize each tool separately.
                for (const part of message.content) {
                    const actual = next();
                    if (part.type === 'text' && actual.role === 'assistant' && responsesText(actual.content) === part.text) continue;
                    if (part.type === 'tool-call' && actual.type === 'function_call' && actual.call_id === part.toolCallId &&
                        actual.name === part.toolName && matchesToolInput(actual.arguments, part.input)) continue;
                    return wireMismatch();
                }
            }
            continue;
        }
        const actual = next();
        if (actual.role !== message.role && !(format === 'responses' && message.role === 'system' && actual.role === 'developer')) return wireMismatch();
        const text = typeof message.content === 'string' ? message.content : message.content.map(part => part.type === 'text' ? part.text : wireMismatch()).join('');
        if (responsesText(actual.content) !== text) return wireMismatch();
    }
    if (cursor !== encoded.length) return wireMismatch();
}

function responsesText(value: unknown): string | undefined {
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.every(part => ['text', 'input_text', 'output_text'].includes(record(part)?.type as string) &&
        typeof record(part)?.text === 'string')) return value.map(part => part.text).join('');
}

interface RawCall { id: string; name: string; args: string }
export class ManagedResponseWire {
    private invalid?: ModelResponseValidationReason;
    private terminalUsage = false;
    private usage?: Partial<Record<keyof ModelAttemptUsage, number>>;
    private usageConflict = false;
    private header = false;
    private done = false;
    private finish?: string;
    private nativeFinish?: unknown;
    private responseId?: string;
    private text = '';
    private readonly calls = new Map<number, RawCall>();
    private readonly items = new Map<number, { id: string; type: string; done: boolean }>();
    private totalBytes = 0;
    private closed: Promise<void> = Promise.resolve();
    private cancel?: () => Promise<void>;

    constructor(readonly format: ManagedWireFormat, private readonly openRouter: boolean,
        private readonly reportUsage: (usage: ModelAttemptUsage) => void) {}

    private bad(reason: ModelResponseValidationReason) { this.invalid ??= reason; }

    private captureTerminalUsage(raw: unknown): void {
        const counters = record(raw);
        if (!counters || this.usageConflict) return;
        const fields = {
            inputTokens: counters[this.format === 'chat' ? 'prompt_tokens' : 'input_tokens'],
            outputTokens: counters[this.format === 'chat' ? 'completion_tokens' : 'output_tokens'],
            totalTokens: counters.total_tokens,
        };
        for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const) {
            const value = fields[key];
            if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) continue;
            if (this.usage?.[key] !== undefined && this.usage[key] !== value) {
                this.usageConflict = true;
                this.usage = undefined;
                return;
            }
            (this.usage ??= {})[key] = value;
        }
    }

    wrap(response: Response, signal: AbortSignal): Response {
        if (!response.ok || !response.body) return response;
        const reader = response.body.getReader(), decoder = new TextDecoder();
        const parser = createParser({ onEvent: ({ data }) => {
            if (this.invalid) return;
            if (data === '[DONE]') {
                if (this.done && this.format === 'chat') this.bad('duplicate_done');
                this.done = true;
                return;
            }
            try {
                const value = record(JSON.parse(data));
                if (!value || this.done) return this.bad('frame_out_of_order');
                if (this.format === 'chat') {
                    this.chat(value);
                    if (this.finish && !this.invalid) this.captureTerminalUsage(value.usage);
                } else this.responses(value);
            } catch { this.bad('malformed_sse_json'); }
        } });
        let released!: () => void;
        this.closed = new Promise(resolve => { released = resolve; });
        let ended = false;
        let cancelled = false;
        const release = () => {
            if (ended) return;
            ended = true;
            signal.removeEventListener('abort', abort);
            reader.releaseLock();
            released();
        };
        const cancel = this.cancel = async () => {
            if (ended) return;
            cancelled = true;
            try { await reader.cancel(); } finally { release(); }
        };
        const abort = () => { void cancel().catch(() => {}); };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        let lastCR = false;
        const body = new ReadableStream<Uint8Array>({
            pull: async controller => {
                try {
                    const chunk = await reader.read();
                    if (chunk.done) {
                        parser.feed(decoder.decode() + (lastCR ? '\n' : ''));
                        if (!cancelled && !signal.aborted && this.header && this.finish && this.done && !this.invalid && this.usage)
                            this.reportUsage(Object.freeze(this.usage));
                        controller.close(); release(); return;
                    }
                    this.totalBytes += chunk.value.byteLength;
                    if (this.totalBytes > 4 * 1024 * 1024) {
                        this.bad('stream_size_limit');
                        throw new Error(modelResponseIssue('stream_size_limit').message);
                    }
                    lastCR = chunk.value.at(-1) === 13;
                    parser.feed(decoder.decode(chunk.value, { stream: true }));
                    controller.enqueue(chunk.value);
                } catch (error) {
                    if (!signal.aborted) this.bad('stream_read_failed');
                    controller.error(error); await cancel();
                }
            },
            cancel,
        });
        return new Response(body, response);
    }

    async close(): Promise<void> {
        // A provider parser may stop consuming on an error. Cancel its original reader.
        await this.cancel?.();
        await this.closed;
    }

    private chat(frame: ObjectValue) {
        if (frame.error != null) return this.bad('provider_error_frame');
        if (typeof frame.id !== 'string' || !frame.id || (this.responseId && frame.id !== this.responseId))
            return this.bad('response_id_mismatch');
        this.responseId = frame.id;
        if (!Array.isArray(frame.choices) || frame.choices.length > 1) return this.bad('invalid_choices');
        if (frame.choices.length === 0) {
            if (!frame.usage) this.bad('empty_choice');
            else if (this.terminalUsage) this.bad('post_finish_output');
            else if (this.finish !== undefined) this.terminalUsage = true;
            return;
        }
        const choice = record(frame.choices[0]), delta = record(choice?.delta);
        if (!choice || choice.index !== 0 || !delta) return this.bad('invalid_choice');
        if (this.finish !== undefined) {
            // OpenRouter and other OpenAI-compatible gateways may emit one empty-delta terminal usage frame before [DONE].
            const usage = record(frame.usage);
            const usageOnly = usage && ['prompt_tokens', 'completion_tokens', 'total_tokens'].every(key =>
                Number.isSafeInteger(usage[key]) && Number(usage[key]) >= 0);
            const emptyDelta = Object.entries(delta).every(([key, value]) =>
                key === 'role' ? value === 'assistant'
                : key === 'reasoning_details' ? value === null || (Array.isArray(value) && value.length === 0)
                : ['content', 'reasoning', 'reasoning_content', 'refusal'].includes(key) && (value === '' || value === null));
            const validFinish = choice.finish_reason === this.finish || choice.finish_reason === null || choice.finish_reason === undefined;
            if (this.terminalUsage || !usageOnly || !validFinish || !emptyDelta ||
                (choice.native_finish_reason != null && choice.native_finish_reason !== this.nativeFinish) || choice.logprobs != null ||
                Object.keys(choice).some(key => !['index', 'delta', 'finish_reason', 'native_finish_reason', 'logprobs'].includes(key)))
                return this.bad('post_finish_output');
            this.terminalUsage = true;
            return;
        }
        if (delta.role !== undefined) {
            if (delta.role !== 'assistant') return this.bad('invalid_assistant_role');
            this.header = true;
        }
        if (typeof delta.content === 'string') this.text += delta.content;
        if (delta.function_call !== undefined) return this.bad('legacy_tool_call');
        if (delta.tool_calls !== undefined) {
            if (!Array.isArray(delta.tool_calls)) return this.bad('invalid_tool_fragments');
            for (const input of delta.tool_calls) {
                const part = record(input), fn = record(part?.function);
                const index = part?.index;
                if (!part || !Number.isSafeInteger(index) || Number(index) < 0 || !fn ||
                    (part.type !== undefined && part.type !== 'function')) return this.bad('invalid_tool_position');
                const previous = this.calls.get(Number(index));
                if (!previous) {
                    if (Number(index) !== this.calls.size || typeof part.id !== 'string' || !part.id || typeof fn.name !== 'string' || !fn.name)
                        return this.bad('missing_tool_declaration');
                    this.calls.set(Number(index), { id: part.id, name: fn.name, args: typeof fn.arguments === 'string' ? fn.arguments : '' });
                } else {
                    if ((part.id && part.id !== previous.id) || (fn.name && fn.name !== previous.name))
                        return this.bad('conflicting_tool_declaration');
                    if (typeof fn.arguments === 'string') previous.args += fn.arguments;
                }
            }
        }
        if (typeof choice.finish_reason === 'string') {
            this.finish = choice.finish_reason;
            this.nativeFinish = choice.native_finish_reason;
        }
    }

    private responses(frame: ObjectValue) {
        const type = frame.type;
        if (type === 'response.created') {
            const id = record(frame.response)?.id;
            if (this.header || typeof id !== 'string' || !id) return this.bad('response_creation_invalid');
            this.header = true;
            this.responseId = id;
            return;
        }
        if (!this.header) return this.bad('response_creation_missing');
        if (type === 'response.in_progress') {
            if (record(frame.response)?.id !== this.responseId) this.bad('response_progress_mismatch');
            return;
        }
        if (type === 'response.completed') {
            const response = record(frame.response);
            if (response?.id !== this.responseId || response?.status !== 'completed' || [...this.items.values()].some(item => !item.done))
                return this.bad('response_completion_invalid');
            this.done = true;
            this.finish = this.calls.size ? 'tool_calls' : 'stop';
            this.captureTerminalUsage(response.usage);
            return;
        }
        if (type === 'response.output_item.added' || type === 'response.output_item.done') {
            const item = record(frame.item), index = frame.output_index;
            if (!Number.isSafeInteger(index) || !item || typeof item.id !== 'string' ||
                !['message', 'function_call', 'reasoning'].includes(String(item.type))) return this.bad('response_item_invalid');
            const key = Number(index);
            if (type === 'response.output_item.added') {
                if (key !== this.items.size || [...this.items.values()].some(entry => entry.id === item.id)) return this.bad('response_item_duplicate');
                this.items.set(key, { id: item.id, type: String(item.type), done: false });
                return;
            }
            const existing = this.items.get(key);
            if (!existing || existing.id !== item.id || existing.type !== item.type || existing.done) return this.bad('response_item_mismatch');
            existing.done = true;
            if (item.type === 'function_call') {
                if (typeof item.call_id !== 'string' || !item.call_id || typeof item.name !== 'string' || !item.name ||
                    typeof item.arguments !== 'string') return this.bad('response_function_incomplete');
                this.calls.set(key, { id: item.call_id, name: item.name, args: item.arguments });
            }
            return;
        }
        const existing = this.items.get(Number(frame.output_index));
        if (!existing || existing.done || existing.id !== frame.item_id) return this.bad('response_event_unbound');
        if (type === 'response.output_text.delta' && typeof frame.delta === 'string') this.text += frame.delta;
        else if (typeof type !== 'string' || !/^response\.(content_part|output_text|function_call_arguments|reasoning_summary_part|reasoning_summary_text)\.(added|delta|done)$/.test(type))
            this.bad('response_event_unsupported');
    }

    private checkTermination() {
        if (!this.header) this.bad('missing_assistant_header');
        else if (!this.done) this.bad('missing_done');
        else if (!this.finish) this.bad('missing_finish_reason');
    }

    unreadable() {
        this.checkTermination();
        return modelResponseIssue(this.invalid ?? 'sdk_normalization_failed');
    }

    classify(response: LLMResponse, summary: boolean): LLMResponse {
        const ids = new Set<string>();
        const calls = [...this.calls.values()].map(call => {
            if (ids.has(call.id)) this.bad('duplicate_tool_id');
            ids.add(call.id);
            let args: unknown = call.args;
            try { args = JSON.parse(call.args); } catch { this.bad('invalid_tool_arguments'); }
            return { toolCallId: call.id, toolName: call.name, args };
        });
        this.checkTermination();
        let assistantMessage = response.assistantMessage;
        const hasProviderExecutedCall = assistantMessage?.role === 'assistant' && Array.isArray(assistantMessage.content) &&
            assistantMessage.content.some(part => part.type === 'tool-call' && part.providerExecuted === true);
        if (response.toolMessages?.length || hasProviderExecutedCall) {
            this.bad('normalized_calls_mismatch');
        } else if (!isDeepStrictEqual(response.toolCalls, calls)) {
            // Some providers emit parallel tool calls in completion order instead of wire index order.
            // Accept only a strict 1-to-1 bijection preserving exact call ID, name and arguments,
            // and align assistantMessage tool-call parts back to wire index order.
            const byId = new Map(response.toolCalls.map(call => [call.toolCallId, call]));
            const reorderedBijection = response.toolCalls.length === calls.length && byId.size === calls.length &&
                calls.every(wireCall => {
                    const matched = byId.get(wireCall.toolCallId);
                    return matched !== undefined && matched.toolName === wireCall.toolName && isDeepStrictEqual(matched.args, wireCall.args);
                });
            if (!reorderedBijection) {
                this.bad('normalized_calls_mismatch');
            } else if (assistantMessage?.role === 'assistant' && Array.isArray(assistantMessage.content)) {
                const partById = new Map<string, (typeof assistantMessage.content)[number]>();
                for (const part of assistantMessage.content) {
                    if (part.type === 'tool-call') partById.set(part.toolCallId, part);
                }
                if (partById.size === calls.length && calls.every(wireCall => partById.has(wireCall.toolCallId))) {
                    let cursor = 0;
                    const reordered = assistantMessage.content.map(part =>
                        part.type === 'tool-call' ? partById.get(calls[cursor++]!.toolCallId)! : part
                    );
                    assistantMessage = { ...assistantMessage, content: reordered };
                } else {
                    this.bad('normalized_calls_mismatch');
                }
            }
        }
        const normalizedText = typeof assistantMessage?.content === 'string' ? assistantMessage.content :
            assistantMessage?.content.map(part => part.type === 'text' ? part.text : '').join('') ?? '';
        if (this.text !== normalizedText) this.bad('normalized_text_mismatch');
        if (this.finish === 'length') this.bad('length_limit');
        if (this.finish === 'content_filter') this.bad('content_filter');
        if (calls.length) {
            if (summary) this.bad('summary_contains_tool');
            if (this.finish !== 'tool_calls' || response.finish.finishReason !== 'tool-calls') this.bad('invalid_tool_finish');
        } else if (!this.text.trim()) this.bad('empty_final_text');
        else if (this.finish !== 'stop' || response.finish.finishReason !== 'stop') this.bad('invalid_final_finish');
        const protocolIssue = this.invalid && modelResponseIssue(this.invalid);
        return { ...response, ...(assistantMessage !== undefined && { assistantMessage }), toolCalls: calls, protocolIssue };
    }
}
