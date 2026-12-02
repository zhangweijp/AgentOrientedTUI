import type { FrameRef } from '@aotui/sdk';
import type { Plan, TaskItem } from '../types.js';
import { PhaseSchema, PlanSchema, TaskSchema } from './ref-schemas.js';

const PhaseList = { type: 'array', items: PhaseSchema } as const;
const TaskList = { type: 'array', items: TaskSchema } as const;

export function planDetailContent(ref: FrameRef, plan: Plan): string {
    const completed = plan.phases.filter(phase => phase.status === 'completed');
    const [current, ...upcoming] = plan.phases.filter(phase => phase.status !== 'completed');
    const planRef = ref('plan_detail_current', plan, { scope: 'private', refType: 'Plan', schema: PlanSchema });
    const completedRef = ref('completed_phases', completed, { scope: 'private', itemType: 'Phase', schema: PhaseList });
    const upcomingRef = ref('upcoming_phases', upcoming, { scope: 'private', itemType: 'Phase', schema: PhaseList });
    function taskList(id: string, tasks: TaskItem[]): string {
        const items = ref(id, tasks, { scope: 'private', itemType: 'Task', schema: TaskList });
        return tasks.length ? tasks.map((task, index) => '- ' + items.link(task.title, index)).join('\n') : 'No tasks.';
    }

    const currentBody: string[] = [];
    if (current) {
        const phaseRef = ref('current_phase', current, { scope: 'private', refType: 'Phase', schema: PhaseSchema });
        currentBody.push(
            '#### ' + phaseRef.link(current.title),
            ...(current.description ? [current.description] : []),
            '##### Pending Tasks',
            taskList('pending_tasks', current.tasks.filter(task => task.status === 'pending')),
            '##### Completed Tasks',
            taskList('completed_tasks', current.tasks.filter(task => task.status === 'completed')),
        );
    } else currentBody.push('No active phase. Add a phase to start.');

    return [
        '# Plan Detail',
        '## ' + planRef.link(plan.title),
        ...(plan.description ? [plan.description] : []),
        '### Completed Phases',
        completed.length ? completed.map((phase, index) => '- ' + completedRef.link(phase.title, index)).join('\n') : 'No completed phases.',
        '### Current Phase',
        ...currentBody,
        '### Upcoming Phases',
        ...(upcoming.length ? upcoming.flatMap((phase, index) => [
            '#### ' + upcomingRef.link(phase.title, index),
            taskList(`upcoming_phase_${index}_tasks`, phase.tasks),
        ]) : ['No upcoming phases.']),
    ].join('\n\n');

}
