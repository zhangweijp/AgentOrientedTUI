import { describe, expect, it, vi } from 'vitest';
import { AppProducer } from '../projection/coordinator.js';
import { SnapshotDataError } from '../snapshot/json.js';
import { createSnapshotCore } from '../snapshot/store.js';
import type { SnapshotStoreOptions } from '../snapshot/types.js';
import type { AppObservation } from './app-interaction-types.js';
import { selectSnapshot } from './snapshot-selection.js';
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
    const producer = new AppProducer(source.appId, source.instanceId);

    producer.defineViewTypes([{ name: 'File', multiplicity: 'multiple', contextual: true,
        tools: definitions.map(definition => ({ ...definition, enabled: context => context?.index !== 1 || definition.name === 'read',
            execute: () => ({ success: true }) })),
        onClose: { enabled: context => context?.index === 0, execute: () => ({ success: true }) },
    }]);
    const keys = Array.from({ length: viewCount }, (_, index) => String(index));
    function publish(text = 'before', count = keys.length) {
        const result = producer.commit(() => ({
            views: keys.slice(0, count).map((key, index) => ({
                key, type: 'File', body: text, refs: [{
                    id: 'text', value: { text: 'private-payload-' + text }, valueSchema,

                }],
                context: { index },
            })),
        }));
        if (!result.ok) throw Error(result.issue.message);
        const sample = producer.publishTo(core.committer, { includeViewTypes: core.store.inspect().currentSnapshots === 0 });
        if (sample.status === 'rejected') throw Error(sample.issue.message);
        return sample.snapshot;
    }
    if (start) publish();
    const operations = createSnapshotOperations(core.store, source.appId, source.instanceId, () => true);
    function observe(toolsEnabled = true) {
        const result = operations.sample(retain, () => toolsEnabled);
        if (result.status !== 'observed') throw Error(result.issue.code);
        return result;
    }
    function dispose() {
        operations.close();
        expect(core.store.inspect().activeHolds).toBe(0);
        producer.close();

        core.lifecycle.dispose();
    }
    return { core, producer, operations, observe, dispose, publish };
}

function full(snapshot: AppObservation) {
    return {
        views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })),
        closeViewIds: snapshot.views.filter(view => view.canClose).map(view => view.id),
    };
}

