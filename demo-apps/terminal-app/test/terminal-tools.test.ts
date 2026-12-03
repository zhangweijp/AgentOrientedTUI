import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bindAuthor } from '../../../sdk/tests/fixtures/static-tool-cases.mjs';
import app from '../src/index.js';

async function terminalApp() {
    const run = bindAuthor({ appId: app.app_name, launchConfig: { projectPath: '/tmp' } });
    await run.open(app);
    function capture() {
        const publication = run.sample();
        if (!('draft' in publication)) throw new Error(publication.failure.issue.message);
        const { views, tools, viewContexts } = publication.draft;
        return {
            views,
            tools,
            call(viewId: string, name: string, input: Readonly<Record<string, unknown>>) {
                const view = views.find(view => view.id === viewId)!;
                const tool = Object.values(tools).find(tool => tool.name === name)!;
                return run.invokeTool(tool, { viewId, viewInstanceId: view.viewInstanceId }, input, viewContexts?.[viewId]);
            },
            close(viewId: string) {
                const view = views.find(view => view.id === viewId)!;
                return run.closeView(view.type, { viewId, viewInstanceId: view.viewInstanceId }, viewContexts?.[viewId]);
            },
        };
    }
    function open(command: string) {
        return capture().call('term_console', 'new_terminal_and_send_command', { command });
    }
    return { capture, open, dispose: run.close };
}

describe('Terminal View type tools', () => {
    it('uses the observed session for each command and closes only the selected View', async () => {
        const app = await terminalApp();
        try {
            for (const path of ['first', 'second']) {
                expect(await app.open('cd ' + path)).toMatchObject({ status: 'completed', result: { success: true } });
            }
            const original = app.capture();
            const [first, second] = original.views.filter(view => view.type === 'Terminal');
            expect(first.body).toContain('Session 1');
            expect(second.body).toContain('Session 2');
            for (const view of [first, second]) {
                expect(await original.call(view.id, 'send_command_to_exist_terminal', { command: 'cd nested' }))
                    .toMatchObject({ status: 'completed', result: { success: true } });
            }

            const after = app.capture();
            expect(after.views.find(view => view.id === first.id)?.body).toContain('/tmp/first/nested');
            expect(after.views.find(view => view.id === second.id)?.body).toContain('/tmp/second/nested');
            expect(await original.call(first.id, 'send_command_to_exist_terminal', { command: 'cd obsolete' }))
                .toMatchObject({ status: 'completed', result: { success: false, error: { code: 'TERMINAL_CWD_CHANGED' } } });
            expect(app.capture().views.find(view => view.id === first.id)?.body).not.toContain('/tmp/first/nested/obsolete');

            expect(await original.close(first.id)).toMatchObject({ status: 'completed', result: { success: true } });
            expect(await original.close(first.id)).toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect(app.capture().views.filter(view => view.type === 'Terminal').map(view => view.id)).toEqual([second.id]);
        } finally { await app.dispose(); }
    });

    it('omits the command tool for a running session and still checks live status through its original Context', async () => {
        const app = await terminalApp();
        const dir = await mkdtemp(join(tmpdir(), 'aotui-terminal-close-'));
        const marker = join(dir, 'pid');
        try {
            await app.open('cd .');
            const original = app.capture();
            const terminal = original.views.find(view => view.type === 'Terminal')!;
            const command = `printf '%s' "$$" > '${marker.replaceAll("'", "'\\''")}'; exec sleep 5`;
            expect(await original.call(terminal.id, 'send_command_to_exist_terminal', { command }))
                .toMatchObject({ status: 'completed', result: { success: true } });
            let pid = 0;
            const deadline = Date.now() + 2_000;
            do {
                pid = Number(await readFile(marker, 'utf8').catch(error => {
                    if (error.code !== 'ENOENT') throw error;
                }));
                if (pid > 0) break;
                await delay(10);
            } while (Date.now() < deadline);
            expect(pid).toBeGreaterThan(0);
            expect(process.kill(pid, 0)).toBe(true);

            const running = app.capture().views.find(view => view.id === terminal.id)!;
            expect(running.body).toContain('Status:** running');
            expect(running.toolIds).toHaveLength(1);
            expect(await original.call(terminal.id, 'send_command_to_exist_terminal', { command: 'cd second' }))
                .toMatchObject({ status: 'completed', result: { success: false, error: { code: 'COMMAND_REJECTED' } } });
            expect(await original.close(terminal.id)).toMatchObject({ status: 'completed', result: { success: true } });
            expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
        } finally {
            try { await app.dispose(); }
            finally { await rm(dir, { recursive: true, force: true }); }
        }
    });

    it('declares load_more_output.tail_lines as a positive integer and rejects 1.25 before handler execution', async () => {
        const app = await terminalApp();
        try {
            await app.open('printf "line1\\nline2\\nline3\\n"');
            const original = app.capture();
            const terminal = original.views.find(view => view.type === 'Terminal')!;
            const loadMoreTool = Object.values(original.tools).find(tool => tool.name === 'load_more_output');
            expect((loadMoreTool?.inputSchema.properties as Record<string, unknown>)?.tail_lines).toMatchObject({ type: 'integer', minimum: 1 });
            const nonInt = await original.call(terminal.id, 'load_more_output', { tail_lines: 1.25 });
            expect(nonInt).toMatchObject({ status: 'rejected', issue: { code: 'E_INVALID_ARGS' } });
            const zero = await original.call(terminal.id, 'load_more_output', { tail_lines: 0 });
            expect(zero).toMatchObject({ status: 'rejected', issue: { code: 'E_INVALID_ARGS' } });
            const roundedOne = await original.call(terminal.id, 'load_more_output', { tail_lines: 1.0000000000000001 });
            expect(roundedOne).toMatchObject({ status: 'completed', result: { success: true } });
            const validOne = await original.call(terminal.id, 'load_more_output', { tail_lines: 1 });
            expect(validOne).toMatchObject({ status: 'completed', result: { success: true } });
        } finally { await app.dispose(); }
    });
});
