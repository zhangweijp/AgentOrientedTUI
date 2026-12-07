import { expect, it } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '@aotui/runtime';
import { createNodeScopedConsoleExecutor, SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';

const sdkUrl = new URL('../../sdk/dist/index.js', import.meta.url).href;

it('delivers large legal success, business error, and path-bearing framework error ToolResults symmetrically across Native and PTC Console (520 KiB / 544 KiB)', async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'aotui-cap-sym-')));
    const writesPath = join(folder, 'writes.log');
    const appPath = join(folder, 'app.mjs');
    // 500 KiB fits inside Core 520 KiB factLimits and Console 544 KiB FRAME_BYTES
    const largeBytes = 500 * 1024;
    await writeFile(appPath, `
        import { appendFileSync } from 'node:fs';
        import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};
        export default createApp({
            app_name: 'cap_sym',
            initialize(app) {
                const Page = defineViewType({
                    name: 'Page', id: 'page', multiplicity: 'single',
                    tools: {
                        big_success: {
                            description: 'Return 500 KiB business success payload',
                            inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'], additionalProperties: false },
                            execute({ input }) {
                                appendFileSync(${JSON.stringify(writesPath)}, 'ok:' + input.tag + '\\n');
                                return { success: true, data: { tag: input.tag, blob: 'S'.repeat(${largeBytes}) } };
                            },
                        },
                        big_business_error: {
                            description: 'Return ~500 KiB business error message',
                            inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'], additionalProperties: false },
                            execute({ input }) {
                                appendFileSync(${JSON.stringify(writesPath)}, 'err:' + input.tag + '\\n');
                                return {
                                    success: false,
                                    error: {
                                        code: 'DOMAIN_CONFLICT',
                                        message: 'E'.repeat(${largeBytes}),
                                    },
                                };
                            },
                        },
                    },
                });
                app.defineViewTypes([Page]);
                const first = app.publish(() => [Page.frame({ body: 'ready' })]);
                if (!first.ok) throw new Error(first.issue.message);
            },
        });
    `, 'utf8');

    const runtime = createRuntime({ worker: { timeoutMs: 10_000 } });
    let source: SemanticAOTUIDrivenSource | undefined;
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'cap_sym', name: 'cap_sym', modulePath: appPath });
        await desktop.openApp('cap_sym');
        source = new SemanticAOTUIDrivenSource(desktop);
        const ctx = await source.getContext();
        try {
            await ctx.adopt();
            const okTool = 'cap_sym-Page-big_success';
            const errTool = 'cap_sym-Page-big_business_error';

            // 1. Large legal success (~500 KiB): succeeds identically in Native and PTC Console
            const nativeOk = await ctx.executeTool(okTool, { args: { tag: 'native' } }, 'nat-ok');
            expect(nativeOk).toMatchObject({ outcomeStatus: 'succeeded' });
            expect((nativeOk.result as { blob: string }).blob.length).toBe(largeBytes);

            const consoleOk = await ctx.executeTool('run_code', {
                code: `const r = await tools[${JSON.stringify(okTool)}]({ args: { tag: "console" } }); console.log("OK=" + r.blob.length);`,
            }, 'con-ok');
            expect(consoleOk).toMatchObject({ outcomeStatus: 'succeeded' });
            expect((consoleOk.result as { output: string[] }).output).toContain('OK=' + largeBytes);

            // 2. Large legal business error (~500 KiB): delivered cleanly in Native and catchable in PTC Console
            const nativeErr = await ctx.executeTool(errTool, { args: { tag: 'native' } }, 'nat-err');
            expect(nativeErr).toMatchObject({ outcomeStatus: 'failed', error: { code: 'DOMAIN_CONFLICT' } });
            expect(nativeErr.error?.message.length).toBe(largeBytes);

            const consoleErr = await ctx.executeTool('run_code', {
                code: `try { await tools[${JSON.stringify(errTool)}]({ args: { tag: "console" } }); console.log("UNEXPECTED"); } catch (e) { console.log("CAUGHT=" + e.code + ":" + e.message.length); }`,
            }, 'con-err');
            expect(consoleErr).toMatchObject({ outcomeStatus: 'succeeded' });
            expect((consoleErr.result as { output: string[] }).output).toContain(`CAUGHT=DOMAIN_CONFLICT:${largeBytes}`);

            // 3. Framework error with issue.path (invalid args): rejected symmetrically in Native and Console
            const nativeInvalid = await ctx.executeTool(okTool, { args: { wrong: 1 } }, 'nat-inv');
            expect(nativeInvalid).toMatchObject({ outcomeStatus: 'rejected', error: { code: 'TOOL_INVALID_ARGS' } });
            expect(nativeInvalid.error?.message).toContain('At $.args');

            const consoleInvalid = await ctx.executeTool('run_code', {
                code: `try { await tools[${JSON.stringify(okTool)}]({ args: { wrong: 1 } }); } catch (e) { console.log("FW=" + e.code + ":" + e.message.includes("At $.args")); }`,
            }, 'con-inv');
            expect(consoleInvalid).toMatchObject({ outcomeStatus: 'succeeded' });
            expect((consoleInvalid.result as { output: string[] }).output).toContain('FW=TOOL_INVALID_ARGS:true');

            const writes = (await readFile(writesPath, 'utf8')).trim().split('\n');
            expect(writes).toEqual(['ok:native', 'ok:console', 'err:native', 'err:console']);
        } finally {
            await ctx.release();
        }
    } finally {
        await source?.dispose();
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
}, 20_000);

