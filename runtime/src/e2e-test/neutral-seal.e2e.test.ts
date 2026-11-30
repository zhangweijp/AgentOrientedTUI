import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createRuntime } from '../facades/facades.js';
import type { AppExecutionBackend, AppExecutionProjection, ExecutionViewType } from '../spi/runtime/execution-backend.js';

const raw = fileURLToPath(new URL('./fixtures/neutral-raw.py', import.meta.url));
const vectors: { viewTypes: ExecutionViewType[]; frame: AppExecutionProjection } =
    JSON.parse(await readFile(new URL('../../examples/app-protocol-v3-vectors.json', import.meta.url), 'utf8'));

function custom(frame: AppExecutionProjection, viewTypes: readonly ExecutionViewType[]): AppExecutionBackend {
    return {
        start(launch, emit) {
            const id = { appId: launch.appId, instanceId: launch.instanceId };
            function exit() {
                emit({ kind: 'channelEnded' });
                emit({ kind: 'exited' });
            }
            return {
                send(req) {
                    const reply = { kind: 'reply' as const, id: req.id, ...id };
                    if (req.kind === 'initialize') emit({ ...reply, status: 'ready' });
                    else if (req.kind === 'open') emit({ ...reply, status: 'done', frame, viewTypes });
                    else if (req.kind === 'observe') emit({ ...reply, status: 'done', frame });
                    else if (req.kind === 'stop') emit({ ...reply, status: 'done' });
                    else if (req.kind === 'close') {
                        emit({ ...reply, status: 'done', cleanup: { status: 'not-required' } });
                        exit();
                    }
                },
                terminate: exit,
            };
        },
    };
}

it.each(['command', 'custom'] as const)('%s restores static text from the same sealed declaration shape', async kind => {
    const staticText = 'x'.repeat(1024 * 1024);
    const viewTypes = [{ name: 'Guide', id: 'guide', staticText }, vectors.viewTypes[1]];
    const runtime = createRuntime({ executionBackends: { custom: custom(vectors.frame, viewTypes) }, worker: { timeoutMs: 5000 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'seal', name: 'seal',
            ...(kind === 'command' ? { command: ['python3', '-u', raw, 'long-static'] } : { backend: 'custom' }) });
        const app = await desktop.openApp('seal');
        const observed = await app.observe();
        expect(observed).toMatchObject({ status: 'observed', snapshot: { views: [
            { id: 'guide', type: 'Guide', name: 'guide', viewInstanceId: 'm:1', static: true, canClose: false, toolIds: [] },
            { id: 'work', type: 'Workspace', name: 'Work', viewInstanceId: 'm:2', canClose: false },
        ] } });
        if (observed.status !== 'observed') throw new Error('Expected a complete sample.');
        try {
            expect(observed.snapshot.views[0].body === staticText).toBe(true);
            expect(observed.snapshot.tools.map(tool => tool.name)).toEqual(['touch']);
        } finally { expect(observed.snapshot.release()).toEqual([]); }
    } finally { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
}, 15000);

it.each([
    ['static-body', 'SNAPSHOT_INVALID'], ['static-ref', 'SNAPSHOT_INVALID'],
    ['wrong-static-id', 'SNAPSHOT_INVALID'], ['wrong-type', 'SNAPSHOT_INVALID'],
    ['oversized', 'SNAPSHOT_CAPACITY'], ['oversized-static', 'SNAPSHOT_CAPACITY'],
    ['expanded-static-over-budget', 'SNAPSHOT_CAPACITY'],
] as const)('rejects real external %s frames at actual first-frame acceptance', async (mode, code) => {
    const runtime = createRuntime({ worker: { timeoutMs: 5000 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'seal', name: 'seal', command: ['python3', '-u', raw, mode] });
        await expect(desktop.openApp('seal')).rejects.toMatchObject({
            code: 'INSTALL_FAILED', cause: { code }, closeReport: { resourcesReleased: true },
        });
        expect(desktop.listApps()).toMatchObject([{ installationId: 'seal', status: 'registered' }]);
    } finally { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
}, 15000);

it('rejects repeated declarations even when the first sealed table and body are unchanged', async () => {
    const runtime = createRuntime({ worker: { timeoutMs: 3000 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'seal', name: 'seal', command: ['python3', '-u', raw, 'duplicate-declarations'] });
        const app = await desktop.openApp('seal');
        expect(await app.observe()).toMatchObject({ status: 'rejected', issue: { code: 'APP_PROTOCOL_INVALID' } });
    } finally { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
});

it.each([false, true])('checks actual command line bytes independently of the logical frame (over limit %s)', async over => {
    const runtime = createRuntime({ worker: { timeoutMs: 3000 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'seal', name: 'seal', command: [
            'python3', '-u', raw, over ? 'line-over-boundary' : 'line-at-boundary',
        ] });
        const opening = desktop.openApp('seal');
        if (over) {
            await expect(opening).rejects.toMatchObject({ code: 'INSTALL_FAILED',
                cause: { code: 'APP_PROTOCOL_INVALID', message: expect.stringContaining('exceeds 16 MiB') },
                closeReport: { resourcesReleased: true },
            });
            expect(desktop.listApps()).toMatchObject([{ status: 'registered' }]);
        } else {
            const app = await opening;
            expect(await app.preview()).toMatchObject({ status: 'previewed' });
        }
    } finally { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
});
