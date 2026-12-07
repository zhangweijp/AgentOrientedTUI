import type { ModelMessage } from 'ai';
import { compactToolResultPartForHistory, type ToolResultPartLike } from '@aotui/agent-driver-v2';
import type { Message } from '../types/messages.js';
import { createMessageId } from '../types/messages.js';
import * as messageDb from '../db/messages.js';
import { getDb, persistDatabase } from '../db/index.js';
import { COMPACTION_TOOL_NAME, isCompactionAnchor } from './compaction-receipt.js';

const TOOL_RESULT_COMPACTED_PLACEHOLDER = '[Old tool result content cleared by context compaction]';

type CompactionTrigger = 'agent' | 'host_fallback';

interface CompactionOptions {
    trigger: CompactionTrigger;
    reason?: string;
    summary?: string;
    minMessages?: number;
    keepRecentMessages?: number;
    createSyntheticMessages?: boolean;
    preserveRecentPair?: boolean;
}

interface CompactionResult {
    compacted: boolean;
    trigger: CompactionTrigger;
    summary: string;
    compactedMessageCount: number;
    cleanedToolResultCount: number;
    syntheticMessages: Message[];
}

function toCompactionSummary(messages: Message[]): string {
    const recent = messages.slice(-12);
    const userNotes: string[] = [];
    const assistantNotes: string[] = [];

    for (const message of recent) {
        const text = extractDisplayText(message).trim();
        if (!text) continue;
        const clipped = text.length > 220 ? `${text.slice(0, 220)}...` : text;
        if (message.role === 'user') {
            userNotes.push(clipped);
        } else if (message.role === 'assistant') {
            assistantNotes.push(clipped);
        }
    }

    return [
        'Goal: Continue the current task with compacted context.',
        userNotes.length > 0
            ? `Recent user intents: ${userNotes.slice(-4).join(' | ')}`
            : 'Recent user intents: none captured.',
        assistantNotes.length > 0
            ? `Recent assistant progress: ${assistantNotes.slice(-4).join(' | ')}`
            : 'Recent assistant progress: none captured.',
        'Instruction: Continue from latest state, and ask for clarification if required details are missing.',
    ].join('\n');
}

function extractDisplayText(message: Message): string {
    if (typeof message.content === 'string') {
        return message.content;
    }

    if (!Array.isArray(message.content)) {
        return '';
    }

    const parts: string[] = [];
    for (const part of message.content as any[]) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' || part.type === 'reasoning') {
            parts.push(String(part.text || ''));
            continue;
        }
        if (part.type === 'tool-call') {
            parts.push(`Tool call: ${part.toolName || 'unknown'}`);
            continue;
        }
        if (part.type === 'tool-result') {
            parts.push(part.output.type === 'text' || part.output.type === 'error-text'
                ? part.output.value : JSON.stringify(part.output));
        }
    }

    return parts.join('\n').trim();
}

function estimateTokensFromText(text: string, modelHint?: string): number {
    if (!text) return 0;

    const cjkMatches = text.match(/[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g);
    const cjkRatio = cjkMatches ? cjkMatches.length / text.length : 0;

    let charsPerToken = 4;
    const model = (modelHint || '').toLowerCase();
    if (model.includes('gpt-4o') || model.includes('gpt-4.1') || model.includes('claude-3')) {
        charsPerToken = 3.6;
    } else if (model.includes('gemini') || model.includes('qwen') || model.includes('deepseek')) {
        charsPerToken = 3.4;
    }

    if (cjkRatio > 0.3) {
        charsPerToken = Math.min(charsPerToken, 1.9);
    }

    return Math.ceil(text.length / charsPerToken);
}

function isCompactionToolMessage(message: Message): boolean {
    if (!Array.isArray(message.content)) {
        return false;
    }

    return (message.content as any[]).some((part) => {
        if (!part || typeof part !== 'object') return false;
        if (part.type === 'tool-call' || part.type === 'tool-result') {
            return part.toolName === COMPACTION_TOOL_NAME;
        }
        return false;
    });
}

function collectToolCallIds(message: Message): Set<string> {
    const ids = new Set<string>();
    if (!Array.isArray(message.content)) return ids;
    for (const part of message.content as any[]) {
        if (part?.type === 'tool-call' && typeof part.toolCallId === 'string' && part.toolCallId) {
            ids.add(part.toolCallId);
        }
    }
    return ids;
}

function collectToolResultIds(message: Message): Set<string> {
    const ids = new Set<string>();
    if (!Array.isArray(message.content)) return ids;
    for (const part of message.content as any[]) {
        if (part?.type === 'tool-result' && typeof part.toolCallId === 'string' && part.toolCallId) {
            ids.add(part.toolCallId);
        }
    }
    return ids;
}

function getCompactionToolCallId(message: Message): string | undefined {
    if (message.role !== 'tool' || !Array.isArray(message.content)) return undefined;
    for (const part of message.content as any[]) {
        if (part?.type === 'tool-result' && part.toolName === COMPACTION_TOOL_NAME && typeof part.toolCallId === 'string') {
            return part.toolCallId;
        }
    }
    return undefined;
}

function readCompactionPreservedIds(message: Message): string[] | undefined {
    const opts = (message as { providerOptions?: unknown }).providerOptions;
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) return undefined;
    const aotui = (opts as Record<string, unknown>).aotui;
    if (!aotui || typeof aotui !== 'object' || Array.isArray(aotui)) return undefined;
    const ids = (aotui as Record<string, unknown>).compactionPreservedIds;
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) return undefined;
    return ids;
}

