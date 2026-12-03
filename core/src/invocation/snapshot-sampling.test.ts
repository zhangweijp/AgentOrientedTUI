import { describe, expect, it, vi } from 'vitest';
import { commitAppFrame, SemanticProjectionCoordinator } from '../projection/coordinator.js';
import { createSnapshotCore } from '../snapshot/store.js';
import type { SnapshotStoreOptions } from '../snapshot/types.js';
import { createViewOwnedTools } from '../tool/view-owned-tools.js';
import type { AppInteractionPolicy } from './app-interaction-types.js';
import { allSnapshotGrants } from '../../tests/fixtures/all-snapshot-grants.js';
import { createSnapshotOperations, previewCommittedApp } from './snapshot-sampling.js';

const identity = { appId: 'app', instanceId: 'run' };
const execution = { resolve: () => null };
const retain = () => ({ execution, retainExecution: () => () => {}, release() {} });
const definitions = [
    { name: 'read', description: 'Read a file', inputSchema: { type: 'object', properties: {} } },
    { name: 'write', description: 'Write a file', inputSchema: { type: 'object', properties: {} } },
];
const valueSchema = { type: 'object', properties: { text: { type: 'string' } } };

function fixture(options: Omit<SnapshotStoreOptions, 'appId' | 'instanceId'> & { viewCount?: number; start?: boolean; instanceId?: string } = {}) {
    const { viewCount = 2, start = true, instanceId = identity.instanceId, ...limits } = options;
    const source = { ...identity, instanceId };
    const core = createSnapshotCore({ ...source, ...limits });
    const producer = new SemanticProjectionCoordinator({ identity: () => source });
    const registry = createViewOwnedTools(source.appId, source.instanceId);
    registry.defineViewTypes([{ name: 'File', multiplicity: 'multiple', contextual: true,
        tools: definitions.map(definition => ({ ...definition, enabled: context => context?.index !== 1 || definition.name === 'read',
            execute: () => ({ success: true }) })),
        onClose: { enabled: context => context?.index === 0, execute: () => ({ success: true }) },
    }]);
    const keys = Array.from({ length: viewCount }, (_, index) => String(index));
    function publish(text = 'before', count = keys.length) {
        const result = commitAppFrame(producer, registry, () => ({
            views: keys.slice(0, count).map((key, index) => ({
                key, type: 'File', body: text, refs: [{
                    id: 'text', scope: 'protected', value: { text: 'private-payload-' + text }, valueSchema,
                    refType: 'FileText',
                }],
                context: { index },
            })),
        }));
        if (!result.ok) throw Error(result.issue.message);
        const sample = producer.publishTo(core.committer, core.store.inspect().currentSnapshots ? undefined : registry.viewTypes());
        if (sample.status === 'rejected') throw Error(sample.issue.message);
        return sample.snapshot;
    }
    if (start) publish();
    const operations = createSnapshotOperations(core.store, source.appId, source.instanceId, () => true);
    const begin = (ops = operations) => {
        const result = ops.begin(retain);
        if (result.status !== 'reserved') throw Error(result.issue.code);
        return result;
    };
    function observe(grant?: (source: Parameters<AppInteractionPolicy['project']>[0]['source']) => unknown, canExposeTools?: () => boolean) {
        const prepared = begin();
        const result = operations.complete(prepared.reservation,
            grant ? grant(prepared.source) : allSnapshotGrants({ source: prepared.source }), canExposeTools);
        if (result.status !== 'observed') throw Error(result.issue.code);
        return result;
    }
    function dispose() {
        operations.close();
        expect(core.store.inspect().activeHolds).toBe(0);
        producer.close();
        registry.dispose();
        core.lifecycle.dispose();
    }
    return { core, producer, operations, begin, observe, dispose, publish };
}

