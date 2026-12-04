import { expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime, readAppManifest, type AppLaunchConfig, type InvocationContext, type RunningApp } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { inspectObservation, modelCall, observeOne, watchUntil } from '../fixtures/batch-two-support.mjs';
import { localModel, sourceContext, userText, wireTools } from '../fixtures/provider-mode-local.mjs';

const views = (body: Parameters<typeof userText>[0]) =>
    userText(body).flatMap((message: string) => [...message.matchAll(/<view\b[^>]*>[\s\S]*?<\/view>/g)].map(match => match[0]));

async function demo(packageDir: string, initialize?: (folder: string) => Promise<AppLaunchConfig>) {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'aotui-demo-host-')));
    const runtime = createRuntime();
    let source: SemanticAOTUIDrivenSource | undefined;
    let run: Awaited<ReturnType<typeof localModel>> | undefined;
    const close = async () => {
        await run?.close();
        await source?.dispose();
        try { expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true }); }
        finally { await rm(folder, { recursive: true, force: true }); }
    };
    try {
        const appFolder = join(process.cwd(), 'demo-apps', packageDir);
        const { metadata, modulePath } = await readAppManifest(appFolder);
        const authorized: InvocationContext[] = [];
        const desktop = await runtime.createDesktop({ policyForApp: () => ({
            project: ({ source }) => ({
                refs: Object.values(source.refs).map(({ ownerViewId: viewId, id: refId }) => ({ viewId, refId })),
                views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
            }),
            authorize(context) { authorized.push(context); return true; },
            canReadReceipt: () => true,
        }) });
        const config = { ...await initialize?.(folder), AOTUI_DATA_DIR: join(folder, 'app-data') };
        desktop.registerApp({ installationId: packageDir, name: metadata.app_name, modulePath, config });
        source = new SemanticAOTUIDrivenSource(desktop);
        run = await localModel('openai', [sourceContext(source.name, source.getContext.bind(source))], { strict: false });
        const opened = await run.step('Open Demo App ' + packageDir, [modelCall('open-demo', 'system-open_app', { installation_id: packageDir })]);
        expect(views(opened.body)).toEqual([]);
        expect(run.results.get('open-demo')).toMatchObject({ outcomeStatus: 'succeeded' });
        const app = desktop.listApps()[0];
        if (app?.status !== 'running') throw new Error('Expected a running Demo App after open.');
        const access = desktop.getRunningApp(app.appId, app.instanceId);
        if (access.status === 'rejected') throw new Error(access.issue.message);
        const running = access.app;
        const invoke = async (operation: string, id: string, input: object) => {
            const name = app.appId + '-' + operation;
            const before = authorized.length;
            const request = await run!.step(id, [modelCall(id, name, input)]);
            const tool = wireTools(request.body).find((item: { name: string }) => item.name === name);
            expect(tool).toBeDefined();
            expect(run!.results.get(id)).toMatchObject({ outcomeStatus: 'succeeded' });
            const calls = authorized.slice(before);
            expect(calls).toHaveLength(1);
            const { source, invocationId } = calls[0]!;
            if (source.kind !== 'tool') throw new Error('Expected a business Tool invocation.');
            expect(source).toMatchObject({ appId: running.appId, instanceId: running.instanceId });
            expect(source.tool.viewType + '-' + source.tool.name).toBe(operation);
            expect(invocationId).not.toBe(id);
            expect(await running.readReceipt(invocationId)).toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
            return { request: request.body, tool };
        };
        return { folder, desktop, running, run, close, invoke, appId: app.appId };
    } catch (error) {
        await close();
        throw error;
    }
}

async function preview(app: RunningApp) {
    const result = await app.preview();
    if (result.status === 'rejected') throw new Error(result.issue.message);
    return result.views;
}

