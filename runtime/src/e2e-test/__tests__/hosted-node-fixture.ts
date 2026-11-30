import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { JsonObject } from '@aotui/core';
import { build } from 'esbuild';
import { expect } from 'vitest';
import type { AppSnapshot, IDesktop, RunningApp, Turn, WaitOptions } from '../../index.js';
import { executionHostFixture } from '../../engine/app/__tests__/execution-host-fixture.js';

export { authorSdk } from '../../engine/app/__tests__/execution-host-fixture.js';

export async function hostedNodeFixture() {
    const worker = await executionHostFixture();
    try {
        const entry = join(dirname(worker.workerFile), '../facades/facades.js');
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

export async function observe(app: RunningApp): Promise<AppSnapshot> {
    const result = await app.observe();
    if (result.status !== 'observed') throw new Error(result.issue.message, { cause: result.issue });
    return result.snapshot;
}

export function selection(snapshot: AppSnapshot) {
    return {
        snapshot,
        viewIds: snapshot.views.map(view => view.id),
        toolIds: snapshot.tools.map(tool => tool.id),
        refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })),
        closeViewIds: snapshot.views.filter(view => view.canClose).map(view => view.id),
    };
}

export async function adopt(desktop: IDesktop, app: RunningApp) {
    const snapshot = await observe(app);
    try {
        const result = desktop.adoptTurn({ apps: [selection(snapshot)] });
        if (result.status !== 'adopted') throw new Error(result.issue.message, { cause: result.issue });
        expect(result.cleanupIssues).toEqual([]);
        return { turn: result.turn, snapshot };
    } finally { expect(snapshot.release()).toEqual([]); }
}

export function invoke(turn: Turn, snapshot: AppSnapshot, toolName: string, invocationId: string, input: JsonObject = {}, wait?: WaitOptions) {
    const tool = snapshot.tools.find(candidate => candidate.name === toolName);
    if (!tool) throw new Error('Expected sampled Tool ' + toolName);
    return turn.invoke({ kind: 'tool', appId: snapshot.appId, invocationId, toolId: tool.id, input }, wait);
}
