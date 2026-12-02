import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { CreateAppConfig, TUIAppFactory } from '@aotui/sdk';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindAuthor } from '../../../sdk/tests/fixtures/static-tool-cases.mjs';
import { createPlanningService } from '../src/core/planning-service.js';

const publication = vi.hoisted(() => ({ rejectNext: false }));
vi.mock('@aotui/sdk', async importOriginal => {
    const sdk = await importOriginal<typeof import('@aotui/sdk')>();
    return { ...sdk, createApp(config: CreateAppConfig) {
        return sdk.createApp({ ...config, initialize(app) {
            return config.initialize({ ...app, publish(build) {
                if (!publication.rejectNext) return app.publish(build);
                publication.rejectNext = false;
                return app.publish(() => {
                    const frames = build();
                    return [...frames, frames[0]!];
                });
            } });
        } });
    } };
});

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
        const run = bindAuthor({ appId: 'planning_app', desktopId, launchConfig: { planningDbPath } });
        try {
            await run.open(PlanningAppFactory);
            const first = run.sample();
            if (!('draft' in first)) throw new Error(first.failure.issue.message);
            const list = first.draft.views.find(view => view.id === 'plan_list')!;
            const create = Object.values(first.draft.tools).find(tool => tool.name === 'create_plan')!;

            publication.rejectNext = true;
            const receipt = await run.invokeTool(create,
                { viewId: list.id, viewInstanceId: list.viewInstanceId }, { title: 'Saved despite rejection' }, first.draft.viewContexts?.[list.id]);
            const current = run.sample();
            if (!('failure' in current)) throw new Error('The failed publication was replaced');
            expect(receipt).toMatchObject({ status: 'completed', result: { success: true, data: {
                planCreated: true, selectionSaved: false, selectionOpened: false,
                projectionIssue: { code: current.failure.issue.code },
            } } });
            expect((await disk.getPlans(desktopId)).map(plan => plan.title)).toEqual(['Saved despite rejection']);
            expect(await disk.getActivePlanId(desktopId)).toBeNull();
        } finally {
            disk.close();
            await run.close();
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('replaces the actual PlanDetail opening when a different plan becomes active', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'aotui-planning-key-'));
        const run = bindAuthor({ appId: 'planning_app', launchConfig: { planningDbPath: join(dir, 'planning.sqlite') } });
        try {
            await run.open(PlanningAppFactory);
            const create = async (title: string) => {
                const { draft } = run.sample();
                const list = draft.views.find(view => view.id === 'plan_list')!;
                const tool = Object.values(draft.tools).find(tool => tool.name === 'create_plan')!;
                return run.invokeTool(tool, { viewId: list.id, viewInstanceId: list.viewInstanceId }, { title }, draft.viewContexts[list.id]);
            };
            const first = await create('First plan');
            expect(first).toMatchObject({ status: 'completed', result: { success: true } });
            const previous = run.sample().draft;
            const detail = previous.views.find(view => view.id === 'plan_detail')!;
            const plan = { id: previous.viewContexts.plan_detail.planId, title: 'First plan', phases: [] };
            const tool = Object.values(previous.tools).find(tool => tool.name === 'add_phase')!;
            expect(await create('Second plan')).toMatchObject({ status: 'completed', result: { success: true } });
            const current = run.sample().draft.views.find(view => view.id === detail.id)!;
            expect(current.body).toContain('Second plan');
            expect(current.viewInstanceId).not.toBe(detail.viewInstanceId);
            expect(await run.invokeTool(tool, { viewId: detail.id, viewInstanceId: detail.viewInstanceId },
                { plan, title: 'Late phase' }, previous.viewContexts[detail.id])).toMatchObject({
                status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' },
            });
        } finally {
            await run.close();
            await rm(dir, { recursive: true, force: true });
        }
    });
});