it('loads real IDE pages, targets one FileDetail and writes only the selected file', async () => {
    const oldLiteral = String.raw`const marker = "\u{001b}";`;
    const newLiteral = String.raw`const marker = "\u{0000}";`;
    const app = await demo('aotui-ide', async folder => {
        const projectPath = join(folder, 'project');
        await mkdir(projectPath);
        await Promise.all([writeFile(join(projectPath, 'a.txt'), 'IDE Alpha'), writeFile(join(projectPath, 'b.txt'), 'IDE Bravo\n' + oldLiteral)]);
        return { projectPath };
    });
    try {
        await watchUntil(async () => {
            const observed = await inspectObservation(app.desktop, app.running);
            return observed.status === 'observed' && observed.observation.tools.some(tool => tool.name === 'multi_open_file');
        });
        const a = join(app.folder, 'project', 'a.txt'), b = join(app.folder, 'project', 'b.txt');
        const opened = await app.invoke('Workspace-multi_open_file', 'open IDE files', { args: { filePaths: [a, b] } });
        expect(views(opened.request).some((page: string) => page.includes('view_type="FileDetail"'))).toBe(false);
        const files = (await preview(app.running)).filter(view => view.type === 'FileDetail');
        expect(files).toHaveLength(2);
        const chosen = files.find(view => view.body.includes('IDE Bravo'))!;
        const exactEdit = await app.invoke('FileDetail-edit_file', 'edit literal escape exactly', {
            view_id: chosen.id, args: { oldString: oldLiteral, newString: newLiteral },
        });
        expect(views(exactEdit.request).join('\n')).toContain(oldLiteral);
        expect(await readFile(b, 'utf8')).toBe('IDE Bravo\n' + newLiteral);
        const write = await app.invoke('FileDetail-write_file', 'write B only', { view_id: chosen.id, args: { content: 'IDE B updated' } });
        expect(write.tool.schema.required).toEqual(['view_id', 'args', 'refSlots']);
        expect(write.tool.schema.properties.args.required).toEqual(['content']);
        expect(views(write.request).join('\n')).toContain('IDE Alpha');
        expect(views(write.request).join('\n')).toContain('IDE Bravo');
        expect(await readFile(a, 'utf8')).toBe('IDE Alpha');
        expect(await readFile(b, 'utf8')).toBe('IDE B updated');
        expect((await preview(app.running)).find(view => view.id === chosen.id)).toMatchObject({
            viewInstanceId: chosen.viewInstanceId, body: expect.stringContaining('IDE B updated'),
        });
    } finally { await app.close(); }
}, 20_000);

it('creates a real persisted Planning record and presents its detail on the next request', async () => {
    const app = await demo('planning-app', async folder => ({ planningDbPath: join(folder, 'planning.sqlite') }));
    try {
        await app.invoke('PlanList-create_plan', 'create planning record', { args: { title: 'Stage five plan' } });
        const after = await app.run.step('Read Planner projection after the receipt');
        const pages = views(after.body);
        expect(pages).toContainEqual(expect.stringMatching(/view_type="PlanDetail"[\s\S]*Stage five plan/));
        const list = pages.find((page: string) => page.includes('view_type="PlanList"'))!;
        const marker = /\[Stage five plan\]\((unfinished_plans\[0\])\)/.exec(list);
        expect(marker).toBeTruthy();
        expect(list).not.toContain('Available references');
        const viewId = /view_id="([^"]+)"/.exec(list)![1];
        await app.invoke('PlanList-open_plan', 'open Planning from the local marker', { args: { plan_id: `${app.appId}.${viewId}.${marker![1]}.id` }, refSlots: ['plan_id'] });
        expect((await readFile(join(app.folder, 'planning.sqlite'))).subarray(0, 15).toString()).toBe('SQLite format 3');
    } finally { await app.close(); }
}, 20_000);

