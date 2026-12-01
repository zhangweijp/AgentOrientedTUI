import { describe, expect, it, vi } from 'vitest';
import { commitAppFrame, commitPreparedFrame, SemanticProjectionCoordinator, type AppFrameRef, type CompleteProjectionFrame } from './coordinator.js';
import { createSnapshotCore, currentPublishedEpoch } from '../snapshot/store.js';
import type { JsonValue, ViewSnapshot } from '../snapshot/types.js';
import { createViewOwnedTools } from '../tool/view-owned-tools.js';
import { viewToolReceiver } from '../tool/source-binding.js';
import { SnapshotDataError } from '../snapshot/json.js';
import { SNAPSHOT_RECEIVE_LIMITS } from '../snapshot/snapshot-support.js';

const aa = { viewId: 'aa', viewInstanceId: 'm:1' };
const bb = { viewId: 'bb', viewInstanceId: 'm:2' };
const view = (owner = aa, value = 'body'): ViewSnapshot => ({
    toolIds: [], canClose: false, id: owner.viewId, name: owner.viewId, type: owner.viewId === 'bb' ? 'Other' : 'File', viewInstanceId: owner.viewInstanceId,
    body: value,
});
const ref = (owner: typeof aa, id: string, value: JsonValue) => ({ ...owner, id, value, scope: 'protected' as const,
    valueSchema: { anyOf: [{ type: 'null' }, { type: 'number' }, { type: 'boolean' }, { type: 'string' }, { type: 'object' }] } });

function fixture() {
    const identity = () => ({ appId: 'app', instanceId: 'run' });
    const c = new SemanticProjectionCoordinator({ identity });
    const core = createSnapshotCore(identity());
    const declarations = [{ name: 'File', multiplicity: 'single', contextual: false, hasClose: true, id: 'aa', tools: [] }, { name: 'Other', multiplicity: 'single', contextual: false, hasClose: true, id: 'bb', tools: [] }] as const;
    const frame = (views = [view(), view(bb)], refs: CompleteProjectionFrame['refs'] = [], accept?: () => void) =>
        ({ views, tools: [], refs, viewTypes: declarations, ...(accept ? { accept } : {}) });
    return { c, frame, core, declarations, publish: () => c.publishTo(core.committer, core.store.inspect().currentSnapshots ? undefined : declarations) };
}

function publishedRefs(core: ReturnType<typeof createSnapshotCore>) {
    const latest = core.store.readLatest('app');
    if (latest.status !== 'ready') throw Error('Expected the currently published Refs');
    return Object.values(latest.snapshot.refs);
}

