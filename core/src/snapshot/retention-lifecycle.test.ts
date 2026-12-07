import { describe, expect, it, vi } from 'vitest';
import { createSnapshotCore, currentPublishedEpoch } from './store.js';
import { refKey, SNAPSHOT_RECEIVE_LIMITS } from './snapshot-support.js';
import { prepareSnapshotContent } from './validate-snapshot.js';
import { canonicalJson, measureJson, utf8Size } from './json.js';
import type { JsonValue } from './types.js';
import { AppProducer } from '../projection/coordinator.js';

function draft(appId = 'a', instanceId = 'i', sourceEpoch = 1, value = 'old') {
    return { appId, instanceId, sourceEpoch,
        views: [{ toolIds: [], canClose: false, id: 'v', viewInstanceId: 'm:1', type: 'Detail', name: value, body: value }],
        refs: { [refKey('v', 'm:1', 'r')]: { valueSchema: { type: 'object' }, id: 'r', ownerViewId: 'v', ownerViewInstanceId: 'm:1',
            value: { value } } }, tools: {} };
}
const declarations = [{ name: 'Detail', multiplicity: 'single', contextual: false, hasClose: true, id: 'v', tools: [] }] as const;
const declarationBytes = measureJson(declarations, SNAPSHOT_RECEIVE_LIMITS);
function size(input: ReturnType<typeof draft>, includeDeclarations = false) {
    const capture = prepareSnapshotContent(input, undefined, declarations);
    if (!capture.ok) throw Error(capture.issue.message);
    return capture.value.bytes + (includeDeclarations ? declarationBytes + capture.value.canonicalBytes : 0);
}
function published(c: ReturnType<typeof createSnapshotCore>, d = draft()) {
    const r = c.committer.accept(d, c.store.inspect().currentSnapshots ? undefined : declarations); expect(r.status).toBe('published');
    if (r.status === 'rejected') throw Error(r.issue.message);
    return r.snapshot;
}
const identity = { appId: 'a', instanceId: 'i' };

