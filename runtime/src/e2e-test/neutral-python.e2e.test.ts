import { readFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { AppObservation, JsonObject, Turn } from '@aotui/core';
import { observeOne, selection } from './__tests__/hosted-node-fixture.js';
import { localCommandBackend } from '../transport/local-command-backend.js';
import { startExecutionBackend, type TransportEvent } from '../transport/execution-transport.js';
import { readRuntimeProtocolIssue } from '../transport/initialization-error.js';
import { createRuntime } from '../index.js';
import { createAppId, createDesktopId } from '../spi/core/id-factory.js';
import type { IDesktop, RunningApp } from '../spi/runtime/kernel.interface.js';
import type { AppExecutionRequest, ExecutionReply } from '../spi/runtime/execution-backend.js';

const program = fileURLToPath(new URL('../../examples/python-files.py', import.meta.url));
const raw = fileURLToPath(new URL('./fixtures/neutral-raw.py', import.meta.url));
const vectors = JSON.parse(await readFile(new URL('../../examples/app-protocol-v8-vectors.json', import.meta.url), 'utf8'));
const completed = { status: 'completed', admitted: true, result: { success: true } };

async function fileFolder() {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-command-v6-'));
    await writeFile(join(folder, 'A.txt'), 'Original A');
    await writeFile(join(folder, 'B.txt'), 'Original B');
    return folder;
}

async function adopt(desktop: IDesktop, ...apps: RunningApp[]) {
    const turn = desktop.beginTurn();
    try {
        const observed = await turn.observe(apps);
        if (observed.status !== 'observed') throw new Error(JSON.stringify(observed));
        const snapshots = observed.apps.map(result => {
            if (result.status !== 'observed') throw new Error(JSON.stringify(result));
            return result.observation;
        });
        const adopted = turn.adopt({ apps: snapshots.map(selection) });
        if (adopted.status !== 'adopted') throw new Error(JSON.stringify(adopted));
        expect(adopted.cleanupIssues).toEqual([]);
        return { turn, snapshots };
    } finally {
        if (!turn.isCurrent) expect(turn.release()).toEqual([]);
    }
}

function invoke(turn: Turn<never>, snapshot: AppObservation, name: string, invocationId: string, args: JsonObject, viewId?: string, refSlots?: readonly string[]) {
    const tool = snapshot.tools.find(item => item.name === name);
    if (!tool) throw new Error('Missing ' + name);
    const resolvedViewId = viewId ?? snapshot.views.find(view => view.toolIds.includes(tool.id))?.id;
    if (!resolvedViewId) throw new Error('Missing receiver for ' + name);
    return turn.invoke({ kind: 'tool', appId: snapshot.appId, toolId: tool.id, viewId: resolvedViewId, invocationId, args, ...(refSlots && {refSlots}) });
}

it('uses real Python file openings, original Ref grants, permission checks and flat receipts', async () => {
    const folder = await fileFolder();
    const runtime = createRuntime({ worker: { timeoutMs: 2500 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'files', name: 'files', command: ['python3', '-u', program], config: { folder } });
        const app = await desktop.openApp('files');
        expect(await app.preview()).toMatchObject({ status: 'previewed', views: [{ id: 'directory' }] });
        const { turn: directory, snapshots: [initial] } = await adopt(desktop, app);
        expect(initial.tools.some(tool => tool.name === 'edit')).toBe(false);
        expect(await invoke(directory, initial, 'open_file', 'open-a', { name: 'A.txt' })).toMatchObject(completed);
        expect(await invoke(directory, initial, 'open_file', 'open-b', { name: 'B.txt' })).toMatchObject(completed);

        expect(directory.release()).toEqual([]);
        const { turn, snapshots: [both] } = await adopt(desktop, app);
        const a = both.views.find(view => view.name === 'A.txt')!;
        const b = both.views.find(view => view.name === 'B.txt')!;
        const originalRef = app.appId + '.' + a.id + '.content';
        expect(both.tools.filter(tool => tool.name === 'edit')).toHaveLength(1);
        expect(await invoke(turn, both, 'disable_a', 'disable-a', {})).toMatchObject(completed);
        expect(await invoke(turn, both, 'edit', 'denied-edit', { text: 'Invalid edit' }, a.id)).toMatchObject({
            status: 'completed', admitted: true, result: { success: false, error: { code: 'FILE_READ_ONLY' } },
        });
        expect(await turn.invoke({ kind: 'closeView', appId: app.appId, invocationId: 'close-a', viewId: a.id })).toMatchObject(completed);
        expect(turn.inspectRef(originalRef, 'value')).toEqual({ status: 'ready', value: 'Original A' });
        const copied = await invoke(turn, both, 'edit', 'copy-a-to-b', { text: originalRef }, b.id, ['text']);
        expect(copied).toMatchObject({ ...completed, appId: app.appId, instanceId: app.instanceId, turnId: turn.id, invocationId: 'copy-a-to-b' });
        expect(await desktop.readReceipt({ appId: app.appId, instanceId: app.instanceId, turnId: turn.id, invocationId: 'copy-a-to-b' })).toEqual(copied);
        expect(await invoke(turn, both, 'edit', 'copy-a-to-b', { text: originalRef }, b.id, ['text'])).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await readFile(join(folder, 'B.txt'), 'utf8')).toBe('Original A');
        expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('Original A');

        expect(turn.release()).toEqual([]);
        const { turn: latest, snapshots: [beforeReplacement] } = await adopt(desktop, app);
        await writeFile(join(folder, 'replacement'), 'Original A');
        await rename(join(folder, 'replacement'), join(folder, 'B.txt'));
        expect(await invoke(latest, beforeReplacement, 'edit', 'external-replace', { text: 'Invalid edit' }, b.id)).toMatchObject({
            status: 'completed', admitted: true, result: { success: false, error: { code: 'FILE_CHANGED' } },
        });
        expect(await latest.invoke({ kind: 'closeView', appId: app.appId, invocationId: 'close-b', viewId: b.id })).toMatchObject(completed);
        expect(await invoke(latest, beforeReplacement, 'open_file', 'reopen-b', { name: 'B.txt' })).toMatchObject({
            ...completed, result: { success: true, data: { view_id: 'doc_4' } },
        });
        expect(await invoke(latest, beforeReplacement, 'edit', 'old-b', { text: 'Invalid edit' }, b.id)).toMatchObject({
            status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' },
        });
        expect(await readFile(join(folder, 'B.txt'), 'utf8')).toBe('Original A');
        expect((await app.beginClose().completion)).toMatchObject({ ok: true, resourcesReleased: true });
        expect(latest.release()).toEqual([]);
    } finally {
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
});

it('separates a healthy Python Commit from transport admission and keeps the original Turn usable', async () => {
    const folder = await fileFolder();
    const runtime = createRuntime({ worker: { timeoutMs: 5000 } });
    try {
        const file = join(folder, 'A.txt');
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'files', name: 'files', command: ['python3', '-u', program], config: { folder } });
        const app = await desktop.openApp('files');
        const { turn: directory, snapshots: [initial] } = await adopt(desktop, app);
        expect(await invoke(directory, initial, 'open_file', 'measure-open', { name: 'A.txt' })).toMatchObject(completed);
        expect(directory.release()).toEqual([]);
        const { turn, snapshots: [small] } = await adopt(desktop, app);
        const opening = small.views.find(view => view.name === 'A.txt')!;
        const address = small.appId + '.' + opening.id + '.content';
        expect(turn.inspectRef(address, 'value')).toEqual({ status: 'ready', value: 'Original A' });

        const larger = 'x'.repeat(Math.floor(4.5 * 1024 * 1024));
        await writeFile(file, larger);
        expect(await invoke(turn, small, 'reload_a', 'above-old-frame', {})).toMatchObject(completed);
        const observed = await app.preview();
        if (observed.status !== 'previewed') throw new Error(JSON.stringify(observed));
        const view = observed.views.find(candidate => candidate.id === opening.id);
        expect(view?.viewInstanceId).toBe(opening.viewInstanceId);
        expect(view?.body.length).toBeGreaterThan(larger.length);
        expect(observed.views).not.toContainEqual(expect.objectContaining({ context: expect.anything() }));

        await writeFile(file, 'y'.repeat(9 * 1024 * 1024));
        expect(await invoke(turn, small, 'reload_a', 'untransportable-frame', {})).toMatchObject(completed);
        expect(await app.preview()).toMatchObject({ status: 'rejected', issue: { code: 'TRANSPORT_MESSAGE_TOO_LARGE' } });
        expect(turn.isCurrent).toBe(true);
        expect(turn.inspectRef(address, 'value')).toEqual({ status: 'ready', value: 'Original A' });
        expect(await invoke(turn, small, 'inspect_text', 'read-original', { text: address }, opening.id, ['text'])).toMatchObject({
            ...completed, result: { success: true, data: { text: 'Original A' } },
        });
        expect(await turn.invoke({ kind: 'closeView', appId: app.appId, invocationId: 'close-original', viewId: opening.id }))
            .toMatchObject(completed);
        expect(await app.preview()).toMatchObject({ status: 'previewed', views: [{ id: 'directory' }] });
        expect(turn.release()).toEqual([]);
    } finally {
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
});

