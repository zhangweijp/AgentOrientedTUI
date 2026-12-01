import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { inspectObservation, observeOne } from './__tests__/hosted-node-fixture.js';
import { createRuntime } from '../facades/facades.js';
import type { AppExecutionBackend, AppExecutionProjection, ExecutionViewType } from '../spi/runtime/execution-backend.js';

const raw = fileURLToPath(new URL('./fixtures/neutral-raw.py', import.meta.url));
const vectors: { viewTypes: ExecutionViewType[]; frame: AppExecutionProjection } =
    JSON.parse(await readFile(new URL('../../examples/app-protocol-v4-vectors.json', import.meta.url), 'utf8'));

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
        const observed = await inspectObservation(desktop, app);
        expect(observed).toMatchObject({ status: 'observed', observation: { views: [
            { id: 'guide', type: 'Guide', name: 'guide', viewInstanceId: 'm:1', static: true, canClose: false, toolIds: [] },
            { id: 'work', type: 'Workspace', name: 'Work', viewInstanceId: 'm:2', canClose: false },
        ] } });
        if (observed.status !== 'observed') throw new Error('Expected a complete sample.');
        expect(observed.observation.views[0].body === staticText).toBe(true);
        expect(observed.observation.tools.map(tool => tool.name)).toEqual(['touch']);
    } finally { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
}, 15000);

it.each([
    ['static-body', 'SNAPSHOT_INVALID'], ['static-ref', 'SNAPSHOT_INVALID'],
    ['wrong-static-id', 'SNAPSHOT_INVALID'], ['wrong-type', 'SNAPSHOT_INVALID'],
    ['missing-context', 'SNAPSHOT_INVALID'], ['bad-context', 'SNAPSHOT_INVALID'], ['static-context', 'SNAPSHOT_INVALID'],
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
        expect(await inspectObservation(desktop, app)).toMatchObject({ status: 'rejected', issue: { code: 'APP_PROTOCOL_INVALID' } });
    } finally { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
});

it.each([
    ['private-malformed', 'SNAPSHOT_SERIALIZATION_ERROR', '$.frame.views[1].context'],
    ['private-capacity', 'SNAPSHOT_CAPACITY', '$.views[1].context'],
    ['tool-pressure', 'SNAPSHOT_CAPACITY', '$.frame.views[2].tools'],
] as const)('localizes real Command %s diagnostics after its business operation', async (mode, code, path) => {
    const runtime = createRuntime({ worker: { timeoutMs: 5000 } });
    const folder = await mkdtemp(join(tmpdir(), 'aotui-command-context-'));
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'seal', name: 'seal', command: ['python3', '-u', raw, mode], config: { folder } });
        const app = await desktop.openApp('seal');
        const turn = desktop.beginTurn();
        const first = await observeOne(turn, app);
        if (first.status !== 'observed') throw new Error(first.issue.message);
        const snapshot = first.observation;
        const adopted = turn.adopt({ apps: [{
            appId: snapshot.appId, instanceId: snapshot.instanceId,
            viewIds: snapshot.views.map(view => view.id), toolIds: snapshot.tools.map(tool => tool.id),
            refs: [{ viewId: 'work', refId: 'text' }], closeViewIds: [],
        }] });
        if (adopted.status !== 'adopted') throw new Error(adopted.issue.message);
        const touch = (invocationId: string) => turn.invoke({ kind: 'tool', appId: app.appId,
            toolId: snapshot.tools[0]!.id, invocationId, input: {} });
        const receipt = await touch('write-once');
        expect(receipt).toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
        const preview = await app.preview();
        const observed = await inspectObservation(desktop, app);
        const issue = { code, path };
        expect(preview).toMatchObject({ status: 'rejected', issue });
        expect(observed).toMatchObject({ status: 'rejected', issue });
        expect(desktop.listApps()).toMatchObject([{ status: 'running', issue }]);
        if (mode !== 'tool-pressure') {
            const diagnostic = JSON.stringify([receipt, preview, observed, desktop.listApps()]);
            expect(diagnostic).not.toContain('PRIVATE_CONTEXT_COMMAND_KEY');
            expect(diagnostic).not.toContain('PRIVATE_CONTEXT_COMMAND_VALUE');
        }
        expect(turn.inspectRef('$ref.seal.work.text', 'value')).toEqual({ status: 'ready', value: 'pre-fault-ref' });
        expect(await touch('write-once')).toEqual(receipt);
        expect(await readFile(join(folder, 'writes'), 'utf8')).toBe('1');
        expect(await touch('repair')).toMatchObject({ status: 'completed', result: { success: true } });
        expect(await app.preview()).toMatchObject({ status: 'previewed', views: expect.arrayContaining([
            expect.objectContaining({ id: 'work', viewInstanceId: 'm:2' }),
        ]) });
        if (mode === 'tool-pressure') {
            const recovered = await inspectObservation(desktop, app);
            if (recovered.status !== 'observed') throw new Error(recovered.issue.message);
            const view = recovered.observation.views.find(value => value.id === 'large');
            expect(view?.viewInstanceId).toBe('m:3');
            expect(view?.toolIds).toEqual([]);
        }
        expect(turn.release()).toEqual([]);
    } finally {
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
}, 15000);