it('reports TOOL_RESULT_CAPACITY quantitatively via onDiagnostic and settles admitted unknown when handler returns >520 KiB', async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'aotui-cap-over520-')));
    const writesPath = join(folder, 'writes.log');
    const diagPath = join(folder, 'diag.jsonl');
    const appPath = join(folder, 'app.mjs');
    const secret = 'TOP_SECRET_VALUE_MUST_NOT_LEAK_';
    await writeFile(appPath, `
        import { appendFileSync } from 'node:fs';
        import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};
        export default createApp({
            app_name: 'cap_over',
            initialize(app) {
                const Page = defineViewType({
                    name: 'Page', id: 'page', multiplicity: 'single',
                    tools: {
                        too_big: {
                            description: 'Write once and return >520 KiB',
                            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                            execute() {
                                appendFileSync(${JSON.stringify(writesPath)}, 'entered\\n');
                                return { success: true, data: { secret: ${JSON.stringify(secret)} + 'X'.repeat(540 * 1024) } };
                            },
                        },
                    },
                });
                app.defineViewTypes([Page]);
                const first = app.publish(() => [Page.frame({ body: 'ready' })]);
                if (!first.ok) throw new Error(first.issue.message);
                app.registerLifecycle({
                    onDiagnostic(d) {
                        appendFileSync(${JSON.stringify(diagPath)}, JSON.stringify({ code: d.code, path: d.path, message: d.message }) + '\\n');
                    },
                });
            },
        });
    `, 'utf8');

    const runtime = createRuntime({ worker: { timeoutMs: 10_000 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'cap_over', name: 'cap_over', modulePath: appPath });
        const app = await desktop.openApp('cap_over');
        const turn = desktop.beginTurn();
        try {
            const obsRes = await turn.observe([app]);
            expect(obsRes.status).toBe('observed');
            const obs = obsRes.apps[0]!.status === 'observed' ? obsRes.apps[0]!.observation : undefined;
            expect(obs).toBeDefined();
            const tool = obs!.tools.find(t => t.name === 'too_big')!;
            expect(turn.adopt({
                turn,
                apps: [{ appId: obs!.appId, instanceId: obs!.instanceId, views: [{ viewId: 'page', toolIds: [tool.id] }], refs: [], closeViewIds: [] }],
            }).status).toBe('adopted');

            const res = await turn.invoke({
                kind: 'tool', appId: obs!.appId, viewId: 'page', toolId: tool.id, invocationId: 'over-1', args: {},
            });
            // Must honestly settle as admitted unknown (never unadmitted, never truncated, never retried)
            expect(res).toMatchObject({
                status: 'unknown',
                admitted: true,
                invocationId: 'over-1',
                issue: { code: 'ACTION_OUTCOME_UNKNOWN' },
            });
            // Duplicate submission in same turn is still rejected as already admitted
            const dup = await turn.invoke({
                kind: 'tool', appId: obs!.appId, viewId: 'page', toolId: tool.id, invocationId: 'over-1', args: {},
            });
            expect(dup).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        } finally {
            expect(turn.release()).toEqual([]);
        }

        const writes = (await readFile(writesPath, 'utf8')).trim().split('\n');
        expect(writes).toEqual(['entered']);
        const diags = (await readFile(diagPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
        expect(diags).toHaveLength(1);
        expect(diags[0]).toMatchObject({ code: 'TOOL_RESULT_CAPACITY', path: '$["result"]["data"]["secret"]' });
        expect(diags[0].message).toContain('532480 B compact UTF-8');
        expect(diags[0].message).not.toContain(secret);
    } finally {
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
}, 20_000);

it('validates minimal public deployment configs strictly and preserves narrow commandMaxLineBytes (4 KiB) without a 64 KiB floor', async () => {
    // 1. Narrow commandMaxLineBytes = 4096 remains valid (no artificial 64 KiB floor)
    const narrowRuntime = createRuntime({ worker: { commandMaxLineBytes: 4096, maxWorkers: 1, timeoutMs: 5_000 } });
    try {
        expect((await narrowRuntime.beginClose().completion).resourcesReleased).toBe(true);
    } finally {
        await narrowRuntime.beginClose().completion;
    }

    // 2. Invalid public config values fail deterministically with CONFIG_INVALID / TypeError / Error
    expect(() => createRuntime({ worker: { commandMaxLineBytes: 0 } })).toThrow(/CONFIG_INVALID|commandMaxLineBytes/);
    expect(() => createRuntime({ worker: { commandMaxLineBytes: 64 * 1024 * 1024 + 1 } })).toThrow(/CONFIG_INVALID|commandMaxLineBytes/);
    expect(() => createRuntime({ worker: { maxWorkers: 0 } })).toThrow(/CONFIG_INVALID|maxWorkers/);
    expect(() => createRuntime({ worker: { timeoutMs: 999 } })).toThrow(/CONFIG_INVALID|timeoutMs/);
    expect(() => createRuntime({ worker: { timeoutMs: 300_001 } })).toThrow(/CONFIG_INVALID|timeoutMs/);
    expect(() => createNodeScopedConsoleExecutor({ timeoutMs: 0 })).toThrow(TypeError);
    expect(() => createNodeScopedConsoleExecutor({ timeoutMs: 60_001 })).toThrow(TypeError);

    const rt = createRuntime();
    try {
        const dt = await rt.createDesktop();
        expect(() => new SemanticAOTUIDrivenSource(dt, { maxApps: 0 })).toThrow('SEMANTIC_SOURCE_LIMIT_INVALID');
    } finally {
        expect((await rt.beginClose().completion).resourcesReleased).toBe(true);
    }
});

it('enforces the exact 532,480 B (520 KiB) ToolResult boundary symmetrically in Native and PTC Console (532,480 ok, 532,481 admitted unknown)', async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'aotui-cap-exact520-')));
    const writesPath = join(folder, 'writes.log');
    const appPath = join(folder, 'app.mjs');
    const LIMIT = 520 * 1024; // 532,480 B

    // Exact 532,480 B CJK success fact: {"status":"completed","result":{"success":true,"data":{"s":"...","p":"..."}}}
    const okShellBytes = Buffer.byteLength(JSON.stringify({ status: 'completed', result: { success: true, data: { s: '', p: '' } } }), 'utf8');
    const okBudget = LIMIT - okShellBytes;
    const okCjkCount = Math.floor(okBudget / 3);
    const okPadCount = okBudget - okCjkCount * 3;
    expect(Buffer.byteLength(JSON.stringify({
        status: 'completed',
        result: { success: true, data: { s: '汉'.repeat(okCjkCount), p: 'a'.repeat(okPadCount) } },
    }), 'utf8')).toBe(LIMIT);

    // Exact 532,480 B business error with quotes & newlines: {"status":"completed","result":{"success":false,"error":{"code":"E","message":"..."}}}
    const errPrefix = 'line1\n"quoted"\n';
    const errShellBytes = Buffer.byteLength(JSON.stringify({ status: 'completed', result: { success: false, error: { code: 'E', message: errPrefix } } }), 'utf8');
    const errPadCount = LIMIT - errShellBytes;
    expect(Buffer.byteLength(JSON.stringify({
        status: 'completed',
        result: { success: false, error: { code: 'E', message: errPrefix + 'b'.repeat(errPadCount) } },
    }), 'utf8')).toBe(LIMIT);

    await writeFile(appPath, `
        import { appendFileSync } from 'node:fs';
        import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};
        export default createApp({
            app_name: 'exact520',
            initialize(app) {
                const Page = defineViewType({
                    name: 'Page', id: 'page', multiplicity: 'single',
                    tools: {
                        exact_ok: {
                            description: 'Return exact 532,480 B CJK success',
                            inputSchema: { type: 'object', properties: { extra: { type: 'number' } }, required: ['extra'], additionalProperties: false },
                            execute({ input }) {
                                appendFileSync(${JSON.stringify(writesPath)}, 'ok:' + input.extra + '\\n');
                                return { success: true, data: { s: '汉'.repeat(${okCjkCount}), p: 'a'.repeat(${okPadCount} + input.extra) } };
                            },
                        },
                        exact_err: {
                            description: 'Return exact 532,480 B escaped business error',
                            inputSchema: { type: 'object', properties: { extra: { type: 'number' } }, required: ['extra'], additionalProperties: false },
                            execute({ input }) {
                                appendFileSync(${JSON.stringify(writesPath)}, 'err:' + input.extra + '\\n');
                                return { success: false, error: { code: 'E', message: ${JSON.stringify(errPrefix)} + 'b'.repeat(${errPadCount} + input.extra) } };
                            },
                        },
                    },
                });
                app.defineViewTypes([Page]);
                const first = app.publish(() => [Page.frame({ body: 'ready' })]);
                if (!first.ok) throw new Error(first.issue.message);
            },
        });
    `, 'utf8');

    const runtime = createRuntime({ worker: { timeoutMs: 10_000 } });
    let source: SemanticAOTUIDrivenSource | undefined;
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'exact520', name: 'exact520', modulePath: appPath });
        await desktop.openApp('exact520');
        source = new SemanticAOTUIDrivenSource(desktop);
        const ctx = await source.getContext();
        try {
            await ctx.adopt();
            const okTool = 'exact520-Page-exact_ok';
            const errTool = 'exact520-Page-exact_err';

            // 532,480 B CJK success: Native & Console both succeed
            const nOk = await ctx.executeTool(okTool, { args: { extra: 0 } }, 'n-ok-0');
            expect(nOk).toMatchObject({ outcomeStatus: 'succeeded' });
            expect((nOk.result as { s: string }).s.length).toBe(okCjkCount);

            const cOk = await ctx.executeTool('run_code', {
                code: `const r = await tools[${JSON.stringify(okTool)}]({ args: { extra: 0 } }); console.log("OK=" + r.s.length);`,
            }, 'c-ok-0');
            expect(cOk).toMatchObject({ outcomeStatus: 'succeeded' });
            expect((cOk.result as { output: string[] }).output).toContain('OK=' + okCjkCount);

            // 532,480 B escaped business error: Native & Console both deliver cleanly
            const nErr = await ctx.executeTool(errTool, { args: { extra: 0 } }, 'n-err-0');
            expect(nErr).toMatchObject({ outcomeStatus: 'failed', error: { code: 'E' } });
            expect(nErr.error?.message.length).toBe(errPrefix.length + errPadCount);

            const cErr = await ctx.executeTool('run_code', {
                code: `try { await tools[${JSON.stringify(errTool)}]({ args: { extra: 0 } }); } catch (e) { console.log("ERR=" + e.code + ":" + e.message.length); }`,
            }, 'c-err-0');
            expect(cErr).toMatchObject({ outcomeStatus: 'succeeded' });
            expect((cErr.result as { output: string[] }).output).toContain(`ERR=E:${errPrefix.length + errPadCount}`);

            // 532,481 B (+1 byte over 520 KiB): Native & Console both settle as admitted unknown (zero retry)
            const nOver = await ctx.executeTool(okTool, { args: { extra: 1 } }, 'n-ok-1');
            expect(nOver).toMatchObject({ outcomeStatus: 'unknown', error: { code: 'ACTION_OUTCOME_UNKNOWN' } });

            const cOver = await ctx.executeTool('run_code', {
                code: `try { await tools[${JSON.stringify(okTool)}]({ args: { extra: 1 } }); } catch (e) { console.log("OVER=" + e.code); }`,
            }, 'c-ok-1');
            expect(cOver).toMatchObject({ outcomeStatus: 'succeeded' });
            expect((cOver.result as { output: string[] }).output).toContain('OVER=ACTION_OUTCOME_UNKNOWN');
            expect((cOver.result as { subcalls: Array<{ status: string; admitted?: boolean }> }).subcalls).toEqual([
                expect.objectContaining({ status: 'unknown', admitted: true }),
            ]);

            const writes = (await readFile(writesPath, 'utf8')).trim().split('\n');
            expect(writes).toEqual(['ok:0', 'ok:0', 'err:0', 'err:0', 'ok:1', 'ok:1']);
        } finally {
            await ctx.release();
        }
    } finally {
        await source?.dispose();
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
}, 20_000);

