import { defineViewType, refParam, type Issue, type JsonValue, type ToolResult } from '@aotui/sdk';
import { PlanSchema, PhaseSchema, TaskSchema } from './ref-schemas.js';
import type { PhaseCompletion, PhaseInput, Plan, TaskInput } from '../types.js';
import { rootBody } from './RootView.js';

const taskInput = { type: 'object', properties: {
    title: { type: 'string' },
    description: { type: 'string' },
}, required: ['title'] } as const;
const tasksInput = { type: 'array', items: taskInput, description: 'Initial tasks for this phase.' } as const;
const phaseInput = { type: 'object', properties: {
    title: { type: 'string' },
    description: { type: 'string' },
    tasks: tasksInput,
}, required: ['title'], additionalProperties: false } as const;
const planInput = { type: 'object', properties: {
    title: { type: 'string', description: 'Plan title' },
    description: { type: 'string', description: 'Optional plan description' },
    phases: { type: 'array', items: phaseInput, description: 'Initial phases for the plan.' },
}, required: ['title'], additionalProperties: false } as const;

const updatePlanInput = { type: 'object', properties: {
    plan: refParam('Plan', PlanSchema),
    title: { type: 'string', description: 'New plan title' },
    description: { type: 'string', description: 'New plan description' },
}, required: ['plan'], additionalProperties: false } as const;

const targetPlanInput = { type: 'object', properties: {
    plan: refParam('Plan', PlanSchema),
}, required: ['plan'], additionalProperties: false } as const;

const planDetailPhaseInput = { type: 'object', properties: {
    phase: refParam('Phase', PhaseSchema),
}, required: ['phase'], additionalProperties: false } as const;

const addPhaseInput = { type: 'object', properties: {
    plan: refParam('Plan', PlanSchema),
    title: { type: 'string', description: 'Phase title' },
    description: { type: 'string', description: 'Optional phase description' },
    tasks: tasksInput,
}, required: ['plan', 'title'], additionalProperties: false } as const;

const addTaskInput = { type: 'object', properties: {
    phase: refParam('Phase', PhaseSchema),
    title: { type: 'string', description: 'Task title' },
    description: { type: 'string', description: 'Optional task description' },
}, required: ['phase', 'title'], additionalProperties: false } as const;

const planDetailTaskInput = { type: 'object', properties: {
    task: refParam('Task', TaskSchema),
}, required: ['task'], additionalProperties: false } as const;

const updateTaskInput = { type: 'object', properties: {
    task: refParam('Task', TaskSchema),
    title: { type: 'string', description: 'New task title' },
    description: { type: 'string', description: 'New task description' },
}, required: ['task'], additionalProperties: false } as const;

type ProjectionIssue = Pick<Issue, 'code' | 'message' | 'path'>;
type ProjectionFeedback = { projectionWarning?: string; projectionIssue?: ProjectionIssue };
type Saved = Promise<ProjectionFeedback | null>;

type CreatePlanOutcome = { planId: string } & (
    | { selectionSaved: true }
    | { selectionSaved: false; selectionOpened: false; projectionIssue: ProjectionIssue }
    | { selectionSaved: false; selectionOpened: true; selectionError: string }
);

type DeletePlanOutcome = ProjectionFeedback & {
    deleted: boolean;
    selectionCleared: boolean;
    selectionError?: string;
};

type PlanningActions = {
    getPlans: () => readonly Plan[];
    getActivePlan: (planId: string) => Plan | null;
    createPlan: (title: string, description?: string, phases?: PhaseInput[]) => Promise<CreatePlanOutcome>;
    updatePlan: (planId: string, updates: { title?: string; description?: string }) => Saved;
    deletePlan: (planId: string) => Promise<DeletePlanOutcome>;
    openPlan: (planId: string) => Promise<ToolResult>;
    closePlan: (planId: string) => Saved;
    addPhase: (planId: string, title: string, description?: string, tasks?: TaskInput[]) => Saved;
    deletePhase: (phaseId: string) => Saved;
    completePhase: (planId: string, phaseId: string) => Promise<(PhaseCompletion & ProjectionFeedback) | null>;
    addTask: (phaseId: string, title: string, description?: string) => Saved;
    updateTask: (taskId: string, updates: { title?: string; description?: string }) => Saved;
    deleteTask: (taskId: string) => Saved;
    completeTask: (taskId: string) => Saved;
};

function isPlanCompleted(plan: Plan): boolean {
    return plan.phases.length > 0 && plan.phases.every(phase => phase.status === 'completed');
}

function shownPlan(actions: PlanningActions, requestedId: string) {
    const plan = actions.getPlans().find(item => item.id === requestedId);
    if (!plan || (isPlanCompleted(plan) && !actions.getActivePlan(requestedId))) return null;
    return plan;
}

