import { expect, it } from 'vitest';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createRuntime, readAppManifest, type AppLaunchConfig, type InvocationContext, type RunningApp } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { inspectObservation, modelCall, observeOne, watchUntil } from '../fixtures/batch-two-support.mjs';
import { localModel, sourceContext, userText, wireTools } from '../fixtures/provider-mode-local.mjs';

const execute = promisify(execFile);
const views = (body: Parameters<typeof userText>[0]) => userText(body).filter((message: string) => message.startsWith('<view '));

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
                toolIds: Object.keys(source.tools), closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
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
        const opened = await app.invoke('Workspace-multi_open_file', 'open IDE files', { filePaths: [a, b] });
        expect(views(opened.request).some((page: string) => page.includes('view_type="FileDetail"'))).toBe(false);
        const files = (await preview(app.running)).filter(view => view.type === 'FileDetail');
        expect(files).toHaveLength(2);
        const chosen = files.find(view => view.body.includes('IDE Bravo'))!;
        const exactEdit = await app.invoke('FileDetail-edit_file', 'edit literal escape exactly', {
            view_id: chosen.id, oldString: oldLiteral, newString: newLiteral,
        });
        expect(views(exactEdit.request).join('\n')).toContain(oldLiteral);
        expect(await readFile(b, 'utf8')).toBe('IDE Bravo\n' + newLiteral);
        const write = await app.invoke('FileDetail-write_file', 'write B only', { view_id: chosen.id, content: 'IDE B updated' });
        expect(write.tool.schema.required).toEqual(['view_id', 'content']);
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
        await app.invoke('PlanList-create_plan', 'create planning record', { title: 'Stage five plan' });
        const after = await app.run.step('Read Planner projection after the receipt');
        const pages = views(after.body);
        expect(pages).toContainEqual(expect.stringMatching(/view_type="PlanDetail"[\s\S]*Stage five plan/));
        const list = pages.find((page: string) => page.includes('view_type="PlanList"'))!;
        const marker = /\[Stage five plan\]\((unfinished_plans\[0\])\)/.exec(list);
        expect(marker).toBeTruthy();
        expect(list).not.toContain('Available references');
        const viewId = /view_id="([^"]+)"/.exec(list)![1];
        await app.invoke('PlanList-open_plan', 'open Planning from the local marker', { plan: `$ref.${app.appId}.${viewId}.${marker![1]}` });
        expect((await readFile(join(app.folder, 'planning.sqlite'))).subarray(0, 15).toString()).toBe('SQLite format 3');
    } finally { await app.close(); }
}, 20_000);