describe('Snapshot sampling and Turn selections', () => {
    it('exposes original read-only metadata and the union of enabled Tools', () => {
        const f = fixture();
        try {
            const { observation: snapshot, owner } = f.observe();
            expect(snapshot.views).toMatchObject([
                { id: 'File_1', body: 'before', canClose: true, toolIds: [expect.any(String), expect.any(String)] },
                { id: 'File_2', body: 'before', canClose: false, toolIds: [expect.any(String)] },
            ]);
            expect(snapshot.refs).toEqual(['File_1', 'File_2'].map(viewId => ({ viewId, refId: 'text', valueSchema })));
            expect(snapshot.tools.map(tool => tool.name)).toEqual(['read', 'write']);
            expect(JSON.stringify(snapshot)).not.toMatch(/private-payload|healthySince|admissionSinceRevision|ownerViewId|eligibleViewIds/);
            expect(Object.isFrozen(snapshot)).toBe(true);
            expect(Object.isFrozen(snapshot.views[0]!.toolIds)).toBe(true);
            expect(Object.isFrozen(snapshot.refs[0]!.valueSchema)).toBe(true);
            expect(snapshot).not.toHaveProperty('id');
            expect(snapshot).not.toHaveProperty('release');
            expect(owner.release()).toEqual([]);
            expect(owner.release()).toEqual([]);
        } finally { f.dispose(); }
    });

    it('keeps page bodies and Ref descriptors in a read-only observation', () => {
        const f = fixture();
        try {
            const { observation, owner } = f.observe(false);
            expect(observation.views.map(view => view.id)).toEqual(['File_1', 'File_2']);
            expect(observation.views.every(view => view.body === 'before' && !view.canClose && view.toolIds.length === 0)).toBe(true);
            expect(observation.tools).toEqual([]);
            expect(observation.refs).toHaveLength(2);
            expect(selectSnapshot(observation, { views: [], refs: [], closeViewIds: [] })).toEqual({
                refs: new Map(), receivers: new Map(), closeViewIds: new Set(),
            });
            owner.release();
        } finally { f.dispose(); }
    });

    const invalidGrants: [string, (grant: ReturnType<typeof full>) => unknown][] = [
        ['missing close list', ({ refs, views }) => ({ refs, views })],
        ['old flat selection fields', grant => ({ ...grant, viewIds: [], toolIds: [] })],
        ['unknown View', grant => ({ ...grant, views: [{ viewId: 'forged', toolIds: [] }] })],
        ['duplicate View', grant => ({ ...grant, views: [grant.views[0], grant.views[0]] })],
        ['extra View opening field', grant => ({ ...grant, views: [{ ...grant.views[0], viewInstanceId: 'm:1' }] })],
        ['excluded Ref page', grant => ({ ...grant, views: [grant.views[0]] })],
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
    it.each(invalidGrants)('rejects malformed %s Turn selections', (_, corrupt) => {
        const f = fixture();
        try {
            const { observation } = f.observe();
            expect(() => selectSnapshot(observation, corrupt(full(observation)))).toThrow(
                expect.objectContaining({ issue: expect.objectContaining({ code: 'TURN_SELECTION_INVALID' }) }));
        } finally { f.dispose(); }
    });

    it('does not invoke selection accessors or stringify a failed store exception', () => {
        const f = fixture();
        const accessor = vi.fn(() => { throw Error('secret'); });
        const faulty = createSnapshotOperations({ ...f.core.store, readLatest() {
            throw { get message() { return accessor(); }, toString: accessor };
        } }, identity.appId, identity.instanceId, () => true);
        try {
            expect(faulty.sample(retain)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SAMPLE_FAILED' } });
            const { observation } = f.observe();
            const selection = Object.defineProperty({ views: [], closeViewIds: [] }, 'refs', { enumerable: true, get: accessor });
            expect(() => selectSnapshot(observation, selection)).toThrow(
                expect.objectContaining({ issue: expect.objectContaining({ code: 'TURN_SELECTION_INVALID' }) }));
            expect(accessor).not.toHaveBeenCalled();
        } finally { faulty.close(); f.dispose(); }
    });
});

describe('Sample and underlying data retention', () => {
    it('keeps the Hosted execution independent of the sampled frame hold budget', () => {
        const f = fixture({ maxHeldSnapshotBytes: 192 });
        try {
            const latest = f.core.store.readLatest(identity.appId);
            if (latest.status !== 'ready') throw Error('Missing original frame');
            const acquired = f.core.store.acquire(latest.snapshot.id);
            if (acquired.status !== 'acquired') throw Error(acquired.issue.code);
            const observed = f.operations.sample({ status: 'sampled', hold: acquired.hold, execution });
            if (observed.status !== 'observed') throw Error(observed.issue.code);
            const release = observed.owner.retainExecution();
            expect(typeof release).toBe('function');
            expect(f.core.store.inspect().activeHolds).toBe(1);
            expect(observed.owner.release()).toEqual([]);
            expect(observed.owner.retainExecution()).toBeUndefined();
            expect(f.core.store.inspect().activeHolds).toBe(0);
            if (typeof release === 'function') { release(); release(); }
            expect(f.core.store.inspect().activeHolds).toBe(0);
        } finally { f.dispose(); }
    });

    it('rejects a Hosted sample that no longer belongs to the Store, without acquiring another hold', () => {
        const f = fixture();
        try {
            const latest = f.core.store.readLatest(identity.appId);
            if (latest.status !== 'ready') throw Error('Missing original frame');
            const acquired = f.core.store.acquire(latest.snapshot.id);
            if (acquired.status !== 'acquired') throw Error(acquired.issue.code);
            const observed = f.operations.sample({ status: 'sampled', hold: acquired.hold, execution });
            if (observed.status !== 'observed') throw Error(observed.issue.code);
            // An invalid custom sampler relinquishes a transferred hold behind the owner.
            acquired.hold.release();
            f.publish('replacement');
            expect(f.core.store.getById(latest.snapshot.id).status).toBe('rejected');
            expect(observed.owner.retainExecution()).toMatchObject({ issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
            expect(f.core.store.inspect().activeHolds).toBe(0);
        } finally { f.dispose(); }
    });

    it('rechecks Hosted availability after a reentrant Store identity lookup', () => {
        const f = fixture();
        let duringLookup: (() => void) | undefined;
        const operations = createSnapshotOperations({
            ...f.core.store,
            getById(id) {
                const found = f.core.store.getById(id);
                duringLookup?.();
                return found;
            },
        }, identity.appId, identity.instanceId, () => true);
        try {
            const latest = f.core.store.readLatest(identity.appId);
            if (latest.status !== 'ready') throw Error('Missing original frame');
            const acquired = f.core.store.acquire(latest.snapshot.id);
            if (acquired.status !== 'acquired') throw Error(acquired.issue.code);
            const observed = operations.sample({ status: 'sampled', hold: acquired.hold, execution });
            if (observed.status !== 'observed') throw Error(observed.issue.code);
            duringLookup = () => { observed.owner.release(); };
            expect(observed.owner.retainExecution()).toMatchObject({ issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
            expect(f.core.store.inspect().activeHolds).toBe(0);
        } finally { operations.close(); f.dispose(); }
    });

    it('rejects a resolver whose sample cannot be independently retained and drops its acquired data and execution', () => {
        const f = fixture();
        const release = vi.fn();
        try {
            const result = f.operations.sample(() => ({ execution, release }) as never);
            if (result.status === 'observed') result.owner.release();
            expect(result).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
            expect(release).toHaveBeenCalledOnce();
            expect(f.core.store.inspect().activeHolds).toBe(0);
        } finally { f.dispose(); }
    });

    it('requires a release capability from each independent execution hold before making it usable', () => {
        const f = fixture();
        try {
            const observed = f.operations.sample(() => ({ ...retain(), retainExecution: () => undefined as never }));
            if (observed.status !== 'observed') throw Error(observed.issue.code);
            const borrowed = observed.owner.retainExecution();
            if (typeof borrowed === 'function') borrowed();
            expect(borrowed).toMatchObject({ issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
            expect(f.core.store.inspect().activeHolds).toBe(1);
            observed.owner.release();
        } finally { f.dispose(); }
    });

    it('reports unready or degraded projections without exposing old metadata', () => {
        const f = fixture({ start: false });
        try {
            expect(previewCommittedApp(f.core.store, identity.appId, identity.instanceId)).toMatchObject({ status: 'rejected' });
            expect(f.operations.sample(retain)).toMatchObject({ status: 'rejected' });
            const source = f.publish();
            expect(previewCommittedApp(f.core.store, identity.appId, identity.instanceId)).toEqual({ status: 'previewed',
                ...identity, views: source.views.map(({ toolIds: _, canClose: __, ...view }) => view),
            });
            f.producer.commit(() => { throw new SnapshotDataError('SNAPSHOT_INVALID', '$', 'render failed'); });
            f.producer.publishTo(f.core.committer);
            expect(previewCommittedApp(f.core.store, identity.appId, identity.instanceId)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
            expect(f.operations.sample(retain)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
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
            const observed = f.observe();
            const originalId = original.snapshot.id;
            f.publish('different');
            f.producer.commit(() => { throw new SnapshotDataError('SNAPSHOT_INVALID', '$', 'render failed'); });
            f.producer.publishTo(f.core.committer);
            expect(observed.observation.views.map(view => view.body)).toEqual(['before', 'before']);
            expect(f.core.store.getById(originalId).status).toBe('found');
            observed.owner.release();
            expect(f.core.store.getById(originalId).status).toBe('rejected');
        } finally { f.dispose(); }
    });

    it('preserves distinct logical sample identities while sharing immutable data and releasing each hold', () => {
        const f = fixture();
        try {
            const first = f.observe();
            const second = f.observe();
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
            const otherSamples = Array.from({ length: 1024 }, () => f.observe());
            const observed = f.observe();
            expect(otherSamples.some(sample => sample.owner.id === observed.owner.id)).toBe(false);
            expect(f.core.store.inspect()).toMatchObject({ activeHolds: 1025, currentSnapshots: 1, heldSnapshots: 0 });
            for (const sample of otherSamples) sample.owner.release();
            expect(f.core.store.inspect().activeHolds).toBe(1);
            observed.owner.release();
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
                expect(ops.sample({ status: 'sampled', hold: { ...acquired.hold, release() { released(); acquired.hold.release(); } }, execution }))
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
            const result = f.operations.sample({ status: 'sampled',
                hold: { ...held.hold, release() { released(); held.hold.release(); } }, execution });
            expect(result).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
            expect(released).toHaveBeenCalledOnce();
            expect(other.core.store.inspect().activeHolds).toBe(0);
        } finally { f.dispose(); other.dispose(); }
    });
});
