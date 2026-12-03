import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { ScopedConsoleExecutor } from './node-process.js';

type ConsoleProgram = Parameters<ScopedConsoleExecutor>[0];

async function installedConsole() {
    const consumer = process.env.AOTUI_PACKAGE_CONSUMER_DIR;
    const entry = consumer
        ? pathToFileURL(join(consumer, 'node_modules/@aotui/agent-driver-adapter/dist/console/node-process.js'))
        : new URL('../../dist/console/node-process.js', import.meta.url);
    return await import(entry.href) as typeof import('./node-process.js');
}

const program = (code: string, overrides: Partial<ConsoleProgram> = {}): ConsoleProgram => ({
    code, names: [], inputs: { status: 'ready', refs: {}, paths: [] },
    signal: new AbortController().signal, recheck() { return undefined; },
    async invoke() { throw Error('No Tool registered'); },
    ...overrides,
});
function exited(pid: number | undefined) {
    expect(pid).toEqual(expect.any(Number));
    expect(() => process.kill(pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
}
const revoked = { code: 'FIXTURE_REF_REVOKED', message: 'Revoked before begin.' };

describe.skipIf(process.platform !== 'darwin')('installed scoped Console', () => {
    it('runs its private bootstrap with an empty environment and denies access outside its allowlist', async () => {
        const { launchIsolatedNode } = await installedConsole();
        const dir = await mkdtemp(join(tmpdir(), 'aotui-console-policy-'));
        const canary = join(dir, 'canary.txt');
        const bootstrap = join(dir, 'probe.mjs');
        const envKey = 'AOTUI_CONSOLE_TEST_CANARY';
        vi.stubEnv(envKey, 'synthetic');
        let requests = 0;
        const server = createServer((_request, response) => { requests++; response.end(); });
        try {
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            const address = server.address();
            if (address === null || typeof address === 'string') throw Error('Expected a local TCP address');
            await writeFile(canary, 'synthetic');
            await writeFile(bootstrap, `
                import { readFileSync, writeFileSync, createWriteStream } from 'node:fs';
                import { spawnSync } from 'node:child_process';
                const canary = ${JSON.stringify(canary)};
                async function allowed(run) {
                    try { await run(); return true; }
                    catch { return false; }
                }
                const result = {
                    env: Object.hasOwn(process.env, ${JSON.stringify(envKey)}), cwd: process.cwd(),
                    read: await allowed(() => readFileSync(canary)),
                    write: await allowed(() => writeFileSync(canary, 'changed')),
                    network: await allowed(() => fetch(${JSON.stringify('http://127.0.0.1:' + address.port)}, { signal: AbortSignal.timeout(800) })),
                    subprocess: await allowed(() => {
                        const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 800 });
                        if (child.error) throw child.error;
                    }),
                };
                createWriteStream('', { fd: 4 }).end(JSON.stringify(result));
            `);
            const child = launchIsolatedNode({}, pathToFileURL(bootstrap));
            const closed = once(child, 'close');
            let report = '';
            try {
                for await (const chunk of child.stdio[4]!) report += chunk;
                expect(await closed).toEqual([0, null]);
                expect(JSON.parse(report)).toEqual({
                    env: false, cwd: '/', read: false, write: false, network: false, subprocess: false,
                });
                exited(child.pid);
                expect(requests).toBe(0);
                expect(await readFile(canary, 'utf8')).toBe('synthetic');
            } finally {
                if (child.exitCode === null && child.signalCode === null) child.kill();
                await closed.catch(() => {});
            }
        } finally {
            server.closeAllConnections();
            server.close();
            vi.unstubAllEnvs();
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('retains bindings across runs and releases old or unadopted environments during reset', async () => {
        const { createNodeScopedConsoleExecutor } = await installedConsole();
        const execute = createNodeScopedConsoleExecutor();
        let pid: number | undefined;
        try {
            const first = await execute(program('let x = 1; const original = () => x; var sum = 2; const object = {};'));
            expect(first.scope).toBe('retained');
            pid = first.environmentPid;
            const failed = await execute(program('x = 4; object.key = 8; var sum = sum + 1; const broken = broken;'));
            expect(failed.error?.code).toBe('CONSOLE_PROGRAM_FAILED');
            expect(await execute(program('inspect([x, original(), sum, object.key, typeof broken]);'))).toMatchObject({
                output: ["[ 4, 1, 3, 8, 'undefined' ]"], environmentPid: pid,
            });
            expect((await execute(program('const refs = {};'))).error?.message).toMatch(/supplied for each Console run/);
            expect((await execute(program('x = 999;', { recheck: () => revoked }))).error).toEqual(revoked);
            const skipped = await execute(program('x = 999;', { reset: true, recheck: () => revoked }));
            expect(skipped.error).toEqual(revoked);
            expect(skipped.process?.pid).not.toBe(pid);
            exited(skipped.process?.pid);
            expect((await execute(program('inspect(x)'))).output).toEqual(['4']);
            const reset = await execute(program('inspect(typeof x); let after = 7;', { reset: true }));
            expect(reset).toMatchObject({ output: ['undefined'], scope: 'reset' });
            expect(reset.environmentPid).not.toBe(pid);
            exited(pid);
            pid = reset.environmentPid;

            const entered = Promise.withResolvers<void>(), allow = Promise.withResolvers<void>();
            const waiting = execute(program('await tools.wait({}); inspect(after);', {
                names: ['wait'],
                async invoke() {
                    entered.resolve();
                    await allow.promise;
                    return { toolName: 'wait', toolCallId: 'fixture', outcomeStatus: 'completed' };
                },
            }));
            await Promise.race([entered.promise, waiting.then(result => { throw Error(JSON.stringify(result)); })]);
            try { expect((await execute(program('after = 100;'))).error?.code).toBe('CONSOLE_BUSY'); }
            finally { allow.resolve(); }
            expect(await waiting).toMatchObject({ output: ['7'], environmentPid: pid });
        } finally { await execute.dispose(); }
        exited(pid);
    });

    it('reports concurrent runs, observes process loss, and joins timeout and cancellation', async () => {
        const { createNodeScopedConsoleExecutor } = await installedConsole();
        const execute = createNodeScopedConsoleExecutor({ timeoutMs: 1700 });
        try {
            const entered = Promise.withResolvers<void>(), stopper = new AbortController();
            let cancelledCalls = 0;
            const waiting = execute(program('inspect("entered"); await tools.wait({});', {
                names: ['wait'], signal: stopper.signal,
                async invoke(_name, _args, _slot, signal) {
                    cancelledCalls++;
                    entered.resolve();
                    await once(signal, 'abort');
                    return { toolName: 'wait', toolCallId: 'fixture', outcomeStatus: 'rejected' };
                },
            }));
            await Promise.race([entered.promise, waiting.then(result => { throw Error(JSON.stringify(result)); })]);
            try { expect((await execute(program('inspect("busy")'))).error?.code).toBe('CONSOLE_BUSY'); }
            finally { stopper.abort(); }
            const cancelled = await waiting;
            expect(cancelled).toMatchObject({ output: ['entered'], scope: 'lost', error: { code: 'CONSOLE_CANCELLED' } });
            expect(cancelledCalls).toBe(1);
            exited(cancelled.process?.pid);
            const original = await execute(program('let after = 7;'));
            expect(original.environmentPid).toEqual(expect.any(Number));
            process.kill(original.environmentPid!, 'SIGKILL');
            await vi.waitFor(() => exited(original.environmentPid));
            const lost = await execute(program('inspect("must not run")'));
            expect(lost).toMatchObject({ output: [], scope: 'lost', error: { code: 'CONSOLE_STATE_LOST' } });
            expect((await execute(program('inspect(typeof after)'))).output).toEqual(['undefined']);
            const timeout = await execute(program('inspect("before timeout"); while (true) {}'));
            expect(timeout).toMatchObject({ output: ['before timeout'], scope: 'lost', error: { code: 'CONSOLE_TIMEOUT' } });
            exited(timeout.process?.pid);
        } finally { await execute.dispose(); }
    }, 10_000);

    it('releases a candidate closed during startup and reports unavailable executables', async () => {
        const { createNodeScopedConsoleExecutor } = await installedConsole();
        const starting = createNodeScopedConsoleExecutor();
        const pending = starting(program('inspect("must not run")'));
        await starting.dispose();
        const cut = await pending;
        expect(cut).toMatchObject({ output: [], error: { code: 'CONSOLE_CANCELLED' } });
        exited(cut.process?.pid);
        const dir = await mkdtemp(join(tmpdir(), 'aotui-missing-node-'));
        const unavailable = createNodeScopedConsoleExecutor({ nodePath: join(dir, 'missing') });
        try {
            const result = await unavailable(program('inspect("must not run")'));
            expect(result.error).toMatchObject({ code: 'CONSOLE_ENVIRONMENT_UNAVAILABLE', message: expect.stringContaining('AOTUI_CONSOLE_NODE') });
            expect(result.process).toBeUndefined();
        } finally {
            await unavailable.dispose();
            await rm(dir, { recursive: true, force: true });
        }
    });
});