describe('shared complete projection frame', () => {
    it('omits absent issue paths when the App reuses a projection issue in a JSON result', () => {
        const { c } = fixture();
        const registry = createViewOwnedTools('app', 'run');
        registry.defineViewTypes([{ name: 'File', multiplicity: 'single', contextual: false, tools: [] }]);
        const result = commitAppFrame(c, registry, () => ({
            views: [{}, {}].map(owner => ({ owner, type: 'File', body: '', refs: [] })),
        }));
        if (result.ok) throw new Error('Expected the duplicate single View to be refused');
        expect(result.issue.code).toBe('SNAPSHOT_INVALID');
        expect(Object.hasOwn(result.issue, 'path')).toBe(false);
    });

    it('reads the routing ID of the actual mounted owner even when names match', () => {
        const { c } = fixture();
        const registry = createViewOwnedTools('app', 'run');
        registry.defineViewTypes([{ name: 'File', multiplicity: 'multiple', contextual: false, tools: [] }]);
        const a = {}, b = {}, unused = {};
        const commit = (owners: readonly object[]) => commitAppFrame(c, registry, () => ({
            views: owners.map(owner => ({ owner, type: 'File', name: 'index.ts', body: '', refs: [] })),
        }));
        expect(c.readViewId(a, registry)).toBeUndefined();
        expect(commit([a, b])).toMatchObject({ok:true});
        expect(c.readViewId(a, registry)).toBe('File_1');
        expect(c.readViewId(b, registry)).toBe('File_2');
        expect(c.readViewId(unused, registry)).toBeUndefined();
        commit([a]);
        expect(c.readViewId(b, registry)).toBeUndefined();
        commitAppFrame(c, registry, () => { throw new Error('render fault'); });
        expect(c.readViewId(a, registry)).toBeUndefined();
        commit([a]);
        expect(c.readViewId(a, registry)).toBe('File_1');
        c.close();
        expect(c.readViewId(a, registry)).toBeUndefined();
        registry.dispose();
    });
    it('reuses the same frame on resampling and advances the execution epoch on an identical Commit', () => {
        const { c, frame, core, declarations } = fixture();
        const draft = () => {
            const publication = c.nextPublication();
            if (!('draft' in publication)) throw new Error('Expected a prepared projection');
            return publication.draft;
        };
        expect(core.store.readLatest('app').status).toBe('unready');
        commitPreparedFrame(c, () => frame());
        const first = draft();
        expect(first.sourceEpoch).toBe(1);
        const initial = core.committer.accept(first, declarations);
        if (initial.status !== 'published') throw new Error('Expected the initial snapshot');
        expect(draft()).toBe(first);
        expect(core.committer.accept(draft())).toEqual({ status: 'unchanged', snapshot: initial.snapshot });
        expect(currentPublishedEpoch(initial.snapshot)).toBe(1);
        commitPreparedFrame(c, () => {
            expect(c.healthy).toBe(false);
            expect(draft).toThrow('Projection commit is still active');
            return frame();
        });
        expect(draft().sourceEpoch).toBe(2);
        expect(currentPublishedEpoch(initial.snapshot)).toBe(1);
        expect(core.committer.accept(draft())).toEqual({ status: 'unchanged', snapshot: initial.snapshot });
        expect(currentPublishedEpoch(initial.snapshot)).toBe(2);
        commitPreparedFrame(c, () => { throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', '$.views', 'fixture fault'); });
        expect(c.nextPublication()).toEqual({ failure: {
            appId: 'app', instanceId: 'run', sourceEpoch: 2, issue: c.failure,
        } });
        expect(c.publishTo(core.committer)).toMatchObject({ status: 'rejected' });
        expect(currentPublishedEpoch(initial.snapshot)).toBeUndefined();
        commitPreparedFrame(c, () => frame());
        expect(draft().sourceEpoch).toBe(3);
        expect(core.committer.accept(draft())).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
        expect(currentPublishedEpoch(initial.snapshot)).toBe(3);
        c.close();
        expect(c.healthy).toBe(false);
        expect(draft).toThrow();
        core.lifecycle.stop();
        expect(currentPublishedEpoch(initial.snapshot)).toBeUndefined();
    });

    it('installs openings only after the complete App frame passes validation', async () => {
        const { c, core } = fixture();
        const registry = createViewOwnedTools('app', 'run');
        registry.defineViewTypes([{ name: 'File', multiplicity: 'multiple', contextual: true, tools: [{
            name: 'read', description: 'Read the current file', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            execute: (_input, context) => ({ success: true, data: { file: context?.file ?? null } }),
        }] }]);
        const publish = () => c.publishTo(core.committer, core.store.inspect().currentSnapshots ? undefined : registry.viewTypes());
        const owner = {};
        const commit = (mount: object, file: string, refs: readonly AppFrameRef[] = []) => commitAppFrame(c, registry, () => ({
            views: [{ idPrefix: 'editor', type: 'File', name: 'Editor', body: 'Editor',
                owner: mount, refs, context: { file } }],
        }));
        try {
            expect(commit(owner, 'test.txt')).toMatchObject({ok:true});
            expect(publish().status).toBe('published');
            const source = core.store.readLatest('app');
            if (source.status !== 'ready') throw new Error('Expected a published editor');
            const tool = Object.values(source.snapshot.tools)[0]!;
            const receiver = viewToolReceiver(source.snapshot.views[0]!, tool.id)!;
            const selected = { id: 'selected', value: 1, valueSchema: { type: 'number' }, scope: 'private' as const };

            // A replacement mount is valid in the registry. Its duplicate Ref fails in the coordinator.
            expect(commit({}, 'discarded.txt', [selected, selected])).toMatchObject({
                ok: false, issue: { code: 'SNAPSHOT_INVALID', path: '$.refs' },
            });
            expect(publish().status).toBe('rejected');
            expect(registry.getView('editor_1')?.viewInstanceId).toBe(receiver.viewInstanceId);
            // Probe the registry directly to identify which handler it retained while the source is degraded.
            expect(await registry.invokeTypeTool(tool, receiver, {}, { file: 'test.txt' })).toMatchObject({ result: { data: { file: 'test.txt' } } });

            expect(commit(owner, 'notes.txt')).toMatchObject({ok:true});
            expect(publish().status).toBe('published');
            const recovered = core.store.readLatest('app');
            if (recovered.status !== 'ready') throw new Error('Expected the recovered editor');
            const recoveredReceiver = viewToolReceiver(recovered.snapshot.views[0]!, tool.id)!;
            expect(recoveredReceiver.viewInstanceId).toBe(receiver.viewInstanceId);
            expect(await registry.invokeTypeTool(tool, receiver, {}, { file: 'test.txt' })).toMatchObject({ result: { data: { file: 'test.txt' } } });
            expect(await registry.invokeTypeTool(tool, recoveredReceiver, {}, { file: 'notes.txt' })).toMatchObject({ result: { data: { file: 'notes.txt' } } });
        } finally {
            c.close();
            registry.dispose();
            core.lifecycle.dispose();
        }
    });

    it('publishes a single explicit failure state and recovers on the next valid frame', () => {
        const { c, frame, core, publish } = fixture();
        const accept = vi.fn();
        const complete = (views: ViewSnapshot[]) => commitPreparedFrame(c, () => frame(views, [], accept));
        expect(complete([view()])).toMatchObject({ ok: true });
        expect(publish().status).toBe('published');
        const failure = complete([view(), view(bb, 'b'.repeat(SNAPSHOT_RECEIVE_LIMITS.maxApproxBytes))]);
        expect(failure).toMatchObject({ ok: false });
        const diagnostic = c.failure;
        expect(diagnostic).toMatchObject({ code: 'SNAPSHOT_CAPACITY' });
        expect(publish()).toMatchObject({ status: 'rejected', issue: diagnostic });
        expect(c.token().epoch).toBe(1);
        expect(accept).toHaveBeenCalledTimes(1);
        expect(core.store.readLatest('app')).toMatchObject({ status: 'degraded' });
        expect(core.store.readLatest('app')).not.toHaveProperty('lastGood');
        expect(complete([view()])).toMatchObject({ ok: true });
        expect(publish()).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
        c.close();
        expect(complete([view()])).toMatchObject({ok:false,issue:{code:'APP_STOPPED'}});
    });

    it('accepts a complete frame without a virtual Observation preflight', () => {
        const views = [view(aa, 'a'.repeat(400 * 1024)), view(bb, 'b'.repeat(400 * 1024))];
        const { c, frame, publish } = fixture();
        expect(commitPreparedFrame(c, () => frame(views))).toMatchObject({ ok: true });
        expect(publish().status).toBe('published');
    });

    it.each([false, true])('keeps the prior installed frame on real capacity rejection (same-route replacement: %s)', replace => {
        const before = view(aa, 'a'.repeat(300 * 1024));
        const { c, frame, core, publish } = fixture();
        expect(commitPreparedFrame(c, () => frame([before]))).toMatchObject({ ok: true });
        expect(publish().status).toBe('published');
        const first = replace ? { ...before, viewInstanceId: 'm:3' } : before;
        const accept = vi.fn();
        expect(commitPreparedFrame(c, () => frame([first, view(bb, 'b'.repeat(SNAPSHOT_RECEIVE_LIMITS.maxApproxBytes))], [], accept)))
            .toMatchObject({ ok:false });
        expect(accept).not.toHaveBeenCalled();
        expect(publish().status).toBe('rejected');
        expect(c.token().epoch).toBe(1);
        expect(core.store.readLatest('app')).toMatchObject({ status: 'degraded' });
        expect(commitPreparedFrame(c, () => frame([first, view(bb)]))).toMatchObject({ ok: true });
        expect(publish().status).toBe('published');
        expect(core.store.readLatest('app')).toMatchObject({ status: 'ready', snapshot: { views: [first, view(bb)] } });
    });

    it.each([false, true])('rejects an oversized frame without installing it (prior healthy frame: %s)', hasBaseline => {
        const { c, frame } = fixture();
        if (hasBaseline) commitPreparedFrame(c, () => frame());
        const accept = vi.fn();
        const half = SNAPSHOT_RECEIVE_LIMITS.maxApproxBytes / 2;
        const large = [view(aa, 'a'.repeat(half)), view(bb, 'b'.repeat(half))];
        expect(commitPreparedFrame(c, () => frame(large, [], accept)))
            .toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(accept).not.toHaveBeenCalled();
        expect(c.token().epoch).toBe(hasBaseline ? 1 : 0);
    });

    it('fails closed if installation cannot be certified, and rejects close during preparation', () => {
        const { c, frame, publish } = fixture();
        expect(commitPreparedFrame(c, () => frame([view()]))).toMatchObject({ ok: true });
        expect(publish().status).toBe('published');
        expect(commitPreparedFrame(c, () => frame([view()], [], () => { throw Error('install failed'); })))
            .toMatchObject({ ok:false });
        expect(c.healthy).toBe(false);
        expect(publish().status).toBe('rejected');
        const retry = vi.fn(() => frame());
        expect(commitPreparedFrame(c, retry)).toMatchObject({ ok:false, issue:{code:'APP_STOPPED'} });
        expect(retry).not.toHaveBeenCalled();
        const other = fixture();
        const install = vi.fn();
        expect(commitPreparedFrame(other.c, () => { other.c.close(); return other.frame([], [], install); }))
            .toMatchObject({ ok:false, issue:{code:'APP_STOPPED'} });
        expect(install).not.toHaveBeenCalled();
    });

    it('keeps first null and non-null → null transitions, including falsy replacements', () => {
        const { c, frame, publish, core } = fixture();
        for (const value of [null, 7, null, false, 0, ''] as const) {
            expect(commitPreparedFrame(c, () => frame([view()], [ref(aa, 'selected', value)]))).toMatchObject({ ok: true });
            expect(publish().status).toBe('published');
            const snapshot = core.store.readLatest('app');
            if (snapshot.status !== 'ready') throw Error('Expected a published value');
            expect(Object.values(snapshot.snapshot.refs)[0]?.target).toEqual({ kind: 'snapshot-value', payload: value });
        }
    });

    it('rejects async producers and disguised Promise results without accepting their frames', () => {
        const { c, frame, core, publish } = fixture();
        commitPreparedFrame(c, () => frame());
        expect(publish().status).toBe('published');
        const native = vi.fn();
        const operation = async () => { native(); return frame(); };
        // @ts-expect-error A candidate builder is synchronous.
        expect(commitPreparedFrame(c, operation)).toMatchObject({ ok: false, issue: { message: expect.stringContaining('must be synchronous') } });
        expect(native).not.toHaveBeenCalled();
        const disguised = () => Promise.reject(new Error('rejected author work')) as unknown as CompleteProjectionFrame;
        expect(commitPreparedFrame(c, disguised)).toMatchObject({ ok: false, issue: { message: expect.stringContaining('must be synchronous') } });
        expect(publish().status).toBe('rejected');
        expect(core.store.readLatest('app')).toMatchObject({ status: 'degraded' });
        expect(core.store.readLatest('app')).not.toHaveProperty('lastGood');
    });

    it('revokes access to the prepared payload on close and rejects late submissions', () => {
        const { c, frame } = fixture();
        commitPreparedFrame(c, () => frame([view()], [ref(aa, 'selected', { value: 1 })]));
        expect(c.refDescriptor(aa.viewId, aa.viewInstanceId, 'selected')?.target.payload).toEqual({ value: 1 });
        c.close();
        expect(c.refDescriptor(aa.viewId, aa.viewInstanceId, 'selected')).toBeUndefined();
        expect(commitPreparedFrame(c, () => frame())).toMatchObject({ok:false,issue:{code:'APP_STOPPED'}});
        expect(() => c.nextPublication()).toThrow(expect.objectContaining({ code: 'PROJECTION_CLOSED' }));
    });

    it('notifies once after completed synchronous submissions and isolates faulty listeners', async () => {
        const { c, frame } = fixture();
        const seen: number[] = [];
        c.subscribe(() => { throw new Error('Listener failure'); });
        const unsubscribe = c.subscribe(token => seen.push(token.epoch));
        commitPreparedFrame(c, () => frame());
        commitPreparedFrame(c, () => {
            expect(c.token()).toEqual({ epoch: 1, ready: false });
            expect(seen).toEqual([]);
            return frame();
        });
        await Promise.resolve();
        expect(seen).toEqual([2]);
        unsubscribe();
        commitPreparedFrame(c, () => frame());
        await Promise.resolve();
        expect(seen).toEqual([2]);
    });

    it('detaches Ref payloads and resends only the accepted frame without calling the producer', () => {
        const { c, frame, publish, core } = fixture();
        const a = { value: 1 };
        const b = { value: 2 };
        const build = vi.fn(() => frame([view(), view(bb)], [ref(aa, 'items', a), ref(bb, 'selected', b)]));
        commitPreparedFrame(c, build);
        expect(publish().status).toBe('published');
        a.value = 3;
        expect(publish().status).toBe('unchanged');
        expect(build).toHaveBeenCalledTimes(1);
        expect(publishedRefs(core).map(ref => ref.target.payload)).toEqual([{ value: 1 }, { value: 2 }]);
        b.value = 4;
        commitPreparedFrame(c, build);
        expect(publish().status).toBe('published');
        expect(publishedRefs(core).map(ref => ref.target.payload)).toEqual([{ value: 3 }, { value: 4 }]);
        expect(Object.isFrozen(a)).toBe(false);
    });

    it('rejects reentrant submissions even when the producer swallows the exception', () => {
        const { c, frame, publish, core } = fixture();
        commitPreparedFrame(c, () => frame([view()], [ref(aa, 'selected', { value: 1 })]));
        const initial = publish();
        if (initial.status !== 'published') throw Error('Expected the original frame');
        const retained = core.store.acquire(initial.snapshot.id);
        if (retained.status !== 'acquired') throw Error(retained.issue.message);
        try {
            const accept = vi.fn();
            expect(commitPreparedFrame(c, () => {
                expect(commitPreparedFrame(c, () => frame([], [], accept))).toMatchObject({ok:false,issue:{message:expect.stringContaining('cannot change during preparation')}});
                return frame([view(aa, 'uncommitted')], [ref(aa, 'selected', { value: 2 })], accept);
            })).toMatchObject({ ok: false });
            expect(publish().status).toBe('rejected');
            expect(accept).not.toHaveBeenCalled();
            expect(c.refDescriptor(aa.viewId, aa.viewInstanceId, 'selected')).toBeUndefined();
            expect(Object.values(retained.hold.snapshot.refs)[0]?.target.payload).toEqual({ value: 1 });
        } finally { retained.hold.release(); }
    });

    it('requires unambiguous IDs while keeping dotted keys in JSON values', () => {
        const { c, frame, publish, core } = fixture();
        for (const id of ['items.0', 'items[0]']) {
            expect(commitPreparedFrame(c, () => frame([view()], [ref(aa, id, {})]))).toMatchObject({ ok: false });
        }
        expect(commitPreparedFrame(c, () => frame([view({ ...aa, viewId: 'a.b' })]))).toMatchObject({ ok: false });
        expect(c.nextPublication()).toMatchObject({ failure: { issue: { code: 'SNAPSHOT_INVALID' } } });
        expect(commitPreparedFrame(c, () => frame([view()], [ref(aa, 'items', { 'file.path': 'notes/a.txt' })])))
            .toMatchObject({ ok: true });
        expect(publish().status).toBe('published');
        expect(publishedRefs(core)).toMatchObject([{ id: 'items', target: { payload: { 'file.path': 'notes/a.txt' } } }]);
    });
});