it('preserves the adopted Python observation through real producer failure and recovery', async () => {
    const folder = await fileFolder();
    const offline = folder + '-offline';
    const runtime = createRuntime({ worker: { timeoutMs: 2500 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'files', name: 'files', command: ['python3', '-u', program], config: { folder } });
        const app = await desktop.openApp('files');
        const initial = await adopt(desktop, app);
        expect(await invoke(initial.turn, initial.snapshots[0]!, 'open_file', 'open-a', { name: 'A.txt' })).toMatchObject(completed);
        expect(initial.turn.release()).toEqual([]);
        const { turn, snapshots: [observed] } = await adopt(desktop, app);
        const a = observed!.views.find(view => view.name === 'A.txt')!;
        const address = app.appId + '.' + a.id + '.content';
        await rename(folder, offline);
        const failed = await invoke(turn, observed!, 'disable_a', 'publish-fault', {});
        expect(failed).toMatchObject({ ...completed, result: { success: true, data: { projection: 'SNAPSHOT_INVALID' } } });
        expect(await app.preview()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
        expect(desktop.listApps()[0]).toMatchObject({ status: 'running', issue: { code: 'SNAPSHOT_INVALID' } });
        expect(turn.inspectRef(address, 'value')).toEqual({ status: 'ready', value: 'Original A' });
        await rename(offline, folder);
        expect(await invoke(turn, observed!, 'disable_a', 'publish-recovery', {})).toMatchObject(completed);
        expect(await app.preview()).toMatchObject({ status: 'previewed' });
        expect(desktop.listApps()[0]).not.toHaveProperty('issue');
        expect(await app.readReceipt({ turnId: turn.id, invocationId: 'publish-fault' })).toEqual(failed);
        expect(turn.release()).toEqual([]);
        expect(await app.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
    } finally {
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
        await rm(offline, { recursive: true, force: true });
    }
});

it('settles an unrepresentable result from a valid large Ref and accepts the next Python operation', async () => {
    const folder = await fileFolder();
    const runtime = createRuntime({ worker: { timeoutMs: 2500 } });
    try {
        const text = 'a'.repeat(540 * 1024);
        await writeFile(join(folder, 'A.txt'), text);
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'files', name: 'files', command: ['python3', '-u', program], config: { folder } });
        const app = await desktop.openApp('files');
        const { turn: directory, snapshots: [initial] } = await adopt(desktop, app);
        expect(await invoke(directory, initial, 'open_file', 'open-a', { name: 'A.txt' })).toMatchObject(completed);
        expect(directory.release()).toEqual([]);
        const { turn, snapshots: [sample] } = await adopt(desktop, app);
        const viewId = sample.views.find(view => view.name === 'A.txt')!.id;
        const ref = app.appId + '.' + viewId + '.content';
        expect(turn.inspectRef(ref, 'value')).toEqual({ status: 'ready', value: text });
        expect(await invoke(turn, sample, 'inspect_text', 'short-text', { text: 'short' }, viewId)).toMatchObject({
            ...completed, result: { success: true, data: { text: 'short' } },
        });
        const tool = sample.tools.find(item => item.name === 'inspect_text')!;
        const result = await turn.invoke({ kind: 'tool', appId: app.appId, toolId: tool.id, invocationId: 'large-result',
            viewId, args: { text: ref }, refSlots: ['text'] }, { timeoutMs: 1500 });
        expect(result).toMatchObject({ admitted: true, status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });
        expect(await app.readReceipt({ turnId: turn.id, invocationId: 'large-result' })).toEqual(result);
        expect(await invoke(turn, sample, 'edit', 'write-after', { text: 'still working' }, viewId)).toMatchObject(completed);
        expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('still working');
        expect(turn.release()).toEqual([]);
    } finally {
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
});

it('preserves bounded business numbers and Unicode through a real Python handler', async () => {
    const folder = await fileFolder();
    const runtime = createRuntime();
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'roundtrip', name: 'roundtrip',
            command: ['python3', '-u', raw, 'c1-round-trip'], config: { folder } });
        const app = await desktop.openApp('roundtrip');
        const { turn, snapshots: [snapshot] } = await adopt(desktop, app);
        const accepted = [Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, '9007199254740993', -0,
            JSON.parse('1.0000000000000001'), JSON.parse('1e-400'), { '数值': '😀\0\ufffe', '非字符': '\ufdd0' }];
        for (const [index, value] of accepted.entries()) {
            const result = await invoke(turn, snapshot!, 'touch', 'accepted-' + index, { value });
            expect(result).toMatchObject({ status: 'completed', result: { success: true,
                data: { value: Object.is(value, -0) ? 0 : value, entered: index + 1 } } });
        }
        for (const value of [Number.MAX_SAFE_INTEGER + 1, -Number.MAX_SAFE_INTEGER - 1, Infinity, '\ud800']) {
            expect(await invoke(turn, snapshot!, 'touch', 'retry', { value })).toMatchObject({ status: 'rejected', admitted: false });
        }
        expect(await readFile(join(folder, 'writes'), 'utf8')).toBe(String(accepted.length));
        expect(await invoke(turn, snapshot!, 'touch', 'retry', { value: 'valid' })).toMatchObject({
            status: 'completed', result: { data: { value: 'valid', entered: accepted.length + 1 } },
        });
        expect(turn.release()).toEqual([]);
    } finally {
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
});

