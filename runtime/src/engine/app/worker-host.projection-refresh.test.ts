import { EventEmitter } from 'node:events';
import { committedState, fixtureHost } from './__tests__/worker-fixture.js';
import { workerTurns } from '../../../tests/fixtures/semantic-worker-tools.js';
import { projectCompleteViews } from '@aotui/core/host';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppWorkerHost } from './worker-host.js';
import { SemanticSnapshotReceiver } from '../../adapters/snapshot/receiver.js';
import { SemanticProjectionCoordinator } from '@aotui/core/producer';
import type { ToolDescriptor } from '@aotui/core';
import { compileToolParameters } from '@aotui/core';

const policy = { project: () => ({ refs: [], toolIds: [] }), authorize: () => true, canReadReceipt: () => true };
function draft(instanceId: string, seq: number, value = 'current') {
    return { schemaVersion: 9, healthySince: 1, appId: 'app', instanceId, producerSeq: seq, sourceEpoch: seq, capturedAt: seq,
        views: [{ toolBindings: [], id: 'file', viewInstanceId: 'm:1', type: 'File', name: 'File', region: 'dynamic',
            content: { format: 'markdown-v1', value } }], refs: {}, tools: {} };
}
const snapshotId = (host: AppWorkerHost) => {
    const state = committedState(host);
    if (state.status !== 'ready') throw new Error('Expected an accepted snapshot');
    return state.snapshot.id;
};
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); vi.useRealTimers(); });
function fixture(projectionLimits?: ConstructorParameters<typeof AppWorkerHost>[0]['projectionLimits']) {
    const directory = mkdtempSync(join(tmpdir(), 'aotui-refresh-unit-'));
    const worker = Object.assign(new EventEmitter(), { postMessage: vi.fn(), terminate: vi.fn(async()=>{worker.emit('exit',0);return 0;}) });
    const host = fixtureHost(AppWorkerHost, { policy: policy, appId: 'app' as any, desktopId: 'desktop' as any,
        appModulePath: 'unused', config: { AOTUI_DATA_DIR: directory }, projectionLimits }, { timeoutMs: 50, worker:worker as any,attach:true });
    const internals = host as any; internals.status = 'running';internals.opened=true;internals.initializeSent=true;
    worker.emit('message',{type:'SNAPSHOT_PREPARED',draft:draft(host.appInstanceId,1),viewTypes:[{name:'File',multiplicity:'single'}]});
    cleanup.push(() => { host.terminate();internals.snapshotReceiver.close(); rmSync(directory, { recursive: true, force: true }); });
    const opened = host.getAppInteraction(); if (opened.status !== 'ready') throw new Error(opened.issue.code);
    const sent = () => worker.postMessage.mock.calls.findLast(([packet]) => packet.type === 'FLUSH_PROJECTION')![0];
    const send = (message: object) => worker.emit('message',message);
    const publish = (seq: number, value = 'updated', correlated = true) => send({ type: 'SNAPSHOT_PREPARED',
        ...(correlated ? { requestId: sent().requestId } : {}),
        draft: draft(host.appInstanceId, seq, value) });
    const confirm = (override?: object) => send({ type: 'PROJECTION_CURRENT', requestId: sent().requestId,
        ...sent().known, ...override });
    const prime = async () => {
        const refresh = host.preview();
        publish(2);
        expect((await refresh).status).toBe('previewed');
    };
    return { host, internals, worker, client: opened.interaction, turns: workerTurns(host), sent, send, publish, confirm, prime };
}

