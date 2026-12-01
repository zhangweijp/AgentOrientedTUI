import Type from 'typebox';
import type { FrameRef } from '@aotui/sdk';
import type { Plan } from '../types.js';
import { PlanSchema } from './ref-schemas.js';

const PlanList = Type.Array(PlanSchema);

export function planListContent(ref: FrameRef, plans: Plan[], activePlan: Plan | null): string {
    const unfinishedPlans = plans.filter(plan => !plan.phases.length || plan.phases.some(phase => phase.status !== 'completed'));
    const unfinished = ref('unfinished_plans', unfinishedPlans, { scope: 'private', itemType: 'Plan', schema: PlanList });
    let active = 'No active plan.';
    if (activePlan) {
        const selected = ref('active_plan', activePlan, { scope: 'private', refType: 'Plan', schema: PlanSchema });
        active = '## Active Plan\n\n' + selected.link(activePlan.title);
    }
    return [
        '# Plan List',
        'Only one plan can be open at a time.',
        active,
        '## Unfinished Plans',
        ...(unfinishedPlans.length ? [unfinishedPlans.map((plan, index) => {
            const completed = plan.phases.filter(phase => phase.status === 'completed').length;
            return [
                '- **' + unfinished.link(plan.title, index) + '**',
                `  Phases completed: ${completed}/${plan.phases.length}`,
                ...(plan.description ? ['  ' + plan.description] : []),
            ].join('\n');
        }).join('\n')] : ['No unfinished plans.']),
    ].join('\n\n');
}
