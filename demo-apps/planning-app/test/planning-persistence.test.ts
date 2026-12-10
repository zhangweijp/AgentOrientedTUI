import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import initSqlJs from 'sql.js';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createPlanningDatabase } from '../src/db/index.js';
import { createDesktopId, createRuntime, type AppLaunchConfig, type IDesktop, type RunningApp } from '../../../runtime/dist/index.js';

const entryUrl = pathToFileURL(resolve(import.meta.dirname, '../dist/index.js')).href;
const tempDirs: string[] = [];

async function openPlanning(desktop: IDesktop, installationId: string, config: AppLaunchConfig, modulePath = entryUrl) {
    desktop.registerApp({ installationId, name: 'planning_app', config, modulePath });
    return await desktop.openApp(installationId);
}

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

async function createLegacySqliteDb(dbPath: string, desktopId: string): Promise<void> {
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    db.run(`
        CREATE TABLE plans (
            id TEXT PRIMARY KEY,
            desktop_id TEXT NOT NULL,
            title TEXT NOT NULL,
            description TEXT DEFAULT '',
            created_at INTEGER NOT NULL
        );
        CREATE TABLE phases (
            id TEXT PRIMARY KEY,
            plan_id TEXT NOT NULL,
            title TEXT NOT NULL,
            description TEXT DEFAULT '',
            status TEXT NOT NULL DEFAULT 'pending',
            position INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            completed_at INTEGER
        );
        CREATE TABLE todos (
            id TEXT PRIMARY KEY,
            phase_id TEXT NOT NULL,
            title TEXT NOT NULL,
            description TEXT DEFAULT '',
            status TEXT NOT NULL DEFAULT 'pending',
            position INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            completed_at INTEGER
        );
    `);
    const now = Date.now();
    db.run('INSERT INTO plans (id, desktop_id, title, description, created_at) VALUES (?, ?, ?, ?, ?)', [
        'legacy_plan_1',
        desktopId,
        'Legacy Migration Plan',
        'Pre-upgrade plan',
        now,
    ]);
    db.run('INSERT INTO phases (id, plan_id, title, description, status, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        'legacy_phase_1',
        'legacy_plan_1',
        'Legacy Phase 1',
        '',
        'pending',
        1,
        now,
    ]);
    db.run('INSERT INTO todos (id, phase_id, title, description, status, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        'legacy_todo_1',
        'legacy_phase_1',
        'Legacy Task 1',
        '',
        'pending',
        1,
        now,
    ]);
    writeFileSync(dbPath, Buffer.from(db.export()));
    db.close();
}

async function waitForObservedText(
    desktop: IDesktop,
    running: RunningApp,
    needle: string,
    timeoutMs = 4000,
) {
    const deadline = Date.now() + timeoutMs;
    let lastObserved: unknown;
    while (Date.now() < deadline) {
        const turn = desktop.beginTurn();
        try {
            const batch = await turn.observe([running]);
            const observed = batch.status === 'observed' ? batch.apps[0] : batch;
            lastObserved = observed;
            if (observed?.status === 'observed' && observed.observation.views.some(view => view.body.includes(needle))) {
                return observed.observation;
            }
        } finally { expect(turn.release()).toEqual([]); }
        await new Promise(resolveDelay => setTimeout(resolveDelay, 25));
    }
    throw new Error(`Timed out waiting for view text: ${needle}; lastObserved=${JSON.stringify(lastObserved)}`);
}

async function planTools(desktop: IDesktop, running: RunningApp) {
    const turn = desktop.beginTurn();
    try {
        const batch = await turn.observe([running]);
        const observed = batch.status === 'observed' ? batch.apps[0] : batch;
        if (observed?.status !== 'observed') throw new Error(JSON.stringify(observed));
        const { appId, instanceId, views, tools, refs } = observed.observation;
        const adopted = turn.adopt({ turn, apps: [{
            appId, instanceId, views: views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
            refs: refs.map(({ viewId, refId, consumers }) => ({ viewId, refId, ...(consumers ? { consumers } : {}) })),
            closeViewIds: [],
        }] });
        if (adopted.status !== 'adopted') throw new Error(adopted.issue.code + ' ' + adopted.issue.message);
        expect(adopted.cleanupIssues).toEqual([]);
        return { turn, tools, views };
    } catch (error) {
        expect(turn.release()).toEqual([]);
        throw error;
    }
}

