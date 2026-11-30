import { defineViewType, type ToolResult } from '@aotui/sdk';
import Type from 'typebox';
import type { TerminalSession } from '../types.js';
import { rootBody } from './RootView.js';

interface TerminalActions {
    closeTerminal: (terminalId: string) => Promise<ToolResult>;
    sendCommand: (terminalId: string, cwd: string, command: string) => Promise<ToolResult>;
    sendCommandNewTerminal: (command: string) => Promise<ToolResult>;
    setOutputTail: (terminalId: string, tailLines: number) => ToolResult;
}

type TerminalContext = Pick<TerminalSession, 'id' | 'status' | 'cwd'>;

const commandInput = Type.Object({
    command: Type.String({ description: 'Shell command' }),
}, { additionalProperties: false });

const loadMoreOutputInput = Type.Object({
    tail_lines: Type.Number({ description: 'Positive number of additional lines' }),
}, { additionalProperties: false });

export function defineTerminalViews({ closeTerminal, sendCommand, sendCommandNewTerminal, setOutputTail }: TerminalActions) {
    const RootType = defineViewType({ name: 'Root', id: 'root', staticText: rootBody });
    const TerminalConsoleType = defineViewType({ name: 'TerminalConsole', multiplicity: 'single', id: 'term_console', tools: {
        new_terminal_and_send_command: { description: 'Create a terminal and start a shell command. Inspect the new Terminal View for output and completion.',
            inputSchema: commandInput,
            execute: ({ input: { command } }) => sendCommandNewTerminal(command),
        },
    } });

    const TerminalType = defineViewType<TerminalContext>()({ name: 'Terminal', multiplicity: 'multiple', tools: {
        send_command_to_exist_terminal: { description: 'Start a shell command in this Terminal. Read that Terminal View for output and completion.',
            inputSchema: commandInput,
            enabled: ({ status }) => status !== 'running',
            execute: ({ input: { command }, context: { id, cwd } }) => sendCommand(id, cwd, command),
        },
        load_more_output: { description: 'Show more lines of output in this Terminal.',
            inputSchema: loadMoreOutputInput,
            execute({ input: { tail_lines }, context: { id } }) {
                if (!Number.isSafeInteger(tail_lines) || tail_lines <= 0) {
                    return { success: false, error: { code: 'INVALID_TAIL_LINES', message: 'tail_lines must be a positive integer.' } };
                }
                return setOutputTail(id, tail_lines);
            },
        },
    }, onClose: {
        execute: ({ context: { id } }) => closeTerminal(id),
    } });
    return { RootType, TerminalConsoleType, TerminalType };
}
