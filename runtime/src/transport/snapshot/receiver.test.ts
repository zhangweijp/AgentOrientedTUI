import { describe, expect, it, vi } from 'vitest';
import { createAppId } from '../../spi/core/id-factory.js';
import { SemanticSnapshotReceiver } from './receiver.js';

const appId = createAppId('app');
const instanceId = 'instance';
const declarations = [{ name: 'Page', id: 'page', multiplicity: 'single', contextual: false, hasClose: false, tools: [] }];
function frame(sourceEpoch: number, body = '', viewInstanceId = 'm:1') {
    return { sourceEpoch, views: [{ id: 'page', type: 'Page', name: 'page', viewInstanceId, body, tools: [], canClose: false }], refs: [] };
}

describe('one Runtime receiver for complete frames', () => {
    it.each([false, true])('rejects an invalid declaration name before materializing its escaped Tool ID (oversize: %s)', oversized => {
        const receiver = new SemanticSnapshotReceiver(appId, instanceId);
        const longName = 'tool' + '\0'.repeat(oversized ? 4_500_000 : 4);
        const stringify = vi.spyOn(JSON, 'stringify');
        try {
            const tool = { name: longName, description: 'A compact name with escaped code units',
                inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false } };
            const initial = frame(1);
            const withTool = { ...initial, views: [{ ...initial.views[0], tools: [longName] }] };
            const refused = receiver.accept(withTool, [{ ...declarations[0], tools: [tool] }]);
            const materialized = stringify.mock.calls.some(([input]) => Array.isArray(input) && input[2] === longName);
            expect(materialized).toBe(false);
            expect(refused).toMatchObject({ status: 'rejected', issue: {
                code: oversized ? 'SNAPSHOT_CAPACITY' : 'SNAPSHOT_INVALID', path: oversized ? '$.viewTypes[0]["tools"][0]["name"]' : '$.viewTypes[0].tools[0].name',
            } });
            expect(receiver.accept(frame(2), declarations)).toMatchObject({ status: 'published', snapshot: { revision: 1 } });
        } finally { stringify.mockRestore(); receiver.dispose(); }
    });

    it('seals valid open declarations and recognizes subsequent app commits', () => {
        const receiver = new SemanticSnapshotReceiver(appId, instanceId);
        expect(receiver.accept(frame(1))).toMatchObject({ status: 'rejected', issue: { path: '$.viewTypes' } });
        expect(receiver.accept(frame(1), declarations)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        expect(receiver.accept(frame(2), declarations)).toMatchObject({ status: 'published', snapshot: { revision: 1 } });
        expect(receiver.accept(frame(2))).toMatchObject({ status: 'unchanged' });
        expect(receiver.accept(frame(3, 'next'), declarations)).toMatchObject({ status: 'rejected', issue: { path: '$.viewTypes' } });
        expect(receiver.accept(frame(3, 'next'))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        expect(receiver.accept(frame(4, 'next'))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
        receiver.stop();
        expect(receiver.accept(frame(5))).toMatchObject({ status: 'rejected', issue: { code: 'APP_STOPPED' } });
        receiver.dispose();
    });

    it('rejects delayed older samples without degrading the accepted one', () => {
        const receiver = new SemanticSnapshotReceiver(appId, instanceId);
        const published = receiver.accept(frame(2, 'new'), declarations);
        if (published.status !== 'published') throw new Error('Expected the initial publication');
        expect(receiver.knownHealthyEpoch()).toBe(2);
        expect(receiver.accept(frame(1, 'old'))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        expect(receiver.accept({ ...frame(1, 'old'), refs: null })).toMatchObject({
            status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' },
        });
        const sampled = receiver.accept(frame(3, 'new'));
        if (sampled.status !== 'unchanged') throw new Error('Expected the accepted publication to stay ready');
        expect(sampled.snapshot).toBe(published.snapshot);
        expect(receiver.knownHealthyEpoch()).toBe(3);
        expect(receiver.acquireUnchanged(2, false)).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        const current = receiver.acquireUnchanged(3, true);
        if (!current.ok || !current.hold) throw new Error('Expected a hold on the current epoch');
        expect(current.hold.snapshot).toBe(published.snapshot);
        current.hold.release();
        receiver.dispose();
    });

    it('requires a newer commit after different content arrives at an accepted epoch', () => {
        const receiver = new SemanticSnapshotReceiver(appId, instanceId);
        expect(receiver.accept(frame(1, 'original'), declarations).status).toBe('published');
        const fault = receiver.accept(frame(1, 'changed'));
        expect(fault).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        expect(receiver.accept(frame(1, 'original'))).toMatchObject(fault);
        expect(receiver.accept(frame(2, 'changed'))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
        receiver.dispose();
    });

    it('rejects an accessor epoch without executing it or treating it as a stale authenticated frame', () => {
        const receiver = new SemanticSnapshotReceiver(appId, instanceId);
        expect(receiver.accept(frame(2), declarations).status).toBe('published');
        let read = false;
        const malformed = Object.defineProperty(frame(1), 'sourceEpoch', { get: () => { read = true; return 1; } });
        const fault = receiver.accept(malformed);
        expect(fault).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SERIALIZATION_ERROR' } });
        expect(read).toBe(false);
        expect(receiver.issue).toBeUndefined();
        expect(receiver.accept(frame(2))).toMatchObject({ status: 'unchanged' });
        expect(receiver.accept(frame(3, 'updated')).status).toBe('published');
        receiver.dispose();
    });

    it('derives static body from the declaration and rejects a second source of static content', () => {
        const receiver = new SemanticSnapshotReceiver(appId, instanceId);
        const guide = { id: 'guide', type: 'Guide', viewInstanceId: 'm:1' };
        const first = { sourceEpoch: 1, views: [guide], refs: [] };
        expect(receiver.accept(first, [{ name: 'Guide', id: 'guide', staticText: '' }])).toMatchObject({
            status: 'published', snapshot: { views: [{ ...guide, body: '', static: true, toolIds: [], canClose: false }] },
        });
        expect(receiver.accept({ ...first, views: [{ ...guide, body: '' }] })).toMatchObject({ status: 'rejected' });
        expect(receiver.accept({ ...first, sourceEpoch: 2, views: [{ ...guide, viewInstanceId: 'm:2' }] })).toMatchObject({
            status: 'published', snapshot: { views: [{ ...guide, viewInstanceId: 'm:2', body: '' }] },
        });
        receiver.dispose();
    });

    it('checks the normalized declaration domain independently of the raw declaration bytes', () => {
        const receiver = new SemanticSnapshotReceiver(appId, instanceId);
        const table = [{ ...declarations[0], tools: [{ name: 'read', description: '', inputSchema: {
            type: 'object', properties: {}, additionalProperties: false,
        } }] }];
        // Seal adds required: [] to this actual wire schema. The raw table can fit
        // exactly while its normalized table is too large.
        const cap = 2 * 1024 * 1024;
        const padding = cap - Buffer.byteLength(JSON.stringify(table));
        table[0].tools[0].description = 'x'.repeat(padding);
        try {
            expect(Buffer.byteLength(JSON.stringify(table))).toBe(cap);
            const refusal = receiver.accept(frame(1), table);
            expect(refusal).toMatchObject({ status: 'rejected', issue: {
                code: 'SNAPSHOT_CAPACITY', message: expect.stringContaining('limit 2097152 UTF-8 bytes'),
            } });
            table[0].tools[0].description = 'Read';
            expect(receiver.accept(frame(2), table).status).toBe('published');
        } finally { receiver.dispose(); }
    });

    it('preserves actual retained-frame charges and recovers the same blocked epoch after a real hold is released', () => {
        const receiver = new SemanticSnapshotReceiver(appId, instanceId);
        const holds: Array<{release(): void}> = [];
        const large = 'x'.repeat(9 * 1024 * 1024);
        try {
            const first = receiver.accept(frame(1, large), declarations);
            if (first.status === 'rejected') throw Error(first.issue.message);
            const a = receiver.hold(first.snapshot.id);
            if (a.status !== 'acquired') throw Error(a.issue.message);
            holds.push(a.hold);
            const second = receiver.accept(frame(2, large + 'b'));
            if (second.status === 'rejected') throw Error(second.issue.message);
            const b = receiver.hold(second.snapshot.id);
            if (b.status !== 'acquired') throw Error(b.issue.message);
            holds.push(b.hold);
            const third = frame(3, 'replacement');
            expect(receiver.accept(third)).toMatchObject({ status: 'rejected', issue: {
                code: 'SNAPSHOT_CAPACITY', message: expect.stringMatching(/limit 33554432 bytes; required \d+/),
            } });
            a.hold.release();
            const repaired = receiver.accept(third);
            expect(repaired).toMatchObject({ status: 'published', snapshot: { revision: 3 } });
            expect(receiver.accept(third)).toMatchObject({ status: 'unchanged', snapshot: repaired.status !== 'rejected' ? repaired.snapshot : undefined });
        } finally { for (const hold of holds) hold.release(); receiver.dispose(); }
    }, 15000);

    it('accepts large healthy data and keeps equal resampling stable across epoch digits', () => {
        const receiver = new SemanticSnapshotReceiver(appId, instanceId);
        const body = 'x'.repeat(9 * 1024 * 1024);
        expect(receiver.accept(frame(1), declarations).status).toBe('published');
        const first = receiver.accept(frame(2, body));
        if (first.status !== 'published') throw Error(JSON.stringify(first));
        try {
            for (let count = 0; count < 3; count++) {
                const repeated = receiver.accept(frame(2, body));
                expect(repeated.status).toBe('unchanged');
                if (repeated.status !== 'rejected') expect(repeated.snapshot).toBe(first.snapshot);
            }
            expect(receiver.accept(frame(10, body)).status).toBe('unchanged');
            expect(receiver.accept(frame(11, body + 'x')).status).toBe('published');
        } finally { receiver.dispose(); }
    });
});
