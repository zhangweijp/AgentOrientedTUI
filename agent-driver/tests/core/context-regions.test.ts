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
  it('merges settled history with Static by time and keeps the active tool group after projection', () => {
    const messages: MessageWithTimestamp[] = [
      { role: 'user', content: 'projection-view', timestamp: 50, region: 'projection' },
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
      'projection-view',
      'tool_tail',
      'tool_tail',
    ]);
  });

  it('appends newly settled history and Static when the previous prefix is still active', () => {
    const message = (content: string, timestamp: number, region?: MessageWithTimestamp['region']): MessageWithTimestamp =>
      ({ role: 'user', content, timestamp, region });
    const guide = message('Guide', 40, 'static');
    const first = message('First request', 30);
    const firstRequest = assembleContextRegions([first, guide, message('First page', 50, 'projection')]);
    expect(firstRequest.messages.map(toText)).toEqual(['Guide', 'First page', 'First request']);

    const help = message('Help', 90, 'static');
    const second = message('Second request', 80);
    const secondRequest = assembleContextRegions([help, first, second, guide, message('Second page', 110, 'projection')], firstRequest.order);
    expect(secondRequest.messages.map(toText)).toEqual(['Guide', 'First request', 'Help', 'Second page', 'Second request']);

    const compacted = assembleContextRegions([message('Summary', 90), message('Guide', 120, 'static'), second], secondRequest.order);
    expect(compacted.messages.map(toText)).toEqual(['Second request', 'Guide', 'Summary']);
    expect(compacted.order).not.toContain(firstRequest.order[0]);
  });

  it('moves the latest tool-call/tool-result suffix into active tail and settles completed assistant replies into Static', () => {
    const toolTail = splitActiveTail([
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

    expect(toolTail.sessionMessages.map((message) => message.role)).toEqual(['user']);
    expect(toolTail.activeTailMessages.map((message) => message.role)).toEqual(['assistant', 'tool']);

    const completedAssistant = splitActiveTail([
      { role: 'user', content: 'start build' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'tc_3', toolName: 'start_build', input: {} }] as any,
      },
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'tc_3', toolName: 'start_build', output: { type: 'json', value: { ok: true } } }] as any,
      },
      { role: 'assistant', content: 'Started; waiting for notification.' },
    ] as any);

    expect(completedAssistant.sessionMessages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(completedAssistant.activeTailMessages).toEqual([]);

    const assembled = assembleContextRegions([
      { role: 'system', content: 'sys', timestamp: 1, region: 'static' },
      { role: 'user', content: 'start build', timestamp: 2 },
      { role: 'assistant', content: 'Started; waiting for notification.', timestamp: 3 },
      { role: 'user', content: '<aotui_projection>attention</aotui_projection>', timestamp: 4, region: 'projection' },
    ]);
    expect(assembled.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'start build' },
      { role: 'assistant', content: 'Started; waiting for notification.' },
      { role: 'user', content: '<aotui_projection>attention</aotui_projection>' },
    ]);
  });

  it('merges valid projection texts in input order, omits empty strings, and rejects invalid regions or non-text projections', () => {
    const merged = assembleContextRegions([
      { role: 'user', content: 'diag-first', timestamp: 999, region: 'projection' },
      { role: 'user', content: '', timestamp: 500, region: 'projection' },
      { role: 'user', content: 'aotui-second', timestamp: 1, region: 'projection' },
    ]);
    expect(merged.messages).toEqual([{ role: 'user', content: 'diag-first\n\naotui-second' }]);

    const emptyOnly = assembleContextRegions([{ role: 'user', content: '', timestamp: 1, region: 'projection' }]);
    expect(emptyOnly.messages).toEqual([]);

    expect(() => assembleContextRegions([
      { role: 'user', content: 'legacy', timestamp: 1, region: 'dynamic' as any },
    ])).toThrow(TypeError);
    expect(() => assembleContextRegions([
      { role: 'user', content: 'legacy', timestamp: 1, region: 'request' as any },
    ])).toThrow(TypeError);
    expect(() => assembleContextRegions([
      { role: 'assistant', content: 'bad', timestamp: 1, region: 'projection' },
    ])).toThrow(TypeError);
    expect(() => assembleContextRegions([
      { role: 'user', content: [{ type: 'text', text: 'parts' }], timestamp: 1, region: 'projection' },
    ])).toThrow(TypeError);
  });

  it('keeps an entire multi-app, multi-message, out-of-order 4-call tool batch in Active Tail and settles it atomically into Static', () => {
    const batchCall: MessageWithTimestamp = {
      role: 'assistant',
      timestamp: 10,
      content: [
        { type: 'tool-call', toolCallId: 'tc_ide_1', toolName: 'ide-FileDetail-edit_file', input: { line: 1 } },
        { type: 'tool-call', toolCallId: 'tc_ide_2', toolName: 'ide-FileDetail-diagnostics', input: {} },
        { type: 'tool-call', toolCallId: 'tc_term_3', toolName: 'terminal-Terminal-execute', input: { cmd: 'test' } },
        { type: 'tool-call', toolCallId: 'tc_plan_4', toolName: 'planning-PlanDetail-update_task', input: { done: true } },
      ] as any,
    };
    const resA: MessageWithTimestamp = {
      role: 'tool',
      timestamp: 11,
      content: [
        { type: 'tool-result', toolCallId: 'tc_term_3', toolName: 'terminal-Terminal-execute', output: { type: 'json', value: { exitCode: 0 } } },
        { type: 'tool-result', toolCallId: 'tc_ide_1', toolName: 'ide-FileDetail-edit_file', output: { type: 'json', value: { saved: true } } },
      ] as any,
    };
    const resB: MessageWithTimestamp = {
      role: 'tool',
      timestamp: 12,
      content: [
        { type: 'tool-result', toolCallId: 'tc_plan_4', toolName: 'planning-PlanDetail-update_task', output: { type: 'error-json', value: { code: 'INVOCATION_RESULT_UNKNOWN', retryable: false } } },
      ] as any,
    };
    const resC: MessageWithTimestamp = {
      role: 'tool',
      timestamp: 13,
      content: [
        { type: 'tool-result', toolCallId: 'tc_ide_2', toolName: 'ide-FileDetail-diagnostics', output: { type: 'error-json', value: { code: 'DIAGNOSTICS_FAILED' } } },
      ] as any,
    };
    const user1: MessageWithTimestamp = { role: 'user', content: 'Fix build and update plan', timestamp: 1 };
    const sys: MessageWithTimestamp = { role: 'system', content: 'sys', timestamp: 0, region: 'static' };

    // Turn 1: projection update while 4-call batch is pending -> entire batch stays in Active Tail after Projection
    const turn1 = assembleContextRegions([
      sys, user1, batchCall, resA, resB, resC,
      { role: 'user', content: 'proj-v1', timestamp: 20, region: 'projection' },
    ]);
    expect(turn1.messages.map(m => m.role)).toEqual(['system', 'user', 'user', 'assistant', 'tool', 'tool', 'tool']);
    expect(turn1.messages[2]).toEqual({ role: 'user', content: 'proj-v1' });

    // Trailing orphan tool message after the valid batch must NOT knock the valid batch into Static
    const withTrailingOrphan = assembleContextRegions([
      sys, user1, batchCall, resA, resB, resC,
      { role: 'tool', timestamp: 14, content: [{ type: 'tool-result', toolCallId: 'orphan', toolName: 'x', output: { type: 'json', value: {} } }] as any },
      { role: 'user', content: 'proj-v1b', timestamp: 21, region: 'projection' },
    ], turn1.order);
    expect(withTrailingOrphan.messages.slice(0, 3)).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'Fix build and update plan' },
      { role: 'user', content: 'proj-v1b' },
    ]);
    expect(withTrailingOrphan.messages[3]?.role).toBe('assistant');

    // Pure Projection refresh preserves the exact Static prefix and keeps the entire batch in Active Tail
    const turn2 = assembleContextRegions([
      sys, user1, batchCall, resA, resB, resC,
      { role: 'user', content: 'proj-v2', timestamp: 25, region: 'projection' },
    ], turn1.order);
    expect(turn2.order).toEqual(turn1.order);
    expect(turn2.messages[2]).toEqual({ role: 'user', content: 'proj-v2' });
    expect(turn2.messages.slice(3)).toEqual(turn1.messages.slice(3));

    // Next user turn -> entire 4-call batch exits Active Tail atomically into Static, preserving prior Static prefix
    const user2: MessageWithTimestamp = { role: 'user', content: 'Continue', timestamp: 30 };
    const turn3 = assembleContextRegions([
      sys, user1, batchCall, resA, resB, resC, user2,
      { role: 'user', content: 'proj-v3', timestamp: 35, region: 'projection' },
    ], turn2.order);
    expect(turn3.order.slice(0, turn2.order.length)).toEqual(turn2.order);
    expect(turn3.messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool', 'tool', 'user', 'user']);
    expect(turn3.messages[6]).toEqual({ role: 'user', content: 'proj-v3' });
    expect(turn3.messages[7]).toEqual({ role: 'user', content: 'Continue' });
  });

  it('settles a completed tool batch into Static and keeps a mid-dispatch user follow-up in Active Tail across Projection refreshes', () => {
    const sys: MessageWithTimestamp = { role: 'system', content: 'sys', timestamp: 1, region: 'static' };
    const guide: MessageWithTimestamp = { role: 'user', content: 'guide', timestamp: 2, region: 'static' };
    const user1: MessageWithTimestamp = { role: 'user', content: 'Run the four operations.', timestamp: 3 };
    const call: MessageWithTimestamp = {
      role: 'assistant',
      timestamp: 4,
      content: [
        { type: 'tool-call', toolCallId: 'edit', toolName: 'ide_edit', input: {} },
        { type: 'tool-call', toolCallId: 'execute', toolName: 'terminal_execute', input: {} },
      ] as any,
    };
    // Host saved user follow-up at t=5 while tool dispatch was still running; tool result saved at t=6.
    const followUp: MessageWithTimestamp = { role: 'user', content: 'User follow-up arrived while dispatch was running.', timestamp: 5 };
    const result: MessageWithTimestamp = {
      role: 'tool',
      timestamp: 6,
      content: [
        { type: 'tool-result', toolCallId: 'edit', toolName: 'ide_edit', output: { type: 'json', value: { revision: 2 } } },
        { type: 'tool-result', toolCallId: 'execute', toolName: 'terminal_execute', output: { type: 'error-json', value: { code: 'EXECUTION_UNKNOWN', retryable: false } } },
      ] as any,
    };

    const turn1 = assembleContextRegions([
      sys, guide, user1, call, followUp, result,
      { role: 'user', content: 'proj-v2', timestamp: 7, region: 'projection' },
    ]);
    expect(turn1.messages.map(m => m.role)).toEqual(['system', 'user', 'user', 'assistant', 'tool', 'user', 'user']);
    expect(turn1.messages[5]).toEqual({ role: 'user', content: 'proj-v2' });
    expect(turn1.messages[6]).toEqual({ role: 'user', content: 'User follow-up arrived while dispatch was running.' });

    // Refreshing Projection preserves Static prefix (including the entire settled batch) and keeps followUp at Active Tail
    const turn2 = assembleContextRegions([
      sys, guide, user1, call, followUp, result,
      { role: 'user', content: 'proj-v3', timestamp: 8, region: 'projection' },
    ], turn1.order);
    expect(turn2.order).toEqual(turn1.order);
    expect(turn2.messages.slice(0, 5)).toEqual(turn1.messages.slice(0, 5));
    expect(turn2.messages[5]).toEqual({ role: 'user', content: 'proj-v3' });
    expect(turn2.messages[6]).toEqual({ role: 'user', content: 'User follow-up arrived while dispatch was running.' });
  });
});