it.each(['parser-depth', 'parser-density'])('rejects real Command %s before JSON.parse', async mode => {
    const runtime = createRuntime({ worker: { timeoutMs: 5000 } });
    const parse = JSON.parse;
    let parsedProbe = false;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((source, reviver) => {
        if (typeof source === 'string' && source.startsWith('{"_allocation_probe":')) parsedProbe = true;
        return parse(source, reviver);
    });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'seal', name: 'seal', command: ['python3', '-u', raw, mode] });
        await expect(desktop.openApp('seal')).rejects.toMatchObject({ code: 'INSTALL_FAILED', cause: {
            code: 'APP_PROTOCOL_INVALID', cause: { message: 'Invalid App command JSON-Lines packet.' },
        }, closeReport: { resourcesReleased: true } });
        expect(parsedProbe).toBe(false);
        expect(desktop.listApps()).toMatchObject([{ status: 'registered' }]);
    } finally {
        spy.mockRestore();
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
    }
}, 15000);

it('guards a real Command line without treating quoted punctuation or escaped quotes as structure', async () => {
    const runtime = createRuntime({ worker: { timeoutMs: 5000 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'seal', name: 'seal', command: ['python3', '-u', raw, 'parser-quoted'] });
        const app = await desktop.openApp('seal');
        const observed = await inspectObservation(desktop, app);
        if (observed.status !== 'observed') throw new Error(observed.issue.message);
        const body = '['.repeat(170) + ('\\' + '"[,]{:}雪🙂').repeat(180_000) + '\\';
        expect(observed.observation.views.find(view => view.id === 'work')?.body === body).toBe(true);
    } finally { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
}, 15000);

it.each([[16 * 1024 * 1024, false], [16 * 1024 * 1024, true], [4096, false], [4096, true]] as const)(
    'checks actual command line bytes at the configured %i-byte boundary (over limit %s)', async (limit, over) => {
    const runtime = createRuntime({ worker: { timeoutMs: 3000, commandMaxLineBytes: limit } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'seal', name: 'seal', command: [
            'python3', '-u', raw, over ? 'line-over-boundary' : 'line-at-boundary', String(limit),
        ] });
        const opening = desktop.openApp('seal');
        if (over) {
            await expect(opening).rejects.toMatchObject({ code: 'INSTALL_FAILED',
                cause: { code: 'APP_PROTOCOL_INVALID', message: expect.stringContaining('exceeds ' + limit + ' bytes') },
                closeReport: { resourcesReleased: true },
            });
            expect(desktop.listApps()).toMatchObject([{ status: 'registered' }]);
        } else {
            const app = await opening;
            expect(await app.preview()).toMatchObject({ status: 'previewed' });
        }
    } finally { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
});
