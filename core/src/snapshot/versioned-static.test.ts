import { describe, expect, it } from 'vitest';
import { AppProducer } from '../projection/coordinator.js';
import { appWireFrame } from './app-wire-profile.js';
import { createSnapshotCore } from './store.js';
import { captureVersionedStatic } from './versioned-static.js';

const key = (key: string, version: number, content = 'text') => ({ key, version, content });
const side = (snapshotRevision: number, ...entries: ReturnType<typeof key>[]) => ({ snapshotRevision, entries });

describe('complete Versioned Static collections', () => {
    it('normalizes equal sets and checks monotonic changes even after deletion, same-text replacements and skipped observations', () => {
        const seven = captureVersionedStatic(side(7, key('b', 6), key('a', 7)));
        expect(seven.entries.map(e => e.key)).toEqual(['a', 'b']);
        expect(captureVersionedStatic(side(7, ...seven.entries.slice().reverse()), seven)).toEqual(seven);
        const empty = captureVersionedStatic(side(8), seven);
        for (const invalid of [side(7), side(8, key('a', 8)), side(9, key('a', 7)), side(9, key('previously_unseen', 8))])
            expect(() => captureVersionedStatic(invalid, empty)).toThrowError(expect.objectContaining({ code: 'VSTATIC_VERSION_CONFLICT' }));
        expect(captureVersionedStatic(side(10, key('a', 9)), empty).entries[0]!.version).toBe(9);
        expect(() => captureVersionedStatic(side(9, key('a', 7, 'different')), seven)).toThrowError(expect.objectContaining({ code: 'VSTATIC_VERSION_CONFLICT' }));
        expect(captureVersionedStatic(side(10, key('a', 9)), seven).entries[0]!.version).toBe(9);
        for (const bad of [side(0), side(1, key('x', 2)), side(1, key('x', 0)), side(1, key('x', 1), key('x', 1)),
            side(1, key('a/b', 1)), side(1, key('x', 1, '界'.repeat(11_000))), side(2, ...Array.from({length:129}, (_, n) => key('k' + n, 1)))])
            expect(() => captureVersionedStatic(bad)).toThrow();
    });

    it('latches only a fully accepted producer draft while the independent store rejects omitted, regressed and stale full frames', () => {
        const producer = new AppProducer('test', 'run', { versionedStatic: 'required' });
        producer.defineViewTypes([]);
        const core = createSnapshotCore({ appId: 'test', instanceId: 'run' });
        try {
            expect(producer.commit(() => ({ views: [] })).ok).toBe(false);
            const published = producer.commit(() => ({ views: [], vstatic: side(1, key('a', 1)) }));
            expect(published).toMatchObject({ ok: true, sourceEpoch: 2 });
            const first = producer.publishTo(core.committer, { includeViewTypes: true });
            if (first.status !== 'published') throw Error(JSON.stringify(first));
            const held = core.store.acquire(first.snapshot.id);
            if (held.status !== 'acquired') throw Error(held.issue.message);
            expect(producer.commit(() => ({ views: [], vstatic: side(2) })).ok).toBe(true);
            expect(producer.commit(() => ({ views: [], vstatic: side(2, key('a', 1)) })).ok).toBe(false);
            expect(producer.commit(() => ({ views: [] }))).toMatchObject({ ok: true, sourceEpoch: 5 });
            const publication = producer.nextPublication();
            if (!('draft' in publication)) throw Error('Expected repaired full frame.');
            expect(appWireFrame(publication.draft).vstatic).toEqual(side(2));
            const next = producer.publishTo(core.committer);
            expect(next).toMatchObject({ status: 'published', snapshot: { revision: 2, vstatic: side(2) } });
            expect(held.hold.snapshot.vstatic).toEqual(side(1, key('a', 1)));
            expect(core.store.inspect().heldSnapshotBytes).toBeGreaterThan(0);
            const { vstatic: _, ...dynamic } = publication.draft;
            expect(core.committer.accept({ ...dynamic, sourceEpoch: 6 })).toMatchObject({ status: 'rejected', issue: { code: 'VSTATIC_VERSION_CONFLICT' } });
            expect(core.store.readLatest('test').status).toBe('degraded');
            expect(core.committer.accept({ ...dynamic, sourceEpoch: 7, vstatic: side(3, key('a', 3)) }).status).toBe('published');
            expect(core.committer.accept({ ...dynamic, sourceEpoch: 6, vstatic: side(1) })).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
            expect(core.store.readLatest('test')).toMatchObject({ status: 'ready', sourceEpoch: 7, snapshot: { vstatic: side(3, key('a', 3)) } });
            held.hold.release();
        } finally { producer.close(); core.lifecycle.dispose(); }
    });
});
