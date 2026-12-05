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