it('documents and enforces the narrower PTC Console 128 KiB literal input guard with zero side effect while Native accepts 132 KB', async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'aotui-cap-ptc-in-')));
    const writesPath = join(folder, 'writes.log');
    const appPath = join(folder, 'app.mjs');
    await writeFile(appPath, `
        import { appendFileSync } from 'node:fs';
        import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};
        export default createApp({
            app_name: 'ptc_in',
            initialize(app) {
                const Page = defineViewType({
                    name: 'Page', id: 'page', multiplicity: 'single',
                    tools: {
                        write_text: {
                            description: 'Write text length',
                            inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
                            execute({ input }) {
                                appendFileSync(${JSON.stringify(writesPath)}, String(input.text.length) + '\\n');
                                return { success: true, data: { len: input.text.length } };
                            },
                        },
                    },
                });
                app.defineViewTypes([Page]);
                const first = app.publish(() => [Page.frame({ body: 'ready' })]);
                if (!first.ok) throw new Error(first.issue.message);
            },
        });
    `, 'utf8');

    const runtime = createRuntime({ worker: { timeoutMs: 10_000 } });
    let source: SemanticAOTUIDrivenSource | undefined;
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'ptc_in', name: 'ptc_in', modulePath: appPath });
        await desktop.openApp('ptc_in');
        source = new SemanticAOTUIDrivenSource(desktop);
        const ctx = await source.getContext();
        try {
            await ctx.adopt();
            const toolName = 'ptc_in-Page-write_text';

            // 132,000 B ASCII literal succeeds on Native
            const nativeRes = await ctx.executeTool(toolName, { args: { text: 'a'.repeat(132_000) } }, 'nat-132k');
            expect(nativeRes).toMatchObject({ outcomeStatus: 'succeeded', result: { len: 132_000 } });

            // Same 132,000 B literal rejected locally by PTC Console 128 KiB guard with quantitative message and zero subcall
            const consoleOver = await ctx.executeTool('run_code', {
                code: `await tools[${JSON.stringify(toolName)}]({ args: { text: "a".repeat(132_000) } });`,
            }, 'con-132k');
            expect(consoleOver).toMatchObject({ outcomeStatus: 'failed', error: { code: 'CONSOLE_PROGRAM_FAILED' } });
            expect(consoleOver.error?.message).toContain('131072 B (128 KiB)');
            expect(consoleOver.error?.message).toContain('Native Tool with refSlots');
            expect(consoleOver.error?.message).not.toContain('ref(address)');
            expect((consoleOver.result as { subcalls: unknown[] }).subcalls).toEqual([]);

            // Subsequent small literal succeeds in Console
            const consoleSmall = await ctx.executeTool('run_code', {
                code: `const r = await tools[${JSON.stringify(toolName)}]({ args: { text: "hello" } }); console.log("LEN=" + r.len);`,
            }, 'con-5');
            expect(consoleSmall).toMatchObject({ outcomeStatus: 'succeeded' });
            expect((consoleSmall.result as { output: string[] }).output).toContain('LEN=5');

            const writes = (await readFile(writesPath, 'utf8')).trim().split('\n');
            expect(writes).toEqual(['132000', '5']);
        } finally {
            await ctx.release();
        }
    } finally {
        await source?.dispose();
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
}, 20_000);
