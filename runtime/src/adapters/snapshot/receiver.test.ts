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
    it('rejects an invalid declaration name before materializing its oversized escaped Tool ID', () => {
        const receiver = new SemanticSnapshotReceiver(appId, instanceId);
        const longName = 'tool' + '\0'.repeat(4_500_000);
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
                code: 'SNAPSHOT_INVALID', path: '$.viewTypes[0].tools[0].name',
            } });
            expect(receiver.accept(frame(2), declarations)).toMatchObject({ status: 'published', snapshot: { revision: 1 } });
        } finally { stringify.mockRestore(); receiver.dispose(); }
    });

    it('seals valid open declarations and recognizes subsequent app commits', () => {
        const receiver = new SemanticSnapshotReceiver(appId, instanceId);
        expect(receiver.accept(frame(1))).toMatchObject({ status: 'rejected', issue: { path: '$.viewTypes' } });
        expect(receiver.accept(frame(1), declarations)).toMatchObject({ status: 'rejected', issue: { path: '$.viewTypes' } });
        expect(receiver.accept(frame(2), declarations)).toMatchObject({ status: 'published', snapshot: { schemaVersion: 10 } });
        expect(receiver.accept(frame(2))).toMatchObject({ status: 'unchanged' });
        expect(receiver.accept(frame(3, 'next'), declarations)).toMatchObject({ status: 'rejected', issue: { path: '$.viewTypes' } });
        expect(receiver.accept(frame(3, 'next'))).toMatchObject({ status: 'rejected', issue: { path: '$.viewTypes' } });
        expect(receiver.accept(frame(4, 'next'))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
        receiver.stop();
        expect(receiver.accept(frame(5))).toMatchObject({ status: 'rejected', issue: { code: 'APP_STOPPED' } });
        receiver.dispose();
    });

    it('rejects delayed older samples without degrading the accepted one', () => {
        const receiver = new SemanticSnapshotReceiver(appId, instanceId);
        const published = receiver.accept(frame(2, 'new'), declarations);
        if (published.status !== 'published') throw new Error('Expected the initial publication');
        expect(published.snapshot).not.toHaveProperty('producerSeq');
        expect(published.snapshot).not.toHaveProperty('healthySince');
        expect(receiver.accept(frame(1, 'old'))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        expect(receiver.accept({ ...frame(1, 'old'), refs: null })).toMatchObject({
            status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' },
        });
        const sampled = receiver.accept(frame(2, 'new'));
        if (sampled.status !== 'unchanged') throw new Error('Expected the accepted publication to stay ready');
        expect(sampled.snapshot).toBe(published.snapshot);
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
        expect(receiver.accept(frame(2))).toMatchObject(fault);
        expect(receiver.accept(frame(3)).status).toBe('published');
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
