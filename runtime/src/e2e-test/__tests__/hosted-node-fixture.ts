import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { JsonObject, RefSlot } from '@aotui/core';
import { build } from 'esbuild';
import { expect } from 'vitest';
import type { AppObservation, IDesktop, RunningApp, Turn, WaitOptions } from '../../index.js';
import { executionHostFixture } from '../../engine/app/__tests__/execution-host-fixture.js';

export { authorSdk } from '../../engine/app/__tests__/execution-host-fixture.js';

export async function hostedNodeFixture() {
    const worker = await executionHostFixture();
    try {
        const entry = join(dirname(worker.workerFile), '../adapters/test-runtime.js');
        await build({
            entryPoints: [fileURLToPath(new URL('../../index.ts', import.meta.url))], outfile: entry,
            bundle: true, platform: 'node', format: 'esm', packages: 'external',
        });
        const runtimeEntry = pathToFileURL(entry).href;
        const { createRuntime, createDesktopId }: Pick<typeof import('../../index.js'), 'createRuntime' | 'createDesktopId'> =
            await import(runtimeEntry);
        return { createRuntime, createDesktopId, runtimeEntry, app: worker.app, remove: worker.remove };
    } catch (error) {
        await worker.remove();
        throw error;
    }
}

export async function observeOne<App>(turn: Turn<App>, app: App) {
    const result = await turn.observe([app]);
    return result.status === 'observed' ? result.apps[0]! : result;
}

export async function inspectObservation<App>(owner: { beginTurn(): Turn<App> }, app: App) {
    const turn = owner.beginTurn();
    try { return await observeOne(turn, app); }
    finally { expect(turn.release()).toEqual([]); }
}

export function selection(snapshot: AppObservation) {
    return {
        appId: snapshot.appId, instanceId: snapshot.instanceId,
        views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })),
        closeViewIds: snapshot.views.filter(view => view.canClose).map(view => view.id),
    };
}

export async function adopt(desktop: IDesktop, app: RunningApp) {
    const turn = desktop.beginTurn();
    try {
        const observed = await observeOne(turn, app);
        if (observed.status !== 'observed') throw new Error(observed.issue.message, { cause: observed.issue });
        const snapshot = observed.observation;
        const result = turn.adopt({ apps: [selection(snapshot)] });
        if (result.status !== 'adopted') throw new Error(result.issue.message, { cause: result.issue });
        expect(result.cleanupIssues).toEqual([]);
        return { turn, snapshot };
    } finally { if (!turn.isCurrent) expect(turn.release()).toEqual([]); }
}

export function invoke(turn: Turn<never>, snapshot: AppObservation, toolName: string, invocationId: string, args: JsonObject = {}, wait?: WaitOptions, refSlots?: readonly RefSlot[]) {
    const tool = snapshot.tools.find(candidate => candidate.name === toolName);
    if (!tool) throw new Error('Expected sampled Tool ' + toolName);
    const receivers = snapshot.views.filter(view => view.toolIds.includes(tool.id));
    if (receivers.length !== 1) throw new Error('Expected one receiving View for ' + toolName);
    return turn.invoke({
        kind: 'tool', appId: snapshot.appId, invocationId, toolId: tool.id, viewId: receivers[0]!.id, args,
        ...(refSlots && { refSlots }),
    }, wait);
}
