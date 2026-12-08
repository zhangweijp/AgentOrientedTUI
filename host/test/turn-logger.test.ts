import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelMessage } from 'ai';
import type { AdoptedModelRequest, ToolResult } from '@aotui/agent-driver';
import { isTurnLogEnabled, TurnLogger } from '../src/utils/turn-logger.js';
import { Logger } from '../src/utils/logger.js';
import { Log as McpLog } from '../src/mcp/utils.js';

afterEach(() => {
    vi.restoreAllMocks();
});

describe('isTurnLogEnabled', () => {
    it('respects explicit AOTUI_TURN_LOG overrides and defaults to off in test environments', () => {
        expect(isTurnLogEnabled({ AOTUI_TURN_LOG: '1', VITEST: 'true', NODE_ENV: 'test' })).toBe(true);
        expect(isTurnLogEnabled({ AOTUI_TURN_LOG: '0' })).toBe(false);
        expect(isTurnLogEnabled({ VITEST: 'true' })).toBe(false);
        expect(isTurnLogEnabled({ NODE_ENV: 'test' })).toBe(false);
        expect(isTurnLogEnabled({})).toBe(true);
    });
});

describe('TurnLogger', () => {
    it('prints verbatim <aotui_projection>, deduplicates static <view> entries, and re-emits after resetStaticViews()', () => {
        const output: string[] = [];
        const logger = new TurnLogger({
            sessionId: 'topic_alpha',
            write: text => output.push(text),
            env: { AOTUI_TURN_LOG: '1' },
        });

        const staticView = '<view app_id="docs" view_id="manual">Static Guide</view>';
        const projection1 = '<aotui_projection>\n<desktop_state>turn-1</desktop_state>\n</aotui_projection>';
        const projection2 = '<aotui_projection>\n<desktop_state>turn-2</desktop_state>\n</aotui_projection>';

        const turn1: AdoptedModelRequest = {
            messages: [],
            toolNames: ['run_code'],
            sources: [
                {
                    name: 'AOTUI',
                    messages: [
                        { role: 'user', region: 'static', timestamp: 1, content: 'AOTUI_SYSTEM_INSTRUCTION_SHOULD_NOT_BE_STATIC_VIEW' },
                        { role: 'user', region: 'static', timestamp: 2, content: staticView },
                        { role: 'user', region: 'projection', timestamp: 3, content: projection1 },
                    ],
                },
            ],
        };

        logger.onModelRequest(turn1);
        expect(output).toHaveLength(1);
        expect(output[0]).toBe([
            '[AOTUI Turn #1 Snapshot] (session=topic_alpha)',
            '[AOTUI Static Views]',
            staticView,
            projection1,
        ].join('\n'));
        expect(output[0]).not.toContain('AOTUI_SYSTEM_INSTRUCTION_SHOULD_NOT_BE_STATIC_VIEW');

        // Turn 2: same static view should not be repeated.
        logger.onModelRequest({
            messages: [],
            toolNames: ['run_code'],
            sources: [
                {
                    name: 'AOTUI',
                    messages: [
                        { role: 'user', region: 'static', timestamp: 1, content: 'AOTUI_SYSTEM_INSTRUCTION_SHOULD_NOT_BE_STATIC_VIEW' },
                        { role: 'user', region: 'static', timestamp: 2, content: staticView },
                        { role: 'user', region: 'projection', timestamp: 4, content: projection2 },
                    ],
                },
            ],
        });
        expect(output).toHaveLength(2);
        expect(output[1]).toBe([
            '[AOTUI Turn #2 Snapshot] (session=topic_alpha)',
            projection2,
        ].join('\n'));

        // After compaction resetStaticPresentation(), static view is logged again.
        logger.resetStaticViews();
        logger.onModelRequest({
            messages: [],
            toolNames: [],
            sources: [
                {
                    name: 'AOTUI',
                    messages: [
                        { role: 'user', region: 'static', timestamp: 2, content: staticView },
                        { role: 'user', region: 'projection', timestamp: 5, content: projection2 },
                    ],
                },
            ],
        });
        expect(output).toHaveLength(3);
        expect(output[2]).toBe([
            '[AOTUI Turn #3 Snapshot] (session=topic_alpha)',
            '[AOTUI Static Views]',
            staticView,
            projection2,
        ].join('\n'));

        // Missing projection prints (none).
        logger.onModelRequest({
            messages: [],
            toolNames: [],
            sources: [{ name: 'Host', messages: [] }],
        });
        expect(output).toHaveLength(4);
        expect(output[3]).toBe([
            '[AOTUI Turn #4 Snapshot] (session=topic_alpha)',
            '(none)',
        ].join('\n'));
    });

    it('formats ordinary tool calls as indented JSON and run_code with real multiline code indentation', () => {
        const output: string[] = [];
        const logger = new TurnLogger({
            sessionId: 'topic_tools',
            write: text => output.push(text),
            env: { AOTUI_TURN_LOG: '1' },
        });

        logger.onModelRequest({
            messages: [],
            toolNames: ['planning-add_task', 'run_code'],
            sources: [{ name: 'AOTUI', messages: [{ role: 'user', region: 'projection', timestamp: 2, content: '<aotui_projection>ok</aotui_projection>' }] }],
        });

        const assistantMessage: ModelMessage = {
            role: 'assistant',
            content: [
                { type: 'text', text: 'Working on it.' },
                {
                    type: 'tool-call',
                    toolCallId: 'call_1',
                    toolName: 'planning-add_task',
                    input: { args: { title: 'Ship rename', priority: 1 } },
                },
                {
                    type: 'tool-call',
                    toolCallId: 'call_2',
                    toolName: 'run_code',
                    input: {
                        imports: ['contacts.list.people'],
                        reset: true,
                        code: 'const first = refs.contacts.list.people[0];\nconst res = await tools["mail-send"]({ args: { to: first } });\nconsole.log(res.id);',
                    },
                },
            ],
        };

        logger.onAssistantMessage(assistantMessage);

        expect(output).toHaveLength(2);
        expect(output[1]).toBe([
            '[AOTUI Turn #1 ToolCalls] (2)',
            '  [1/2] planning-add_task (callId=call_1)',
            '    {',
            '      "args": {',
            '        "title": "Ship rename",',
            '        "priority": 1',
            '      }',
            '    }',
            '  [2/2] run_code (callId=call_2)',
            '    imports=["contacts.list.people"], reset=true',
            '    code:',
            '      const first = refs.contacts.list.people[0];',
            '      const res = await tools["mail-send"]({ args: { to: first } });',
            '      console.log(res.id);',
        ].join('\n'));
        expect(output[1]).not.toContain('\\n');
    });

    it('prints (none) when assistant finishes without tool calls, and emits concise single-line tool results without raw payload blobs', () => {
        const output: string[] = [];
        const logger = new TurnLogger({
            sessionId: 'im:feishu:chat_1',
            write: text => output.push(text),
            env: { AOTUI_TURN_LOG: '1' },
        });

        logger.onModelRequest({
            messages: [],
            toolNames: ['run_code'],
            sources: [{ name: 'AOTUI', messages: [{ role: 'user', region: 'projection', timestamp: 2, content: '<aotui_projection>p1</aotui_projection>' }] }],
        });

        // Empty results (e.g. SDK protocol toolMessage) must emit nothing.
        logger.onToolResult([]);
        expect(output).toHaveLength(1);

        const results: ToolResult[] = [
            {
                toolCallId: 'call_a',
                toolName: 'run_code',
                outcomeStatus: 'succeeded',
                result: { output: 'HUGE_RAW_PAYLOAD_MUST_NOT_APPEAR'.repeat(100) },
                subcalls: [
                    { invocationId: 'inv_1', toolName: 'ide-read', status: 'succeeded' },
                    { invocationId: 'inv_2', toolName: 'ide-write', status: 'failed', code: 'E_READONLY' },
                ],
            },
            {
                toolCallId: 'call_b',
                toolName: 'planning-delete',
                outcomeStatus: 'rejected',
                error: { code: 'E_NOT_FOUND', message: 'Task 99\nwas not found.' },
            },
        ];

        logger.onToolResult(results);
        expect(output).toHaveLength(2);
        expect(output[1]).toBe([
            '[AOTUI Turn #1 ToolResults] (2)',
            '  [1/2] run_code (callId=call_a) -> succeeded | subcalls: ide-read:succeeded, ide-write:failed(E_READONLY)',
            '  [2/2] planning-delete (callId=call_b) -> rejected | E_NOT_FOUND: Task 99 was not found.',
        ].join('\n'));
        expect(output[1]).not.toContain('HUGE_RAW_PAYLOAD_MUST_NOT_APPEAR');

        // Next turn ends with text-only assistant reply (no tool calls).
        logger.onModelRequest({
            messages: [],
            toolNames: [],
            sources: [{ name: 'AOTUI', messages: [{ role: 'user', region: 'projection', timestamp: 3, content: '<aotui_projection>p2</aotui_projection>' }] }],
        });
        logger.onAssistantMessage({
            role: 'assistant',
            content: 'All done!',
        });
        expect(output).toHaveLength(4);
        expect(output[3]).toBe('[AOTUI Turn #2 ToolCalls] (none)');
    });

    it('stays silent when disabled in Vitest by default', () => {
        const output: string[] = [];
        const logger = new TurnLogger({
            sessionId: 'topic_quiet',
            write: text => output.push(text),
            env: { VITEST: 'true' },
        });

        logger.onModelRequest({
            messages: [],
            toolNames: [],
            sources: [{ name: 'AOTUI', messages: [{ role: 'user', region: 'projection', timestamp: 2, content: '<aotui_projection>quiet</aotui_projection>' }] }],
        });
        logger.onAssistantMessage({ role: 'assistant', content: 'Done' });
        logger.onToolResult([{ toolCallId: 'c1', toolName: 't1', outcomeStatus: 'succeeded' }]);

        expect(output).toEqual([]);
    });
});