describe('W09-A Snapshot finite retention', () => {
    it('releases retired payload immediately when publication leaves it without a holder', () => {
        const c = createSnapshotCore({ ...identity });
        const old = published(c), next = published(c, draft('a', 'i', 2, 'new'));
        expect(c.store.getById(old.id)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
        expect(c.store.inspect()).toMatchObject({ heldSnapshots: 0, heldSnapshotBytes: 0 });
        expect(c.store.getById(next.id).status).toBe('found'); c.lifecycle.dispose();
    });
    it('drops the retired snapshot on the last release while preserving a second holder and current data', () => {
        const c = createSnapshotCore({ ...identity });
        const old = published(c), a = c.store.acquire(old.id), b = c.store.acquire(old.id);
        if (a.status !== 'acquired' || b.status !== 'acquired') throw Error('holders');
        const next = published(c, draft('a', 'i', 2, 'new'));
        a.hold.release(); expect(c.store.getById(old.id).status).toBe('found');
        b.hold.release(); b.hold.release();
        expect(c.store.getById(old.id).status).toBe('rejected');
        expect(c.store.inspect()).toMatchObject({ heldSnapshots: 0, heldSnapshotBytes: 0, currentSnapshots: 1, activeHolds: 0 });
        expect(c.store.getById(next.id).status).toBe('found'); c.lifecycle.dispose();
    });
    it('A01 captures the current snapshot byte limit at construction', () => {
        const hard = 96 * 1024 * 1024;
        for (const value of [0, 1, hard]) createSnapshotCore({ ...identity, maxCurrentBytes: value }).lifecycle.dispose();
        for (const value of [NaN, Infinity, -1, 0.5, hard + 1]) {
            expect(() => createSnapshotCore({ ...identity, maxCurrentBytes: value })).toThrow(RangeError);
        }
        const options = { ...identity, maxCurrentBytes: 0 };
        const core = createSnapshotCore(options);
        options.maxCurrentBytes = hard;
        expect(core.committer.accept(draft(), declarations)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
    });
    it.each([-1, 0, 1])('A04 bounds the fixed pair by exact Unicode bytes with budget delta %s', delta => {
        const limits = { appId: '中', instanceId: '😀', maxIdentityBytes: utf8Size('中') + utf8Size('😀') + delta };
        if (delta < 0) expect(() => createSnapshotCore(limits)).toThrow(expect.objectContaining({ code: 'SNAPSHOT_CAPACITY' }));
        else expect(createSnapshotCore(limits).store.readAppIdentity('中')).toEqual({ status: 'active', instanceId: '😀' });
    });
    it('A04 validates the identity ceiling and rejects oversized input before encoding', () => {
        for (const maxIdentityBytes of [NaN, Infinity, -1, 0.5, 8 * 1024 * 1024 + 1]) {
            expect(() => createSnapshotCore({ ...identity, maxIdentityBytes })).toThrow(RangeError);
        }
        expect(() => createSnapshotCore({ ...identity, maxIdentityBytes: 0 }))
            .toThrow(expect.objectContaining({ code: 'SNAPSHOT_CAPACITY' }));
        const encoder = vi.spyOn(TextEncoder.prototype, 'encode');
        try {
            expect(() => createSnapshotCore({ appId: '中', instanceId: 'x'.repeat(1_000_000), maxIdentityBytes: 7 }))
                .toThrow(expect.objectContaining({ code: 'SNAPSHOT_CAPACITY' }));
            expect(encoder).not.toHaveBeenCalled();
        } finally { encoder.mockRestore(); }
    });
    it('A05 charges only this run’s current Draft and preserves its Ref on rejection', () => {
        const first = draft('a', 'i', 1, 'first-value'), cap = size(first, true);
        const core = createSnapshotCore({ ...identity, maxCurrentBytes: cap });
        const other = createSnapshotCore({ appId: 'b', instanceId: 'j', maxCurrentBytes: cap });
        const old = published(core, first), peer = published(other, draft('b', 'j'));
        expect(core.store.inspect().currentBytes).toBe(cap);
        expect(core.committer.accept(draft('a', 'i', 999, 'first-value'))).toMatchObject({ status: 'unchanged', snapshot: old });
        expect(core.store.inspect().currentBytes).toBe(cap);
        expect(core.committer.accept(draft('a', 'i', 1000, 'x'.repeat(100)))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(core.store.readLatest('a')).toMatchObject({ status: 'degraded' });
        expect(core.store.getById(old.id)).toMatchObject({ status: 'found', snapshot: old });
        expect(core.store.inspect().currentBytes).toBe(cap);
        expect(core.committer.accept(draft('a', 'i', 1000, 'new'))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        expect(old.refs[refKey('v', 'm:1', 'r')].value).toEqual({ value: 'first-value' });
        const next = draft('a', 'i', 1001, 'new');
        expect(published(core, next).revision).toBe(2);
        expect(core.store.inspect().currentBytes).toBe(size(next, true));
        core.lifecycle.dispose();
        expect(other.store.readLatest('b')).toEqual({ status: 'ready', sourceEpoch: 1, snapshot: peer });
        expect(other.store.readAppIdentity('a')).toEqual({ status: 'absent' });
    });
    it.each([-1, 0, 1])('A05 current N-1/N/N+1 delta %s', delta => {
        const c = createSnapshotCore({ ...identity, maxCurrentBytes: size(draft(), true) + delta });
        expect(c.committer.accept(draft(), declarations).status).toBe(delta < 0 ? 'rejected' : 'published');
    });
    it('A06 stop retains only data still held by the reader', () => {
        const bytes = size(draft(), true);
        const c = createSnapshotCore({ ...identity, maxCurrentBytes: bytes, maxHeldSnapshotBytes: 512 });
        const old = published(c), lease = c.store.acquire(old.id);
        if (lease.status !== 'acquired') throw Error('Expected lease');
        c.lifecycle.stop();
        c.lifecycle.stop();
        expect(c.committer.accept(draft('a', 'i', 2))).toMatchObject({ status: 'rejected', issue: { code: 'APP_STOPPED' } });
        expect(c.store.inspect()).toMatchObject({ currentBytes: 0, heldSnapshotBytes: size(draft()), activeHolds: 1 });
        expect(c.store.getById(old.id).status).toBe('found');
        lease.hold.release();
        expect(c.store.inspect()).toMatchObject({ currentBytes: 0, heldSnapshotBytes: 0, activeHolds: 0 });
    });
    it.each([509, 510, 511, 512, 513, 200000])('A07 bounds prepare diagnostic text %s with exact byte accounting', length => {
        const c = createSnapshotCore({ ...identity });
        const message = 'm'.repeat(length), path = '😀'.repeat(length);
        const result = c.committer.reportPrepareFailure({ appId: 'a', instanceId: 'i', sourceEpoch: 1,
            issue: { code: 'SNAPSHOT_INVALID', message, path } });
        expect(result.status).toBe('rejected'); if (result.status !== 'rejected') throw Error();
        expect(utf8Size(result.issue.message)).toBeLessThanOrEqual(512); expect(utf8Size(result.issue.path!)).toBeLessThanOrEqual(512);
        if (length <= 512) expect(result.issue.message).toBe(message);
        else expect(result.issue.message).toBe('m'.repeat(509) + '…');
        expect(result.issue.path).toBe('😀'.repeat(127) + '…');
        expect(c.store.inspect().diagnosticBytes).toBe(utf8Size(result.issue.code + result.issue.message + result.issue.path));
        published(c, draft('a', 'i', 2)); expect(c.store.inspect().diagnosticBytes).toBe(0);
    });
    it.each(['', '$', '$.x'])('A07 keeps short and empty diagnostic strings byte-for-byte: %s', path => {
        const c = createSnapshotCore(identity);
        expect(c.committer.reportPrepareFailure({ appId: 'a', instanceId: 'i', sourceEpoch: 1,
            issue: { code: 'SNAPSHOT_INVALID', message: '', path } })).toEqual({ status: 'rejected',
                issue: { code: 'SNAPSHOT_INVALID', message: '', path } });
        expect(c.store.inspect().diagnosticBytes).toBe(utf8Size('SNAPSHOT_INVALID' + path));
    });
    it.each([null, 123, 'x'.repeat(65), '😀'.repeat(17)])('A07 normalizes invalid trusted failure code %s', code => {
        const c = createSnapshotCore(identity);
        expect(c.committer.reportPrepareFailure({ appId: 'a', instanceId: 'i', sourceEpoch: 1,
            issue: { code, message: 'short', path: '$.x' } } as any)).toMatchObject({ issue: { code: 'SNAPSHOT_INVALID', message: 'short', path: '$.x' } });
        c.lifecycle.stop(); expect(c.store.inspect().diagnosticBytes).toBe(0);
    });
    it('A07 bounds actual invalid Draft diagnostics and clears them on identical-content recovery', () => {
        const c = createSnapshotCore(identity); published(c);
        const bad = { ...draft('a', 'i', 2), refs: { ['key'.repeat(70000)]: {} } };
        const r = c.committer.accept(bad); expect(r.status).toBe('rejected'); if (r.status !== 'rejected') throw Error();
        expect(utf8Size(r.issue.path ?? '')).toBeLessThanOrEqual(512); expect(utf8Size(r.issue.message)).toBeLessThanOrEqual(512);
        expect(c.store.inspect().diagnosticBytes).toBeGreaterThan(0);
        expect(c.committer.accept(draft('a', 'i', 3))).toMatchObject({ status: 'published', snapshot: { revision: 2 } }); expect(c.store.inspect().diagnosticBytes).toBe(0);
        expect(prepareSnapshotContent(draft()).ok).toBe(true);
    });
    it('A08/A09 disposal clears resources and never reads later input', () => {
        const c = createSnapshotCore(identity);
        const snapshot = published(c), lease = c.store.acquire(snapshot.id);
        expect(lease.status).toBe('acquired'); if (lease.status !== 'acquired') throw Error();
        c.lifecycle.dispose(); c.lifecycle.dispose();
        const hostile = new Proxy({}, { get() { throw Error('input read'); }, getOwnPropertyDescriptor() { throw Error('input descriptor read'); } });
        expect(c.committer.accept(hostile)).toMatchObject({ issue: { code: 'APP_STOPPED' } });
        expect(c.committer.reportPrepareFailure(hostile as any)).toMatchObject({ issue: { code: 'APP_STOPPED' } });
        c.lifecycle.stop(); lease.hold.release(); lease.hold.release();
        expect(c.store.readLatest('a')).toEqual({ status: 'stopped' }); expect(c.store.readAppIdentity('a')).toEqual({ status: 'absent' });
        expect(c.store.getById(snapshot.id)).toMatchObject({ issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
        expect(c.store.acquire(snapshot.id)).toMatchObject({ issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
        const stats = c.store.inspect(); expect(stats.state).toBe('disposed');
        for (const [key, value] of Object.entries(stats)) if (key !== 'state') expect(value).toBe(0);
        expect(Object.isFrozen(stats)).toBe(true); expect(c.store.inspect()).not.toBe(stats);
        expect(snapshot.refs[refKey('v', 'm:1', 'r')].value).toEqual({ value: 'old' });
    });
});


describe('Receiver acceptance failure is explicit and preserves held data', () => {
    it('resamples the same local commit after releasing predecessor bytes', () => {
        const core = createSnapshotCore({ ...identity, maxHeldSnapshotBytes: 512 });
        const producer = new AppProducer(identity.appId, identity.instanceId);

        producer.defineViewTypes([{ name: 'Detail', multiplicity: 'single', id: 'v', contextual: false, tools: [] }]);
        const commit = (value: string) => producer.commit(() => ({
            views: [{ type: 'Detail', body: value,
                refs: [{ id: 'r', valueSchema: { type: 'object' }, value: { value } }] }],
        }));
        try {
            expect(commit('old').ok).toBe(true);
            const initial = producer.publishTo(core.committer, { includeViewTypes: true });
            if (initial.status !== 'published') throw Error('Expected the first snapshot');
            const first = initial.snapshot;
            const hold = core.store.acquire(first.id);
            if (hold.status !== 'acquired') throw Error('Expected held snapshot');
            const before = core.store.inspect();

            expect(commit('new').ok).toBe(true);
            const blocked = producer.nextPublication();
            if (!('draft' in blocked)) throw Error('Expected a healthy local commit');
            expect(core.committer.accept(blocked.draft)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
            expect(currentPublishedEpoch(first)).toBeUndefined();
            expect(core.store.readLatest('a')).toMatchObject({ status: 'degraded', issue: { code: 'SNAPSHOT_CAPACITY' } });
            expect(core.store.inspect()).toMatchObject({ currentBytes: before.currentBytes, currentSnapshots: 1, activeHolds: 1 });
            expect(core.store.getById(first.id)).toMatchObject({ status: 'found', snapshot: first });
            expect(hold.hold.snapshot.refs[refKey('v', 'm:1', 'r')].value).toEqual({ value: 'old' });
            expect(producer.healthy).toBe(true);

            hold.hold.release();
            expect(core.store.readLatest('a')).toMatchObject({ status: 'degraded', issue: { code: 'SNAPSHOT_CAPACITY' } });
            const fresh = producer.nextPublication();
            if (!('draft' in fresh)) throw Error('Expected to resample the original commit');
            expect(fresh.draft).toEqual(blocked.draft);
            const accepted = core.committer.accept(fresh.draft);
            expect(accepted).toMatchObject({ status: 'published', snapshot: {
                revision: 2, views: [{ body: 'new', viewInstanceId: 'm:1' }],
            } });
            if (accepted.status !== 'published') throw new Error('Expected the resampled commit');
            expect(currentPublishedEpoch(accepted.snapshot)).toBe(2);
            expect(core.store.readLatest('a')).toEqual({ status: 'ready', sourceEpoch: 2, snapshot: accepted.snapshot });
            expect(core.store.getById(first.id)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
            expect(core.store.inspect()).toMatchObject({ heldSnapshots: 0, heldSnapshotBytes: 0, activeHolds: 0, diagnosticBytes: 0 });

            const changed = { ...fresh.draft, views: [{ ...fresh.draft.views[0]!, body: 'different' }] };
            expect(core.committer.accept(changed)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        } finally {
            producer.close();

            core.lifecycle.dispose();
        }
    });
    it('keeps the observed epoch watermark after a retention rejection', () => {
        const core = createSnapshotCore({ ...identity, maxHeldSnapshotBytes: 512 });
        const first = published(core);
        const hold = core.store.acquire(first.id);
        if (hold.status !== 'acquired') throw Error('Expected held snapshot');
        expect(core.committer.accept(draft('a', 'i', 2, 'new'))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
        hold.hold.release();
        expect(core.committer.accept(draft())).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        expect(core.store.readLatest('a')).toMatchObject({ status: 'degraded', issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(published(core, draft('a', 'i', 2, 'new')).revision).toBe(2);
        core.lifecycle.dispose();
    });
    it('isolates deep frame validation failures below the observed epoch watermark', () => {
        const core = createSnapshotCore(identity);
        try {
            const latest = published(core, draft('a', 'i', 3, 'current'));
            const old = draft('a', 'i', 2);
            const invalid = { ...old, views: [...old.views, ...old.views] };
            const stale = { status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } };
            expect(core.committer.accept(invalid)).toMatchObject(stale);
            expect(core.store.readLatest('a')).toEqual({ status: 'ready', sourceEpoch: 3, snapshot: latest });
            expect(core.store.inspect().diagnosticBytes).toBe(0);

            const rejected = core.committer.accept({ ...invalid, sourceEpoch: 4 });
            expect(rejected).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID', path: '$.views[1].id' } });
            expect(core.committer.accept(invalid)).toMatchObject(stale);
            expect(core.store.readLatest('a')).toMatchObject({ status: 'degraded', issue: { code: 'SNAPSHOT_INVALID' } });
            expect(published(core, draft('a', 'i', 5, 'recovered')).revision).toBe(2);
        } finally { core.lifecycle.dispose(); }
    });
    it.each([false, true])('detects same-epoch conflict between retention-blocked healthy frame and producer fault (fault first: %s)', faultFirst => {
        const core = createSnapshotCore({ ...identity, maxHeldSnapshotBytes: 512 });
        const first = published(core);
        const hold = core.store.acquire(first.id);
        if (hold.status !== 'acquired') throw Error('Expected held snapshot');
        const next = draft('a', 'i', 2, 'new');
        const fault = { code: 'SNAPSHOT_CAPACITY', message: 'Producer could not prepare a new frame' } as const;
        if (!faultFirst) {
            expect(core.committer.accept(next)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
            expect(core.committer.reportPrepareFailure({ ...identity, sourceEpoch: 2, issue: fault }))
                .toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        } else {
            expect(core.committer.reportPrepareFailure({ ...identity, sourceEpoch: 2, issue: fault }))
                .toMatchObject({ status: 'rejected', issue: fault });
            expect(core.committer.accept(next))
                .toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        }
        hold.hold.release();
        expect(core.committer.accept(next)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        expect(core.store.readLatest('a')).toMatchObject({ status: 'degraded', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        expect(published(core, draft('a', 'i', 3, 'new')).revision).toBe(2);
        core.lifecycle.dispose();
        expect(core.store.inspect()).toMatchObject({ state: 'disposed', activeHolds: 0, heldSnapshotBytes: 0 });
    });
    it('does not advance acceptedEpoch or mountHighWater while retention-blocked, allowing exact resubmission after hold release (AC-GB-3)', () => {
        const core = createSnapshotCore({ ...identity, maxHeldSnapshotBytes: 512 });
        const first = published(core);
        expect(currentPublishedEpoch(first)).toBe(1);
        const hold = core.store.acquire(first.id);
        if (hold.status !== 'acquired') throw Error('Expected held snapshot');

        // Advance opening identity from m:1 to m:2 in epoch 2, which gets retention-blocked.
        const reopened = {
            ...draft('a', 'i', 2, 'reopened'),
            views: [{ ...draft('a', 'i', 2, 'reopened').views[0]!, viewInstanceId: 'm:2' }],
            refs: { [refKey('v', 'm:2', 'r')]: { ...draft('a', 'i', 2, 'reopened').refs[refKey('v', 'm:1', 'r')]!, ownerViewInstanceId: 'm:2' } },
        };
        expect(core.committer.accept(reopened)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
        // Late epoch 1 is rejected as stale without restoring ready.
        expect(core.committer.accept(draft('a', 'i', 1))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        expect(core.store.readLatest('a')).toMatchObject({ status: 'degraded', issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(currentPublishedEpoch(first)).toBeUndefined();

        // Once hold clears, resubmitting the exact same epoch 2 with m:2 succeeds (mountHighWater stayed at 1).
        hold.hold.release();
        const accepted = core.committer.accept(reopened);
        expect(accepted).toMatchObject({ status: 'published', snapshot: { revision: 2, views: [{ viewInstanceId: 'm:2', body: 'reopened' }] } });
        if (accepted.status !== 'published') throw Error('Expected accepted resubmission');
        expect(currentPublishedEpoch(accepted.snapshot)).toBe(2);
        expect(core.store.readLatest('a')).toEqual({ status: 'ready', sourceEpoch: 2, snapshot: accepted.snapshot });
        core.lifecycle.dispose();
    });
    it('requires a fresh valid publication after malformed input without losing the original data', () => {
        const core = createSnapshotCore(identity);
        const first = published(core);
        const invalid = { ...draft('a', 'i', 2), refs: { malformed: {} } };
        expect(core.committer.accept(invalid).status).toBe('rejected');
        expect(currentPublishedEpoch(first)).toBeUndefined();
        expect(core.store.readLatest('a').status).toBe('degraded');
        expect(core.store.getById(first.id)).toMatchObject({ status:'found', snapshot: first });
        expect(core.committer.accept(draft('a', 'i', 2))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        expect(core.committer.accept(draft('a', 'i', 3))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
        expect(core.committer.accept(draft('a', 'i', 3))).toMatchObject({ status: 'unchanged', snapshot: { revision: 2 } });
        core.lifecycle.dispose();
    });
});
