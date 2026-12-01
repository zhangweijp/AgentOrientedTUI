import { beforeAll, describe, expect, it } from 'vitest';
import * as producer from '@aotui/core/producer';
import type { TUIAppFactory } from '@aotui/sdk';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindAuthor } from '../../../sdk/tests/fixtures/static-tool-cases.mjs';
import { createPlanningService } from '../src/core/planning-service.js';

describe('planning app factory', () => {
    let PlanningAppFactory: TUIAppFactory;

    beforeAll(async () => {
        PlanningAppFactory = (await import('../src/tui/index.js')).default;
    });

    it('exposes canonical app_name metadata', () => {
        expect(PlanningAppFactory.app_name).toBe('planning_app');
    });

    it('reports the first projection rejection after a saved plan and leaves it visible to the next observation', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'aotui-planning-commit-'));
        const planningDbPath = join(dir, 'planning.sqlite');
        const desktopId = 'test-desktop';
        const disk = createPlanningService(planningDbPath);
        const run = bindAuthor(producer, { appId: 'planning_app', desktopId, launchConfig: { planningDbPath } });
        let rejectNext = false;
        try {
            await PlanningAppFactory.initialize({
                ...run.context,
                publishFrame(build) {
                    if (!rejectNext) return run.context.publishFrame(build);
                    rejectNext = false;
                    return run.context.publishFrame(() => {
                        const frame = build();
                        return { views: [...frame.views, frame.views[0]!] };
                    });
                },
            });
            const first = run.projection.nextPublication();
            if (!('draft' in first)) throw new Error(first.failure.issue.message);
            const list = first.draft.views.find(view => view.id === 'plan_list')!;
            const create = Object.values(first.draft.tools).find(tool => tool.name === 'create_plan')!;

            rejectNext = true;
            const receipt = await run.registry.invokeTypeTool(create,
                { viewId: list.id, viewInstanceId: list.viewInstanceId }, { title: 'Saved despite rejection' }, first.draft.viewContexts?.[list.id]);
            const current = run.projection.nextPublication();
            if (!('failure' in current)) throw new Error('The failed publication was replaced');
            expect(receipt).toMatchObject({ status: 'completed', result: { success: true, data: {
                planCreated: true, selectionSaved: false, selectionOpened: false,
                projectionIssue: { code: current.failure.issue.code },
            } } });
            expect(run.registry.getView('plan_detail')).toBeUndefined();
            expect((await disk.getPlans(desktopId)).map(plan => plan.title)).toEqual(['Saved despite rejection']);
            expect(await disk.getActivePlanId(desktopId)).toBeNull();
        } finally {
            disk.close();
            await run.close();
            await rm(dir, { recursive: true, force: true });
        }
    });
});
