import { expect, it, vi } from 'vitest';
import { SnapshotDataError } from './json.js';
import { createSnapshotCore } from './store.js';
import { SNAPSHOT_SCHEMA_VERSION, type MinimalViewType, type PreparedAppSnapshotDraft } from './types.js';

const identity = { appId: 'editor', instanceId: 'instance' };
const declarations: readonly MinimalViewType[] = [{ name: 'Page', multiplicity: 'single', id: 'page',
    contextual: false, hasClose: false, tools: [] }];
const frame = (sourceEpoch: number, body: string): PreparedAppSnapshotDraft => ({
    ...identity, schemaVersion: SNAPSHOT_SCHEMA_VERSION, sourceEpoch, capturedAt: sourceEpoch,
    views: [{ type: 'Page', id: 'page', viewInstanceId: 'm:1', name: 'Page', body, toolIds: [], canClose: false }],
    refs: {}, tools: {},
});

const nativeEncode = TextEncoder.prototype.encode;

it.each(['stop', 'dispose'] as const)('does not publish a captured frame after reentrant %s during encoding', method => {
    const core = createSnapshotCore(identity);
    expect(core.committer.accept(frame(1, 'first'), declarations).status).toBe('published');
    const encoder = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementationOnce(function (this: TextEncoder, text) {
        core.lifecycle[method]();
        return nativeEncode.call(this, text);
    });
    try {
        expect(core.committer.accept(frame(2, 'changed'))).toMatchObject({ status: 'rejected', issue: { code: 'APP_STOPPED' } });
        expect(core.store.readLatest(identity.appId)).toEqual({ status: 'stopped' });
    } finally {
        encoder.mockRestore();
        core.lifecycle.dispose();
    }
});

it('keeps a newer Frame published during encoding of an older Frame', () => {
    const core = createSnapshotCore(identity);
    expect(core.committer.accept(frame(1, 'first'), declarations).status).toBe('published');
    const encoder = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementationOnce(function (this: TextEncoder, text) {
        expect(core.committer.accept(frame(3, 'newest'))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
        return nativeEncode.call(this, text);
    });
    try {
        expect(core.committer.accept(frame(2, 'older'))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        expect(core.store.readLatest(identity.appId)).toMatchObject({ status: 'ready', snapshot: { views: [{ body: 'newest' }] } });
    } finally {
        encoder.mockRestore();
        core.lifecycle.dispose();
    }
});

it('publishes a still-current Frame after reentry without encoding it twice', () => {
    const core = createSnapshotCore(identity);
    expect(core.committer.accept(frame(1, 'first'), declarations).status).toBe('published');
    const encoder = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementationOnce(function (this: TextEncoder, text) {
        expect(core.committer.accept(frame(2, 'intermediate'))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
        return nativeEncode.call(this, text);
    });
    try {
        expect(core.committer.accept(frame(3, 'latest'))).toMatchObject({ status: 'published', snapshot: { revision: 3 } });
        expect(encoder).toHaveBeenCalledTimes(2);
    } finally {
        encoder.mockRestore();
        core.lifecycle.dispose();
    }
});

it('rechecks the held budget when the current Snapshot is acquired during encoding', () => {
    const core = createSnapshotCore({ ...identity, maxHeldSnapshotBytes: 192 });
    const first = core.committer.accept(frame(1, 'first'), declarations);
    if (first.status !== 'published') throw new Error('The fixture requires one current Snapshot.');
    const acquired: { result?: ReturnType<typeof core.store.acquire> } = {};
    const encoder = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementationOnce(function (this: TextEncoder, text) {
        acquired.result = core.store.acquire(first.snapshot.id);
        return nativeEncode.call(this, text);
    });
    try {
        expect(core.committer.accept(frame(2, 'changed'))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(acquired.result).toMatchObject({ status: 'acquired' });
        if (acquired.result?.status !== 'acquired') throw new Error('The original Snapshot was not held.');
        acquired.result.hold.release();
        delete acquired.result;
        expect(core.committer.accept(frame(2, 'changed'))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
    } finally {
        encoder.mockRestore();
        if (acquired.result?.status === 'acquired') acquired.result.hold.release();
        core.lifecycle.dispose();
    }
});

it('preserves the code and path of a structured encoding failure', () => {
    const core = createSnapshotCore(identity);
    expect(core.committer.accept(frame(1, 'first'), declarations).status).toBe('published');
    const error = new SnapshotDataError('SNAPSHOT_INVALID', '$.encoded', 'The encoded Snapshot could not be produced.');
    const issue = { code: error.code, path: error.path, message: error.message };
    const encoder = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementationOnce(() => { throw error; });
    try {
        expect(core.committer.accept(frame(2, 'changed'))).toMatchObject({ status: 'rejected', issue });
        expect(core.store.readLatest(identity.appId)).toMatchObject({ status: 'degraded', issue });
    } finally {
        encoder.mockRestore();
        core.lifecycle.dispose();
    }
});
