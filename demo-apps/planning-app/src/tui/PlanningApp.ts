import pkg from '../../package.json' with { type: 'json' };
import { createApp, createView, type Issue, type PublishResult, type ToolResult, type ViewHandle } from '@aotui/sdk';
import type { Plan, Phase, PhaseInput, TaskInput, TaskItem } from '../types.js';
import { planListContent } from './PlanListView.js';
import { planDetailContent } from './PlanDetailView.js';
import { createPlanningService } from '../core/planning-service.js';
import { definePlanningViews } from './planning-tools.js';

function issueData({ code, message, path }: Issue) {
    return { code, message, ...(path === undefined ? {} : { path }) };
}

export default createApp({
    app_name: pkg.aotui.app_name,
    async initialize(app) {
        const { desktopId, launchConfig, publish: commit, registerLifecycle, signal } = app;
        const dbPath = typeof launchConfig?.planningDbPath === 'string' && launchConfig.planningDbPath || undefined;
        const planningService = createPlanningService(dbPath);
        let restoring: Promise<void> | undefined;
        registerLifecycle({ close: async () => {
            await restoring;
            planningService.close();
        } });

        let plans: Plan[] = [];
        let activePlanId: string | null = null;
        let detail: ViewHandle<typeof PlanDetailType> | undefined;

        function publish(warning = 'Planning changes were saved. The new pages could not be prepared.') {
            const result = commit(() => frames(activePlanId, detail));
            if (!result.ok) return { projectionWarning: warning, projectionIssue: issueData(result.issue) };
            return {};
        }

        function setPlans(update: (previous: Plan[]) => Plan[]) {
            plans = update(plans);
            return publish();
        }

        function showSelection(id: string): PublishResult {
            const next = activePlanId === id && detail ? detail : createView(PlanDetailType);
            const result = commit(() => frames(id, next));
            if (result.ok) {
                detail = next;
                activePlanId = id;
            }
            return result;
        }

        async function selectPlan(id: string) {
            const result = showSelection(id);
            if (!result.ok) return { status: 'projectionFailed' as const, issue: result.issue };
            try {
                await planningService.setActivePlanId(desktopId, id);
                return { status: 'saved' as const };
            } catch (error) {
                return { status: 'saveFailed' as const, error };
            }
        }

        const createPlan = async (title: string, description?: string, phases: PhaseInput[] = []) => {
            const plan = await planningService.createPlan(desktopId, title, description ?? '', phases);
            plans = [...plans, plan];
            const selected = await selectPlan(plan.id);
            if (selected.status === 'saved') return { planId: plan.id, selectionSaved: true as const };
            if (selected.status === 'projectionFailed') {
                return { planId: plan.id, selectionSaved: false as const, selectionOpened: false as const,
                    projectionIssue: issueData(selected.issue) };
            }
            return { planId: plan.id, selectionSaved: false as const, selectionOpened: true as const,
                selectionError: selected.error instanceof Error ? selected.error.message : String(selected.error) };
        };

        const updatePlan = async (planId: string, updates: { title?: string; description?: string }) => {
            const updated = await planningService.updatePlan(desktopId, planId, updates);
            if (!updated) {
                return null;
            }
            return setPlans((prev: Plan[]) =>
                prev.map((plan: Plan) => {
                    if (plan.id !== planId) {
                        return plan;
                    }
                    return {
                        ...plan,
                        title: updates.title ?? plan.title,
                        description: updates.description ?? plan.description
                    };
                })
            );
        };

        const deletePlan = async (planId: string) => {
            const removed = await planningService.deletePlan(desktopId, planId);
            if (!removed) {
                return { deleted: false, selectionCleared: false };
            }
            plans = plans.filter(plan => plan.id !== planId);
            if (activePlanId === planId) {
                try {
                    return { deleted: true, selectionCleared: true, ...await closePlan(planId) };
                } catch (error) {
                    detail = undefined;
                    activePlanId = null;
                    return {
                        deleted: true,
                        selectionCleared: false,
                        selectionError: error instanceof Error ? error.message : String(error),
                        ...publish(),
                    };
                }
            }
            return { deleted: true, selectionCleared: true, ...publish() };
        };

        const openPlan = async (planId: string): Promise<ToolResult> => {
            const selected = await selectPlan(planId);
            if (selected.status === 'saveFailed') throw selected.error;
            if (selected.status === 'projectionFailed') {
                const { code, message, path } = selected.issue;
                return { success: false, error: { code, message, ...(path ? { context: { path } } : {}) } };
            }
            return { success: true, data: { message: 'Plan opened.' } };
        };

        const closePlan = async (planId: string) => {
            if (activePlanId !== planId) return null;
            await planningService.setActivePlanId(desktopId, null);
            detail = undefined;
            activePlanId = null;
            return publish('The active plan selection was cleared on disk. The new pages could not be prepared.');
        };

        const addPhase = async (planId: string, title: string, description?: string, tasks: TaskInput[] = []) => {
            if (activePlanId !== planId) {
                return null;
            }
            const phase = await planningService.addPhase(desktopId, planId, title, description ?? '', tasks);
            if (!phase) {
                return null;
            }
            return setPlans((prev: Plan[]) =>
                prev.map((plan: Plan) => {
                    if (plan.id !== planId) {
                        return plan;
                    }
                    return {
                        ...plan,
                        phases: [...plan.phases, phase]
                    };
                })
            );
        };

        const findPhaseLocation = (phaseId: string): { planId: string; phaseId: string } | null => {
            for (const plan of plans) {
                const phase = plan.phases.find(item => item.id === phaseId);
                if (phase) {
                    return { planId: plan.id, phaseId: phase.id };
                }
            }
            return null;
        };

        const deletePhase = async (phaseId: string) => {
            const location = findPhaseLocation(phaseId);
            if (!location) {
                return null;
            }
            const { planId } = location;
            const deleted = await planningService.deletePhase(desktopId, phaseId);
            if (!deleted) {
                return null;
            }
            return setPlans((prev: Plan[]) =>
                prev.map((plan: Plan) => {
                    if (plan.id !== planId) {
                        return plan;
                    }
                    const nextPhases = plan.phases.filter((phase: Phase) => phase.id !== phaseId);
                    return { ...plan, phases: nextPhases };
                })
            );
        };

        const refreshCompletedPlans = async () => {
            try {
                plans = await planningService.getPlans(desktopId);
                return publish('The completion was saved. The Planning pages could not be refreshed.');
            } catch (error) {
                console.warn('Unable to refresh Planning pages after saving a completion', error);
                const code = (error as { code?: unknown } | null)?.code;
                return {
                    projectionWarning: 'The completion was saved. The Planning pages could not be refreshed.',
                    projectionIssue: { code: typeof code === 'string' ? code : 'PLANNING_REFRESH_FAILED',
                        message: error instanceof Error ? error.message : String(error) },
                };
            }
        };

        const completePhase = async (planId: string, phaseId: string) => {
            if (activePlanId !== planId) return null;
            const completed = await planningService.completePhase(desktopId, planId, phaseId);
            if (!completed || (!completed.phaseChanged && completed.tasksCompleted === 0)) return completed;
            return { ...completed, ...await refreshCompletedPlans() };
        };

        const addTask = async (phaseId: string, title: string, description?: string) => {
            const location = findPhaseLocation(phaseId);
            if (!location) {
                return null;
            }
            const { planId } = location;
            const task = await planningService.addTask(desktopId, phaseId, title, description ?? '');
            if (!task) {
                return null;
            }
            return setPlans((prev: Plan[]) =>
                prev.map((plan: Plan) => {
                    if (plan.id !== planId) {
                        return plan;
                    }
                    const nextPhases = plan.phases.map((phase: Phase) => {
                        if (phase.id !== phaseId) {
                            return phase;
                        }
                        return { ...phase, tasks: [...phase.tasks, task] };
                    });
                    return { ...plan, phases: nextPhases };
                })
            );
        };

        const findTaskLocation = (taskId: string): { planId: string; phaseId: string } | null => {
            for (const plan of plans) {
                for (const phase of plan.phases) {
                    if (phase.tasks.some(task => task.id === taskId)) {
                        return { planId: plan.id, phaseId: phase.id };
                    }
                }
            }
            return null;
        };

        const updateTask = async (
            taskId: string,
            updates: { title?: string; description?: string }
        ) => {
            const location = findTaskLocation(taskId);
            if (!location) {
                return null;
            }
            const { planId, phaseId } = location;
            const updated = await planningService.updateTask(desktopId, taskId, updates);
            if (!updated) {
                return null;
            }
            return setPlans((prev: Plan[]) =>
                prev.map((plan: Plan) => {
                    if (plan.id !== planId) {
                        return plan;
                    }
                    const nextPhases = plan.phases.map((phase: Phase) => {
                        if (phase.id !== phaseId) {
                            return phase;
                        }
                        const nextTasks = phase.tasks.map((task: TaskItem) => {
                            if (task.id !== taskId) {
                                return task;
                            }
                            return {
                                ...task,
                                title: updates.title ?? task.title,
                                description: updates.description ?? task.description
                            };
                        });
                        return { ...phase, tasks: nextTasks };
                    });
                    return { ...plan, phases: nextPhases };
                })
            );
        };

        const deleteTask = async (taskId: string) => {
            const location = findTaskLocation(taskId);
            if (!location) {
                return null;
            }
            const { planId, phaseId } = location;
            const deleted = await planningService.deleteTask(desktopId, taskId);
            if (!deleted) {
                return null;
            }
            return setPlans((prev: Plan[]) =>
                prev.map((plan: Plan) => {
                    if (plan.id !== planId) {
                        return plan;
                    }
                    const nextPhases = plan.phases.map((phase: Phase) => {
                        if (phase.id !== phaseId) {
                            return phase;
                        }
                        const nextTasks = phase.tasks.filter((task: TaskItem) => task.id !== taskId);
                        return { ...phase, tasks: nextTasks };
                    });
                    return { ...plan, phases: nextPhases };
                })
            );
        };

        const completeTask = async (taskId: string) => {
            const location = findTaskLocation(taskId);
            if (!location || location.planId !== activePlanId) return null;
            if (!await planningService.completeTask(desktopId, taskId)) return null;
            return refreshCompletedPlans();
        };

        const { RootType, PlanListType, PlanDetailType } = definePlanningViews({
            getPlans: () => plans,
            getActivePlan: id => activePlanId === id ? plans.find(plan => plan.id === id) ?? null : null,
            createPlan, updatePlan, deletePlan, openPlan, closePlan,
            addPhase, deletePhase, completePhase, addTask, updateTask, deleteTask, completeTask,
        });
        app.defineViewTypes([RootType, PlanListType, PlanDetailType]);
        const root = createView(RootType);
        const list = createView(PlanListType);
        function frames(id: string | null, selected?: ViewHandle<typeof PlanDetailType>) {
            const plan = plans.find(plan => plan.id === id) ?? null;
            return [root.frame(), list.frame(({ ref }) => ({
                body: planListContent(ref, plans, plan),
                name: plan ? 'Plan List (Active Plan Open)' : 'Plan List',
                context: { activePlanId: id },
            })), ...(selected && plan ? [selected.frame(({ ref }) => ({
                body: planDetailContent(ref, plan), name: 'Plan: ' + plan.title,
                context: { planId: plan.id },
            }))] : [])];
        }

        const first = commit(() => frames(null));
        if (!first.ok) throw Object.assign(new Error(first.issue.message), { code: first.issue.code });
        restoring = restore();
        await restoring;

        async function restore() {
            try {
                await planningService.init();
                if (signal.aborted) return;
                const loaded = await planningService.getPlans(desktopId);
                const previous = await planningService.getActivePlanId(desktopId);
                if (signal.aborted) return;
                plans = loaded;
                if (previous && plans.some(plan => plan.id === previous)) {
                    const result = showSelection(previous);
                    if (!result.ok) console.warn('Unable to display the saved Planning selection', result.issue);
                } else {
                    const result = commit(() => frames(null));
                    if (!result.ok) console.warn('Unable to display the saved plans', result.issue);
                }
            } catch (error) {
                console.warn('Unable to restore the Planning session from SQLite', error);
            }
        }
    },
});