function stripCompactionPreservedIds(message: Message): Message {
    const opts = (message as { providerOptions?: unknown }).providerOptions;
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) return message;
    const aotui = (opts as Record<string, unknown>).aotui;
    if (!aotui || typeof aotui !== 'object' || Array.isArray(aotui) || !Object.hasOwn(aotui, 'compactionPreservedIds')) {
        return message;
    }
    const { compactionPreservedIds: _removed, ...restAotui } = aotui as Record<string, unknown>;
    const { aotui: _oldAotui, ...restOpts } = opts as Record<string, unknown>;
    const nextOpts = Object.keys(restAotui).length > 0
        ? { ...restOpts, aotui: restAotui }
        : (Object.keys(restOpts).length > 0 ? restOpts : undefined);
    const { providerOptions: _oldProviderOpts, ...restMsg } = message as unknown as Record<string, unknown>;
    return {
        ...restMsg,
        ...(nextOpts ? { providerOptions: nextOpts } : {}),
    } as Message;
}

function normalizeProjectedMonotonicTimestamps(messages: Message[]): Message[] {
    if (messages.length <= 1) return messages;
    let floor = messages[0]!.timestamp;
    return messages.map((msg, index) => {
        if (index === 0) return msg;
        if (msg.timestamp < floor) {
            return { ...msg, timestamp: floor };
        }
        floor = msg.timestamp;
        return msg;
    });
}

function resolveActiveSessionWindow(messages: Message[]): {
    anchorIndex: number;
    callIndex: number;
    activeEntries: Message[];
    projected: Message[];
} {
    let anchorIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (isCompactionAnchor(messages[i])) {
            anchorIndex = i;
            break;
        }
    }

    if (anchorIndex < 0) {
        return {
            anchorIndex: -1,
            callIndex: -1,
            activeEntries: messages,
            projected: normalizeProjectedMonotonicTimestamps(messages),
        };
    }

    const anchor = messages[anchorIndex]!;
    const anchorCallId = getCompactionToolCallId(anchor);
    let callIndex = -1;
    if (anchorCallId) {
        for (let i = anchorIndex - 1; i >= 0; i -= 1) {
            if (messages[i]?.role === 'assistant' && collectToolCallIds(messages[i]!).has(anchorCallId)) {
                callIndex = i;
                break;
            }
        }
    }
    if (callIndex < 0 && anchor.role === 'tool' && anchorIndex > 0 && messages[anchorIndex - 1]?.role === 'assistant') {
        callIndex = anchorIndex - 1;
    }

    const preservedIds = readCompactionPreservedIds(anchor);
    const preservedSet = preservedIds ? new Set(preservedIds) : undefined;
    const beforeCallEnd = callIndex >= 0 ? callIndex : anchorIndex;
    const preservedMessages = preservedSet
        ? messages.slice(0, beforeCallEnd).filter(msg => preservedSet.has(msg.id))
        : [];
    const betweenMessages = callIndex >= 0
        ? messages.slice(callIndex + 1, anchorIndex).filter(msg => !preservedSet || !preservedSet.has(msg.id))
        : [];
    const afterAnchor = messages.slice(anchorIndex + 1);
    const activeEntries = [...preservedMessages, ...betweenMessages, ...afterAnchor];

    // Keep the synthetic anchor pair ordered before preserved messages in memory without mutating stored timestamps.
    const projectedAnchorTs = preservedMessages.length > 0
        ? Math.min(anchor.timestamp, preservedMessages[0]!.timestamp)
        : undefined;
    const projectedCall = callIndex >= 0
        ? (projectedAnchorTs !== undefined ? { ...messages[callIndex]!, timestamp: projectedAnchorTs } : messages[callIndex]!)
        : undefined;
    const projectedAnchor = stripCompactionPreservedIds(
        projectedAnchorTs !== undefined ? { ...anchor, timestamp: projectedAnchorTs } : anchor,
    );
    const projected = normalizeProjectedMonotonicTimestamps([
        ...(projectedCall ? [projectedCall] : []),
        projectedAnchor,
        ...activeEntries,
    ]);

    return { anchorIndex, callIndex, activeEntries, projected };
}