it('discards a real late Command reply and remains available for a subsequent pull', async () => {
    const folder = await fileFolder();
    const runtime = createRuntime({ worker: { timeoutMs: 1000 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'late', name: 'late', command: ['python3', '-u', raw, 'late-sample'], config: { folder } });
        const app = await desktop.openApp('late');
        const candidate = desktop.beginTurn();
        const observing = observeOne(candidate, app);
        await expect.poll(async () => (await readFile(join(folder, 'sample-held')).catch(() => null)) !== null).toBe(true);
        expect(await observing).toMatchObject({ status: 'rejected', issue: { code: 'APP_REQUEST_TIMEOUT' } });
        expect(candidate.release()).toEqual([]);
        await writeFile(join(folder, 'release-sample'), '');
        await expect.poll(async () => (await readFile(join(folder, 'sample-returned'), 'utf8').catch(() => null)) !== null).toBe(true);
        expect(await app.preview()).toMatchObject({ status: 'previewed',
            views: [{ id: 'guide', body: '', static: true }, { id: 'work', body: 'Ready' }] });
    } finally {
        await writeFile(join(folder, 'release-sample'), '').catch(() => {});
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
});

it.each(['wrong-major', 'required-capability', 'init-failed', 'long-message', 'long-path', 'forged'] as const)(
    'preserves startup and cleanup facts for a real JSONL %s failure', async mode => {
        const runtime = createRuntime({ worker: { timeoutMs: 2000 } });
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'probe', name: 'probe', command: ['python3', '-u', raw, mode] });
            const error = await desktop.openApp('probe').catch((error: unknown) => error);
            expect(error).toMatchObject({ code: 'INSTALL_FAILED', closeReport: { resourcesReleased: true } });
            if (mode === 'wrong-major') {
                expect(readRuntimeProtocolIssue(error)).toMatchObject({ code: 'PROTOCOL_UNSUPPORTED', path: '$.major' });
            } else if (mode === 'required-capability') {
                expect(readRuntimeProtocolIssue(error)).toMatchObject({ code: 'CAPABILITY_REQUIRED', path: '$.requires' });
            } else {
                expect(readRuntimeProtocolIssue(error)).toBeUndefined();
                expect(error).toMatchObject({ cause: { code: mode === 'forged' ? 'PROTOCOL_UNSUPPORTED' : 'APP_INIT_PROBE' } });
                if (mode === 'long-message') {
                    expect(error).toMatchObject({ cause: { cause: { message: 'x'.repeat(2047), path: '$.probe', truncated: true } } });
                } else if (mode === 'long-path') {
                    expect(error).toMatchObject({ cause: { cause: { message: 'original init failure', truncated: true } } });
                    expect((error as Error).cause).not.toHaveProperty('path');
                }
            }
            expect(desktop.listApps()).toMatchObject([{ installationId: 'probe', status: 'registered' }]);
        } finally { await runtime.beginClose().completion; }
    },
);

