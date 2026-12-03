import { expect, it } from 'vitest';
import { SnapshotDataError } from './json.js';
import { createSnapshotCore } from './store.js';
import { SNAPSHOT_SCHEMA_VERSION, type MinimalViewType, type PreparedAppSnapshotDraft } from './types.js';

const identity = { appId: 'editor', instanceId: 'instance' };
const declarations: readonly MinimalViewType[] = [{ name: 'Page', multiplicity: 'single', id: 'page',
    contextual: false, hasClose: false, tools: [] }];
const frame = (sourceEpoch: number, body: string): PreparedAppSnapshotDraft => ({
    ...identity, schemaVersion: SNAPSHOT_SCHEMA_VERSION, sourceEpoch,
    views: [{ type: 'Page', id: 'page', viewInstanceId: 'm:1', name: 'Page', body, toolIds: [], canClose: false }],
    refs: {}, tools: {},
});

const onCapture = (input: PreparedAppSnapshotDraft, intercept: () => void) => new Proxy(input, {
    ownKeys(target) {
        intercept();
        return Reflect.ownKeys(target);
    },
});

it.each(['stop', 'dispose'] as const)('does not publish after reentrant %s during capture', method => {
    const core = createSnapshotCore(identity);
    expect(core.committer.accept(frame(1, 'first'), declarations).status).toBe('published');
    try {
        expect(core.committer.accept(onCapture(frame(2, 'changed'), core.lifecycle[method])))
            .toMatchObject({ status: 'rejected', issue: { code: 'APP_STOPPED' } });
        expect(core.store.readLatest(identity.appId)).toEqual({ status: 'stopped' });
    } finally {
        core.lifecycle.dispose();
    }
});

it('keeps a newer Frame published during capture of an older Frame', () => {
    const core = createSnapshotCore(identity);
    expect(core.committer.accept(frame(1, 'first'), declarations).status).toBe('published');
    const older = onCapture(frame(2, 'older'), () => {
        expect(core.committer.accept(frame(3, 'newest'))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
    });
    try {
        expect(core.committer.accept(older)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        expect(core.store.readLatest(identity.appId)).toMatchObject({ status: 'ready', snapshot: { views: [{ body: 'newest' }] } });
    } finally {
        core.lifecycle.dispose();
    }
});

it('publishes a still-current Frame after an intermediate captured Frame is committed', () => {
    const core = createSnapshotCore(identity);
    expect(core.committer.accept(frame(1, 'first'), declarations).status).toBe('published');
    const latest = onCapture(frame(3, 'latest'), () => {
        expect(core.committer.accept(frame(2, 'intermediate'))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
    });
    try {
        expect(core.committer.accept(latest)).toMatchObject({ status: 'published', snapshot: { revision: 3, views: [{ body: 'latest' }] } });
    } finally {
        core.lifecycle.dispose();
    }
});

it('rechecks the held budget when the current Snapshot is acquired during capture', () => {
    const core = createSnapshotCore({ ...identity, maxHeldSnapshotBytes: 192 });
    const first = core.committer.accept(frame(1, 'first'), declarations);
    if (first.status !== 'published') throw new Error('The fixture requires one current Snapshot.');
    const acquired: { result?: ReturnType<typeof core.store.acquire> } = {};
    const changed = onCapture(frame(2, 'changed'), () => {
        acquired.result = core.store.acquire(first.snapshot.id);
    });
    try {
        expect(core.committer.accept(changed)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(acquired.result).toMatchObject({ status: 'acquired' });
        if (acquired.result?.status !== 'acquired') throw new Error('The original Snapshot was not held.');
        acquired.result.hold.release();
        delete acquired.result;
        expect(core.committer.accept(frame(2, 'changed'))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
    } finally {
        if (acquired.result?.status === 'acquired') acquired.result.hold.release();
        core.lifecycle.dispose();
    }
});

it('preserves the code and path of a structured capture failure', () => {
    const core = createSnapshotCore(identity);
    expect(core.committer.accept(frame(1, 'first'), declarations).status).toBe('published');
    const error = new SnapshotDataError('SNAPSHOT_INVALID', '$.views', 'The Snapshot could not be captured.');
    const issue = { code: error.code, path: error.path, message: error.message };
    try {
        expect(core.committer.accept(onCapture(frame(2, 'changed'), () => { throw error; }))).toMatchObject({ status: 'rejected', issue });
        expect(core.store.readLatest(identity.appId)).toMatchObject({ status: 'degraded', issue });
    } finally {
        core.lifecycle.dispose();
    }
});
