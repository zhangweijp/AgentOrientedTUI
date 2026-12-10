import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '@aotui/sdk';
import { bindAuthor } from '../../../sdk/tests/fixtures/static-tool-cases.mjs';
import { definePlanningViews } from '../src/tui/planning-tools.js';
import type { Plan } from '../src/types.js';

const plan = (id: string, phaseId: string, taskId: string): Plan => ({
    id,
    title: `Plan ${id}`,
    phases: [{
        id: phaseId,
        title: `Phase ${phaseId}`,
        status: 'pending',
        tasks: [{ id: taskId, title: `Task ${taskId}`, status: 'pending' }],
    }],
});

type PlanningActions = Parameters<typeof definePlanningViews>[0];
type FixtureActions = Partial<PlanningActions> & { activePlan?: Plan | null; plans?: Plan[]; detailPlanId?: string };
const closeFixtures: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closeFixtures.splice(0)) await close(); });

async function pageTools(kind: 'list' | 'detail', { activePlan, plans, detailPlanId, ...actions }: FixtureActions) {
    const run = bindAuthor({ appId: 'planning_app' });
    closeFixtures.push(run.close);
    const app = createApp({
        app_name: 'planning_app',
        initialize(author) {
            const { PlanListType, PlanDetailType } = definePlanningViews({
                getPlans: () => plans ?? [],
                getActivePlan: id => activePlan?.id === id ? activePlan : null,
                ...actions,
            } as PlanningActions);
            author.defineViewTypes([PlanListType, PlanDetailType]);
            const published = author.publish(() => kind === 'list'
                ? [PlanListType.frame({ body: 'Plan List', context: { activePlanId: activePlan?.id ?? null } })]
                : [PlanDetailType.frame({ body: 'Plan Detail', context: { planId: detailPlanId ?? activePlan!.id } })]);
            expect(published.ok).toBe(true);
        },
    });
    await run.open(app);
    const published = run.sample();
    if (!('draft' in published)) throw new Error(published.failure.issue.message);
    const [view] = published.draft.views;
    return Object.fromEntries(Object.values(published.draft.tools).map(tool => [tool.name, {
        async execute(input: Readonly<Record<string, unknown>>) {
            const receipt = await run.invokeTool(tool, { viewId: view.id, viewInstanceId: view.viewInstanceId }, input, published.draft.viewContexts?.[view.id]);
            if (receipt.status !== 'completed') throw new Error(JSON.stringify(receipt));
            return receipt.result;
        },
    }]));
}

async function closeDetail({ activePlan, plans, detailPlanId, ...actions }: FixtureActions) {
    const run = bindAuthor({ appId: 'planning_app' });
    closeFixtures.push(run.close);
    const app = createApp({
        app_name: 'planning_app',
        initialize(author) {
            const { PlanListType, PlanDetailType } = definePlanningViews({
                getPlans: () => plans ?? [],
                getActivePlan: id => activePlan?.id === id ? activePlan : null,
                ...actions,
            } as PlanningActions);
            author.defineViewTypes([PlanListType, PlanDetailType]);
            const published = author.publish(() => [
                PlanDetailType.frame({ body: 'Plan Detail', context: { planId: detailPlanId ?? activePlan!.id } }),
            ]);
            expect(published.ok).toBe(true);
        },
    });
    await run.open(app);
    const published = run.sample();
    if (!('draft' in published)) throw new Error(published.failure.issue.message);
    const [view] = published.draft.views;
    expect(view.canClose).toBe(true);
    return async () => {
        const receipt = await run.closeView('PlanDetail', { viewId: view.id, viewInstanceId: view.viewInstanceId }, published.draft.viewContexts?.[view.id]);
        if (receipt.status !== 'completed') throw new Error(JSON.stringify(receipt));
        return receipt.result;
    };
}

