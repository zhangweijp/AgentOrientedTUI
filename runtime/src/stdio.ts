#!/usr/bin/env node
import { Writable } from 'node:stream';

// Keep the CLI's protocol frames on stdout and redirect Runtime and App logs to stderr.
const protocolWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
const output = new Writable({ write: (chunk, encoding, done) => { protocolWrite(chunk, encoding, done); } });
const controller = new AbortController();
const stop = () => controller.abort();
const forwardOutputError = (cause: Error) => output.destroy(cause);
const onInputError = (cause: unknown) => {
    console.error('Runtime protocol input failed', cause);
    process.exitCode = 1;
};
const onOutputError = (cause: Error & { code?: string }) => {
    if (cause.code === 'EPIPE') return;
    console.error('Runtime protocol output failed', cause);
    process.exitCode = 1;
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
process.stdout.on('error', forwardOutputError);
process.stdin.on('error', onInputError);
output.on('error', onOutputError);
try {
    const { createRuntime } = await import('./index.js');
    const { runStandardStdio } = await import('./adapters/index.js');
    const report = await runStandardStdio({ runtime: createRuntime(), input: process.stdin, output, signal: controller.signal });
    if (!report.ok || !report.resourcesReleased) {
        console.error('Runtime shutdown incomplete', report);
        process.exitCode = 1;
    }
} finally {
    process.stdin.pause();
    process.stdin.off('error', onInputError);
    process.stdout.off('error', forwardOutputError);
    output.off('error', onOutputError);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
}
