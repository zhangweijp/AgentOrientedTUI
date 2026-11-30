import { createHash } from 'node:crypto';
import type { ModelMessage } from 'ai';
import type { ContextRegion, MessageWithTimestamp } from './interfaces.js';

function normalizeRegion(region?: ContextRegion): ContextRegion {
  return region ?? 'session';
}

function stripTiming(message: MessageWithTimestamp): ModelMessage {
  const { timestamp: _timestamp, region: _region, ...modelMessage } = message;
  return modelMessage as ModelMessage;
}

export function getClientToolCallIds(message: ModelMessage): string[] {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) {
    return [];
  }

  return message.content.flatMap(part =>
    part?.type === 'tool-call' && part.providerExecuted !== true && typeof part.toolCallId === 'string' ? [part.toolCallId] : []);
}

export function getToolResultIds(message: ModelMessage): string[] {
  if (message.role !== 'tool' || !Array.isArray(message.content)) {
    return [];
  }

  return message.content.flatMap(part =>
    part?.type === 'tool-result' && typeof part.toolCallId === 'string' ? [part.toolCallId] : []);
}

function findMatchingAssistantIndex(messages: readonly ModelMessage[], toolIndex: number): number | null {
  const toolResultIds = new Set(getToolResultIds(messages[toolIndex]));
  if (toolResultIds.size === 0) {
    return null;
  }

  for (let index = toolIndex - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'assistant') {
      const toolCallIds = getClientToolCallIds(message);
      if (toolCallIds.some((id) => toolResultIds.has(id))) {
        return index;
      }
    }

    if (message.role === 'user') {
      break;
    }
  }

  return null;
}

function maybeExpandAssistantTail(messages: readonly ModelMessage[], assistantIndex: number): number {
  const assistantMessage = messages[assistantIndex];
  if (assistantMessage.role !== 'assistant' || getClientToolCallIds(assistantMessage).length > 0) {
    return assistantIndex;
  }

  let cursor = assistantIndex - 1;
  while (cursor >= 0 && messages[cursor]?.role === 'tool') {
    cursor -= 1;
  }

  const candidateAssistantIndex = cursor;
  if (candidateAssistantIndex < 0) {
    return assistantIndex;
  }

  const candidateAssistant = messages[candidateAssistantIndex];
  if (candidateAssistant.role !== 'assistant') {
    return assistantIndex;
  }

  const candidateToolCallIds = new Set(getClientToolCallIds(candidateAssistant));
  if (candidateToolCallIds.size === 0) {
    return assistantIndex;
  }

  const toolMessages = messages.slice(candidateAssistantIndex + 1, assistantIndex);
  const matched = toolMessages.some((message) =>
    getToolResultIds(message).some((toolCallId) => candidateToolCallIds.has(toolCallId)),
  );

  return matched ? candidateAssistantIndex : assistantIndex;
}

export function splitActiveTail<T extends ModelMessage>(messages: readonly T[]): {
  sessionMessages: T[];
  activeTailMessages: T[];
} {
  if (messages.length === 0) {
    return {
      sessionMessages: [],
      activeTailMessages: [],
    };
  }

  const lastIndex = messages.length - 1;
  const lastMessage = messages[lastIndex];

  let tailStart = lastIndex;

  if (lastMessage.role === 'tool') {
    const assistantIndex = findMatchingAssistantIndex(messages, lastIndex);
    if (assistantIndex === null) {
      return {
        sessionMessages: [...messages],
        activeTailMessages: [],
      };
    }
    tailStart = assistantIndex;
  } else if (lastMessage.role === 'assistant') {
    tailStart = maybeExpandAssistantTail(messages, lastIndex);
  }

  return {
    sessionMessages: messages.slice(0, tailStart),
    activeTailMessages: messages.slice(tailStart),
  };
}

export function assembleContextRegions(messages: readonly MessageWithTimestamp[], previous: readonly string[] = []) {
  const byTime = (left: MessageWithTimestamp, right: MessageWithTimestamp) => left.timestamp - right.timestamp;
  const staticMessages = messages
    .filter((message) => normalizeRegion(message.region) === 'static')
    .sort(byTime);

  const sessionMessages = messages
    .filter((message) => normalizeRegion(message.region) === 'session')
    .sort(byTime);

  const dynamicMessages = messages
    .filter((message) => normalizeRegion(message.region) === 'dynamic')
    .sort((a, b) => a.timestamp - b.timestamp)
    .map(stripTiming);

  const requestMessages = messages
    .filter((message) => message.region === 'request')
    .sort((a, b) => a.timestamp - b.timestamp)
    .map(stripTiming);

  const { sessionMessages: compactedSessionMessages, activeTailMessages } = splitActiveTail(sessionMessages);
  const instructions = staticMessages.filter(message => message.role === 'system').map(stripTiming);
  const stable = [...staticMessages.filter(message => message.role !== 'system'), ...compactedSessionMessages].sort(byTime);
  const repeats = new Map<string, number>();
  const entries = new Map(stable.map(message => {
    const modelMessage = stripTiming(message);
    const digest = createHash('sha256').update(JSON.stringify([normalizeRegion(message.region), message.timestamp, modelMessage])).digest('base64url');
    const occurrence = repeats.get(digest) ?? 0;
    repeats.set(digest, occurrence + 1);
    return [digest + ':' + occurrence, modelMessage] as const;
  }));
  // A newly settled request can predate a Static page first shown with it.
  // Keep their adopted order, rebuilding only when an earlier entry was removed.
  const order = previous.every(key => entries.has(key))
    ? [...new Set([...previous, ...entries.keys()])]
    : [...entries.keys()];

  return { order, messages: [
    ...instructions, ...order.map(key => entries.get(key)!), ...dynamicMessages,
    ...activeTailMessages.map(stripTiming), ...requestMessages,
  ] };
}
