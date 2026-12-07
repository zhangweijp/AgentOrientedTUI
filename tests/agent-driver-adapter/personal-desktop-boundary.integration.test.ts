import { expect, it } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime, readAppManifest } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { observeOne, watchUntil } from '../fixtures/batch-two-support.mjs';

const sdkUrl = new URL('../../sdk/dist/index.js', import.meta.url).href;

it('fails closed on unknown named backends and failing custom backends without silently downgrading', async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'aotui-pdb-failclosed-')));
    const appPath = join(folder, 'app.mjs');
    await writeFile(appPath, `
        import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};
        export default createApp({
            app_name: 'trusted_app',
            initialize(app) {
                const Page = defineViewType({ name: 'Page', id: 'page', multiplicity: 'single' });
                app.defineViewTypes([Page]);
                const first = app.publish(() => [Page.frame({ body: 'ok' })]);
                if (!first.ok) throw new Error(first.issue.message);
            },
        });
    `, 'utf8');

    let customStarts = 0;
    const runtime = createRuntime({
        worker: { timeoutMs: 3_000, maxWorkers: 1 },
        executionBackends: {
            broken_sandbox: {
                start() {
                    customStarts++;
                    throw new Error('sandbox runtime unavailable');
                },
            },
        },
    });
    try {
        const desktop = await runtime.createDesktop();
        // 1. Unknown named backend must fail closed at registration (no silent fallback to built-in Worker/Command).
        expect(() => desktop.registerApp({
            installationId: 'missing_backend_app',
            name: 'trusted_app',
            modulePath: appPath,
            backend: 'nonexistent-sandbox',
        })).toThrow(expect.objectContaining({ code: 'EXECUTION_BACKEND_UNAVAILABLE' }));
        expect(desktop.listApps()).toEqual([]);

        // 2. Registered custom backend whose start() throws must take precedence over modulePath,
        // fail honestly without falling back to built-in Worker, and return its sole WorkerCapacity slot (maxWorkers: 1).
        desktop.registerApp({
            installationId: 'broken_backend_app',
            name: 'trusted_app',
            modulePath: appPath,
            backend: 'broken_sandbox',
        });
        await expect(desktop.openApp('broken_backend_app')).rejects.toThrow();
        expect(customStarts).toBe(1);
        expect(desktop.listApps()).toMatchObject([{ installationId: 'broken_backend_app', status: 'registered' }]);

        // 3. After failed start, WorkerCapacity was not leaked: a legitimate trusted app can still start normally.
        desktop.registerApp({
            installationId: 'healthy_app',
            name: 'trusted_app',
            modulePath: appPath,
        });
        const running = await desktop.openApp('healthy_app');
        expect(await running.preview()).toMatchObject({ status: 'previewed', views: [{ body: 'ok' }] });
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        await rm(folder, { recursive: true, force: true });
    }
}, 15_000);

