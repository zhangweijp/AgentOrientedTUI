import * as producer from '@aotui/core/producer';
import { createApp, createView, defineViewType, type FrameRef } from '@aotui/sdk';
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
        tasks: [{ id: 'task-current-2', title: 'Current task', status: 'pending' }],
    }],
};

async function publishView(content: (ref: FrameRef) => string) {
    const run = bindAuthor(producer, { appId: 'planning_app' });
    try {
        await createApp({
            app_name: 'planning_app',
            initialize(app) {
                const type = defineViewType({ name: 'Selection', multiplicity: 'single' });
                app.defineViewTypes([type]);
                const view = createView(type);
                const result = app.publish(() => [view.frame(({ ref }) => ({ body: content(ref) }))]);
                if (!result.ok) throw new Error(result.issue.message);
            },
        }).initialize(run.context);
        const publication = run.projection.nextPublication();
        if (!('draft' in publication)) throw new Error(publication.failure.issue.message);
        const { views, refs } = publication.draft as producer.PreparedAppSnapshotDraft;
        return { body: views[0]!.body, refs: Object.values(refs) };
    } finally {
        await run.close();
    }
}

describe('Planning View object selection', () => {
    it('shows complete Plan Refs and descriptions without internal IDs', async () => {
        const { body: text, refs } = await publishView(ref => planListContent(ref, [currentPlan], currentPlan));
        expect(refs.map(item => item.id)).toEqual(['unfinished_plans', 'active_plan']);

        expect(text).toContain('[Current plan](active_plan)');
        expect(refs[0]).toMatchObject({ scope: 'private', itemType: 'Plan', target: { payload: [currentPlan] } });
        expect(refs[1]).toMatchObject({ scope: 'private', refType: 'Plan', target: { payload: currentPlan } });
        expect(text).toContain('[Current plan](unfinished_plans[0])');
        expect(text).toContain(currentPlan.description);
        expect(text).not.toContain(currentPlan.id);
    });

    it('shows complete Plan, Phase and Task Refs without requiring business IDs', async () => {
        const { body: text, refs } = await publishView(ref => planDetailContent(ref, currentPlan));
        const phase = currentPlan.phases[0]!;

        expect(text).toContain('[Current plan](plan_detail_current)');
        expect(text).toContain('[Current phase](current_phase)');
        expect(refs.find(item => item.id === 'plan_detail_current')).toMatchObject({ scope: 'private', refType: 'Plan', target: { payload: currentPlan } });
        expect(refs.find(item => item.id === 'current_phase')).toMatchObject({ scope: 'private', refType: 'Phase', target: { payload: phase } });
        expect(refs.find(item => item.id === 'pending_tasks')).toMatchObject({ scope: 'private', itemType: 'Task', target: { payload: phase.tasks } });
        expect(text).toContain('[Current task](pending_tasks[0])');
        expect(text).not.toContain(currentPlan.id);
        expect(text).not.toContain(phase.id);
        expect(text).not.toContain(phase.tasks[0]!.id);
    });

    it('does not publish or display placeholder object references when no object exists', async () => {
        const list = await publishView(ref => planListContent(ref, [], null));
        const detail = await publishView(ref => planDetailContent(ref, { ...currentPlan, phases: [] }));
        expect(list.body).toContain('No active plan.');
        expect(list.body).not.toContain('](active_plan)');
        expect(list.refs.map(item => item.id)).toEqual(['unfinished_plans']);
        expect(detail.body).toContain('No active phase.');
        expect(detail.body).not.toContain('](current_phase)');
        expect(detail.refs.map(item => item.id)).toEqual(['plan_detail_current', 'completed_phases', 'upcoming_phases']);
    });
});
