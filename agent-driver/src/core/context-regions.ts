import { createHash } from 'node:crypto';
import type { ModelMessage } from 'ai';
import type { ContextRegion, MessageWithTimestamp } from './interfaces.js';

function normalizeRegion(region?: ContextRegion): ContextRegion {
  if (region === undefined) {
    return 'session';
  }
  if (region === 'static' || region === 'session' || region === 'projection') {
    return region;
  }
  throw new TypeError(`Unsupported context region: ${String(region)}`);
}

export function validateContextMessage(message: MessageWithTimestamp): ContextRegion {
  const region = normalizeRegion(message.region);
  if (region === 'projection' && (message.role !== 'user' || typeof message.content !== 'string')) {
    throw new TypeError('Projection messages must have role "user" and string text content.');
  }
  return region;
}

function stripTiming(message: MessageWithTimestamp): ModelMessage {
  const { timestamp: _timestamp, region: _region, settledPrefix: _settledPrefix, ...modelMessage } = message;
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

function findMatchingAssistantIndex(messages: readonly ModelMessage[], lastToolIndex: number): number | null {
  const toolResultIds = new Set<string>();
  let cursor = lastToolIndex;
  while (cursor >= 0 && messages[cursor]?.role === 'tool') {
    for (const id of getToolResultIds(messages[cursor]!)) {
      toolResultIds.add(id);
    }
    cursor -= 1;
  }
  if (toolResultIds.size === 0) {
    return null;
  }

  for (let index = cursor; index >= 0; index -= 1) {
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

  if (lastMessage.role === 'user' && 'settledPrefix' in lastMessage && lastMessage.settledPrefix === true) {
    return { sessionMessages: [...messages], activeTailMessages: [] };
  }
  if (lastMessage.role === 'tool') {
    const assistantIndex = findMatchingAssistantIndex(messages, lastIndex);
    if (assistantIndex === null) {
      return {
        sessionMessages: [...messages],
        activeTailMessages: [],
      };
    }
    tailStart = assistantIndex;
  } else if (lastMessage.role === 'assistant' && getClientToolCallIds(lastMessage).length === 0) {
    // A completed assistant reply (including any preceding tool group) settles into Static
    // so projection-only continuations end with the current user Projection instead of assistant prefill.
    return {
      sessionMessages: [...messages],
      activeTailMessages: [],
    };
  }

  return {
    sessionMessages: messages.slice(0, tailStart),
    activeTailMessages: messages.slice(tailStart),
  };
}

type ToolMessageWithTimestamp = Extract<ModelMessage, { role: 'tool' }> & {
  timestamp: number;
  region?: ContextRegion;
};

type ToolGroup = {
  region: ContextRegion;
  pending: Set<string>;
  messages: ToolMessageWithTimestamp[];
};

export function pairHistoryToolMessages(
  messages: readonly MessageWithTimestamp[],
  onWarn?: (message: string) => void,
  onWholeToolMessage?: (paired: MessageWithTimestamp, original: MessageWithTimestamp) => void,
): MessageWithTimestamp[] {
  const groups = new Map<number, ToolGroup>();
  const firstCall = new Map<string, ToolGroup>();
  for (const [index, message] of messages.entries()) {
    const pending = new Set(getClientToolCallIds(message));
    if (pending.size === 0) continue;
    const group: ToolGroup = { region: normalizeRegion(message.region), pending, messages: [] };
    groups.set(index, group);
    for (const id of pending) if (!firstCall.has(id)) firstCall.set(id, group);
  }

  const latestCall = new Map<string, ToolGroup>();
  for (const [index, message] of messages.entries()) {
    const group = groups.get(index);
    if (group) for (const id of getClientToolCallIds(message)) latestCall.set(id, group);
    if (message.role !== 'tool') continue;
    if (!Array.isArray(message.content) || message.content.length === 0) {
      onWarn?.('Dropping malformed tool message with empty content');
      continue;
    }

    // Provider IDs can repeat across requests. Reuse the latest matching
    // declaration and repair timestamp-skewed result-first history when none precedes it.
    const matched = new Map<ToolGroup, ToolMessageWithTimestamp['content']>();
    for (const part of message.content) {
      if (part?.type !== 'tool-result' || typeof part.toolCallId !== 'string') continue;
      const owner = latestCall.get(part.toolCallId) ?? firstCall.get(part.toolCallId);
      if (!owner?.pending.delete(part.toolCallId)) continue;
      const parts = matched.get(owner);
      if (parts) parts.push(part);
      else matched.set(owner, [part]);
    }
    if (!matched.size) {
      onWarn?.('Dropping tool message without a matching pending assistant tool-call');
      continue;
    }
    for (const [owner, content] of matched) {
      const paired = { ...message, region: owner.region, content } as ToolMessageWithTimestamp;
      owner.messages.push(paired);
      if (content.length === message.content.length && content.every((part, i) => part === message.content[i]))
        onWholeToolMessage?.(paired, message);
    }
  }

  return messages.flatMap((message, index) =>
    message.role === 'tool' ? [] : [message, ...(groups.get(index)?.messages ?? [])]);
}

interface StableUnit {
  readonly timestamp: number;
  readonly region: ContextRegion;
  readonly messages: readonly ModelMessage[];
}

function groupContiguousToolUnits(messages: readonly MessageWithTimestamp[], strip: typeof stripTiming): StableUnit[] {
  const units: StableUnit[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === 'assistant' && getClientToolCallIds(message).length > 0) {
      const grouped: ModelMessage[] = [strip(message)];
      while (index + 1 < messages.length && messages[index + 1]?.role === 'tool') {
        index += 1;
        grouped.push(strip(messages[index]!));
      }
      units.push({ timestamp: message.timestamp, region: normalizeRegion(message.region), messages: grouped });
    } else {
      units.push({ timestamp: message.timestamp, region: normalizeRegion(message.region), messages: [strip(message)] });
    }
  }
  return units;
}

export function assembleContextRegions(
  messages: readonly MessageWithTimestamp[],
  previous: readonly string[] = [],
  onWarn?: (message: string) => void,
  withOrigins = false,
) {
  const original = new Map<ModelMessage, MessageWithTimestamp>();
  const strip = (message: MessageWithTimestamp) => {
    const model = stripTiming(message);
    if (withOrigins) original.set(model, original.get(message) ?? message);
    return model;
  };
  const projectionOrigins: MessageWithTimestamp[] = [];
  const byTime = (left: { timestamp: number }, right: { timestamp: number }) => left.timestamp - right.timestamp;
  const historyMessages: MessageWithTimestamp[] = [];
  const projectionParts: string[] = [];

  for (const message of messages) {
    const region = validateContextMessage(message);
    if (region === 'projection') {
      if (typeof message.content === 'string' && message.content.length > 0) {
        projectionParts.push(message.content);
        if (withOrigins) projectionOrigins.push(message);
      }
    } else {
      historyMessages.push(message);
    }
  }

  historyMessages.sort(byTime);
  const pairedHistory = pairHistoryToolMessages(historyMessages, onWarn, withOrigins ? (paired, source) => original.set(paired, source) : undefined);

  const staticMessages: MessageWithTimestamp[] = [];
  const sessionMessages: MessageWithTimestamp[] = [];
  for (const message of pairedHistory) {
    if (normalizeRegion(message.region) === 'static') {
      staticMessages.push(message);
    } else {
      sessionMessages.push(message);
    }
  }

  const projectionMessages: ModelMessage[] = projectionParts.length === 0
    ? []
    : [{ role: 'user', content: projectionParts.length === 1 ? projectionParts[0]! : projectionParts.join('\n\n') }];

  const { sessionMessages: compactedSessionMessages, activeTailMessages } = splitActiveTail(sessionMessages);
  const instructions = staticMessages.filter(message => message.role === 'system').map(strip);
  const staticUnits = groupContiguousToolUnits(staticMessages.filter(message => message.role !== 'system'), strip);
  const stableUnits = [...staticUnits, ...groupContiguousToolUnits(compactedSessionMessages, strip)].sort(byTime);
  const repeats = new Map<string, number>();
  const entries = new Map(stableUnits.map(unit => {
    const payload = unit.messages.length === 1
      ? [unit.region, unit.timestamp, unit.messages[0]]
      : [unit.region, unit.timestamp, unit.messages];
    const digest = createHash('sha256').update(JSON.stringify(payload)).digest('base64url');
    const occurrence = repeats.get(digest) ?? 0;
    repeats.set(digest, occurrence + 1);
    return [digest + ':' + occurrence, unit.messages] as const;
  }));
  // A newly settled request can predate a Static page first shown with it.
  // Keep their adopted order, rebuilding only when an earlier entry was removed.
  const order = previous.every(key => entries.has(key))
    ? [...new Set([...previous, ...entries.keys()])]
    : [...entries.keys()];

  const result = [...instructions, ...order.flatMap(key => entries.get(key)!), ...projectionMessages, ...activeTailMessages.map(strip)];
  const activeTailStart = result.length - activeTailMessages.length;
  const positions: { original: MessageWithTimestamp; messageIndex: number; textRange?: { startUtf8: number; endUtf8: number } }[] = [];
  if (withOrigins) {
    result.forEach((message, messageIndex) => {
      const source = original.get(message);
      if (source) positions.push({ original: source, messageIndex });
    });
    const messageIndex = activeTailStart - 1;
    let startUtf8 = 0;
    for (const source of projectionOrigins) {
      const endUtf8 = startUtf8 + Buffer.byteLength(source.content as string);
      positions.push({ original: source, messageIndex, textRange: { startUtf8, endUtf8 } });
      startUtf8 = endUtf8 + 2;
    }
  }
  return { order, messages: result, positions, activeTailStart, projection: projectionMessages[0]?.content as string | undefined };
}