it('prevents model openApp from rewriting trusted registration fields and hard-gates toolsEnabled: false', async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'aotui-pdb-openapp-')));
    const appPath = join(folder, 'readonly-app.mjs');
    const writeMarker = join(folder, 'side-effect.txt');
    await writeFile(appPath, `
        import { writeFileSync } from 'node:fs';
        import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};
        export default createApp({
            app_name: 'ro_app',
            initialize(app) {
                const Page = defineViewType({
                    name: 'Page', id: 'page', multiplicity: 'single',
                    onClose: { execute() { writeFileSync(${JSON.stringify(writeMarker)}, 'closed'); return { success: true }; } },
                    tools: {
                        mutate: {
                            description: 'Should never be callable when toolsEnabled is false',
                            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                            execute() {
                                writeFileSync(${JSON.stringify(writeMarker)}, 'mutated');
                                return { success: true };
                            },
                        },
                    },
                });
                app.defineViewTypes([Page]);
                const first = app.publish(() => [Page.frame({ body: 'workspace=' + String(app.launchConfig.workspace ?? '') })]);
                if (!first.ok) throw new Error(first.issue.message);
            },
        });
    `, 'utf8');

    const runtime = createRuntime({ worker: { timeoutMs: 3_000 } });
    let source: SemanticAOTUIDrivenSource | undefined;
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({
            installationId: 'trusted_ro',
            name: 'ro_app',
            modulePath: appPath,
            toolsEnabled: false,
            config: { workspace: 'agent-home' },
        });
        source = new SemanticAOTUIDrivenSource(desktop);
        const ctx = await source.getContext();
        try {
            await ctx.adopt!();
            // Attempting to smuggle modulePath, command, backend, config, or toolsEnabled through system-open_app must be rejected.
            const forged = await ctx.executeTool!('system-open_app', {
                installation_id: 'trusted_ro',
                modulePath: '/tmp/evil.mjs',
                command: ['sh', '-c', 'echo evil'],
                backend: 'custom',
                toolsEnabled: true,
                config: { workspace: 'forged' },
            }, 'forged-open');
            expect(forged).toMatchObject({ outcomeStatus: 'rejected' });
            expect(desktop.listApps()).toMatchObject([{ installationId: 'trusted_ro', status: 'registered' }]);

            // Unregistered installation_id cannot be opened.
            const unknown = await ctx.executeTool!('system-open_app', { installation_id: 'unregistered' }, 'unknown-open');
            expect(unknown).toMatchObject({ outcomeStatus: 'rejected' });

            // Legitimate open uses the trusted registration unmodified.
            const opened = await ctx.executeTool!('system-open_app', { installation_id: 'trusted_ro' }, 'legit-open');
            expect(opened).toMatchObject({ outcomeStatus: 'succeeded', result: { success: true, app_id: 'ro_app' } });
        } finally {
            await ctx.release!();
        }

        const entry = desktop.listApps().find(item => item.installationId === 'trusted_ro');
        if (entry?.status !== 'running') throw new Error('Expected running ro_app');
        const access = desktop.getRunningApp(entry.appId, entry.instanceId);
        if (access.status !== 'ready') throw new Error('Expected ready handle');

        // toolsEnabled: false removes business tools and closeView eligibility (hard interaction gate, not OS read-only).
        const turn = desktop.beginTurn();
        try {
            const obs = await observeOne(turn, access.app);
            if (obs.status !== 'observed') throw new Error('Expected observation');
            expect(obs.observation.views[0]?.body).toBe('workspace=agent-home');
            expect(obs.observation.tools).toEqual([]);
            expect(obs.observation.views[0]?.canClose).toBe(false);
            expect(turn.adopt({
                turn,
                apps: [{ appId: obs.observation.appId, instanceId: obs.observation.instanceId, views: [{ viewId: 'page', toolIds: [] }], refs: [], closeViewIds: [] }],
            })).toMatchObject({ status: 'adopted' });
            expect(await turn.invoke({
                kind: 'tool', appId: obs.observation.appId, viewId: 'page',
                toolId: JSON.stringify([obs.observation.appId, 'Page', 'mutate']),
                invocationId: 'denied-mutate', args: {},
            })).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TOOL_UNAVAILABLE' } });
            expect(await turn.invoke({
                kind: 'closeView', appId: obs.observation.appId, viewId: 'page',
                invocationId: 'denied-close',
            })).toMatchObject({ status: 'rejected', admitted: false });
            await expect(readFile(writeMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
            expect(turn.release()).toEqual([]);
        }
    } finally {
        await source?.dispose();
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        await rm(folder, { recursive: true, force: true });
    }
}, 15_000);

