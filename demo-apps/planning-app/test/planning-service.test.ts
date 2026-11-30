import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { createPlanningService } from '../src/core/planning-service.js';
import { DEFAULT_PLANNING_DB_FILE } from '../src/db/index.js';

const TEST_DESKTOP = 'planning_test_desktop_1';
const OTHER_DESKTOP = 'planning_test_desktop_2';
let tempDir = '';
let testDbFile = '';
let planningService: ReturnType<typeof createPlanningService>;

it('keeps default planning.sqlite path independent of AOTUI_DATA_DIR', () => {
    const prev = process.env.AOTUI_DATA_DIR;
    process.env.AOTUI_DATA_DIR = '/tmp/unrelated-aotui-data-dir';
    try {
        expect(DEFAULT_PLANNING_DB_FILE).toMatch(/demo-apps[\\/]planning-app[\\/]data[\\/]planning\.sqlite$/);
    } finally {
        if (prev === undefined) {
            delete process.env.AOTUI_DATA_DIR;
        } else {
            process.env.AOTUI_DATA_DIR = prev;
        }
    }
});

describe('planning service with sqlite', () => {
    beforeAll(async () => {
        tempDir = mkdtempSync(join(tmpdir(), 'planning-service-test-'));
        testDbFile = join(tempDir, 'planning.sqlite');
        planningService = createPlanningService(testDbFile);
        await planningService.init();
        for (const desktop of [TEST_DESKTOP, OTHER_DESKTOP]) {
            for (const plan of await planningService.getPlans(desktop)) await planningService.deletePlan(desktop, plan.id);
        }
    });

    afterAll(() => {
        planningService?.close();
        if (tempDir) {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('keeps different database paths isolated within one process even when the first service closes', async () => {
        const left = createPlanningService(join(tempDir, 'left.sqlite'));
        const right = createPlanningService(join(tempDir, 'right.sqlite'));
        try {
            await Promise.all([left.init(), right.init()]);
            const first = await left.createPlan(TEST_DESKTOP, 'Left plan');
            const second = await right.createPlan(TEST_DESKTOP, 'Right plan');
            expect((await left.getPlans(TEST_DESKTOP)).map(plan => plan.id)).toEqual([first.id]);
            left.close();
            expect((await right.getPlans(TEST_DESKTOP)).map(plan => plan.id)).toEqual([second.id]);
        } finally {
            left.close();
            right.close();
        }
    });

    it('creates plan, phase, and task', async () => {
        const plan = await planningService.createPlan(TEST_DESKTOP, 'Plan A', 'Desc A');
        const phase = await planningService.addPhase(TEST_DESKTOP, plan.id, 'Phase 1', 'P1');
        if (!phase) {
            throw new Error('phase not created');
        }
        const task = await planningService.addTask(TEST_DESKTOP, phase.id, 'Todo 1', 'T1');
        if (!task) {
            throw new Error('task not created');
        }

        const plans = await planningService.getPlans(TEST_DESKTOP);
        expect(plans.length).toBe(1);
        expect(plans[0].phases.length).toBe(1);
        expect(plans[0].phases[0].tasks.length).toBe(1);
    });

    it('creates plan with phases and tasks in one call', async () => {
        const plan = await planningService.createPlan(TEST_DESKTOP, 'Plan Bulk', 'Desc Bulk', [
            {
                title: 'Phase A',
                description: 'Phase A Desc',
                tasks: [
                    { title: 'Todo A1', description: 'Todo A1 Desc' },
                    { title: 'Todo A2' }
                ]
            },
            {
                title: 'Phase B',
                tasks: [{ title: 'Todo B1' }]
            }
        ]);

        const plans = await planningService.getPlans(TEST_DESKTOP);
        const created = plans.find(item => item.id === plan.id);
        expect(created?.phases.length).toBe(2);
        expect(created?.phases[0].tasks.length).toBe(2);
        expect(created?.phases[1].tasks.length).toBe(1);
    });

    it('adds phase with tasks in one call', async () => {
        const plan = await planningService.createPlan(TEST_DESKTOP, 'Plan Phase Bulk', 'Desc');
        const phase = await planningService.addPhase(TEST_DESKTOP, plan.id, 'Phase Bulk', 'Phase Desc', [
            { title: 'Todo 1', description: 'Todo 1 Desc' },
            { title: 'Todo 2' }
        ]);
        expect(phase?.tasks.length).toBe(2);
        const plans = await planningService.getPlans(TEST_DESKTOP);
        const created = plans.find(item => item.id === plan.id);
        expect(created?.phases.length).toBe(1);
        expect(created?.phases[0].tasks.length).toBe(2);
    });

    it('isolates data by desktop', async () => {
        await planningService.createPlan(OTHER_DESKTOP, 'Other Plan');
        const plans = await planningService.getPlans(TEST_DESKTOP);
        const otherPlans = await planningService.getPlans(OTHER_DESKTOP);
        expect(plans.every(plan => plan.title !== 'Other Plan')).toBe(true);
        expect(otherPlans.some(plan => plan.title === 'Other Plan')).toBe(true);
    });

    it('completes task and phase', async () => {
        // Reopen the SQLite file to exercise records in the existing todos table.
        planningService.close();
        const plans = await planningService.getPlans(TEST_DESKTOP);
        const plan = plans.find(item => item.title === 'Plan A') ?? plans[0];
        const phase = plan.phases[0];
        expect(phase).not.toHaveProperty('todos');
        const task = phase.tasks[0];
        const taskCompleted = await planningService.completeTask(TEST_DESKTOP, task.id);
        expect(taskCompleted).toBe(true);
        const phaseCompleted = await planningService.completePhase(TEST_DESKTOP, plan.id, phase.id);
        expect(phaseCompleted).toEqual({ title: phase.title, phaseChanged: true, tasksCompleted: 0 });

        const updated = await planningService.getPlans(TEST_DESKTOP);
        const updatedPhase = updated[0].phases[0];
        expect(updatedPhase.status).toBe('completed');
        expect(updatedPhase.tasks.every(item => item.status === 'completed')).toBe(true);
    });

    it('refuses to complete a phase that is missing or outside the selected plan and desktop', async () => {
        const plan = await planningService.createPlan(TEST_DESKTOP, 'Completion ownership', '', [
            { title: 'Owned phase', tasks: [{ title: 'Owned task' }] },
        ]);
        const phase = plan.phases[0]!;
        const other = await planningService.createPlan(TEST_DESKTOP, 'Another plan');
        expect(await planningService.completePhase(TEST_DESKTOP, other.id, phase.id)).toBeNull();
        expect(await planningService.completePhase(OTHER_DESKTOP, plan.id, phase.id)).toBeNull();
        const stored = (await planningService.getPlans(TEST_DESKTOP)).find(item => item.id === plan.id);
        expect(stored?.phases[0]).toMatchObject({ status: 'pending', tasks: [{ status: 'pending' }] });
        expect(await planningService.deletePhase(TEST_DESKTOP, phase.id)).toBe(true);
        expect(await planningService.completePhase(TEST_DESKTOP, plan.id, phase.id)).toBeNull();
    });

    it('persists active plan selection and explicit null clears across reopen', async () => {
        await planningService.setActivePlanId(TEST_DESKTOP, 'plan-123');
        planningService.close();
        expect(await planningService.getActivePlanId(TEST_DESKTOP)).toBe('plan-123');

        await planningService.setActivePlanId(TEST_DESKTOP, null);
        planningService.close();
        expect(await planningService.getActivePlanId(TEST_DESKTOP)).toBeNull();
    });

    it('rejects concurrent writes with PLANNING_DB_BUSY while another holder owns the lock file', async () => {
        const lock = new DatabaseSync(`${testDbFile}.lock`);
        try {
            lock.exec('BEGIN IMMEDIATE');
            await expect(planningService.createPlan(TEST_DESKTOP, 'Blocked')).rejects.toMatchObject({
                code: 'PLANNING_DB_BUSY',
            });
        } finally {
            lock.close();
        }
    });

    it('takes over after the external lock owner is killed', async () => {
        const lockPath = `${testDbFile}.lock`;
        const child = spawn(process.execPath, [
            '--input-type=module',
            '-e',
            `import { DatabaseSync } from 'node:sqlite';
             const lock = new DatabaseSync(${JSON.stringify(lockPath)});
             lock.exec('BEGIN IMMEDIATE');
             console.log('LOCKED');
             setInterval(() => {}, 1000);`,
        ], { stdio: ['ignore', 'pipe', 'inherit'] });

        const exit = once(child, 'exit');
        try {
            expect(await Promise.race([
                once(child.stdout, 'data').then(([data]) => String(data).trim()),
                exit.then(([status]) => `unexpected exit: ${status}`),
            ])).toBe('LOCKED');
            await expect(planningService.createPlan(TEST_DESKTOP, 'Blocked While Child Lives')).rejects.toMatchObject({
                code: 'PLANNING_DB_BUSY',
            });
        } finally {
            child.kill('SIGKILL');
            await exit;
        }

        const plan = await planningService.createPlan(TEST_DESKTOP, 'Recovered After SIGKILL');
        expect(plan.title).toBe('Recovered After SIGKILL');
    });

    it('deletes plan with phases and tasks', async () => {
        const plans = await planningService.getPlans(TEST_DESKTOP);
        for (const plan of plans) {
            const deleted = await planningService.deletePlan(TEST_DESKTOP, plan.id);
            expect(deleted).toBe(true);
        }
        const updated = await planningService.getPlans(TEST_DESKTOP);
        expect(updated.length).toBe(0);
    });
});