it('presents real Terminal output and routes tail updates to the selected opening', async () => {
    const app = await demo('terminal-app', async projectPath => ({ projectPath }));
    try {
        await app.invoke('TerminalConsole-new_terminal_and_send_command', 'start fixture terminal', {
            args: { command: "printf '\\033[31mAOTUI-DEMO-OUTPUT\\033[0m'" },
        });
        const terminal = await watchUntil(async () => (await preview(app.running)).find(view =>
            view.type === 'Terminal' && view.body.includes('AOTUI-DEMO-OUTPUT') && !view.body.includes('Status:** running')));
        expect(terminal.body).toContain('\u001b[31mAOTUI-DEMO-OUTPUT\u001b[0m');
        const after = await app.run.step('Read completed Terminal');
        const terminalMarkup = views(after.body).find(content => content.includes('AOTUI-DEMO-OUTPUT'));
        expect(terminalMarkup).toContain('view_type="Terminal"');
        expect(terminalMarkup).toContain('\\u{001b}[31mAOTUI-DEMO-OUTPUT\\u{001b}[0m');
        expect(terminalMarkup).not.toContain('\u001b');
        expect((await preview(app.running)).find(view => view.id === terminal.id)?.viewInstanceId).toBe(terminal.viewInstanceId);

        await app.invoke('TerminalConsole-new_terminal_and_send_command', 'start second terminal', { args: { command: 'printf SECOND-TERMINAL' } });
        const second = await watchUntil(async () => (await preview(app.running)).find(view =>
            view.type === 'Terminal' && view.body.includes('SECOND-TERMINAL') && view.id !== terminal.id));
        const outputTails = async () => Object.fromEntries((await preview(app.running)).filter(view => view.type === 'Terminal').map(view => [
            view.id, Number(/\*\*Output Tail:\*\* (\d+) lines/.exec(view.body)?.[1]),
        ]));
        expect(await outputTails()).toEqual({ [terminal.id]: 50, [second.id]: 50 });
        await app.invoke('Terminal-load_more_output', 'expand second terminal output', { view_id: second.id, args: { tail_lines: 3 } });
        expect(await outputTails()).toEqual({ [terminal.id]: 50, [second.id]: 53 });

        const turn = app.desktop.beginTurn();
        try {
            const observed = await observeOne(turn, app.running);
            if (observed.status === 'rejected') throw new Error(observed.issue.message);
            const snapshot = observed.observation;
            const expand = snapshot.tools.find(tool => tool.name === 'load_more_output');
            const open = snapshot.tools.find(tool => tool.name === 'new_terminal_and_send_command');
            if (!expand || !open) throw new Error('Expected Terminal tools in the original sample.');
            const adopted = turn.adopt({ apps: [{ appId: snapshot.appId, instanceId: snapshot.instanceId, views: snapshot.views.map(view => ({viewId: view.id, toolIds: view.toolIds.filter(id => id === expand.id || id === open.id)})), refs: [], closeViewIds: [second.id] }] });
            if (adopted.status === 'rejected') throw new Error(adopted.issue.message);
            {
                await expect(turn.invoke({ kind: 'closeView', appId: app.appId, viewId: second.id, invocationId: 'close second terminal' }))
                    .resolves.toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
                const openView = snapshot.views.find(view => view.toolIds.includes(open.id))!;
                await expect(turn.invoke({ kind: 'tool', appId: app.appId, toolId: open.id, viewId: openView.id, invocationId: 'reopen terminal',
                    args: { command: 'printf REOPENED-TERMINAL' } }))
                    .resolves.toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
                await expect(turn.invoke({ kind: 'tool', appId: app.appId, toolId: expand.id, viewId: second.id,
                    invocationId: 'edit old terminal', args: { tail_lines: 1 } }))
                    .resolves.toMatchObject({ status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } });
                const reopened = await watchUntil(async () => (await preview(app.running)).find(view =>
                    view.type === 'Terminal' && view.body.includes('REOPENED-TERMINAL')));
                expect(reopened.id).not.toBe(second.id);
                expect(await outputTails()).toEqual({ [terminal.id]: 50, [reopened.id]: 50 });
            }
        } finally { expect(turn.release()).toEqual([]); }

        await app.invoke('TerminalConsole-new_terminal_and_send_command', 'start cancellable Terminal command', {
            args: { command: 'printf "%s" "$$" > live-terminal.pid; exec sleep 20' },
        });
        const pid = await watchUntil(async () => Number(await readFile(join(app.folder, 'live-terminal.pid'), 'utf8').catch(error => {
            if (error.code === 'ENOENT') return '';
            throw error;
        })));
        expect(process.kill(pid, 0)).toBe(true);
        const live = await watchUntil(async () => (await preview(app.running)).find(view => view.type === 'Terminal' &&
            view.body.includes('live-terminal.pid') && view.body.includes('Status:** running')));
        await app.run.step('Stop the running child by closing its Terminal', [
            modelCall('cancel-terminal', 'system-close_view', { app_id: app.appId, view_id: live.id }),
        ]);
        expect(app.run.results.get('cancel-terminal')).toMatchObject({ outcomeStatus: 'succeeded' });
        expect((await preview(app.running)).some(view => view.id === live.id)).toBe(false);
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    } finally { await app.close(); }
}, 20_000);