describe('Snapshot sampling and system project grants', () => {
    it('exposes original safe metadata, grants in source order, and remembers the complete scope and consumers', () => {
        const f = fixture();
        const consumers = [{ appId: 'app', instanceId: 'run', viewId: 'File_1', viewInstanceId: 'm:1' }];
        try {
            const { observation: snapshot, owner } = f.observe(source => ({
                ...allSnapshotGrants({ source }),
                refs: [{ viewId: 'File_2', refId: 'text', consumers }],
            }));
            expect(snapshot.views).toMatchObject([
                { id: 'File_1', body: 'before', canClose: true, toolIds: [expect.any(String), expect.any(String)] },
                { id: 'File_2', body: 'before', canClose: false, toolIds: [expect.any(String)] },
            ]);
            expect(snapshot.refs).toEqual([{ viewId: 'File_2', refId: 'text', refType: 'FileText', scope: 'protected', valueSchema, consumers }]);
            expect(snapshot.tools.map(tool => tool.name)).toEqual(['read', 'write']);
            expect(JSON.stringify(snapshot)).not.toMatch(/private-payload|healthySince|admissionSinceRevision|ownerViewId|eligibleViewIds/);
            consumers[0]!.viewId = 'tampered';
            expect(snapshot.refs[0]!.consumers?.[0]?.viewId).toBe('File_1');
            expect(Object.isFrozen(snapshot)).toBe(true);
            expect(Object.isFrozen(snapshot.views[0]!.toolIds)).toBe(true);
            expect(Object.isFrozen(snapshot.refs[0]!.valueSchema)).toBe(true);
            expect(Object.isFrozen(snapshot.refs[0]!.consumers?.[0])).toBe(true);
            expect(snapshot).not.toHaveProperty('id');
            expect(snapshot).not.toHaveProperty('release');
            expect(owner.release()).toEqual([]);
            expect(owner.release()).toEqual([]);
        } finally { f.dispose(); }
    });

    it('observes only the selected pages and derives the shared tool table from their grants', () => {
        const f = fixture();
        try {
            const { observation } = f.observe(source => ({
                views: [{ viewId: source.views[1]!.id, toolIds: [] }],
                refs: [{ viewId: source.views[1]!.id, refId: 'text' }],
                closeViewIds: [],
            }));
            expect(observation.views.map(view => view.id)).toEqual(['File_2']);
            expect(observation.tools).toEqual([]);
            expect(observation.refs).toMatchObject([{ viewId: 'File_2', refId: 'text' }]);
        } finally { f.dispose(); }
    });

    it('honors read-only page selections, tool flags, and an explicit empty selection', () => {
        const f = fixture();
        try {
            const readOnly = f.observe(undefined, () => false);
            const empty = f.observe(() => ({ views: [], refs: [], closeViewIds: [] }));
            const bodiesOnly = f.observe(source => ({ views: source.views.map(view => ({ viewId: view.id, toolIds: [] })),
                refs: [], closeViewIds: [] }));
            expect(readOnly.observation.refs).toHaveLength(2);
            expect(empty.observation.refs).toHaveLength(0);
            expect(empty.observation.views).toEqual([]);
            expect(empty.observation.tools).toEqual([]);
            for (const { observation: snapshot, owner } of [readOnly, bodiesOnly]) {
                expect(snapshot.views.map(view => view.id)).toEqual(['File_1', 'File_2']);
                expect(snapshot.views.every(view => !view.canClose && view.toolIds.length === 0)).toBe(true);
                expect(snapshot.tools).toEqual([]);
                owner.release();
            }
            empty.owner.release();
        } finally { f.dispose(); }
    });

    const invalidGrants: [string, (grant: ReturnType<typeof allSnapshotGrants>) => unknown][] = [
        ['missing close list', ({ refs, views }) => ({ refs, views })],
        ['old flat selection fields', grant => ({ ...grant, viewIds: [], toolIds: [] })],
        ['unknown View', grant => ({ ...grant, views: [{ viewId: 'forged', toolIds: [] }] })],
        ['duplicate View', grant => ({ ...grant, views: [grant.views[0], grant.views[0]] })],
        ['extra View opening field', grant => ({ ...grant, views: [{ ...grant.views[0], viewInstanceId: 'm:1' }] })],
        ['excluded Ref page', grant => ({ ...grant, views: [grant.views[0]] })],
        ['excluded close page', grant => ({ ...grant, views: [grant.views[1]], refs: [] })],
        ['wrong owner', grant => ({ ...grant, refs: [{ viewId: 'absent', refId: 'text' }] })],
        ['old opening field', grant => ({ ...grant, refs: [{ ...grant.refs[0], viewInstanceId: 'm:1' }] })],
        ['unknown Ref', grant => ({ ...grant, refs: [{ ...grant.refs[0], refId: 'forged' }] })],
        ['duplicate Ref', grant => ({ ...grant, refs: [grant.refs[0], grant.refs[0]] })],
        ['duplicate Tool', grant => ({ ...grant, views: [{ ...grant.views[0], toolIds: [grant.views[0]!.toolIds[0], grant.views[0]!.toolIds[0]] }] })],
        ['unknown Tool', grant => ({ ...grant, views: [{ ...grant.views[0], toolIds: ['forged'] }] })],
        ['tool disabled on the selected View', grant => ({ ...grant, views: [grant.views[0], { ...grant.views[1], toolIds: grant.views[0]!.toolIds }] })],
        ['disabled close', grant => ({ ...grant, closeViewIds: ['File_2'] })],
        ['duplicate close', grant => ({ ...grant, closeViewIds: ['File_1', 'File_1'] })],
        ['null consumers', grant => ({ ...grant, refs: [{ ...grant.refs[0], consumers: null }] })],
        ['missing consumer instance', grant => ({ ...grant, refs: [{ ...grant.refs[0], consumers: [{ appId: 'app', viewId: 'File_2', viewInstanceId: 'm:2' }] }] })],
        ['invalid consumer app ID', grant => ({ ...grant, refs: [{ ...grant.refs[0], consumers: [{ appId: 'bad.name', instanceId: 'run', viewId: 'File_2', viewInstanceId: 'm:2' }] }] })],
        ['duplicate consumers', grant => {
            const target = { appId: 'app', instanceId: 'run', viewId: 'File_2', viewInstanceId: 'm:2' };
            return { ...grant, refs: [{ ...grant.refs[0], consumers: [target, target] }] };
        }],
        ['sparse array', grant => ({ ...grant, refs: new Array(1) })],
        ['non-finite value', grant => ({ ...grant, views: [{ ...grant.views[0], toolIds: [Infinity] }] })],
        ['symbol', grant => ({ ...grant, [Symbol('hidden')]: 'secret' })],
        ['cycle', grant => { const refs: unknown[] = []; refs.push(refs); return { ...grant, refs }; }],
    ];
    it.each(invalidGrants)('rejects malformed %s project grants even if tools are disabled', (_, corrupt) => {
        const f = fixture();
        const noTools = vi.fn(() => false);
        try {
            const prepared = f.begin();
            const bad = f.operations.complete(prepared.reservation, corrupt(allSnapshotGrants({ source: prepared.source })), noTools);
            expect(bad).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_PROJECT_INVALID' } });
            expect(noTools).not.toHaveBeenCalled();
            expect(f.core.store.inspect().activeHolds).toBe(0);
        } finally { f.dispose(); }
    });

    it('does not read grant accessors or stringify a failed store exception', () => {
        const f = fixture();
        const accessor = vi.fn(() => { throw Error('secret'); });
        const faulty = createSnapshotOperations({ ...f.core.store, readLatest() {
            throw { get message() { return accessor(); }, toString: accessor };
        } }, identity.appId, identity.instanceId, () => true);
        try {
            expect(faulty.begin(retain)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SAMPLE_FAILED' } });
            const prepared = f.begin();
            const grant = Object.defineProperty({ views: [], closeViewIds: [] }, 'refs', { enumerable: true, get: accessor });
            expect(f.operations.complete(prepared.reservation, grant)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_PROJECT_INVALID' } });
            expect(accessor).not.toHaveBeenCalled();
            expect(f.core.store.inspect().activeHolds).toBe(0);
        } finally { faulty.close(); f.dispose(); }
    });

    it('rejects forged, cross-App, released and consumed preparation handles', () => {
        const f = fixture(), other = fixture({ instanceId: 'other-run' });
        try {
            const prepared = f.begin();
            const grant = allSnapshotGrants({ source: prepared.source });
            expect(other.operations.complete(prepared.reservation, grant)).toMatchObject({ status: 'rejected' });
            expect(f.operations.complete({ ...prepared.reservation }, grant)).toMatchObject({ status: 'rejected' });
            expect(f.core.store.inspect().activeHolds).toBe(1);
            const result = f.operations.complete(prepared.reservation, grant);
            expect(result.status).toBe('observed');
            expect(f.operations.complete(prepared.reservation, grant)).toMatchObject({ status: 'rejected' });
            if (result.status === 'observed') result.owner.release();
            const discarded = f.begin();
            f.operations.abandon(discarded.reservation);
            expect(f.operations.complete(discarded.reservation, grant)).toMatchObject({ status: 'rejected' });
        } finally { f.dispose(); other.dispose(); }
    });
});

describe('Sample and underlying data retention', () => {
    it('rejects a resolver whose sample cannot be independently retained and drops its acquired data and execution', () => {
        const f = fixture();
        const release = vi.fn();
        try {
            const result = f.operations.begin(() => ({ execution, release }) as never);
            if (result.status === 'reserved') f.operations.abandon(result.reservation);
            expect(result).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
            expect(release).toHaveBeenCalledOnce();
            expect(f.core.store.inspect().activeHolds).toBe(0);
        } finally { f.dispose(); }
    });

    it('requires a release capability from each independent execution hold before making it usable', () => {
        const f = fixture();
        try {
            const pending = f.operations.begin(() => ({ ...retain(), retainExecution: () => undefined as never }));
            if (pending.status !== 'reserved') throw Error(pending.issue.code);
            const observed = f.operations.complete(pending.reservation, allSnapshotGrants({ source: pending.source }));
            if (observed.status !== 'observed') throw Error(observed.issue.code);
            const borrowed = observed.owner.retainExecution();
            if (typeof borrowed === 'function') borrowed();
            expect(borrowed).toMatchObject({ issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
            expect(f.core.store.inspect().activeHolds).toBe(1);
            observed.owner.release();
        } finally { f.dispose(); }
    });

    it.each(['complete', 'abandon'] as const)('retains pending policy data until %s while releasing its execution during close', action => {
        const f = fixture();
        const release = vi.fn();
        try {
            const pending = f.operations.begin(() => ({ ...retain(), release }));
            if (pending.status !== 'reserved') throw Error(pending.issue.code);
            f.core.lifecycle.stop();
            expect(f.operations.close()).toEqual([]);
            expect(release).toHaveBeenCalledOnce();
            expect(f.core.store.inspect()).toMatchObject({ activeHolds: 1, heldSnapshots: 1 });
            expect(pending.source.views[0]!.body).toBe('before');
            expect(f.operations.close()).toEqual([]);
            if (action === 'abandon') expect(f.operations.abandon(pending.reservation)).toEqual([]);
            else expect(f.operations.complete(pending.reservation, allSnapshotGrants({ source: pending.source })))
                .toMatchObject({ status: 'rejected', issue: { code: 'APP_STOPPED' } });
            expect(release).toHaveBeenCalledOnce();
            expect(f.core.store.inspect()).toMatchObject({ activeHolds: 0, heldSnapshots: 0 });
        } finally { f.dispose(); }
    });

    it('reports unready or degraded projections without exposing old metadata', () => {
        const f = fixture({ start: false });
        try {
            expect(previewCommittedApp(f.core.store, identity.appId, identity.instanceId)).toMatchObject({ status: 'rejected' });
            expect(f.operations.begin(retain)).toMatchObject({ status: 'rejected' });
            const source = f.publish();
            expect(previewCommittedApp(f.core.store, identity.appId, identity.instanceId)).toEqual({ status: 'previewed',
                ...identity, views: source.views.map(({ toolIds: _, canClose: __, ...view }) => view),
            });
            f.core.committer.reportPrepareFailure({ ...identity, sourceEpoch: f.producer.token().epoch,
                issue: { code: 'SNAPSHOT_INVALID', message: 'render failed' } });
            expect(previewCommittedApp(f.core.store, identity.appId, identity.instanceId)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
            expect(f.operations.begin(retain)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
            f.publish('recovered', 0);
            const empty = f.observe();
            expect(empty.observation).toMatchObject({ views: [], refs: [], tools: [] });
            empty.owner.release();
        } finally { f.dispose(); }
    });

    it('finishes the exact held sample across later publication and fault', () => {
        const f = fixture();
        try {
            const original = f.core.store.readLatest('app');
            if (original.status !== 'ready') throw Error('Expected original data');
            const prepared = f.begin();
            const originalId = original.snapshot.id;
            f.publish('different');
            f.core.committer.reportPrepareFailure({ ...identity, sourceEpoch: f.producer.token().epoch,
                issue: { code: 'SNAPSHOT_INVALID', message: 'render failed' } });
            const observed = f.operations.complete(prepared.reservation, allSnapshotGrants({ source: prepared.source }));
            if (observed.status !== 'observed') throw Error(observed.issue.code);
            expect(observed.observation.views.map(view => view.body)).toEqual(['before', 'before']);
            expect(f.core.store.getById(originalId).status).toBe('found');
            observed.owner.release();
            expect(f.core.store.getById(originalId).status).toBe('rejected');
        } finally { f.dispose(); }
    });

    it('preserves distinct logical sample identities while sharing immutable data and releasing each hold', () => {
        const f = fixture();
        try {
            const prepared = f.begin();
            const second = f.observe();
            const first = f.operations.complete(prepared.reservation, allSnapshotGrants({ source: prepared.source }));
            if (first.status !== 'observed') throw Error(first.issue.code);
            expect(first.owner.id).not.toBe(second.owner.id);
            expect(f.core.store.inspect()).toMatchObject({ activeHolds: 2, currentSnapshots: 1, heldSnapshots: 0 });
            f.publish('changed');
            expect(f.core.store.inspect()).toMatchObject({ activeHolds: 2, heldSnapshots: 1 });
            first.owner.release();
            expect(f.core.store.inspect()).toMatchObject({ activeHolds: 1, heldSnapshots: 1 });
            second.owner.release();
            expect(f.core.store.inspect()).toMatchObject({ activeHolds: 0, heldSnapshots: 0 });
        } finally { f.dispose(); }
    });

    it('completes the original sample with more than 1024 owners of the same frozen data', () => {
        const f = fixture();
        try {
            const prepared = f.begin();
            const otherSamples = Array.from({ length: 1024 }, () => f.observe());
            const observed = f.operations.complete(prepared.reservation, allSnapshotGrants({ source: prepared.source }));
            expect(observed).toMatchObject({ status: 'observed', owner: { id: prepared.source.id } });
            expect(f.core.store.inspect()).toMatchObject({ activeHolds: 1025, currentSnapshots: 1, heldSnapshots: 0 });
            for (const sample of otherSamples) sample.owner.release();
            expect(f.core.store.inspect().activeHolds).toBe(1);
            if (observed.status === 'observed') observed.owner.release();
        } finally { f.dispose(); }
    });

    it('does not apply old observation counts or size preflights to a large real frame', () => {
        const f = fixture({ viewCount: 257, start: false });
        try {
            f.publish('plain Markdown'.repeat(300));
            const { observation, owner } = f.observe();
            expect(observation.views).toHaveLength(257);
            expect(observation.refs).toHaveLength(257);
            expect(observation.tools).toHaveLength(2);
            owner.release();
        } finally { f.dispose(); }
    });

    it('drops a stopped or genuinely foreign hosted sample and releases its Runtime hold', () => {
        const f = fixture(), other = fixture({ instanceId: 'different' });
        try {
            for (const [ops, source] of [[f.operations, other], [other.operations, other]] as const) {
                const current = source.core.store.readLatest('app');
                if (current.status !== 'ready') throw Error('Expected source');
                const acquired = source.core.store.acquire(current.snapshot.id);
                if (acquired.status !== 'acquired') throw Error(acquired.issue.code);
                if (ops === other.operations) other.core.lifecycle.stop();
                const released = vi.fn();
                expect(ops.begin({ status: 'sampled', hold: { ...acquired.hold, release() { released(); acquired.hold.release(); } }, execution }))
                    .toMatchObject({ status: 'rejected' });
                expect(released).toHaveBeenCalledOnce();
                expect(source.core.store.inspect().activeHolds).toBe(0);
            }
        } finally { f.dispose(); other.dispose(); }
    });

    it('rejects a hosted hold from a different Receiver with the same textual identity and revision', () => {
        const f = fixture(), other = fixture({ start: false });
        try {
            const source = other.publish('foreign data');
            const own = f.core.store.readLatest('app');
            expect(own).toMatchObject({ status: 'ready', snapshot: { id: source.id } });
            const held = other.core.store.acquire(source.id);
            if (held.status !== 'acquired') throw Error(held.issue.code);
            const released = vi.fn();
            const result = f.operations.begin({ status: 'sampled',
                hold: { ...held.hold, release() { released(); held.hold.release(); } }, execution });
            expect(result).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
            expect(released).toHaveBeenCalledOnce();
            expect(other.core.store.inspect().activeHolds).toBe(0);
        } finally { f.dispose(); other.dispose(); }
    });
});