async function callTool(desktop: IDesktop, running: RunningApp, toolName: string, args: AppLaunchConfig, refSlots: readonly string[] = []) {
    const { turn, tools, views } = await planTools(desktop, running);
    try {
        const tool = tools.find(item => item.name === toolName);
        if (!tool) throw new Error(`Missing tool ${toolName}`);
        const view = views.find(item => item.toolIds.includes(tool.id));
        if (!view) throw new Error(`Missing receiving view for ${toolName}`);
        return await turn.invoke({
            kind: 'tool', appId: running.appId, invocationId: randomUUID(), toolId: tool.id, viewId: view.id, args, refSlots,
        });
    } finally {
        expect(turn.release()).toEqual([]);
    }
}

async function closeView(desktop: IDesktop, running: RunningApp, viewId: string) {
    const turn = desktop.beginTurn();
    try {
        const batch = await turn.observe([running]);
        const observed = batch.status === 'observed' ? batch.apps[0] : batch;
        if (observed?.status !== 'observed') throw new Error(JSON.stringify(observed));
        const { appId, instanceId, views } = observed.observation;
        if (!views.some(view => view.id === viewId && view.canClose)) {
            throw new Error(`View ${viewId} is not closable`);
        }
        const adopted = turn.adopt({ turn, apps: [{ appId, instanceId, views: [], refs: [], closeViewIds: [viewId] }] });
        if (adopted.status !== 'adopted') throw new Error(adopted.issue.code + ' ' + adopted.issue.message);
        expect(adopted.cleanupIssues).toEqual([]);
        return await turn.invoke({
            kind: 'closeView', appId: running.appId, invocationId: randomUUID(), viewId,
        });
    } finally {
        expect(turn.release()).toEqual([]);
    }
}

