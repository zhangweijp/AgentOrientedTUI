import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { homedir } from 'node:os';
import pkg from '../../package.json' with { type: 'json' };
import { createApp, createView, type Issue, type ToolResult, type ViewHandle } from '@aotui/sdk';
import { terminalConsoleBody } from './TerminalConsoleView.js';
import { terminalBody } from './TerminalView.js';
import { defineTerminalViews } from './TerminalTools.js';
import type { TerminalSession, CommandRecord } from '../types.js';
import { DEFAULT_TAIL_LINES, hasChainedCd, isPathWithinProject, parseCdCommand, resolveNextCwd, splitLines } from '../core/terminal-utils.js';

function planCommand(cwd: string, projectPath: string, command: string): { isCd: boolean; cwd: string } | { error: string } {
    if (hasChainedCd(command)) return { error: 'Chained cd commands are not supported.' };
    const { isCd, target } = parseCdCommand(command);
    const nextCwd = isCd ? resolveNextCwd(cwd, projectPath, target) : cwd;
    if (!isPathWithinProject(projectPath, nextCwd)) return {
        error: isCd ? 'Target path is outside projectPath.' : 'Terminal working directory is outside projectPath.',
    };
    return { isCd, cwd: nextCwd };
}

type RunningCommand = {
    child: ChildProcessWithoutNullStreams;
    closed: Promise<void>;
    stopping: boolean;
};

const separateGroup = process.platform !== 'win32';

function stopCommand(command: RunningCommand): void {
    const { child } = command;
    if (command.stopping || child.pid === undefined) return;
    try {
        if (separateGroup) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
    } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH')) throw error;
    }
    command.stopping = true;
}

function projectionFailure({ code, message, path }: Issue): ToolResult {
    return { success: false, error: { code, message, ...(path ? { context: { path } } : {}) } };
}

function projectionWarning({ code, message, path }: Issue, warning: string) {
    return { projectionWarning: warning, projectionIssue: { code, message, ...(path === undefined ? {} : { path }) } };
}