describe('planning app type-level tool handlers', () => {
    it('passes the sampled plan ID to live operations after the selection changes', async () => {
        const activePlan = plan('plan-a', 'phase-a', 'task-a');
        let selected = activePlan.id;
        const closePlan = vi.fn(async (id: string) => id === selected ? {} : null);
        const getActivePlan = vi.fn((id: string) => id === selected ? activePlan : null);
        const addPhase = vi.fn(async () => ({}));
        const list = await pageTools('list', { activePlan, closePlan });
        const closeDetailView = await closeDetail({ activePlan, closePlan });
        const detail = await pageTools('detail', { activePlan, addPhase, getActivePlan });
        selected = 'plan-b';

        expect(list.close_plan).toBeUndefined();
        expect(await closeDetailView()).toMatchObject({ success: false, error: { code: 'PLAN_NOT_ACTIVE' } });
        expect(closePlan).toHaveBeenCalledWith('plan-a');
        expect(await detail.add_phase.execute({ plan_id: activePlan.id, title: 'Next' })).toMatchObject({ success: false });
        expect(getActivePlan).toHaveBeenCalledWith('plan-a');
        expect(addPhase).not.toHaveBeenCalled();
    });

    it('rejects stale PlanDetail calls after the active plan changes', async () => {
        const activePlan = plan('plan-b', 'phase-b', 'task-b');
        const previousPlan = plan('plan-a', 'phase-a', 'task-a');
        const addPhase = vi.fn(async () => ({}));
        const deletePhase = vi.fn(async () => ({}));
        const completeTask = vi.fn(async () => null);
        const completePhase = vi.fn(async () => null);
        const tools = await pageTools('detail', {
            activePlan,
            addPhase,
            deletePhase,
            completePhase,
            addTask: vi.fn(async () => ({})),
            updateTask: vi.fn(async () => ({})),
            deleteTask: vi.fn(async () => ({})),
            completeTask,
        });

        const stalePlan = await tools.add_phase.execute({ plan_id: previousPlan.id, title: 'Wrong plan' });
        const stalePhase = await tools.delete_phase.execute({ phase_id: previousPlan.phases[0]!.id });
        const staleCompletion = await tools.complete_phase.execute({ phase_id: previousPlan.phases[0]!.id });
        const staleTask = await tools.complete_task.execute({ task_id: previousPlan.phases[0]!.tasks[0]!.id });

        expect(addPhase).not.toHaveBeenCalled();
        expect(deletePhase).not.toHaveBeenCalled();
        expect(completePhase).not.toHaveBeenCalled();
        expect(completeTask).not.toHaveBeenCalled();
        expect(stalePlan).toMatchObject({ success: false, error: { code: 'PLAN_NOT_ACTIVE' } });
        expect(stalePhase).toMatchObject({ success: false, error: { code: 'PHASE_NOT_FOUND' } });
        expect(staleCompletion).toMatchObject({ success: false, error: { code: 'PHASE_NOT_FOUND' } });
        expect(staleTask).toMatchObject({ success: false, error: { code: 'TASK_NOT_FOUND' } });
    });

    it('accepts a current phase ID and rejects IDs belonging to another plan', async () => {
        const activePlan = plan('plan-b', 'phase-b', 'task-b');
        const otherPlan = plan('plan-a', 'phase-a', 'task-a');
        const addTask = vi.fn(async () => ({}));
        const deleteTask = vi.fn(async () => ({}));
        const tools = await pageTools('detail', {
            activePlan,
            addPhase: vi.fn(async () => ({})),
            deletePhase: vi.fn(async () => ({})),
            completePhase: vi.fn(async () => null),
            addTask,
            updateTask: vi.fn(async () => ({})),
            deleteTask,
            completeTask: vi.fn(async () => null),
        });

        const wrongPhase = await tools.add_task.execute({ phase_id: otherPlan.phases[0]!.id, title: 'wrong' });
        const acceptedTask = await tools.add_task.execute({ phase_id: activePlan.phases[0]!.id, title: 'right' });
        const wrongTask = await tools.delete_task.execute({ task_id: otherPlan.phases[0]!.tasks[0]!.id });

        expect(addTask).toHaveBeenCalledTimes(1);
        expect(addTask).toHaveBeenCalledWith('phase-b', 'right', undefined);
        expect(deleteTask).not.toHaveBeenCalled();
        expect(wrongPhase).toMatchObject({ success: false, error: { code: 'PHASE_NOT_FOUND' } });
        expect(acceptedTask).toMatchObject({ success: true });
        expect(wrongTask).toMatchObject({ success: false, error: { code: 'TASK_NOT_FOUND' } });
    });

    it('rejects a deleted or hidden plan ID without invoking the delete callback', async () => {
        const deletePlan = vi.fn(async () => ({ deleted: true, selectionCleared: true }));
        const currentPlan = plan('current', 'phase', 'task');
        const hiddenCompletedPlan = plan('completed-plan', 'completed-phase', 'completed-task');
        hiddenCompletedPlan.phases[0]!.status = 'completed';
        const tools = await pageTools('list', {
            plans: [currentPlan, hiddenCompletedPlan],
            activePlan: null,
            createPlan: vi.fn(async () => ({ planId: 'new', selectionSaved: true })),
            updatePlan: vi.fn(async () => ({})),
            deletePlan,
            openPlan: vi.fn(async () => ({ success: true as const })),
            closePlan: vi.fn(),
        });

        const stale = await tools.delete_plan.execute({ plan_id: 'deleted-plan' });
        const hidden = await tools.delete_plan.execute({ plan_id: hiddenCompletedPlan.id });
        const current = await tools.delete_plan.execute({ plan_id: currentPlan.id });

        expect(deletePlan).toHaveBeenCalledTimes(1);
        expect(deletePlan).toHaveBeenCalledWith('current');
        expect(stale).toMatchObject({ success: false, error: { code: 'PLAN_NOT_FOUND' } });
        expect(hidden).toMatchObject({ success: false, error: { code: 'PLAN_NOT_FOUND' } });
        expect(current).toMatchObject({ success: true });
    });

    it('rejects a child ID after the active Plan has been closed', async () => {
        const previousPlan = plan('previous', 'phase', 'task');
        const addTask = vi.fn(async () => ({}));
        const tools = await pageTools('detail', {
            activePlan: null,
            detailPlanId: previousPlan.id,
            addPhase: vi.fn(async () => 'new-phase'),
            deletePhase: vi.fn(async () => ({})),
            completePhase: vi.fn(async () => null),
            addTask,
            updateTask: vi.fn(async () => ({})),
            deleteTask: vi.fn(async () => ({})),
            completeTask: vi.fn(async () => null),
        });
        const result = await tools.add_task.execute({ phase_id: previousPlan.phases[0]!.id, title: 'Must not be added' });
        expect(addTask).not.toHaveBeenCalled();
        expect(result).toMatchObject({ success: false, error: { code: 'PLAN_NOT_ACTIVE' } });
    });

    it('keeps the successful completion receipt when the saved state could not be projected', async () => {
        const activePlan = plan('current', 'phase', 'task');
        const projectionWarning = 'The completion was saved. The Planning pages could not be refreshed.';
        const tools = await pageTools('detail', {
            activePlan,
            completePhase: async () => ({ title: 'Phase phase', phaseChanged: false, tasksCompleted: 1, projectionWarning }),
            completeTask: async () => ({ projectionWarning }),
        });
        expect(await tools.complete_phase.execute({ phase_id: activePlan.phases[0]!.id })).toEqual({ success: true, data: {
            message: 'Phase "Phase phase" was already complete. Completed 1 remaining task.', tasksCompleted: 1, projectionWarning,
        } });
        expect(await tools.complete_task.execute({ task_id: activePlan.phases[0]!.tasks[0]!.id })).toEqual({ success: true, data: {
            message: 'Task "Task task" completed.', projectionWarning,
        } });
    });

    it('creates a plan with optional initial tasks', async () => {
        const createPlan = vi.fn(async () => ({ planId: 'new-plan', selectionSaved: true }));
        const tools = await pageTools('list', {
            plans: [],
            activePlan: null,
            createPlan,
            updatePlan: vi.fn(async () => ({})),
            deletePlan: vi.fn(async () => ({ deleted: true, selectionCleared: true })),
            openPlan: vi.fn(async () => ({ success: true as const })),
            closePlan: vi.fn(),
        });

        const receipt = await tools.create_plan.execute({ title: 'New plan', phases: [
            { title: 'Design' },
            { title: 'Review', tasks: [{ title: 'Accepted' }] },
        ] });

        expect(createPlan).toHaveBeenCalledWith('New plan', undefined, [
            { title: 'Design', tasks: [] },
            { title: 'Review', tasks: [{ title: 'Accepted' }] },
        ]);
        expect(receipt).toMatchObject({ success: true, data: { planId: 'new-plan', message: 'Plan created with 2 phases and 1 tasks.' } });
    });

    it('reports step-wise honest receipts when plan creation/deletion succeeds on disk but selection save/clear fails', async () => {
        const target = plan('target-plan', 'phase-1', 'task-1');
        const tools = await pageTools('list', {
            plans: [target],
            activePlan: target,
            createPlan: async () => ({ planId: 'plan-created-1', selectionSaved: false, selectionOpened: true, selectionError: 'Database busy' }),
            updatePlan: async () => ({}),
            deletePlan: async () => ({ deleted: true, selectionCleared: false, selectionError: 'Database busy' }),
            openPlan: async () => { throw new Error('Database busy during open'); },
            closePlan: async () => { throw new Error('Database busy during close'); },
        });

        const createReceipt = await tools.create_plan.execute({ title: 'New plan' });
        expect(createReceipt).toMatchObject({
            success: true,
            data: {
                planId: 'plan-created-1',
                planCreated: true,
                selectionSaved: false,
            },
        });
        expect(createReceipt).toMatchObject({ data: {
            selectionOpened: true,
            selectionWarning: expect.stringContaining('Database busy'),
            message: expect.stringContaining('Do not re-create'),
        } });

        const deleteReceipt = await tools.delete_plan.execute({ plan_id: target.id });
        expect(deleteReceipt).toMatchObject({
            success: true,
            data: {
                planId: 'target-plan',
                planDeleted: true,
                selectionCleared: false,
            },
        });
        expect((deleteReceipt as { data: { selectionWarning: string } }).data.selectionWarning).toContain('deleted from disk');

        const openReceipt = await tools.open_plan.execute({ plan_id: target.id });
        expect(openReceipt).toMatchObject({ success: false, error: { code: 'PLAN_SELECTION_SAVE_FAILED' } });

        const closeDetailView = await closeDetail({
            activePlan: target,
            closePlan: async () => { throw new Error('Database busy during close'); },
        });
        const closeReceipt = await closeDetailView();
        expect(closeReceipt).toMatchObject({ success: false, error: { code: 'PLAN_SELECTION_SAVE_FAILED' } });
    });

    it('surfaces PLANNING_DB_BUSY instead of throwing or overwriting error codes', async () => {
        const target = plan('target-plan', 'phase-1', 'task-1');
        const busyError = () => Object.assign(new Error('Planning database is currently in use'), { code: 'PLANNING_DB_BUSY' });
        const listTools = await pageTools('list', {
            plans: [target],
            activePlan: target,
            createPlan: async () => { throw busyError(); },
            updatePlan: async () => { throw busyError(); },
            deletePlan: async () => { throw busyError(); },
            openPlan: async () => { throw busyError(); },
            closePlan: async () => { throw busyError(); },
        });
        const closeDetailView = await closeDetail({
            activePlan: target,
            closePlan: async () => { throw busyError(); },
        });
        const detailTools = await pageTools('detail', {
            activePlan: target,
            addPhase: async () => { throw busyError(); },
            deletePhase: async () => { throw busyError(); },
            completePhase: async () => { throw busyError(); },
            addTask: async () => { throw busyError(); },
            updateTask: async () => { throw busyError(); },
            deleteTask: async () => { throw busyError(); },
            completeTask: async () => { throw busyError(); },
        });

        expect(await listTools.create_plan.execute({ title: 'Blocked' })).toMatchObject({ success: false, error: { code: 'PLANNING_DB_BUSY' } });
        expect(await listTools.open_plan.execute({ plan_id: target.id })).toMatchObject({ success: false, error: { code: 'PLANNING_DB_BUSY' } });
        expect(await closeDetailView()).toMatchObject({ success: false, error: { code: 'PLANNING_DB_BUSY' } });
        expect(await detailTools.complete_phase.execute({ phase_id: target.phases[0]!.id })).toMatchObject({ success: false, error: { code: 'PLANNING_DB_BUSY' } });
        expect(await detailTools.complete_task.execute({ task_id: target.phases[0]!.tasks[0]!.id })).toMatchObject({ success: false, error: { code: 'PLANNING_DB_BUSY' } });
    });
});