function compactToolResultContent(message: Message): { changed: boolean; nextMessage: Message; cleanedParts: number } {
    if (message.role !== 'tool' || !Array.isArray(message.content)) {
        return { changed: false, nextMessage: message, cleanedParts: 0 };
    }

    let cleanedParts = 0;
    const updatedParts = message.content.map(part => {
        if (part.type !== 'tool-result' || part.toolName === COMPACTION_TOOL_NAME) {
            return part;
        }
        const compacted = compactToolResultPartForHistory(part as unknown as ToolResultPartLike, TOOL_RESULT_COMPACTED_PLACEHOLDER);
        if (!compacted.changed) {
            return part;
        }
        cleanedParts += 1;
        return compacted.part as typeof part;
    });

    if (cleanedParts === 0) {
        return { changed: false, nextMessage: message, cleanedParts: 0 };
    }

    return {
        changed: true,
        cleanedParts,
        nextMessage: {
            ...message,
            content: updatedParts,
        },
    };
}

export class MessageService {
    /**
     * 获取话题的所有消息
     */
    getMessages(topicId: string): Message[] {
        return messageDb.getMessages(getDb(), topicId);
    }

    /**
     * 添加消息
     * 
     * @param topicId - 话题 ID
     * @param message - AI SDK v6 的 ModelMessage
     */
    addMessage(topicId: string, message: ModelMessage): Message {
        try {
            const db = getDb();

            const messageWithMeta: Message = {
                ...message,
                id: (message as any).id || createMessageId(),
                timestamp: (message as any).timestamp || Date.now(),
            } as Message;

            console.log(`[MessageService] addMessage to topic ${topicId}:`, {
                id: messageWithMeta.id,
                role: messageWithMeta.role,
                contentLength: typeof message.content === 'string' ? message.content.length : 'non-string'
            });

            messageDb.createMessage(db, topicId, messageWithMeta);
            
            // ✅ 持久化到磁盘
            persistDatabase();
            
            console.log(`[MessageService] Message saved and persisted to disk`);

            return messageWithMeta;
        } catch (error) {
            console.error('[MessageService] Failed to add message:', error);
            throw error;
        }
    }

    updateMessage(topicId: string, message: Message): Message {
        try {
            const db = getDb();
            messageDb.updateMessage(db, topicId, message);
            persistDatabase();
            return message;
        } catch (error) {
            console.error('[MessageService] Failed to update message:', error);
            throw error;
        }
    }

    private getSessionOrderedMessages(topicId: string): Message[] {
        const inserted = messageDb.getMessagesInInsertionOrder(getDb(), topicId);
        return inserted.length > 0 ? inserted : this.getMessages(topicId);
    }

    getMessagesForLLM(topicId: string): Message[] {
        const messages = this.getSessionOrderedMessages(topicId);
        if (messages.length === 0) {
            return messages;
        }

        return resolveActiveSessionWindow(messages).projected;
    }

    estimateContextTokens(topicId: string, modelHint?: string): number {
        const messages = this.getMessagesForLLM(topicId);
        return messages.reduce((total, message) => {
            const display = extractDisplayText(message);
            const roleOverhead = 6;
            const partOverhead = Array.isArray(message.content) ? message.content.length * 2 : 2;
            return total + estimateTokensFromText(display, modelHint) + roleOverhead + partOverhead;
        }, 0);
    }

