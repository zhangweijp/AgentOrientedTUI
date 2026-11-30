import { describe, expect, it } from 'vitest';
import { assembleContextRegions, splitActiveTail } from '../../src/core/context-regions.js';
import type { MessageWithTimestamp } from '../../src/core/interfaces.js';

function toText(message: { content: any }): string {
  if (typeof message.content === 'string') {
    return message.content;
  }

  return message.content?.[0]?.text ?? message.content?.[0]?.toolName ?? '';
}

describe('context-regions', () => {
  it('merges settled history with Static by time and keeps the active tool group after dynamic pages', () => {
    const messages: MessageWithTimestamp[] = [
      { role: 'user', content: 'dynamic-view', timestamp: 50, region: 'dynamic' },
      { role: 'user', content: 'static-msg', timestamp: 100, region: 'static' },
      { role: 'user', content: 'session-old', timestamp: 75, region: 'session' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'tc_1', toolName: 'tool_tail', input: {} }] as any,
        timestamp: 120,
        region: 'session',
      },
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'tc_1', toolName: 'tool_tail', output: { type: 'json', value: { ok: true } } }] as any,
        timestamp: 121,
        region: 'session',
      },
    ];

    expect(assembleContextRegions(messages).messages.map(toText)).toEqual([
      'session-old',
      'static-msg',
      'dynamic-view',
      'tool_tail',
      'tool_tail',
    ]);
  });

  it('appends newly settled history and Static when the previous prefix is still active', () => {
    const message = (content: string, timestamp: number, region?: MessageWithTimestamp['region']): MessageWithTimestamp =>
      ({ role: 'user', content, timestamp, region });
    const guide = message('Guide', 40, 'static');
    const first = message('First request', 30);
    const firstRequest = assembleContextRegions([first, guide, message('First page', 50, 'dynamic')]);
    expect(firstRequest.messages.map(toText)).toEqual(['Guide', 'First page', 'First request']);

    const help = message('Help', 90, 'static');
    const second = message('Second request', 80);
    const secondRequest = assembleContextRegions([help, first, second, guide, message('Second page', 110, 'dynamic')], firstRequest.order);
    expect(secondRequest.messages.map(toText)).toEqual(['Guide', 'First request', 'Help', 'Second page', 'Second request']);

    const compacted = assembleContextRegions([message('Summary', 90), message('Guide', 120, 'static'), second], secondRequest.order);
    expect(compacted.messages.map(toText)).toEqual(['Second request', 'Guide', 'Summary']);
    expect(compacted.order).not.toContain(firstRequest.order[0]);
  });

  it('moves the latest tool-call/tool-result suffix into active tail', () => {
    const { sessionMessages, activeTailMessages } = splitActiveTail([
      { role: 'user', content: 'session-old' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'tc_2', toolName: 'search_files', input: {} }] as any,
      },
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'tc_2', toolName: 'search_files', output: { type: 'json', value: { ok: true } } }] as any,
      },
    ] as any);

    expect(sessionMessages.map((message) => message.role)).toEqual(['user']);
    expect(activeTailMessages.map((message) => message.role)).toEqual(['assistant', 'tool']);
  });
});