export default createApp({
    app_name: pkg.aotui.app_name,
    initialize(app) {
        const { launchConfig, publish: commit, requestAttention, registerLifecycle, signal } = app;
        const projectPath = typeof launchConfig?.projectPath === 'string' && launchConfig.projectPath || homedir();
        const { RootType, TerminalConsoleType, TerminalType } = defineTerminalViews({
            closeTerminal, sendCommand, sendCommandNewTerminal, setOutputTail,
        });
        app.defineViewTypes([RootType, TerminalConsoleType, TerminalType]);
        type OpenTerminal = { session: TerminalSession; view: ViewHandle<typeof TerminalType> };
        let terminals: OpenTerminal[] = [];
        let terminalCounter = 0;
        const processes = new Map<string, RunningCommand>();

        const root = createView(RootType);
        const consoleView = createView(TerminalConsoleType);
        const frames = (entries: readonly OpenTerminal[]) => [
            root.frame(),
            consoleView.frame({ name: 'TerminalConsole',
                body: terminalConsoleBody(projectPath, entries.map(({session}) => session)),
            }),
            ...entries.map(({view,session}) => view.frame({ name: session.id, body: terminalBody(session),
                context: { id: session.id, status: session.status, cwd: session.cwd },
            })),
        ];
        const publish = () => commit(() => frames(terminals));

        function publishCommand() {
            if (signal.aborted) return {};
            const result = publish();
            return result.ok ? {}
                : projectionWarning(result.issue, 'The command state changed. The Terminal projection could not be prepared.');
        }

        registerLifecycle({
            close: async () => {
                const running = [...processes.values()];
                for (const command of running) stopCommand(command);
                await Promise.all(running.map(command => command.closed));
            },
        });

        async function closeTerminal(id: string): Promise<ToolResult> {
            const terminal = terminals.find(entry => entry.session.id === id);
            if (!terminal) return { success: false, error: { code: 'TERMINAL_NOT_FOUND', message: 'Terminal is already closed.' } };
            const running = processes.get(id);
            if (running) stopCommand(running);
            const next = terminals.filter(entry => entry !== terminal);
            const result = commit(() => frames(next));
            if (!result.ok && !running) return projectionFailure(result.issue);
            terminals = next;
            await running?.closed;
            return { success: true, data: {
                message: 'Terminal closed.',
                ...(!result.ok && projectionWarning(result.issue, 'The command stopped. Terminal Views could not be updated.')),
            } };
        }

        function setOutputTail(id: string, lines: number): ToolResult {
            const terminal = terminals.find(entry => entry.session.id === id);
            if (!terminal) return { success: false, error: { code: 'TERMINAL_NOT_FOUND', message: 'Terminal is closed.' } };
            const previous = terminal.session.outputTail;
            terminal.session.outputTail += lines;
            const result = publish();
            if (result.ok) return { success: true, data: { message: 'Visible output expanded.' } };
            terminal.session.outputTail = previous;
            return projectionFailure(result.issue);
        }

        async function sendCommand(id: string, cwd: string, command: string): Promise<ToolResult> {
            const terminal = terminals.find(entry => entry.session.id === id)?.session;
            if (!terminal) return commandRejected('Terminal not found.');
            if (terminal.status === 'running') return commandRejected('Terminal is busy running another command.');
            if (terminal.cwd !== cwd) return { success: false, error: {
                code: 'TERMINAL_CWD_CHANGED', message: 'The working directory changed. Observe this Terminal again before sending a command.',
            } };
            const plan = planCommand(cwd, projectPath, command);
            if ('error' in plan) return commandRejected(plan.error);

            const record: CommandRecord = {
                command, status: 'running', outputLines: [],
            };
            if (plan.isCd) {
                terminal.commands.push({
                    ...record, status: 'success',
                    outputLines: ['Changed directory to ' + plan.cwd],
                });
                terminal.cwd = plan.cwd;
                return { success: true, data: { message: 'Directory changed to ' + plan.cwd + '.', ...publishCommand() } };
            }

            const child = spawn(command, { cwd, shell: true, env: process.env, detached: separateGroup });
            child.stdin.end();
            terminal.commands.push(record);
            terminal.status = 'running';
            const closed = new Promise<void>(resolve => child.once('close', resolve));
            const running = { child, closed, stopping: false };
            processes.set(id, running);

            function append(lines: string[]): void {
                if (running.stopping || signal.aborted || !lines.length) return;
                record.outputLines.push(...lines);
                publishCommand();
            }
            child.stdout.setEncoding('utf8').on('data', (chunk: string) => append(splitLines(chunk)));
            child.stderr.setEncoding('utf8').on('data', (chunk: string) => append(splitLines(chunk).map(line => 'stderr: ' + line)));
            child.on('error', (error: Error) => append(['stderr: ' + error.message]));
            child.once('close', code => {
                processes.delete(id);
                if (running.stopping || signal.aborted) return;
                record.status = code === 0 ? 'success' : 'failed';
                if (code !== null) record.exitCode = code;
                terminal.status = 'idle';
                publishCommand();
                if (code !== 0) requestAttention();
            });

            const publication = publishCommand();
            const error = await new Promise<Error | undefined>(resolve => {
                child.once('spawn', () => resolve(undefined));
                child.once('error', resolve);
            });
            if (error) return commandRejected(error.message);
            return { success: true, data: { message: 'Command started in ' + id + '.', ...publication } };
        }

        function commandRejected(message: string): ToolResult {
            return { success: false, error: { code: 'COMMAND_REJECTED', message } };
        }

        async function sendCommandNewTerminal(command: string): Promise<ToolResult> {
            const plan = planCommand(projectPath, projectPath, command);
            if ('error' in plan) return commandRejected(plan.error);
            const session: TerminalSession = {
                id: 'Session ' + (terminalCounter + 1), cwd: projectPath, status: 'idle',
                commands: [], outputTail: DEFAULT_TAIL_LINES,
            };
            const view = createView(TerminalType, { idPrefix: 'terminal' });
            const next = [...terminals, { session, view }];
            const opened = commit(() => frames(next));
            if (!opened.ok) return projectionFailure(opened.issue);
            terminals = next;
            terminalCounter++;
            const viewId = opened.viewId(view);
            if (!viewId) return { success: false, error: { code: 'TERMINAL_VIEW_MISSING', message: 'The new Terminal View was not published.' } };
            const result = await sendCommand(session.id, session.cwd, command);
            return result.success ? { success: true, data: { ...result.data, view_id: viewId } } : result;
        }
        const first = publish();
        if (!first.ok) throw Object.assign(new Error(first.issue.message), { code: first.issue.code });
    },
});