describe('Host and MCP Logger DEBUG gating', () => {
    it('gates info/debug behind DEBUG while keeping warn/error active', () => {
        const prevDebug = process.env.DEBUG;
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
        const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        const hostLogger = new Logger('HostTest');
        const mcpLogger = McpLog.create({ service: 'mcp-test' });

        try {
            delete process.env.DEBUG;
            hostLogger.info('hidden');
            hostLogger.warn('host warn');
            hostLogger.error('host err');
            mcpLogger.debug('hidden debug');
            mcpLogger.info('hidden info');
            mcpLogger.warn('mcp warn');
            mcpLogger.error('mcp err');

            expect(logSpy).not.toHaveBeenCalled();
            expect(infoSpy).not.toHaveBeenCalled();
            expect(debugSpy).not.toHaveBeenCalled();
            expect(warnSpy).toHaveBeenCalledTimes(2);
            expect(errorSpy).toHaveBeenCalledTimes(2);

            process.env.DEBUG = '1';
            hostLogger.info('shown');
            mcpLogger.debug('shown debug');
            mcpLogger.info('shown info');

            expect(logSpy).toHaveBeenCalledWith('[HostTest] shown', '');
            expect(debugSpy).toHaveBeenCalledWith('[mcp-test]', 'shown debug');
            expect(infoSpy).toHaveBeenCalledWith('[mcp-test]', 'shown info');
        } finally {
            if (prevDebug === undefined) delete process.env.DEBUG;
            else process.env.DEBUG = prevDebug;
        }
    });
});