it('closes the actual starting command and ignores its late OPEN reply', async () => {
    const folder = await fileFolder();
    const runtime = createRuntime({ worker: { timeoutMs: 2000 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'probe', name: 'probe', command: ['python3', '-u', raw, 'open-held'], config: { folder } });
        const opening = desktop.openApp('probe').catch((error: unknown) => error);
        await expect.poll(async () => (await readFile(join(folder, 'open-held')).catch(() => null)) !== null).toBe(true);
        const starting = desktop.listApps().find(app => app.installationId === 'probe');
        if (starting?.status !== 'starting') throw new Error('Expected the starting execution owner.');
        const closed = desktop.beginCloseApp(starting.appId, starting.instanceId);
        expect(await opening).toMatchObject({ code: 'INSTALL_FAILED' });
        expect(await closed.completion).toMatchObject({ resourcesReleased: true, appCleanup: [{ status: 'not-required' }] });
        expect(desktop.listApps()).toMatchObject([{ installationId: 'probe', status: 'registered' }]);
    } finally {
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
});

it.each(['exit-tail', 'wrong-reply-first'] as const)('uses the actual correlated receipt of a real %s command', async mode => {
    const folder = await fileFolder();
    const runtime = createRuntime({ worker: { timeoutMs: 2000 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'probe', name: 'probe', command: ['python3', '-u', raw, mode], config: { folder } });
        const app = await desktop.openApp('probe');
        const init = JSON.parse(await readFile(join(folder, 'initialize.json'), 'utf8'));
        expect(init).toMatchObject({ toolsEnabled: true, capabilities: ['attention'], config: { folder } });
        expect(init).not.toHaveProperty('extensions');
        const { turn, snapshots: [sample] } = await adopt(desktop, app);
        const result = await invoke(turn, sample, 'touch', 'touch', {});
        expect(result).toMatchObject(completed);
        if (mode === 'exit-tail')
            expect(result).toMatchObject({ result: { data: { text: vectors.text.repeat(1000) } } });
        expect(await readFile(join(folder, 'entered'), 'utf8')).toBe('');
        expect(turn.release()).toEqual([]);
    } finally {
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
});

it('a dry result pipe and a termination request do not manufacture subprocess exit', async () => {
    const folder = await fileFolder();
    const events: TransportEvent[] = [];
    const identity = { appId: createAppId('command'), desktopId: createDesktopId('command'), instanceId: 'run-1' };
    const connection = startExecutionBackend(localCommandBackend(), {
        ...identity, installationId: 'probe', name: 'probe', command: ['python3', '-u', raw, 'stdout-ended-live'],
        config: { folder }, toolsEnabled: true, timeoutMs: 1000,
    }, event => events.push(event));
    const was = (kind: TransportEvent['kind']) => events.some(event => event.kind === kind);
    async function request(message: AppExecutionRequest) {
        connection.transport.send(message);
        const match = () => events.find((event): event is ExecutionReply => event.kind === 'reply' && event.id === message.id);
        await expect.poll(match).toBeDefined();
        return match()!;
    }
    try {
        expect(await request({ kind: 'initialize', id: 'init' })).toMatchObject({ status: 'ready' });
        expect(await request({ kind: 'open', id: 'open' })).toMatchObject({ status: 'done', viewTypes: vectors.viewTypes });
        expect(await request({ kind: 'observe', id: 'sample' })).toMatchObject({ status: 'done' });
        connection.transport.send({ kind: 'invoke', id: 'edit', viewId: 'work', viewInstanceId: 'm:2', viewType: 'Workspace', operation: 'tool',
            tool: 'touch', input: {}, context: {} });
        await expect.poll(() => was('channelEnded')).toBe(true);
        expect(was('exited')).toBe(false);
        expect(events.some(event => event.kind === 'reply' && event.id === 'edit')).toBe(false);
        await connection.terminate();
        expect(was('exited')).toBe(false);
        await expect.poll(() => was('exited')).toBe(true);
        expect(events.slice(-2).map(event => event.kind)).toEqual(['channelEnded', 'exited']);
    } finally {
        await writeFile(join(folder, 'release-exit'), '').catch(() => {});
        if (!was('exited')) await connection.terminate();
        await expect.poll(() => was('exited')).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
});

it('close grace actively terminates a real command and releases the original owner after physical exit', async () => {
    const folder = await fileFolder();
    const runtime = createRuntime({ worker: { timeoutMs: 1000, maxWorkers: 1 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'probe', name: 'probe', command: ['python3', '-u', raw, 'command-grace'], config: { folder } });
        const app = await desktop.openApp('probe');
        const { turn, snapshots: [sample] } = await adopt(desktop, app);
        const tool = sample.tools.find(tool => tool.name === 'touch')!;
        const awaiting = turn.invoke({ kind: 'tool', appId: app.appId, toolId: tool.id, viewId: 'work', invocationId: 'blocked', args: {} },
            { timeoutMs: 250 });
        const pidPath = join(folder, 'pid');
        await expect.poll(() => readFile(pidPath, 'utf8').catch(() => '')).toMatch(/^\d+$/);
        const pid = Number(await readFile(pidPath, 'utf8'));
        expect(await awaiting).toMatchObject({ status: 'pending', admitted: true });
        const closing = app.beginClose();
        expect(await closing.wait({ timeoutMs: 10 })).toMatchObject({
            status: 'deadline', report: { resourcesReleased: false, state: 'closing' },
        });
        expect(() => process.kill(pid, 0)).not.toThrow();
        const report = await closing.completion;
        expect(report).toMatchObject({ state: 'settled', resourcesReleased: false, ok: false,
            unresolvedInvocations: [{ invocationId: 'blocked', status: 'pending' }],
            failures: [{ code: 'APP_CLOSE_DEADLINE_EXCEEDED' }],
        });
        await expect.poll(() => desktop.listApps().find(app => app.installationId === 'probe')?.status).toBe('registered');
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
        expect(await app.beginClose().completion).toMatchObject({ resourcesReleased: true,
            unresolvedInvocations: [{ invocationId: 'blocked', status: 'unknown' }],
        });
        expect(closing.inspect()).toEqual(report);
        expect(turn.release()).toEqual([]);
    } finally {
        await writeFile(join(folder, 'release-exit'), '').catch(() => {});
        expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        await rm(folder, { recursive: true, force: true });
    }
}, 7000);
