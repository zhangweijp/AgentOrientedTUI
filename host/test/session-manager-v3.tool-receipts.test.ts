import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelMessage } from 'ai';
import { SessionManagerV3 } from '../src/core/session-manager-v3.js';
import { MessageService } from '../src/core/message-service.js';

/** Unit boundary: the Host owns persisted conversation messages and their updates. */
interface ReceiptHarness {
    sessions: Map<string, { sources: { host: {
        notifyNewMessage(): void;
    } } }>;
    handleMessage(topicId: string, type: 'assistant' | 'tool', message: ModelMessage): void;
}

describe('SessionManagerV3 tool receipt updates', () => {
    let manager: SessionManagerV3;
    let harness: ReceiptHarness;
    let messages: MessageService;
    let order: string[];
    let notify: ReturnType<typeof vi.fn>;
    const topicId = 'receipt-topic';
    const receipt: ModelMessage = { role: 'tool', content: [{
        type: 'tool-result', toolCallId: 'call-1', toolName: 'semantic_read_diagnostics',
        output: { type: 'json', value: { outcomeStatus: 'succeeded' } },
    }] };

    beforeEach(() => {
        order = [];
        messages = new MessageService();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(messages, 'addMessage').mockImplementation((_topic, message) => {
            order.push('persist');
            return { ...message, id: 'message-1', timestamp: 1 };
        });
        // This unit exercises handleMessage only; lifecycle dependencies are
        // deliberately not constructed and are never touched by the boundary.
        type Dependencies = ConstructorParameters<typeof SessionManagerV3>;
        manager = new SessionManagerV3({} as Dependencies[0],
            {} as Dependencies[1], messages);
        harness = manager as unknown as ReceiptHarness;
        notify = vi.fn(() => { order.push('notify'); });
        harness.sessions.set(topicId, { sources: { host: {
            notifyNewMessage: notify,
        } } });
        manager.on('message', () => { order.push('gui'); });
    });

    afterEach(async () => {
        // These are message-boundary fixtures, not live Desktop sessions.
        harness.sessions.clear();
        await manager.cleanup();
        vi.restoreAllMocks();
    });

    it('notifies the Host Source after persisting a tool receipt without a View update', () => {
        harness.handleMessage(topicId, 'tool', receipt);
        expect(messages.addMessage).toHaveBeenCalledWith(topicId, receipt);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['persist', 'notify', 'gui']);
    });

    it('does not schedule another model turn for a final assistant message', () => {
        harness.handleMessage(topicId, 'assistant', { role: 'assistant', content: 'Finished.' });
        expect(notify).not.toHaveBeenCalled();
        expect(order).toEqual(['persist', 'gui']);
    });

    it('does not announce a receipt that failed to persist', () => {
        vi.mocked(messages.addMessage).mockImplementation(() => { throw new Error('write failed'); });
        expect(() => harness.handleMessage(topicId, 'tool', receipt)).toThrow('write failed');
        expect(notify).not.toHaveBeenCalled();
        expect(order).toEqual([]);
    });

    it('isolates stale session callbacks after topic rebuild and persists closing tool results without scheduling new turns', () => {
        const guiEvents: unknown[] = [];
        manager.on('message', event => { guiEvents.push(event); });

        const oldNotify = vi.fn();
        const stubSource = (name: string, extra: Record<string, unknown> = {}) => ({
            name,
            getContext: vi.fn(),
            onUpdate: vi.fn(() => () => {}),
            ...extra,
        });
        const oldSources = {
            systemPrompt: stubSource('system'),
            aotui: stubSource('aotui', { resetStaticPresentation: vi.fn() }),
            host: stubSource('host', { notifyNewMessage: oldNotify }),
            skill: stubSource('skill'),
            mcp: stubSource('mcp'),
        };
        const oldDriver = (manager as unknown as {
            createAgentDriver(id: string, sources: unknown, config: unknown): { config: Record<string, (...args: unknown[]) => void> };
        }).createAgentDriver(topicId, oldSources, { model: 'm', provider: { id: 'p' } });

        (harness.sessions as Map<string, unknown>).set(topicId, {
            topicId, sources: oldSources, closing: { started: Promise.resolve(), completion: Promise.resolve() },
        });
        oldDriver.config.onAssistantMessage?.({ role: 'assistant', content: 'stale-assistant' });
        oldDriver.config.onTextDelta?.('stale-delta');
        expect(messages.addMessage).not.toHaveBeenCalled();
        expect(guiEvents).toEqual([]);

        oldDriver.config.onToolResult?.(receipt, []);
        expect(messages.addMessage).toHaveBeenCalledTimes(1);
        expect(messages.addMessage).toHaveBeenCalledWith(topicId, receipt);
        expect(oldNotify).not.toHaveBeenCalled();
        expect(guiEvents).toEqual([]);

        const newNotify = vi.fn();
        const newSources = {
            systemPrompt: { name: 'system' },
            aotui: { name: 'aotui', resetStaticPresentation: vi.fn() },
            host: { name: 'host', notifyNewMessage: newNotify },
            skill: { name: 'skill' },
            mcp: { name: 'mcp' },
        };
        (harness.sessions as Map<string, unknown>).set(topicId, { topicId, sources: newSources });
        oldDriver.config.onAssistantMessage?.({ role: 'assistant', content: 'late-old-assistant' });
        oldDriver.config.onToolResult?.(receipt, []);
        oldDriver.config.onTextDelta?.('late-old-delta');
        expect(messages.addMessage).toHaveBeenCalledTimes(1);
        expect(newNotify).not.toHaveBeenCalled();
        expect(guiEvents).toEqual([]);
    });
});