describe('refresh before the existing Scope observation', () => {
    it('ordinary TS observes the synchronously committed source without any notification', async () => {
        const receiver = new SemanticSnapshotReceiver('app', 'instance');
        try {
            receiver.acceptPrepared(draft('instance', 1),'authoritative',[{name:'File',multiplicity:'single'}]);
            const interaction = receiver.interaction(policy, { execution: { resolve: () => null } });
            receiver.acceptPrepared(draft('instance', 2, 'latest TS commit'));
            const observed = await interaction.observe();
            expect(observed.status).toBe('observed'); expect(JSON.stringify(observed)).toContain('latest TS commit');
            interaction.close();
            expect(receiver.getInteractionStats()?.observations.observationSlots).toBe(0);
        } finally { receiver.close(); }
    });

    it('ordinary TS publishes compatible View/Ref/Tool after a commit, reuses unchanged data, and reports projection failure without redoing business', async () => {
        const receiver = new SemanticSnapshotReceiver('app', 'instance');
        const compiled = compileToolParameters({ type: 'object', properties: {}, additionalProperties: false });
        if (!compiled.ok) throw new Error('fixture Schema');
        const profile = compiled.contract.schema;
        const target = { viewId: 'file', viewInstanceId: 'm:1' };
        const toolId = JSON.stringify(['app', 'File', 'edit']);
        let value = 1;
        const projection = new SemanticProjectionCoordinator({ identity: () => ({ appId: 'app', instanceId: 'instance' }) });
        const prepare = (payload = { value }) => projection.commit(() => ({
                views: [{ toolBindings: [{ toolId, activationId: 'a:' + value }], id: target.viewId, viewInstanceId: target.viewInstanceId, type: 'File', name: 'File', region: 'dynamic',
                    content: { format: 'markdown-v1', value: 'body:' + value } }],
                refs: [{ ...target, scope: 'protected', id: 'selected', refType: 'Record', valueSchema: { type: 'object' }, value: payload }],
                tools: [{ multiplicity: 'multiple', id: toolId, name: 'edit', viewType: 'File',  description: 'Edit',
                    inputSchema: profile } satisfies ToolDescriptor],
        }));
        const publish = () => {
            const publication = projection.nextPublication();
            return 'draft' in publication ? receiver.acceptPrepared(publication.draft,'authoritative',publication.draft.producerSeq===1?[{name:'File',multiplicity:'multiple'}]:undefined) : receiver.acceptPrepareFailure(publication.failure);
        };
        const fullPolicy = { ...policy, project: projectCompleteViews };
        let businessCalls = 0;
        const binding = { identity: {},
            isLive: () => true, execute: () => ({ kind: 'tool-result' as const, phase: 'entered-returned' as const,
                result: { success: true, data: { calls: ++businessCalls } } }) };
        try {
            expect(prepare()).toMatchObject({ ok: true });
            expect(publish().status).toBe('published');
            const interaction = receiver.interaction(fullPolicy, { execution: { resolve: () => binding } });
            const initial = await interaction.observe();
            if (initial.status !== 'observed') throw new Error(initial.issue.code);
            expect(interaction.adoptObservation(initial.observation.observationId)).toEqual({ status: 'adopted' });
            const business = await interaction.invoke({ invocationId: 'ts-business', observationId: initial.observation.observationId,
                toolId: initial.observation.tools[0]!.id, viewId: 'file', input: {  } });
            expect(business).toMatchObject({ kind: 'receipt', receipt: { outcome: { status: 'succeeded' } } });
            value = 2;
            expect(prepare()).toMatchObject({ ok: true });
            expect(publish().status).toBe('published');
            const current = await interaction.observe(); expect(current.status).toBe('observed');
            if (current.status === 'observed') interaction.releaseObservation(current.observation.observationId);
            expect(JSON.stringify(current)).toContain('body:2');
            const latest = (receiver as any).core.store.readLatest('app').snapshot;
            expect(latest.views[0].toolBindings).toEqual([{ toolId, activationId: 'a:2' }]);
            expect(Object.values(latest.refs)).toMatchObject([{ target: { payload: { value: 2 } } }]);
            const before = receiver['core'].store.readLatest('app');
            if (before.status !== 'ready') throw Error('Expected a committed snapshot');
            expect(publish().status).toBe('unchanged');
            expect(receiver['core'].store.readLatest('app')).toMatchObject({ status: 'ready', snapshot: { id: before.snapshot.id } });
            expect(prepare({ invalid: () => 0 } as any)).toMatchObject({ ok: false, state: 'degraded' });
            expect(publish().status).toBe('rejected');
            expect((await interaction.observe()).status).toBe('rejected');
            expect(business).toMatchObject({ kind: 'receipt', receipt: { outcome: { status: 'succeeded', value: { data: { calls: 1 } } } } });
            expect(businessCalls).toBe(1);
            value = 5;
            expect(prepare()).toMatchObject({ ok: true });
            expect(publish().status).toBe('published');
            expect((await interaction.observe()).status).toBe('observed');
            interaction.close(); expect(receiver.getInteractionStats()?.observations.observationSlots).toBe(0);
        } finally { projection.close(); receiver.close(); }
    });

    it('joins reception of a correlated fresh snapshot instead of reading old data or waiting for a notification', async () => {
        const x = fixture(); x.host.onUpdate = vi.fn();
        const observing = x.turns.prepare();
        expect(x.worker.postMessage).toHaveBeenCalledWith({ type: 'FLUSH_PROJECTION', requestId: expect.any(String), retain: true });
        x.publish(2); const observed = await observing;
        expect(observed.status).toBe('prepared'); expect(JSON.stringify(observed)).toContain('updated');
        expect(x.host.onUpdate).not.toHaveBeenCalled();
        const id = snapshotId(x.host);
        if (observed.status === 'prepared') observed.candidate.discard();
        const same = x.turns.prepare(); x.publish(3); await same;
        expect(snapshotId(x.host)).toBe(id);
        x.host.beginInteractionClose();
        expect(x.host.getResourceReport().interactions).toEqual({ closed: true, retainedOperations: 0 });
    });

    it('takes ownership of a confirmed sample even if a fault recovers before the waiter resumes', async () => {
        const x = fixture();
        const observation = x.turns.prepare();
        const store = x.internals.snapshotReceiver.core.store;
        const original = x.sent().requestId;
        x.publish(2);
        expect(store.inspect().activeHolds).toBe(1);
        x.send({ type: 'SNAPSHOT_PREPARE_FAILED', appId: 'app', instanceId: x.host.appInstanceId,
            producerSeq: 3, sourceEpoch: 2, error: { code: 'SNAPSHOT_INVALID', message: 'failed publication' } });
        x.send({ type: 'SNAPSHOT_PREPARED', draft: { ...draft(x.host.appInstanceId, 4, 'recovered'), healthySince: 4 } });
        expect(await observation).toMatchObject({ status: 'rejected' });
        expect(store.inspect().activeHolds).toBe(0);
        expect(x.internals.pendingRequests.size).toBe(0);
        expect(x.worker.postMessage).toHaveBeenLastCalledWith({ type: 'RELEASE_PROJECTION', requestId: original });
    });

    it('preserves a confirmed sample when only normal publication reaches the receiver before the waiter', async () => {
        const x = fixture();
        const observation = x.turns.prepare();
        x.publish(2, 'the exact sample');
        x.publish(3, 'latest only', false);
        const result = await observation;
        expect(result).toMatchObject({ status: 'prepared', candidate: { observation: {
            views: [{ content: { value: 'the exact sample' } }],
        } } });
        if (result.status === 'prepared') result.candidate.discard();
        expect(committedState(x.host)).toMatchObject({ status: 'ready', snapshot: {
            views: [{ content: { value: 'latest only' } }],
        } });
    });

    it('applies the installed byte limit at the Host even for a complete Worker snapshot', async () => {
        const x = fixture({ observation: { maxCanonicalBytes: 4096 } });
        const over = x.turns.prepare(); x.publish(2, 'x'.repeat(5000));
        expect(await over).toMatchObject({ status: 'rejected', issue: { code: 'OBSERVATION_CAPACITY', path: '$.observation' } });
        expect(x.host.getResourceReport().interactions.retainedOperations).toBe(0);
        const fits = x.turns.prepare(); x.publish(3, 'fits the limit');
        expect(await fits).toMatchObject({ status: 'prepared', candidate: { observation: { views: [{ content: { value: 'fits the limit' } }] } } });
    });

    it('releases the Producer association when a successfully accepted Frame cannot be held', async () => {
        const x = fixture();
        const receiver = x.internals.snapshotReceiver as SemanticSnapshotReceiver;
        const acquire = vi.spyOn(receiver, 'holdSnapshot').mockReturnValueOnce({
            status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY', message: 'Original Frame exceeded hold capacity' },
        });
        const observing = x.turns.prepare();
        const id = x.sent().requestId;
        x.publish(2);
        expect(await observing).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(acquire).toHaveBeenCalledTimes(1);
        expect(committedState(x.host)).toMatchObject({ status: 'ready' });
        expect(x.worker.postMessage).toHaveBeenLastCalledWith({ type: 'RELEASE_PROJECTION', requestId: id });
        expect(x.internals.pendingRequests.size).toBe(0);
    });

    it('keeps the App wait slot after timeout; retries do not accumulate work, and a late terminal permits recovery', async () => {
        vi.useFakeTimers(); const x = fixture();
        const observing = x.turns.prepare();
        await vi.advanceTimersByTimeAsync(50);
        expect(await observing).toMatchObject({ status: 'rejected', issue: { code: 'PROJECTION_TIMEOUT' } });
        for (let i = 0; i < 5; i++) expect(await x.turns.prepare()).toMatchObject({ status: 'rejected' });
        expect(x.worker.postMessage).toHaveBeenCalledTimes(1); expect(x.internals.pendingRequests.size).toBe(1);
        const expired = x.sent().requestId;
        x.publish(2); expect(x.internals.pendingRequests.size).toBe(0);
        expect(x.worker.postMessage).toHaveBeenLastCalledWith({ type: 'RELEASE_PROJECTION', requestId: expired });
        const recovered = x.turns.prepare(); x.publish(3); expect((await recovered).status).toBe('prepared');
        expect(x.worker.postMessage.mock.calls.filter(([message]) => message.type === 'FLUSH_PROJECTION')).toHaveLength(2);
    });

    it('App close rejects the pending refresh waiter but retains the actual request until channel drain', async () => {
        const x = fixture(); const waiting = x.turns.prepare();
        x.host.beginInteractionClose();
        expect(await waiting).toMatchObject({ status: 'rejected', issue: { code: 'PROJECTION_CLOSED' } });
        expect(x.host.getResourceReport().interactions).toMatchObject({ closed: true, retainedOperations: 0 });
        expect(x.internals.pendingRequests.size).toBe(1);
        expect(x.internals.projectionRefresh).toBeDefined();
        x.worker.emit('exit',0);
        expect(x.internals.pendingRequests.size).toBe(0);
        expect(x.internals.projectionRefresh).toBeUndefined();
    });

    it('shares the refresh with read-only preview without competing for an observation', async () => {
        const x = fixture(); const again = x.host.getAppInteraction();
        expect(again).toMatchObject({ status: 'ready', interaction: x.client });
        const observation = x.turns.prepare(), preview = x.host.preview();
        expect(await x.turns.prepare()).toMatchObject({ status: 'rejected', issue: { code: 'OBSERVATION_BUSY' } });
        expect(x.worker.postMessage).toHaveBeenCalledTimes(1);
        x.publish(2);
        expect((await preview).status).toBe('previewed');
        expect((await observation).status).toBe('prepared');
        expect(x.host.getResourceReport().interactions.retainedOperations).toBe(1);
    });

    it('waits for an unretained preview to settle, then samples a full Frame and reuses its identical content', async () => {
        const x = fixture();
        await x.prime();
        const report = committedState(x.host);
        x.publish(3, 'updated', false);
        expect(snapshotId(x.host)).toBe(report.status === 'ready' ? report.snapshot.id : undefined);
        x.host.onUpdate = vi.fn();
        const preview = x.host.preview();
        const first = x.turns.prepare();
        expect(x.sent().known).toEqual({ appId: 'app', instanceId: x.host.appInstanceId, sourceEpoch: 3, producerSeq: 3 });
        expect(x.sent().retain).toBe(false);
        expect(x.worker.postMessage).toHaveBeenCalledTimes(2);
        x.confirm({ requestId: 'unowned' });
        expect(x.internals.pendingRequests.size).toBe(1);
        x.confirm();
        expect((await preview).status).toBe('previewed');
        await vi.waitFor(() => expect(x.sent()).toMatchObject({ retain: true }));
        expect(x.sent()).not.toHaveProperty('known');
        x.publish(4);
        const a = await first;
        if (a.status !== 'prepared') throw new Error(a.issue.code);
        x.turns.adopt(a.candidate);
        const next = x.turns.prepare();
        x.publish(5);
        const b = await next;
        if (b.status !== 'prepared') throw new Error(b.issue.code);
        x.turns.adopt(b.candidate);
        expect(b.candidate.observation.source).toEqual(a.candidate.observation.source);
        expect(b.candidate.observation.observationId).not.toBe(a.candidate.observation.observationId);
        expect(snapshotId(x.host)).toBe(a.candidate.observation.source.snapshotId);
        expect(x.host.onUpdate).not.toHaveBeenCalled();
    });

    it.each([
        ['missing stamp', false, {sourceEpoch:undefined}],
        ['foreign App', true, { appId: 'other' }],
        ['old mount', true, { instanceId: 'old' }],
        ['wrong epoch', true, { sourceEpoch: 1 }],
        ['wrong sequence', true, { producerSeq: 3 }],
        ['additional data', true, { draft: {} }],
    ])('rejects an active confirmation with %s and requires a new actual refresh', async (_name, prime, fields) => {
        const x = fixture();
        if (prime) await x.prime();
        const waiting = x.host.preview();
        x.confirm(fields);
        expect(await waiting).toMatchObject({ status: 'rejected', issue: { code: 'OBSERVATION_REFRESH_FAILED' } });
        const next = x.host.preview();
        expect(x.sent().known).toEqual(x.internals.snapshotReceiver.currentPublication());
        x.publish(3);
        expect((await next).status).toBe('previewed');
    });

    it('requires a full Frame for a retained request, even when a shortcut stamp matches the current publication', async () => {
        const x = fixture();
        const waiting = x.turns.prepare();
        x.confirm(x.internals.snapshotReceiver.currentPublication());
        expect(await waiting).toMatchObject({ status: 'rejected', issue: { code: 'OBSERVATION_REFRESH_FAILED' } });
        expect(x.worker.postMessage).toHaveBeenLastCalledWith({ type: 'RELEASE_PROJECTION', requestId: x.sent().requestId });
    });

    it.each(['advanced', 'degraded'])('checks the original preview admission when the resident publication has %s', async (mode) => {
        const x = fixture();
        await x.prime();
        const waiting = x.host.preview();
        if (mode === 'advanced') x.publish(3, 'new body', false);
        else x.send({ type: 'SNAPSHOT_PREPARE_FAILED', ...x.sent().known, producerSeq: 3,
            error: { code: 'SNAPSHOT_INVALID', message: 'source fault', path: '$.views' } });
        x.confirm();
        if (mode === 'advanced') expect(await waiting).toMatchObject({ status: 'previewed', views: [{ content: { value: 'new body' } }] });
        else expect(await waiting).toMatchObject({ status: 'rejected', issue: { code: 'OBSERVATION_REFRESH_FAILED' } });
        const recovered = x.host.preview();
        expect(x.sent().known).toEqual(x.internals.snapshotReceiver.currentPublication());
        if (mode === 'degraded') x.send({ type: 'SNAPSHOT_PREPARED', requestId: x.sent().requestId, draft: { ...draft(x.host.appInstanceId, 4, 'updated'), healthySince: 4 } });
        else x.publish(4);
        expect((await recovered).status).toBe('previewed');
    });

    it('consumes only the original slot for a late confirmation, without clearing a healthy basis or completing a later slot', async () => {
        vi.useFakeTimers();
        const x = fixture();
        await x.prime();
        const waiting = x.host.preview();
        const expired = x.sent();
        await vi.advanceTimersByTimeAsync(50);
        expect(await waiting).toMatchObject({ status: 'rejected', issue: { code: 'PROJECTION_TIMEOUT' } });
        x.confirm({ producerSeq: 999 });
        expect(x.internals.pendingRequests.size).toBe(0);
        const next = x.host.preview();
        expect(x.sent().known).toEqual(expired.known);
        x.confirm({ requestId: expired.requestId });
        expect(x.internals.pendingRequests.size).toBe(1);
        x.confirm();
        expect((await next).status).toBe('previewed');
    });

    it('discards a previous lifecycle response and requires a full refresh for the successor', async () => {
        const x = fixture();
        await x.prime();
        const waiting = x.host.preview();
        x.internals.lifecycleContextVersion++;
        x.confirm();
        expect(await waiting).toMatchObject({ status: 'rejected', issue: { code: 'PROJECTION_CLOSED' } });
        const next = x.host.preview();
        expect(x.sent().known).toEqual(x.internals.snapshotReceiver.currentPublication());
        x.publish(3);
        expect((await next).status).toBe('previewed');
    });

    it('does not treat a generic response as a fresh Snapshot and releases its failed request for an explicit retry', async () => {
        const x = fixture(); const waiting = x.turns.prepare();
        x.send({ type: 'ERROR_RESPONSE', requestId: x.worker.postMessage.mock.calls[0][0].requestId,
            success: false, error: { code: 'WORKER_ERROR', message: 'fixture refresh failed' } });
        expect(await waiting).toMatchObject({ status: 'rejected', issue: { code: 'WORKER_ERROR', message: 'Committed projection could not be observed' } });
        expect(x.internals.pendingRequests.size).toBe(0); expect(x.internals.projectionRefresh).toBeUndefined();
        const retry = x.turns.prepare(); x.publish(2); expect((await retry).status).toBe('prepared');
    });
});