it('presents real Terminal output and routes tail updates to the selected opening', async () => {
    const app = await demo('terminal-app', async projectPath => ({ projectPath }));
    try {
        await app.invoke('TerminalConsole-new_terminal_and_send_command', 'start fixture terminal', { command: 'printf AOTUI-DEMO-OUTPUT' });
        const terminal = await watchUntil(async () => (await preview(app.running)).find(view =>
            view.type === 'Terminal' && view.body.includes('AOTUI-DEMO-OUTPUT') && !view.body.includes('Status:** running')));
        const after = await app.run.step('Read completed Terminal');
        expect(views(after.body)).toContainEqual(expect.stringMatching(/view_type="Terminal"[\s\S]*AOTUI-DEMO-OUTPUT/));
        expect((await preview(app.running)).find(view => view.id === terminal.id)?.viewInstanceId).toBe(terminal.viewInstanceId);

        await app.invoke('TerminalConsole-new_terminal_and_send_command', 'start second terminal', { command: 'printf SECOND-TERMINAL' });
        const second = await watchUntil(async () => (await preview(app.running)).find(view =>
            view.type === 'Terminal' && view.body.includes('SECOND-TERMINAL') && view.id !== terminal.id));
        const outputTails = async () => Object.fromEntries((await preview(app.running)).filter(view => view.type === 'Terminal').map(view => [
            view.id, Number(/\*\*Output Tail:\*\* (\d+) lines/.exec(view.body)?.[1]),
        ]));
        expect(await outputTails()).toEqual({ [terminal.id]: 50, [second.id]: 50 });
        await app.invoke('Terminal-load_more_output', 'expand second terminal output', { view_id: second.id, tail_lines: 3 });
        expect(await outputTails()).toEqual({ [terminal.id]: 50, [second.id]: 53 });

        const turn = app.desktop.beginTurn();
        try {
            const observed = await observeOne(turn, app.running);
            if (observed.status === 'rejected') throw new Error(observed.issue.message);
            const snapshot = observed.observation;
            const expand = snapshot.tools.find(tool => tool.name === 'load_more_output');
            const open = snapshot.tools.find(tool => tool.name === 'new_terminal_and_send_command');
            if (!expand || !open) throw new Error('Expected Terminal tools in the original sample.');
            const adopted = turn.adopt({ apps: [{ appId: snapshot.appId, instanceId: snapshot.instanceId, viewIds: snapshot.views.map(view => view.id),
                toolIds: [expand.id, open.id], refs: [], closeViewIds: [second.id] }] });
            if (adopted.status === 'rejected') throw new Error(adopted.issue.message);
            {
                await expect(turn.invoke({ kind: 'closeView', appId: app.appId, viewId: second.id, invocationId: 'close second terminal' }))
                    .resolves.toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
                await expect(turn.invoke({ kind: 'tool', appId: app.appId, toolId: open.id, invocationId: 'reopen terminal',
                    input: { command: 'printf REOPENED-TERMINAL' } }))
                    .resolves.toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
                await expect(turn.invoke({ kind: 'tool', appId: app.appId, toolId: expand.id, viewId: second.id,
                    invocationId: 'edit old terminal', input: { tail_lines: 1 } }))
                    .resolves.toMatchObject({ status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } });
                const reopened = await watchUntil(async () => (await preview(app.running)).find(view =>
                    view.type === 'Terminal' && view.body.includes('REOPENED-TERMINAL')));
                expect(reopened.id).not.toBe(second.id);
                expect(await outputTails()).toEqual({ [terminal.id]: 50, [reopened.id]: 50 });
            }
        } finally { expect(turn.release()).toEqual([]); }
    } finally { await app.close(); }
}, 20_000);

it('fetches a local document with the real Browser and closes its live page', async () => {
    const server = createServer((_request, response) =>
        response.writeHead(200, { 'content-type': 'text/markdown' }).end('# Local Lite Browser document'));
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('Expected the loopback test server address.');
        const app = await demo('lite-browser-app');
        try {
            await app.invoke('Root-fetch_url', 'fetch fixture document', { url: 'http://127.0.0.1:' + address.port + '/', format: 'markdown' });
            const page = await app.run.step('Read and close the Browser page', [
                modelCall('close-page', 'system-close_view', { app_id: app.appId, view_id: 'page' }),
            ]);
            expect(views(page.body)).toContainEqual(expect.stringMatching(/view_type="Page"[\s\S]*Local Lite Browser document/));
            expect(app.run.results.get('close-page')).toMatchObject({ outcomeStatus: 'succeeded', result: { removal: 'unconfirmed' } });
            expect((await preview(app.running)).some(view => view.id === 'page')).toBe(false);
        } finally { await app.close(); }
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}, 20_000);

it('selects a nominal SQLite array item and updates the real SQLite database', async () => {
    const app = await demo('sqlite-work-items', async folder => {
        const databasePath = join(folder, 'work.sqlite');
        const sql = await readFile(join(process.cwd(), 'demo-apps/sqlite-work-items/work-items.sql'), 'utf8');
        await execute('sqlite3', [databasePath, sql]);
        return { databasePath };
    });
    try {
        const opened = await app.invoke('WorkList-open_item', 'open work item from nominal element', {
            item: '$ref.sqlite_work_items.items.items[0]',
        });
        const list = views(opened.request).find((page: string) => page.includes('view_type="WorkList"'))!;
        expect(list).toMatch(/\]\(items\[0\]\)/);
        expect(list).not.toContain('Available references');
        await app.invoke('WorkDetail-set_status', 'mark current work item done', { item: '$ref.sqlite_work_items.detail.current', status: 'done' });
        const { stdout } = await execute('sqlite3', [join(app.folder, 'work.sqlite'), 'select id,status,revision from work_items order by id']);
        expect(stdout.trim()).toBe('101|done|1\n102|open|0');
        const after = await app.run.step('Read the latest work item');
        expect(views(after.body)).toContainEqual(expect.stringMatching(/view_type="WorkDetail"[\s\S]*done · revision 1/));
    } finally { await app.close(); }
}, 20_000);
