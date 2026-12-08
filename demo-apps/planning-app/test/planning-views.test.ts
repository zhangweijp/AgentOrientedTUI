import { createApp, defineViewType, type FrameRef } from '@aotui/sdk';
import { describe, expect, it } from 'vitest';
import { bindAuthor } from '../../../sdk/tests/fixtures/static-tool-cases.mjs';
import { planDetailContent } from '../src/tui/PlanDetailView.js';
import { planListContent } from '../src/tui/PlanListView.js';
import type { Plan } from '../src/types.js';

const currentPlan: Plan = {
    id: 'plan-current-7',
    title: 'Current plan',
    description: 'Plan description',
    phases: [{
        id: 'phase-current-4',
        title: 'Current phase',
        status: 'pending',
        tasks: [{ id: 'task-current-2', title: 'Current task', description: 'Detail-only task description', status: 'pending' }],
    }],
};

async function publishView(content: (ref: FrameRef) => string) {
    const run = bindAuthor({ appId: 'planning_app' });
    try {
        await run.open(createApp({
            app_name: 'planning_app',
            initialize(app) {
                const type = defineViewType({ name: 'Selection', multiplicity: 'single' });
                app.defineViewTypes([type]);
                const result = app.publish(() => [type.frame(({ ref }) => ({ body: content(ref) }))]);
                if (!result.ok) throw new Error(result.issue.message);
            },
        }));
        const publication = run.sample();
        if (!('draft' in publication)) throw new Error(publication.failure.issue.message);
        const { views, refs } = publication.draft;
        return { body: views[0]!.body, refs: Object.values(refs) };
    } finally {
        await run.close();
    }
}

describe('Planning View disclosures', () => {
    it('publishes only plan summaries from the list', async () => {
        const { body: text, refs } = await publishView(ref => planListContent(ref, [currentPlan], currentPlan));
        expect(refs.map(item => item.id)).toEqual(['unfinished_plans', 'active_plan']);

        expect(text).toContain('[Current plan](active_plan:Plan)');
        const { id, title, description } = currentPlan;
        expect(refs[0]!.value).toEqual([{ id, title, description }]);
        expect(refs[1]!.value).toEqual({ id, title, description });
        expect(JSON.stringify(refs)).not.toContain('Detail-only task description');
        expect(refs[1]!.valueSchema).toMatchObject({ required: ['id', 'title', 'description'], additionalProperties: false });
        expect(text).toContain('[Current plan](unfinished_plans[0]:Plan)');
        expect(text).toContain(currentPlan.description);
        expect(text).not.toContain(currentPlan.id);
    });

    it('publishes flat summaries with business IDs and task descriptions on the detail', async () => {
        const { body: text, refs } = await publishView(ref => planDetailContent(ref, currentPlan));
        const phase = currentPlan.phases[0]!;

        expect(text).toContain('[Current plan](plan_detail_current:Plan)');
        expect(text).toContain('[Current phase](current_phase:Phase)');
        expect(refs.find(item => item.id === 'plan_detail_current')!.value).toEqual({
            id: currentPlan.id, title: currentPlan.title, description: currentPlan.description,
        });
        expect(refs.find(item => item.id === 'current_phase')!.value).toEqual({
            id: phase.id, title: phase.title, description: '', status: phase.status,
        });
        expect(refs.find(item => item.id === 'pending_tasks')!.value).toEqual(phase.tasks);
        expect(text).toContain('[Current task](pending_tasks[0]:Task)');
        expect(text).not.toContain(currentPlan.id);
        expect(text).not.toContain(phase.id);
        expect(text).not.toContain(phase.tasks[0]!.id);
    });

    it('does not publish or display placeholder object references when no object exists', async () => {
        const list = await publishView(ref => planListContent(ref, [], null));
        const detail = await publishView(ref => planDetailContent(ref, { ...currentPlan, phases: [] }));
        expect(list.body).toContain('No active plan.');
        expect(list.body).not.toContain('](active_plan');
        expect(list.refs.map(item => item.id)).toEqual(['unfinished_plans']);
        expect(detail.body).toContain('No active phase.');
        expect(detail.body).not.toContain('](current_phase');
        expect(detail.refs.map(item => item.id)).toEqual(['plan_detail_current', 'completed_phases', 'upcoming_phases']);
    });
});