describe('planning-app self-managed sqlite persistence (Worker E2E)', () => {
    afterAll(() => {
        for (const dir of tempDirs) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('preserves pre-populated legacy plans/phases/tasks when opened with AOTUI_DATA_DIR and persists activePlanId across restart & explicit clear', async () => {
        const root = makeTempDir('planning-upgrade-');
        const dbPath = join(root, 'planning.sqlite');
        const desktopId = createDesktopId('upgrade-desktop-1');
        await createLegacySqliteDb(dbPath, desktopId);

        const runtime = createRuntime({ worker: { timeoutMs: 10000 } });
        try {
            const firstDesktop = await runtime.createDesktop({ id: desktopId });
            const firstApp = await openPlanning(firstDesktop, 'planning-upgrade-1', {
                AOTUI_DATA_DIR: join(root, 'host-data-dir'),
                planningDbPath: dbPath,
            });
            await waitForObservedText(firstDesktop, firstApp, 'Legacy Migration Plan');

            const openReceipt = await callTool(firstDesktop, firstApp, 'open_plan', {
                plan_id: `${firstApp.appId}.plan_list.unfinished_plans[0].id`,
            }, ['plan_id']);
            expect(openReceipt).toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
            await waitForObservedText(firstDesktop, firstApp, 'Legacy Task 1');

            const firstClose = await firstDesktop.beginClose().completion;
            expect(firstClose.state).toBe('settled');
            expect(firstClose.ok).toBe(true);
            expect(firstClose.resourcesReleased).toBe(true);
            expect(firstClose.appCleanup).toMatchObject([{ appId: firstApp.appId, instanceId: firstApp.instanceId, status: 'completed' }]);

            // Restart with same desktopId & AOTUI_DATA_DIR: selection + legacy records must survive.
            const secondDesktop = await runtime.createDesktop({ id: desktopId });
            const secondApp = await openPlanning(secondDesktop, 'planning-upgrade-2', {
                AOTUI_DATA_DIR: join(root, 'host-data-dir-2'),
                planningDbPath: dbPath,
            });
            const restored = await waitForObservedText(secondDesktop, secondApp, 'Legacy Task 1');
            expect(restored.views.find((v: { id: string }) => v.id === 'plan_detail')?.canClose).toBe(true);
            expect(restored.tools.some((t: { name: string }) => t.name === 'close_plan')).toBe(false);

            // Explicit closeView persists null and remains closed after restart.
            const closePlanReceipt = await closeView(secondDesktop, secondApp, 'plan_detail');
            expect(closePlanReceipt).toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
            await secondDesktop.beginClose().completion;

            const thirdDesktop = await runtime.createDesktop({ id: desktopId });
            const thirdApp = await openPlanning(thirdDesktop, 'planning-upgrade-3', {
                AOTUI_DATA_DIR: join(root, 'host-data-dir-3'),
                planningDbPath: dbPath,
            });
            const cleared = await waitForObservedText(thirdDesktop, thirdApp, 'Legacy Migration Plan');
            expect(cleared.views.some((v: { id: string }) => v.id === 'plan_detail')).toBe(false);
            expect(cleared.tools.some((t: { name: string }) => t.name === 'close_plan')).toBe(false);
            await thirdDesktop.beginClose().completion;
        } finally {
            await runtime.beginClose().completion;
        }
    }, 30000);

    it('persists updates and completions to the Plan, Phase and Task selected through published Refs', async () => {
        const root = makeTempDir('planning-ref-selection-');
        const dbPath = join(root, 'planning.sqlite');
        const desktopId = createDesktopId('ref-selection');
        const db = createPlanningDatabase(dbPath);
        const runtime = createRuntime({ worker: { timeoutMs: 10000 } });
        try {
            const desktop = await runtime.createDesktop({ id: desktopId });
            const running = await openPlanning(desktop, 'planning-selection', { planningDbPath: dbPath });
            const listRef = `${running.appId}.plan_list`;
            const detailRef = `${running.appId}.plan_detail`;
            const success = { status: 'completed', admitted: true, result: { success: true } };

            expect(await callTool(desktop, running, 'create_plan', { title: 'Release', phases: [
                { title: 'Design', tasks: [{ title: 'Unchanged' }, { title: 'Draft' }] },
                { title: 'Review', tasks: [{ title: 'Sign off' }] },
            ] })).toMatchObject(success);
            const before = await waitForObservedText(desktop, running, '[Draft](pending_tasks[1]:Task)');
            const detailBefore = before.views.find(view => view.id === 'plan_detail')!;
            expect(detailBefore.body).toContain('[Review](upcoming_phases[0]:Phase)');

            expect(await callTool(desktop, running, 'update_plan', { plan_id: `${listRef}.active_plan.id`, title: 'Release v2' }, ['plan_id'])).toMatchObject(success);
            expect(await callTool(desktop, running, 'update_task', { task_id: `${detailRef}.pending_tasks[1].id`, title: 'Ship' }, ['task_id'])).toMatchObject(success);
            expect(await callTool(desktop, running, 'complete_task', { task_id: `${detailRef}.pending_tasks[1].id` }, ['task_id'])).toMatchObject(success);
            expect(await callTool(desktop, running, 'complete_phase', { phase_id: `${detailRef}.upcoming_phases[0].id` }, ['phase_id'])).toMatchObject({
                ...success, result: { success: true, data: { tasksCompleted: 1 } },
            });

            const after = await waitForObservedText(desktop, running, '[Review](completed_phases[0]:Phase)');
            const detailAfter = after.views.find(view => view.id === detailBefore.id)!;
            expect(detailAfter.viewInstanceId).toBe(detailBefore.viewInstanceId);
            expect(detailAfter.body).toContain('[Release v2](plan_detail_current:Plan)');
            expect(detailAfter.body).toContain('[Design](current_phase:Phase)');
            expect(detailAfter.body).toContain('[Unchanged](pending_tasks[0]:Task)');
            expect(detailAfter.body).toContain('[Ship](completed_tasks[0]:Task)');
            expect(detailAfter.body).not.toContain('[Draft]');
            expect((await desktop.beginClose().completion).ok).toBe(true);

            await db.initDatabase();
            expect(await db.getPlans(desktopId)).toMatchObject([{ title: 'Release v2', phases: [
                { title: 'Design', status: 'pending', tasks: [
                    { title: 'Unchanged', status: 'pending' },
                    { title: 'Ship', status: 'completed' },
                ] },
                { title: 'Review', status: 'completed', tasks: [{ title: 'Sign off', status: 'completed' }] },
            ] }]);
        } finally {
            db.closeDatabase();
            await runtime.beginClose().completion;
        }
    }, 30000);

    it('protects concurrent dual-Worker writers on the same sqlite file so every reported-success write is readable', async () => {
        const root = makeTempDir('planning-dual-');
        const dbPath = join(root, 'planning.sqlite');
        const db = createPlanningDatabase(dbPath);
        const runtime = createRuntime({ worker: { timeoutMs: 10000 } });
        try {
            const d1 = await runtime.createDesktop({ id: createDesktopId('dual-d1') });
            const d2 = await runtime.createDesktop({ id: createDesktopId('dual-d2') });
            const app1 = await openPlanning(d1, 'p1', { planningDbPath: dbPath });
            const app2 = await openPlanning(d2, 'p2', { planningDbPath: dbPath });
            await waitForObservedText(d1, app1, 'Plan List');
            await waitForObservedText(d2, app2, 'Plan List');

            const [r1, r2] = await Promise.all([
                callTool(d1, app1, 'create_plan', { title: 'Concurrent Plan One' }),
                callTool(d2, app2, 'create_plan', { title: 'Concurrent Plan Two' }),
            ]);

            await d1.beginClose().completion;
            await d2.beginClose().completion;

            await db.initDatabase();
            const d1Plans = (await db.getPlans('dual-d1')).map(p => p.title);
            const d2Plans = (await db.getPlans('dual-d2')).map(p => p.title);

            const isToolSuccess = (inv: Awaited<ReturnType<typeof callTool>>) =>
                inv.status === 'completed' && inv.result.success;

            if (isToolSuccess(r1)) {
                expect(d1Plans).toContain('Concurrent Plan One');
            } else {
                expect(JSON.stringify(r1)).toContain('PLANNING_DB_BUSY');
            }
            if (isToolSuccess(r2)) {
                expect(d2Plans).toContain('Concurrent Plan Two');
            } else {
                expect(JSON.stringify(r2)).toContain('PLANNING_DB_BUSY');
            }
            expect(d1Plans.length + d2Plans.length).toBeGreaterThanOrEqual(1);
        } finally {
            db.closeDatabase();
            await runtime.beginClose().completion;
        }
    }, 30000);

    it('blocks live concurrent writers, reports unknown on Worker termination mid-rename, and recovers cleanly on reopen', async () => {
        const root = makeTempDir('planning-crash-');
        const dbPath = join(root, 'planning.sqlite');
        const pausedFlagPath = join(root, 'rename-paused.flag');
        const wrapperPath = join(root, 'pause-wrapper.mjs');
        const desktopId = createDesktopId('crash-desktop-1');

        const db = createPlanningDatabase(dbPath);
        await db.initDatabase();
        try {
            await db.createPlan(desktopId, 'Initial Plan');
            await db.createPlan('crash-desktop-2', 'Other Desktop Plan');
        } finally { db.closeDatabase(); }

        writeFileSync(wrapperPath, `
import fs from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import appFactory from ${JSON.stringify(entryUrl)};

const targetDbPath = ${JSON.stringify(dbPath)};
const pausedFlagPath = ${JSON.stringify(pausedFlagPath)};
const origRename = fs.rename.bind(fs);
fs.rename = async function (from, to) {
    if (String(to) === targetDbPath) {
        writeFileSync(pausedFlagPath, 'paused', 'utf8');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    return origRename(from, to);
};

export default appFactory;
`, 'utf8');

        const runtime = createRuntime({ worker: { timeoutMs: 4000 } });
        try {
            const desktop1 = await runtime.createDesktop({ id: desktopId });
            const app1 = await openPlanning(desktop1, 'p-crash-1', { planningDbPath: dbPath }, pathToFileURL(wrapperPath).href);
            await waitForObservedText(desktop1, app1, 'Initial Plan');

            const desktop2 = await runtime.createDesktop({ id: createDesktopId('crash-desktop-2') });
            const app2 = await openPlanning(desktop2, 'p-crash-2', { planningDbPath: dbPath });
            await waitForObservedText(desktop2, app2, 'Other Desktop Plan');

            const { turn, tools, views } = await planTools(desktop1, app1);
            const createTool = tools.find(tool => tool.name === 'create_plan');
            if (!createTool) throw new Error('Expected create_plan on the PlanList page');
            const createView = views.find(view => view.toolIds.includes(createTool.id));
            if (!createView) throw new Error('Expected receiving view for create_plan');

            // Wait through the forced-close grace so this test observes actual
            // Worker termination independently of the caller's wait timeout.
            const pendingCreatePlan = turn.invoke({
                kind: 'tool', appId: app1.appId,
                invocationId: 'create-hang-1',
                toolId: createTool.id,
                viewId: createView.id,
                args: { title: 'Interrupted Plan' },
            }, { timeoutMs: 12000 });

            const pauseDeadline = Date.now() + 5000;
            while (!existsSync(pausedFlagPath)) {
                if (Date.now() >= pauseDeadline) throw new Error('Timed out waiting for Worker 1 fs.rename pause');
                await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
            }

            // 1. Live Worker 1 cannot be preempted by Worker 2.
            // Stay paused longer than the retired 600 ms lease.
            await new Promise(resolveDelay => setTimeout(resolveDelay, 750));
            const liveContention = await callTool(desktop2, app2, 'create_plan', { title: 'Blocked While Live' });
            expect(liveContention).toMatchObject({
                status: 'completed', admitted: true, result: { success: false, error: { code: 'PLANNING_DB_BUSY' } },
            });
            await desktop2.beginClose().completion;

            // 2. Close grace settles first. Actual Worker exit then confirms the unknown business result.
            const closeHandle1 = app1.beginClose();
            const [report1, inFlight1] = await Promise.all([closeHandle1.completion, pendingCreatePlan]);
            expect(turn.release()).toEqual([]);
            expect(report1).toMatchObject({ state: 'settled', resourcesReleased: false });
            expect(report1.failures).toContainEqual(expect.objectContaining({ code: 'APP_CLOSE_DEADLINE_EXCEEDED' }));
            expect(report1.unresolvedInvocations).toMatchObject([{ invocationId: 'create-hang-1', status: 'pending' }]);
            expect(inFlight1).toMatchObject({ status: 'unknown', admitted: true,
                invocationId: 'create-hang-1', appId: app1.appId, instanceId: app1.instanceId });
            await vi.waitFor(() => expect(desktop1.listApps()).toMatchObject([
                { installationId: 'p-crash-1', status: 'registered' },
            ]), { timeout: 4000 });
            expect(closeHandle1.inspect()).toEqual(report1);
            expect(existsSync(`${dbPath}.lock`)).toBe(true);

            const SQL = await initSqlJs();
            const diskCheck = new SQL.Database(readFileSync(dbPath));
            const rows = diskCheck.exec('SELECT title FROM plans');
            diskCheck.close();
            const diskTitles = (rows[0]?.values ?? []).map(row => String(row[0]));
            expect(diskTitles).toEqual(['Initial Plan', 'Other Desktop Plan']);

            // 3. New Worker 3 reopens cleanly, saves a new plan, closes cleanly, and Worker 4 restores it.
            expect((await desktop1.beginClose().completion).resourcesReleased).toBe(true);
            const desktop3 = await runtime.createDesktop({ id: desktopId });
            const app3 = await openPlanning(desktop3, 'p-crash-3', { planningDbPath: dbPath });
            await waitForObservedText(desktop3, app3, 'Initial Plan');
            const recoveredWrite = await callTool(desktop3, app3, 'create_plan', { title: 'Recovered After Kill' });
            expect(recoveredWrite).toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
            const close3 = await desktop3.beginClose().completion;
            expect(close3.ok).toBe(true);
            expect(close3.resourcesReleased).toBe(true);

            const desktop4 = await runtime.createDesktop({ id: desktopId });
            const app4 = await openPlanning(desktop4, 'p-crash-4', { planningDbPath: dbPath });
            const restored = await waitForObservedText(desktop4, app4, 'Recovered After Kill');
            expect(JSON.stringify(restored.views)).toContain('Initial Plan');
            expect(JSON.stringify(restored.views)).not.toContain('Interrupted Plan');
            await desktop4.beginClose().completion;
        } finally {
            await runtime.beginClose().completion;
        }
    }, 30000);
});