function phaseFor(plan: Plan | null, phaseId: string) {
    const phase = plan?.phases.find(item => item.id === phaseId) ?? null;
    return { plan, phase };
}

function taskFor(plan: Plan | null, taskId: string) {
    const task = plan?.phases.flatMap(phase => phase.tasks).find(item => item.id === taskId) ?? null;
    return { plan, task };
}

const inactivePlan = () => ({ success: false as const, error: { code: 'PLAN_NOT_ACTIVE', message: 'Open the intended Plan and select a Ref from its current PlanDetail.' } });

function dbToolFailure(error: unknown): ToolResult | null {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'PLANNING_DB_BUSY' || code === 'PLANNING_DB_PATH_INVALID') {
        return {
            success: false,
            error: {
                code,
                message: error instanceof Error ? error.message : String(error),
            },
        };
    }
    return null;
}

export function definePlanningViews(actions: PlanningActions) {
    const RootType = defineViewType({ name: 'Root', id: 'root', staticText: rootBody });

    const PlanListType = defineViewType<{ activePlanId: string | null }>()({ name: 'PlanList', multiplicity: 'single', id: 'plan_list', tools: {
        create_plan: { description: 'Create a new plan, optionally with phases and tasks.',
            inputSchema: planInput,
            async execute({ input: args }): Promise<ToolResult> {
                const phases: PhaseInput[] = (args.phases ?? []).map(({ title, description, tasks }) => ({
                    title, description, tasks: [...(tasks ?? [])],
                }));
                let outcome: CreatePlanOutcome;
                try {
                    outcome = await actions.createPlan(args.title, args.description, phases);
                } catch (error) {
                    const failure = dbToolFailure(error);
                    if (failure) return failure;
                    throw error;
                }
                const taskCount = phases.reduce((sum, phase) => sum + (phase.tasks?.length ?? 0), 0);
                if (!outcome.selectionSaved) {
                    const selection: Record<string, JsonValue> = outcome.selectionOpened
                        ? { selectionWarning: 'Plan Detail opened. Saving the active selection failed. ' + outcome.selectionError }
                        : { projectionIssue: outcome.projectionIssue };
                    return {
                        success: true,
                        data: {
                            planId: outcome.planId,
                            planCreated: true,
                            selectionSaved: false,
                            selectionOpened: outcome.selectionOpened,
                            ...selection,
                            message: `Plan ${outcome.planId} created with ${phases.length} phases and ${taskCount} tasks. Do not re-create the plan. Check PlanList before trying open_plan.`,
                        },
                    };
                }
                return { success: true, data: { planId: outcome.planId, message: `Plan created with ${phases.length} phases and ${taskCount} tasks.` } };
            },
        },
        update_plan: { description: 'Update the Plan selected by a View-qualified Plan Ref from the current PlanList. The plan parameter is required.',
            inputSchema: updatePlanInput,
            async execute({ input: args }) {
                const plan = shownPlan(actions, args.plan.id);
                if (!plan) return { success: false, error: { code: 'PLAN_NOT_FOUND', message: 'Observe PlanList and select a current View-qualified Plan Ref for plan.' } };
                let saved: ProjectionFeedback | null;
                try {
                    saved = await actions.updatePlan(plan.id, { title: args.title, description: args.description });
                    if (!saved) {
                        return { success: false, error: { code: 'PLAN_UPDATE_FAILED', message: 'Plan update failed' } };
                    }
                } catch (error) {
                    const failure = dbToolFailure(error);
                    if (failure) return failure;
                    throw error;
                }
                return { success: true, data: { message: 'Plan updated.', ...saved } };
            },
        },
        delete_plan: { description: 'Delete the Plan selected by a View-qualified Plan Ref from the current PlanList. The plan parameter is required.',
            inputSchema: targetPlanInput,
            async execute({ input: args }): Promise<ToolResult> {
                const plan = shownPlan(actions, args.plan.id);
                if (!plan) return { success: false, error: { code: 'PLAN_NOT_FOUND', message: 'Observe PlanList and select a current View-qualified Plan Ref for plan.' } };
                let outcome: DeletePlanOutcome;
                try {
                    outcome = await actions.deletePlan(plan.id);
                } catch (error) {
                    const failure = dbToolFailure(error);
                    if (failure) return failure;
                    throw error;
                }
                const { deleted, selectionCleared, selectionError, ...projection } = outcome;
                if (!deleted) return { success: false, error: { code: 'PLAN_DELETE_FAILED', message: 'Plan delete failed' } };
                if (!selectionCleared) {
                    const detail = selectionError ? ` (${selectionError})` : '';
                    return {
                        success: true,
                        data: {
                            planId: plan.id,
                            planDeleted: true,
                            selectionCleared: false,
                            ...projection,
                            selectionWarning: `Plan ${plan.id} was deleted from disk, but clearing the saved active plan selection failed${detail}.`,
                            message: `Plan ${plan.id} deleted, but clearing saved active selection failed.`,
                        },
                    };
                }
                return { success: true, data: { message: 'Plan deleted.', ...projection } };
            },
        },
        open_plan: { description: 'Open a current unfinished Plan using its View-qualified Plan Ref name from PlanList.',
            inputSchema: targetPlanInput,
            async execute({ input: { plan } }) {
                if (!shownPlan(actions, plan.id)) return { success: false, error: { code: 'PLAN_NOT_FOUND', message: 'Refresh PlanList and select a current View-qualified Plan Ref name for plan.' } };
                try {
                    return await actions.openPlan(plan.id);
                } catch (error) {
                    const failure = dbToolFailure(error);
                    if (failure) return failure;
                    return {
                        success: false,
                        error: {
                            code: 'PLAN_SELECTION_SAVE_FAILED',
                            message: error instanceof Error ? error.message : String(error),
                        },
                    };
                }
            },
        },
        close_plan: { description: 'Close the active plan.',
            enabled: ({ context }) => context.activePlanId !== null,
            async execute({ context: { activePlanId } }) {
                if (activePlanId === null) return { success: false, error: { code: 'PLAN_NOT_FOUND', message: 'There is no active plan to close.' } };
                try {
                    const saved = await actions.closePlan(activePlanId);
                    if (!saved) {
                        return { success: false, error: { code: 'PLAN_NOT_ACTIVE', message: 'The active plan changed. Observe PlanList again before closing.' } };
                    }
                    return { success: true, data: { message: 'Active plan closed.', ...saved } };
                } catch (error) {
                    const failure = dbToolFailure(error);
                    if (failure) return failure;
                    return {
                        success: false,
                        error: {
                            code: 'PLAN_SELECTION_SAVE_FAILED',
                            message: error instanceof Error ? error.message : String(error),
                        },
                    };
                }
            },
        },
    } });

    const PlanDetailType = defineViewType<{ planId: string }>()({ name: 'PlanDetail', multiplicity: 'single', id: 'plan_detail', tools: {
        add_phase: { description: 'Add a phase to the active Plan selected by its View-qualified Plan Ref, optionally with initial tasks.',
            inputSchema: addPhaseInput,
            async execute({ input: args, context: { planId } }) {
                if (planId !== args.plan.id || !actions.getActivePlan(planId)) return inactivePlan();
                const tasks = [...(args.tasks ?? [])];
                let saved: ProjectionFeedback | null;
                try {
                    saved = await actions.addPhase(planId, args.title, args.description, tasks);
                    if (!saved) {
                        return { success: false, error: { code: 'PHASE_ADD_FAILED', message: 'Could not add a phase to the selected Plan. Check the current PlanDetail.' } };
                    }
                } catch (error) {
                    const failure = dbToolFailure(error);
                    if (failure) return failure;
                    throw error;
                }
                return { success: true, data: { message: `Phase added with ${tasks.length} tasks.`, ...saved } };
            },
        },
        delete_phase: { description: 'Delete the Phase selected by a View-qualified Phase Ref in the active PlanDetail.',
            inputSchema: planDetailPhaseInput,
            async execute({ input: args, context: { planId } }) {
                const { plan, phase } = phaseFor(actions.getActivePlan(planId), args.phase.id);
                if (!plan) return inactivePlan();
                if (!phase) return { success: false, error: { code: 'PHASE_NOT_FOUND', message: 'Observe the active PlanDetail and select a current View-qualified Phase Ref from that Plan.' } };
                let saved: ProjectionFeedback | null;
                try {
                    saved = await actions.deletePhase(phase.id);
                    if (!saved) return { success: false, error: { code: 'PHASE_DELETE_FAILED', message: 'Phase delete failed' } };
                } catch (error) {
                    const failure = dbToolFailure(error);
                    if (failure) return failure;
                    throw error;
                }
                return { success: true, data: { message: 'Phase deleted.', ...saved } };
            },
        },
        complete_phase: { description: 'Complete the selected Phase and all its remaining pending Tasks. Select a Phase Ref from the active PlanDetail.',
            inputSchema: planDetailPhaseInput,
            async execute({ input: args, context: { planId } }) {
                const { plan, phase } = phaseFor(actions.getActivePlan(planId), args.phase.id);
                if (!plan) return inactivePlan();
                if (!phase) return { success: false, error: { code: 'PHASE_NOT_FOUND', message: 'Observe the active PlanDetail and select a current View-qualified Phase Ref from that Plan.' } };
                let completed: (PhaseCompletion & ProjectionFeedback) | null | undefined;
                try {
                    completed = await actions.completePhase(planId, phase.id);
                } catch (error) {
                    const failure = dbToolFailure(error);
                    if (failure) return failure;
                    completed = undefined;
                }
                if (completed === undefined) return { success: false, error: { code: 'PHASE_COMPLETE_FAILED', message: `Could not save completion for phase "${phase.title}".` } };
                if (!completed) return { success: false, error: { code: 'PHASE_NOT_FOUND', message: 'The selected Phase is no longer in the active Plan.' } };
                const { title, phaseChanged, tasksCompleted, ...projection } = completed;
                const phaseResult = phaseChanged ? `Phase "${title}" completed.` : `Phase "${title}" was already complete.`;
                const taskResult = phaseChanged || tasksCompleted > 0
                    ? `Completed ${tasksCompleted} remaining ${tasksCompleted === 1 ? 'task' : 'tasks'}.`
                    : 'No changes were made.';
                return { success: true, data: { message: `${phaseResult} ${taskResult}`, tasksCompleted, ...projection } };
            },
        },
        add_task: { description: 'Add a task to the Phase selected by a View-qualified Phase Ref in the active PlanDetail.',
            inputSchema: addTaskInput,
            async execute({ input: args, context: { planId } }) {
                const { plan, phase } = phaseFor(actions.getActivePlan(planId), args.phase.id);
                if (!plan) return inactivePlan();
                if (!phase) return { success: false, error: { code: 'PHASE_NOT_FOUND', message: 'Observe the active PlanDetail and select a current View-qualified Phase Ref from that Plan.' } };
                let saved: ProjectionFeedback | null;
                try {
                    saved = await actions.addTask(phase.id, args.title, args.description);
                    if (!saved) return { success: false, error: { code: 'TASK_ADD_FAILED', message: 'Add task failed' } };
                } catch (error) {
                    const failure = dbToolFailure(error);
                    if (failure) return failure;
                    throw error;
                }
                return { success: true, data: { message: 'Task added.', ...saved } };
            },
        },
        update_task: { description: 'Update the Task selected by a View-qualified Task Ref in the active PlanDetail.',
            inputSchema: updateTaskInput,
            async execute({ input: args, context: { planId } }) {
                const { plan, task } = taskFor(actions.getActivePlan(planId), args.task.id);
                if (!plan) return inactivePlan();
                if (!task) return { success: false, error: { code: 'TASK_NOT_FOUND', message: 'Observe the active PlanDetail and select a current View-qualified Task Ref from that Plan.' } };
                let saved: ProjectionFeedback | null;
                try {
                    saved = await actions.updateTask(task.id, { title: args.title, description: args.description });
                    if (!saved) return { success: false, error: { code: 'TASK_UPDATE_FAILED', message: 'Update task failed' } };
                } catch (error) {
                    const failure = dbToolFailure(error);
                    if (failure) return failure;
                    throw error;
                }
                return { success: true, data: { message: 'Task updated.', ...saved } };
            },
        },
        delete_task: { description: 'Delete the Task selected by a View-qualified Task Ref in the active PlanDetail.',
            inputSchema: planDetailTaskInput,
            async execute({ input: args, context: { planId } }) {
                const { plan, task } = taskFor(actions.getActivePlan(planId), args.task.id);
                if (!plan) return inactivePlan();
                if (!task) return { success: false, error: { code: 'TASK_NOT_FOUND', message: 'Observe the active PlanDetail and select a current View-qualified Task Ref from that Plan.' } };
                let saved: ProjectionFeedback | null;
                try {
                    saved = await actions.deleteTask(task.id);
                    if (!saved) return { success: false, error: { code: 'TASK_DELETE_FAILED', message: 'Delete task failed' } };
                } catch (error) {
                    const failure = dbToolFailure(error);
                    if (failure) return failure;
                    throw error;
                }
                return { success: true, data: { message: 'Task deleted.', ...saved } };
            },
        },
        complete_task: { description: 'Complete the Task selected by a View-qualified Task Ref in the active PlanDetail.',
            inputSchema: planDetailTaskInput,
            async execute({ input: args, context: { planId } }) {
                const { plan, task } = taskFor(actions.getActivePlan(planId), args.task.id);
                if (!plan) return inactivePlan();
                if (!task) return { success: false, error: { code: 'TASK_NOT_FOUND', message: 'Observe the active PlanDetail and select a current View-qualified Task Ref from that Plan.' } };
                let completed: ProjectionFeedback | null;
                try {
                    completed = await actions.completeTask(task.id);
                } catch (error) {
                    const failure = dbToolFailure(error);
                    if (failure) return failure;
                    completed = null;
                }
                if (!completed) return { success: false, error: { code: 'TASK_COMPLETE_FAILED', message: `Could not complete task "${task.title}".` } };
                return { success: true, data: { message: `Task "${task.title}" completed.`, ...completed } };
            },
        },
    } });

    return { RootType, PlanListType, PlanDetailType };
}
