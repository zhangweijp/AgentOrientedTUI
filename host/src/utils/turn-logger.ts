import type { ModelMessage } from 'ai';
import type { AdoptedModelRequest, ToolResult } from '@aotui/agent-driver';

export interface TurnLoggerOptions {
    sessionId: string;
    aotuiSourceName?: string;
    write?: (text: string) => void;
    env?: NodeJS.ProcessEnv;
}

interface ExtractedToolCall {
    toolName: string;
    toolCallId: string;
    input: unknown;
}

const DEFAULT_AOTUI_SOURCE_NAME = 'AOTUI';
const MAX_ERROR_SUMMARY_CHARS = 300;

export function isTurnLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    if (env.AOTUI_TURN_LOG === '1') return true;
    if (env.AOTUI_TURN_LOG === '0') return false;
    return !env.VITEST && env.NODE_ENV !== 'test';
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function indentBlock(text: string, indent: string): string {
    return text
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map(line => (line.length > 0 ? `${indent}${line}` : ''))
        .join('\n');
}

function formatJsonValue(value: unknown, indent: string): string {
    if (value === undefined) return `${indent}(none)`;
    try {
        const formatted = JSON.stringify(value, null, 2);
        return indentBlock(formatted ?? String(value), indent);
    } catch {
        return indentBlock(String(value), indent);
    }
}

function singleLineSummary(text: string, maxChars: number): string {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    if (collapsed.length <= maxChars) return collapsed;
    return `${collapsed.slice(0, maxChars - 1)}…`;
}

function extractToolCalls(message: ModelMessage): ExtractedToolCall[] {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return [];
    const calls: ExtractedToolCall[] = [];
    for (const part of message.content as readonly unknown[]) {
        if (!isRecord(part) || part.type !== 'tool-call') continue;
        const toolName = typeof part.toolName === 'string' ? part.toolName : String(part.toolName ?? 'unknown');
        const toolCallId = typeof part.toolCallId === 'string' ? part.toolCallId : String(part.toolCallId ?? '');
        const input = 'input' in part ? part.input : part.args;
        calls.push({ toolName, toolCallId, input });
    }
    return calls;
}

function formatToolCall(call: ExtractedToolCall, index: number, total: number): string {
    const lines: string[] = [
        `  [${index + 1}/${total}] ${call.toolName} (callId=${call.toolCallId})`,
    ];

    if (call.toolName === 'run_code' && isRecord(call.input) && typeof call.input.code === 'string') {
        const meta: string[] = [];
        if (call.input.imports !== undefined) {
            try {
                meta.push(`imports=${JSON.stringify(call.input.imports)}`);
            } catch {
                meta.push(`imports=${String(call.input.imports)}`);
            }
        }
        if (call.input.reset !== undefined) {
            meta.push(`reset=${String(call.input.reset)}`);
        }
        if (meta.length > 0) {
            lines.push(`    ${meta.join(', ')}`);
        }
        lines.push('    code:');
        lines.push(indentBlock(call.input.code, '      '));
        return lines.join('\n');
    }

    lines.push(formatJsonValue(call.input, '    '));
    return lines.join('\n');
}

function formatToolResult(result: ToolResult, index: number, total: number): string {
    const status = result.outcomeStatus ?? (result.error ? 'failed' : 'succeeded');
    let line = `  [${index + 1}/${total}] ${result.toolName} (callId=${result.toolCallId}) -> ${status}`;

    if (result.subcalls && result.subcalls.length > 0) {
        const subcalls = result.subcalls
            .map(sub => `${sub.toolName}:${sub.status}${sub.code ? `(${sub.code})` : ''}`)
            .join(', ');
        line += ` | subcalls: ${subcalls}`;
    }

    if (result.error) {
        const message = singleLineSummary(result.error.message, MAX_ERROR_SUMMARY_CHARS);
        line += ` | ${result.error.code}: ${message}`;
    }

    return line;
}

export class TurnLogger {
    private readonly sessionId: string;
    private readonly aotuiSourceName: string;
    private readonly write: (text: string) => void;
    private readonly env: NodeJS.ProcessEnv | undefined;
    private readonly seenStaticViews = new Set<string>();
    private turn = 0;

    constructor(options: TurnLoggerOptions) {
        this.sessionId = options.sessionId;
        this.aotuiSourceName = options.aotuiSourceName ?? DEFAULT_AOTUI_SOURCE_NAME;
        this.write = options.write ?? ((text: string) => console.log(text));
        this.env = options.env;
    }

    private isEnabled(): boolean {
        return isTurnLogEnabled(this.env ?? process.env);
    }

    private currentTurnNumber(): number {
        return this.turn > 0 ? this.turn : 1;
    }

    resetStaticViews(): void {
        this.seenStaticViews.clear();
    }

    onModelRequest(request: AdoptedModelRequest): void {
        if (!this.isEnabled()) return;
        this.turn += 1;

        const aotuiSource = request.sources.find(source => source.name === this.aotuiSourceName);
        const aotuiMessages = aotuiSource?.messages ?? [];

        const newStaticViews: string[] = [];
        const projections: string[] = [];

        for (const msg of aotuiMessages) {
            if (typeof msg.content !== 'string' || msg.content.length === 0) continue;
            if (msg.region === 'static' && msg.timestamp !== 1) {
                if (!this.seenStaticViews.has(msg.content)) {
                    this.seenStaticViews.add(msg.content);
                    newStaticViews.push(msg.content);
                }
            } else if (msg.region === 'projection') {
                projections.push(msg.content);
            }
        }

        const lines: string[] = [
            `[AOTUI Turn #${this.turn} Snapshot] (session=${this.sessionId})`,
        ];

        if (newStaticViews.length > 0) {
            lines.push('[AOTUI Static Views]');
            lines.push(newStaticViews.join('\n\n'));
        }

        if (projections.length > 0) {
            lines.push(projections.join('\n\n'));
        } else {
            lines.push('(none)');
        }

        this.write(lines.join('\n'));
    }

    onAssistantMessage(message: ModelMessage): void {
        if (!this.isEnabled()) return;
        const turn = this.currentTurnNumber();
        const calls = extractToolCalls(message);

        if (calls.length === 0) {
            this.write(`[AOTUI Turn #${turn} ToolCalls] (none)`);
            return;
        }

        const lines = [
            `[AOTUI Turn #${turn} ToolCalls] (${calls.length})`,
            ...calls.map((call, index) => formatToolCall(call, index, calls.length)),
        ];
        this.write(lines.join('\n'));
    }

    onToolResult(results: readonly ToolResult[]): void {
        if (!this.isEnabled() || results.length === 0) return;
        const turn = this.currentTurnNumber();
        const lines = [
            `[AOTUI Turn #${turn} ToolResults] (${results.length})`,
            ...results.map((result, index) => formatToolResult(result, index, results.length)),
        ];
        this.write(lines.join('\n'));
    }
}
