type TerminalStatus = 'idle' | 'running';

type CommandStatus = 'running' | 'success' | 'failed';

export interface CommandRecord {
    command: string;
    status: CommandStatus;
    exitCode?: number;
    outputLines: string[];
}

export interface TerminalSession {
    id: string;
    cwd: string;
    status: TerminalStatus;
    commands: CommandRecord[];
    outputTail: number;
}