    compactContext(topicId: string, options: CompactionOptions): CompactionResult {
        const minMessages = options.minMessages ?? 14;
        const keepRecentMessages = options.keepRecentMessages ?? 8;
        const createSyntheticMessages = options.createSyntheticMessages ?? false;

        const allMessages = this.getSessionOrderedMessages(topicId);
        if (allMessages.length < minMessages) {
            return {
                compacted: false,
                trigger: options.trigger,
                summary: '',
                compactedMessageCount: 0,
                cleanedToolResultCount: 0,
                syntheticMessages: [],
            };
        }

        const { activeEntries: activeWindow } = resolveActiveSessionWindow(allMessages);
        if (activeWindow.length < minMessages) {
            return {
                compacted: false,
                trigger: options.trigger,
                summary: '',
                compactedMessageCount: 0,
                cleanedToolResultCount: 0,
                syntheticMessages: [],
            };
        }

        const summary = options.summary?.trim() || toCompactionSummary(activeWindow);
        let cleanupBoundary = Math.max(0, activeWindow.length - keepRecentMessages);

        if (options.preserveRecentPair) {
            // Keep tool-call / tool-result pairs intact when slicing recent history for budget/overflow compaction.
            while (cleanupBoundary > 0) {
                const current = activeWindow[cleanupBoundary];
                const previous = activeWindow[cleanupBoundary - 1];
                if (!current || !previous) break;
                const resultIds = collectToolResultIds(current);
                if (resultIds.size === 0) break;
                const callIds = collectToolCallIds(previous);
                const dependsOnPrev = Array.from(resultIds).some(id => callIds.has(id)) || previous.role === 'tool';
                if (!dependsOnPrev) break;
                cleanupBoundary -= 1;
            }
        }

        let cleanedToolResultCount = 0;
        const compactLimit = options.preserveRecentPair && cleanupBoundary === 0
            ? activeWindow.length
            : cleanupBoundary;
        for (let i = 0; i < compactLimit; i += 1) {
            const message = activeWindow[i]!;
            if (isCompactionToolMessage(message)) {
                continue;
            }

            const { changed, nextMessage, cleanedParts } = compactToolResultContent(message);
            if (!changed) {
                continue;
            }

            cleanedToolResultCount += cleanedParts;
            this.updateMessage(topicId, nextMessage);
        }

        if (options.preserveRecentPair && cleanupBoundary === 0) {
            return {
                compacted: cleanedToolResultCount > 0,
                trigger: options.trigger,
                summary,
                compactedMessageCount: 0,
                cleanedToolResultCount,
                syntheticMessages: [],
            };
        }

        const syntheticMessages: Message[] = [];
        if (createSyntheticMessages) {
            const compactCallId = `compact_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            const preservedIds = options.preserveRecentPair && cleanupBoundary < activeWindow.length
                ? activeWindow.slice(cleanupBoundary).map(msg => msg.id)
                : undefined;

            const assistantCall = this.addMessage(topicId, {
                role: 'assistant',
                content: [
                    {
                        type: 'tool-call',
                        toolCallId: compactCallId,
                        toolName: COMPACTION_TOOL_NAME,
                        input: {
                            trigger: options.trigger,
                            reason: options.reason || 'host hard fallback before next user message',
                        },
                    },
                ],
            } as ModelMessage);

            const toolResult = this.addMessage(topicId, {
                role: 'tool',
                ...(preservedIds && preservedIds.length > 0
                    ? { providerOptions: { aotui: { compactionPreservedIds: preservedIds } } }
                    : {}),
                content: [
                    {
                        type: 'tool-result',
                        toolCallId: compactCallId,
                        toolName: COMPACTION_TOOL_NAME,
                        output: {
                            type: 'json',
                            value: {
                                success: true,
                                trigger: options.trigger,
                                summary,
                                compactedMessageCount: activeWindow.length,
                                cleanedToolResultCount,
                            },
                        },
                    },
                ],
            } as ModelMessage);

            syntheticMessages.push(assistantCall, stripCompactionPreservedIds(toolResult));
        }

        return {
            compacted: true,
            trigger: options.trigger,
            summary,
            compactedMessageCount: activeWindow.length,
            cleanedToolResultCount,
            syntheticMessages,
        };
    }

}