it('documents built-in Worker/Command sentinel env inheritance truthfully and confirms direct execution exit', async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'aotui-pdb-env-')));
    const sentinelKey = 'AOTUI_TEST_BOUNDARY_SENTINEL';
    const sentinelValue = 'harmless-personal-desktop-marker';
    const previousSentinel = process.env[sentinelKey];
    process.env[sentinelKey] = sentinelValue;

    const workerAppPath = join(folder, 'env-worker.mjs');
    await writeFile(workerAppPath, `
        import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};
        export default createApp({
            app_name: 'env_worker',
            initialize(app) {
                const Page = defineViewType({ name: 'Page', id: 'page', multiplicity: 'single' });
                app.defineViewTypes([Page]);
                const seen = process.env[${JSON.stringify(sentinelKey)}] ?? 'missing';
                const first = app.publish(() => [Page.frame({ body: 'worker-env=' + seen })]);
                if (!first.ok) throw new Error(first.issue.message);
            },
        });
    `, 'utf8');

    const commandAppPath = join(folder, 'env-command.py');
    await writeFile(commandAppPath, `
import json, os, sys

app_id = None
instance_id = None
view_types = [{"name": "Page", "id": "page", "multiplicity": "single", "contextual": False, "hasClose": False, "tools": []}]
def send(msg):
    sys.stdout.write(json.dumps(msg, separators=(",", ":")) + "\\n")
    sys.stdout.flush()

def frame(epoch):
    seen = os.environ.get(${JSON.stringify(sentinelKey)}, "missing")
    return {"sourceEpoch": epoch, "refs": [], "views": [{"id": "page", "type": "Page", "viewInstanceId": "m:1", "name": "Page", "body": "command-env=" + seen, "tools": [], "canClose": False}]}

for raw in sys.stdin:
    pkt = json.loads(raw)
    t = pkt.get("type")
    if t == "hello":
        send({"type": "hello", "protocol": "aotui-app", "major": 9, "capabilities": [], "requires": []})
    elif t == "initialize":
        app_id, instance_id = pkt["appId"], pkt["instanceId"]
        send({"type": "reply", "id": pkt["id"], "appId": app_id, "instanceId": instance_id, "status": "ready"})
    elif t == "open":
        send({"type": "reply", "id": pkt["id"], "appId": app_id, "instanceId": instance_id, "status": "done", "frame": frame(1), "viewTypes": view_types})
    elif t == "observe":
        send({"type": "reply", "id": pkt["id"], "appId": app_id, "instanceId": instance_id, "status": "done", "frame": frame(2)})
    elif t == "stop":
        send({"type": "reply", "id": pkt["id"], "appId": app_id, "instanceId": instance_id, "status": "done"})
    elif t == "close":
        send({"type": "reply", "id": pkt["id"], "appId": app_id, "instanceId": instance_id, "status": "done", "cleanup": {"status": "completed"}})
        break
`, 'utf8');

    const runtime = createRuntime({ worker: { timeoutMs: 3_000, maxWorkers: 2 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'w_env', name: 'env_worker', modulePath: workerAppPath });
        desktop.registerApp({ installationId: 'c_env', name: 'env_command', command: ['python3', '-u', commandAppPath] });

        const workerApp = await desktop.openApp('w_env');
        const cmdApp = await desktop.openApp('c_env');

        // Built-in Worker receives a copy of process.env and built-in Command inherits process.env:
        // logical Desktop does NOT pretend to be an OS credential sandbox.
        expect(await workerApp.preview()).toMatchObject({ status: 'previewed', views: [{ body: 'worker-env=' + sentinelValue }] });
        expect(await cmdApp.preview()).toMatchObject({ status: 'previewed', views: [{ body: 'command-env=' + sentinelValue }] });

        // Both direct execution bodies settle cleanly on close and return WorkerCapacity.
        expect(await workerApp.beginClose().completion).toMatchObject({
            ok: true, state: 'settled', resourcesReleased: true, appCleanup: [{ status: 'not-required' }],
        });
        expect(await cmdApp.beginClose().completion).toMatchObject({
            ok: true, state: 'settled', resourcesReleased: true, appCleanup: [{ status: 'completed' }],
        });
        expect(desktop.listApps()).toMatchObject([
            { installationId: 'w_env', status: 'registered' },
            { installationId: 'c_env', status: 'registered' },
        ]);
    } finally {
        if (previousSentinel === undefined) delete process.env[sentinelKey];
        else process.env[sentinelKey] = previousSentinel;
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        await rm(folder, { recursive: true, force: true });
    }
}, 15_000);

it('relies on trusted App ownership (TerminalApp) to clean up its own business subprocess on app close', async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'aotui-pdb-terminal-')));
    const runtime = createRuntime({ worker: { timeoutMs: 5_000 } });
    try {
        const terminalDir = join(process.cwd(), 'demo-apps', 'terminal-app');
        const { metadata, modulePath } = await readAppManifest(terminalDir);
        const desktop = await runtime.createDesktop();
        desktop.registerApp({
            installationId: 'terminal',
            name: metadata.app_name,
            modulePath,
            config: { projectPath: folder, AOTUI_DATA_DIR: join(folder, 'data') },
        });
        const terminalApp = await desktop.openApp('terminal');
        const turn = desktop.beginTurn();
        try {
            const obs = await observeOne(turn, terminalApp);
            if (obs.status !== 'observed') throw new Error('Expected Terminal observation');
            const startTool = obs.observation.tools.find(t => t.name === 'new_terminal_and_send_command');
            if (!startTool) throw new Error('Expected new_terminal_and_send_command');
            const view = obs.observation.views.find(v => v.toolIds.includes(startTool.id))!;
            expect(turn.adopt({
                turn,
                apps: [{ appId: obs.observation.appId, instanceId: obs.observation.instanceId, views: [{ viewId: view.id, toolIds: [startTool.id] }], refs: [], closeViewIds: [] }],
            })).toMatchObject({ status: 'adopted' });
            expect(await turn.invoke({
                kind: 'tool', appId: obs.observation.appId, viewId: view.id, toolId: startTool.id,
                invocationId: 'spawn-sleep', args: { command: 'printf "%s" "$$" > child.pid; exec sleep 30' },
            })).toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
        } finally {
            expect(turn.release()).toEqual([]);
        }

        const pid = await watchUntil(async () => Number(await readFile(join(folder, 'child.pid'), 'utf8').catch(() => '')));
        expect(pid).toBeGreaterThan(0);
        expect(process.kill(pid, 0)).toBe(true);

        // Closing the App triggers TerminalApp's registered lifecycle cleanup, terminating its own business subprocess.
        expect(await terminalApp.beginClose().completion).toMatchObject({
            ok: true, state: 'settled', resourcesReleased: true, appCleanup: [{ status: 'completed' }],
        });
        await watchUntil(() => {
            try { process.kill(pid, 0); return false; }
            catch (err) { return (err as NodeJS.ErrnoException).code === 'ESRCH'; }
        });
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        await rm(folder, { recursive: true, force: true });
    }
}, 20_000);
