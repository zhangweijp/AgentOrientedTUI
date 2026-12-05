import type { CloseReport, IKernel, WaitOptions } from './index.js';
import { runStdioConnection } from './stdio-bridge.js';

type DataListener = (chunk: Uint8Array) => void;
type Notify = () => void;

interface StdioInput {
    readonly readableEnded: boolean;
    readonly destroyed: boolean;
    pause(): unknown;
    resume(): unknown;
    on(event: 'data', listener: DataListener): void;
    on(event: 'error', listener: Notify): void;
    once(event: 'end' | 'close', listener: Notify): void;
    off(event: 'data', listener: DataListener): void;
    off(event: 'error' | 'end' | 'close', listener: Notify): void;
}

interface StdioOutput {
    readonly writableEnded: boolean;
    readonly destroyed: boolean;
    write(line: string, done: (error?: Error | null) => void): boolean;
    on(event: 'error' | 'drain', listener: Notify): void;
    once(event: 'close' | 'finish', listener: Notify): void;
    off(event: 'error' | 'close' | 'finish' | 'drain', listener: Notify): void;
}

export interface StdioOptions {
    /** A dedicated Runtime that this connection closes. */
    readonly runtime: IKernel;
    /** Raw UTF-8 bytes from a Node readable stream. */
    readonly input: StdioInput;
    readonly output: StdioOutput;
    readonly signal?: WaitOptions['signal'];
}

/** Serve a dedicated Runtime using the semantic operations. Streams stay with the caller. */
export function runStdio(options: StdioOptions): Promise<CloseReport> {
    return runStdioConnection(options);
}
