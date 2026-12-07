import { describe, expect, it, vi } from 'vitest';
import { AppProducer, type AppFrameRef, type AppProjectionFrame } from './coordinator.js';
import { createSnapshotCore, currentPublishedEpoch } from '../snapshot/store.js';
import type { JsonValue } from '../snapshot/types.js';
import { SnapshotDataError } from '../snapshot/json.js';
import { LOCAL_JSON_LIMITS } from '../snapshot/snapshot-support.js';

const aa = 'a';
const bb = 'b';
const view = (key = aa, body = 'body', refs: readonly AppFrameRef[] = []) => ({
    key, type: key === bb ? 'Other' : 'File', body, refs,
});
const ref = (id: string, value: JsonValue): AppFrameRef => ({ id, value,
    valueSchema: { anyOf: [{ type: 'null' }, { type: 'number' }, { type: 'boolean' }, { type: 'string' }, { type: 'object' }] } });
const oversizedBody = () => 'b'.repeat(LOCAL_JSON_LIMITS.maxApproxBytes / 2);

function fixture() {
    const identity = { appId: 'app', instanceId: 'run' };
    const c = new AppProducer(identity.appId, identity.instanceId);
    c.defineViewTypes([
        { name: 'File', multiplicity: 'single', contextual: false, id: 'aa', tools: [] },
        { name: 'Other', multiplicity: 'single', contextual: false, id: 'bb', tools: [] },
        { name: 'Draft', multiplicity: 'multiple', contextual: false, tools: [] },
    ]);
    const core = createSnapshotCore(identity);
    const frame = (views: AppProjectionFrame['views'] = [view(), view(bb)]): AppProjectionFrame => ({ views });
    const commit = (build: () => AppProjectionFrame) => c.commit(build);
    return { c, frame, commit, core,
        publish: () => c.publishTo(core.committer, { includeViewTypes: core.store.inspect().currentSnapshots === 0 }) };
}

function publishedRefs(core: ReturnType<typeof createSnapshotCore>) {
    const latest = core.store.readLatest('app');
    if (latest.status !== 'ready') throw Error('Expected the currently published Refs');
    return Object.values(latest.snapshot.refs);
}

describe('shared complete projection frame', () => {
    it('omits absent issue paths when the App reuses a projection issue in a JSON result', () => {
        const c = new AppProducer('app', 'run');
        c.defineViewTypes([{ name: 'File', multiplicity: 'single', contextual: false, tools: [] }]);
        const result = c.commit(() => ({
            views: ['first', 'second'].map(key => ({ key, type: 'File', body: '', refs: [] })),
        }));
        if (result.ok) throw new Error('Expected the duplicate single View to be refused');
        expect(result.issue.code).toBe('SNAPSHOT_INVALID');
        expect(Object.hasOwn(result.issue, 'path')).toBe(false);
    });

    it('reads the routing ID of the exact mounted key even when names match', () => {
        const c = new AppProducer('app', 'run');
        c.defineViewTypes([{ name: 'File', multiplicity: 'multiple', contextual: false, tools: [] }]);
        const a = 'a', b = 'b', unused = 'unused';
        const commit = (keys: readonly string[]) => c.commit(() => ({
            views: keys.map(key => ({ key, type: 'File', name: 'index.ts', body: '', refs: [] })),
        }));
        expect(c.readViewId('File', a)).toBeUndefined();
        expect(commit([a, b])).toMatchObject({ok:true});
        expect(c.readViewId('File', a)).toBe('File_1');
        expect(c.readViewId('File', b)).toBe('File_2');
        expect(c.readViewId('File', unused)).toBeUndefined();
        commit([a]);
        expect(c.readViewId('File', b)).toBeUndefined();
        c.commit(() => { throw new Error('render fault'); });
        expect(c.readViewId('File', a)).toBeUndefined();
        commit([a]);
        expect(c.readViewId('File', a)).toBe('File_1');
        c.close();
        expect(c.readViewId('File', a)).toBeUndefined();

    });
    it('reuses the same frame on resampling and advances the execution epoch on an identical Commit', () => {
        const { c, frame, commit, core } = fixture();
        const draft = () => {
            const publication = c.nextPublication();
            if (!('draft' in publication)) throw new Error('Expected a prepared projection');
            return publication.draft;
        };
        expect(core.store.readLatest('app').status).toBe('unready');
        expect(commit(frame).ok).toBe(true);
        const first = draft();
        expect(first.sourceEpoch).toBe(1);
        const initial = c.publishTo(core.committer, { includeViewTypes: true });
        if (initial.status !== 'published') throw new Error('Expected the initial snapshot');
        expect(draft()).toBe(first);
        expect(core.committer.accept(draft())).toEqual({ status: 'unchanged', snapshot: initial.snapshot });
        expect(currentPublishedEpoch(initial.snapshot)).toBe(1);
        expect(commit(() => {
            expect(c.healthy).toBe(false);
            expect(draft).toThrow('Projection commit is still active');
            return frame();
        }).ok).toBe(true);
        expect(draft().sourceEpoch).toBe(2);
        expect(currentPublishedEpoch(initial.snapshot)).toBe(1);
        expect(core.committer.accept(draft())).toEqual({ status: 'unchanged', snapshot: initial.snapshot });
        expect(currentPublishedEpoch(initial.snapshot)).toBe(2);
        commit(() => { throw new SnapshotDataError('SNAPSHOT_SERIALIZATION_ERROR', '$.views', 'fixture fault'); });
        expect(c.nextPublication()).toEqual({ failure: {
            appId: 'app', instanceId: 'run', sourceEpoch: 3, issue: c.failure,
        } });
        expect(c.nextPublication()).toEqual({ failure: {
            appId: 'app', instanceId: 'run', sourceEpoch: 3, issue: c.failure,
        } });
        expect(c.publishTo(core.committer)).toMatchObject({ status: 'rejected' });
        expect(currentPublishedEpoch(initial.snapshot)).toBeUndefined();
        expect(commit(frame).ok).toBe(true);
        expect(draft().sourceEpoch).toBe(4);
        expect(core.committer.accept(draft())).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
        expect(currentPublishedEpoch(initial.snapshot)).toBe(4);
        c.close();
        expect(c.healthy).toBe(false);
        expect(draft).toThrow();
        core.lifecycle.stop();
        expect(currentPublishedEpoch(initial.snapshot)).toBeUndefined();
    });

    it('installs openings only after the complete App frame passes validation', async () => {
        const c = new AppProducer('app', 'run');
        const core = createSnapshotCore({ appId: 'app', instanceId: 'run' });
        c.defineViewTypes([{ name: 'File', multiplicity: 'multiple', idPrefix: 'editor', contextual: true, tools: [{
            name: 'read', description: 'Read the current file', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            execute: (_input, context) => ({ success: true, data: { file: context?.file ?? null } }),
        }] }]);
        const publish = () => c.publishTo(core.committer, { includeViewTypes: core.store.inspect().currentSnapshots === 0 });
        const key = 'editor';
        const commit = (key: string, file: string, refs: readonly AppFrameRef[] = []) => c.commit(() => ({
            views: [{ type: 'File', name: 'Editor', body: 'Editor',
                key, refs, context: { file } }],
        }));
        try {
            expect(commit(key, 'test.txt')).toMatchObject({ok:true});
            expect(publish().status).toBe('published');
            const source = core.store.readLatest('app');
            if (source.status !== 'ready') throw new Error('Expected a published editor');
            const tool = Object.values(source.snapshot.tools)[0]!;
            const originalView = source.snapshot.views[0]!;
            const receiver = { viewId: originalView.id, viewInstanceId: originalView.viewInstanceId };
            const selected = { id: 'selected', value: 1, valueSchema: { type: 'number' } };

            // A replacement opening is discarded when the complete frame has a duplicate Ref.
            expect(commit('discarded', 'discarded.txt', [selected, selected])).toMatchObject({
                ok: false, issue: { code: 'SNAPSHOT_INVALID', path: '$.refs' },
            });
            expect(publish().status).toBe('rejected');


            // The original opening remains callable while publication is degraded.
            expect(await c.invokeTypeTool(tool, receiver, {}, { file: 'test.txt' })).toMatchObject({ result: { data: { file: 'test.txt' } } });

            expect(commit(key, 'notes.txt')).toMatchObject({ok:true});
            expect(publish().status).toBe('published');
            const recovered = core.store.readLatest('app');
            if (recovered.status !== 'ready') throw new Error('Expected the recovered editor');
            const recoveredView = recovered.snapshot.views[0]!;
            const recoveredReceiver = { viewId: recoveredView.id, viewInstanceId: recoveredView.viewInstanceId };
            expect(recoveredReceiver.viewInstanceId).toBe(receiver.viewInstanceId);
            expect(await c.invokeTypeTool(tool, receiver, {}, { file: 'test.txt' })).toMatchObject({ result: { data: { file: 'test.txt' } } });
            expect(await c.invokeTypeTool(tool, recoveredReceiver, {}, { file: 'notes.txt' })).toMatchObject({ result: { data: { file: 'notes.txt' } } });
        } finally {
            c.close();

            core.lifecycle.dispose();
        }
    });

    it('publishes a single explicit failure state and recovers on the next valid frame', () => {
        const { c, frame, commit, core, publish } = fixture();
        const complete = (views: AppProjectionFrame['views']) => commit(() => frame(views));
        expect(complete([view()])).toMatchObject({ ok: true });
        expect(publish().status).toBe('published');
        const failure = complete([view(), view(bb, oversizedBody())]);
        expect(failure).toMatchObject({ ok: false });
        const diagnostic = c.failure;
        expect(diagnostic).toMatchObject({ code: 'SNAPSHOT_CAPACITY' });
        expect(publish()).toMatchObject({ status: 'rejected', issue: diagnostic });
        expect(c.token().epoch).toBe(2);


        expect(core.store.readLatest('app')).toMatchObject({ status: 'degraded' });
        expect(core.store.readLatest('app')).not.toHaveProperty('lastGood');
        expect(complete([view()])).toMatchObject({ ok: true });
        expect(publish()).toMatchObject({ status: 'published', snapshot: { revision: 2, views: [{ id: 'aa', viewInstanceId: 'm:1' }] } });
        c.close();
        expect(complete([view()])).toMatchObject({ok:false,issue:{code:'APP_STOPPED'}});
    });

    it('accepts a complete frame without a virtual Observation preflight', () => {
        const views = [view(aa, 'a'.repeat(400 * 1024)), view(bb, 'b'.repeat(400 * 1024))];
        const { frame, commit, publish } = fixture();
        expect(commit(() => frame(views))).toMatchObject({ ok: true });
        expect(publish().status).toBe('published');
    });

    it.each([false, true])('keeps the prior installed frame on real capacity rejection (same-route replacement: %s)', replace => {
        const before = view(aa, 'a'.repeat(300 * 1024));
        const { c, frame, commit, core, publish } = fixture();
        expect(commit(() => frame([before]))).toMatchObject({ ok: true });
        expect(publish().status).toBe('published');
        const first = replace ? { ...before, key: 'replacement' } : before;
        expect(commit(() => frame([first, view(bb, oversizedBody())])))
            .toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY' } });



        expect(publish().status).toBe('rejected');
        expect(c.token().epoch).toBe(2);
        expect(core.store.readLatest('app')).toMatchObject({ status: 'degraded' });
        expect(commit(() => frame([first, view(bb)]))).toMatchObject({ ok: true });
        expect(publish().status).toBe('published');
        expect(core.store.readLatest('app')).toMatchObject({ status: 'ready', snapshot: { views: [
            { id: 'aa', viewInstanceId: replace ? 'm:2' : 'm:1', body: first.body },
            { id: 'bb', viewInstanceId: replace ? 'm:3' : 'm:2', body: 'body' },
        ] } });
    });

    it.each([false, true])('rejects an oversized frame without installing it (prior healthy frame: %s)', hasBaseline => {
        const { c, frame, commit, publish } = fixture();
        if (hasBaseline) expect(commit(frame).ok).toBe(true);
        const half = LOCAL_JSON_LIMITS.maxApproxBytes / 4;
        const large = [view(aa, 'a'.repeat(half)), view(bb, 'b'.repeat(half))];
        expect(commit(() => frame(large)))
            .toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY' } });



        expect(c.token().epoch).toBe(hasBaseline ? 2 : 1);
        expect(commit(frame).ok).toBe(true);
        expect(publish()).toMatchObject({ status: 'published', snapshot: { views: [
            { id: 'aa', viewInstanceId: 'm:1' }, { id: 'bb', viewInstanceId: 'm:2' },
        ] } });
    });

    it('seals one instance and supplies its own first-frame declarations to each receiver', () => {
        const identity = { appId: 'app', instanceId: 'run' };
        const c = new AppProducer(identity.appId, identity.instanceId);
        const a = createSnapshotCore(identity), b = createSnapshotCore(identity);
        const unrelated = new AppProducer('other', 'run');
        try {
            c.defineViewTypes([{ name: 'File', multiplicity: 'single', id: 'aa', contextual: false, tools: [] }]);
            unrelated.defineViewTypes([{ name: 'File', multiplicity: 'single', id: 'foreign', contextual: false, tools: [] }]);
            identity.appId = 'changed';
            expect(c.commit(() => ({ views: [view()] })).ok).toBe(true);
            expect(unrelated.commit(() => ({ views: [view()] })).ok).toBe(true);
            const foreign = unrelated.nextPublication({ includeViewTypes: true });
            if (!('draft' in foreign) || !foreign.viewTypes) throw Error('Expected the other initial publication');
            // @ts-expect-error The producer accepts only a first-frame option here.
            expect(() => c.publishTo(a.committer, foreign.viewTypes)).toThrow(TypeError);
            for (const receiver of [a, b]) {
                const initial = c.publishTo(receiver.committer, { includeViewTypes: true });
                expect(initial).toMatchObject({ status: 'published', snapshot: { appId: 'app', instanceId: 'run', views: [{ id: 'aa' }] } });
                expect(c.publishTo(receiver.committer)).toMatchObject({ status: 'unchanged' });
            }
        } finally { c.close(); unrelated.close(); a.lifecycle.dispose(); b.lifecycle.dispose(); }
    });

    it('rejects close reentry during preparation and cannot publish after close', () => {
        const { c, commit, frame } = fixture();
        expect(commit(() => { c.close(); return frame([view()]); }))
            .toMatchObject({ ok: false, issue: { code: 'APP_STOPPED' } });
        const retry = vi.fn(() => frame());
        expect(commit(retry)).toMatchObject({ ok: false, issue: { code: 'APP_STOPPED' } });
        expect(retry).not.toHaveBeenCalled();
        expect(() => c.nextPublication()).toThrow(expect.objectContaining({ code: 'PROJECTION_CLOSED' }));
    });

    it('stops new tool and close admissions while an entered handler keeps its terminal result', async () => {
        const stop = new AbortController();
        const producer = new AppProducer('app', 'run', { signal: stop.signal });
        let finish!: () => void;
        const completing = new Promise<void>(resolve => { finish = resolve; });
        const execute = vi.fn(async () => { await completing; return { success: true as const }; });
        const close = vi.fn(() => ({ success: true as const }));
        producer.defineViewTypes([{ name: 'File', multiplicity: 'single', contextual: false,
            tools: [{ name: 'save', description: 'Save', inputSchema: { type: 'object', properties: {} }, execute }],
            onClose: { execute: close },
        }]);
        try {
            expect(producer.commit(() => ({ views: [view()] })).ok).toBe(true);
            const publication = producer.nextPublication();
            if (!('draft' in publication)) throw Error('Expected a published opening');
            const { id: viewId, viewInstanceId } = publication.draft.views[0]!;
            const tool = Object.values(publication.draft.tools)[0]!;
            const receiver = { viewId, viewInstanceId };
            const pending = producer.invokeTypeTool(tool, receiver, {});
            expect(execute).toHaveBeenCalledOnce();
            stop.abort();
            for (const result of [await producer.invokeTypeTool(tool, receiver, {}), await producer.closeView('File', receiver)])
                expect(result).toMatchObject({ status: 'rejected', issue: { code: 'APP_STOPPED' } });
            finish();
            expect(await pending).toMatchObject({ status: 'completed', result: { success: true } });
            expect(execute).toHaveBeenCalledOnce();
            expect(close).not.toHaveBeenCalled();
        } finally { finish(); producer.close(); }
    });

    it('keeps first null and non-null → null transitions, including falsy replacements', () => {
        const { frame, commit, publish, core } = fixture();
        for (const value of [null, 7, null, false, 0, ''] as const) {
            expect(commit(() => frame([view(aa, 'body', [ref('selected', value)])]))).toMatchObject({ ok: true });
            expect(publish().status).toBe('published');
            const snapshot = core.store.readLatest('app');
            if (snapshot.status !== 'ready') throw Error('Expected a published value');
            expect(Object.values(snapshot.snapshot.refs)[0]?.value).toEqual(value);
        }
    });

    it('rejects async producers and disguised Promise results without accepting their frames', () => {
        const { frame, commit, core, publish } = fixture();
        expect(commit(frame).ok).toBe(true);
        expect(publish().status).toBe('published');
        const native = vi.fn();
        const operation = async () => { native(); return frame(); };
        // @ts-expect-error A candidate builder is synchronous.
        expect(commit(operation)).toMatchObject({ ok: false, issue: { message: expect.stringContaining('must be synchronous') } });
        expect(native).not.toHaveBeenCalled();
        const disguised = () => Promise.reject(new Error('rejected author work')) as unknown as AppProjectionFrame;
        expect(commit(disguised)).toMatchObject({ ok: false, issue: { message: expect.stringContaining('must be synchronous') } });
        expect(publish().status).toBe('rejected');
        expect(core.store.readLatest('app')).toMatchObject({ status: 'degraded' });
        expect(core.store.readLatest('app')).not.toHaveProperty('lastGood');
    });

    it('revokes access to the prepared payload on close and rejects late submissions', () => {
        const { c, frame, commit } = fixture();
        expect(commit(() => frame([view(aa, 'body', [ref('selected', { value: 1 })])])).ok).toBe(true);
        expect(c.nextPublication()).toMatchObject({ draft: { refs: { '["aa","m:1","selected"]': { value: { value: 1 } } } } });
        c.close();
        expect(c.healthy).toBe(false);
        expect(commit(frame)).toMatchObject({ok:false,issue:{code:'APP_STOPPED'}});
        expect(() => c.nextPublication()).toThrow(expect.objectContaining({ code: 'PROJECTION_CLOSED' }));
    });

    it('notifies once after completed synchronous submissions and isolates faulty listeners', async () => {
        const { c, frame, commit } = fixture();
        const seen: number[] = [];
        c.subscribe(() => { throw new Error('Listener failure'); });
        const unsubscribe = c.subscribe(token => seen.push(token.epoch));
        expect(commit(frame).ok).toBe(true);
        expect(commit(() => {
            expect(c.token()).toEqual({ epoch: 1, ready: false });
            expect(seen).toEqual([]);
            return frame();
        }).ok).toBe(true);
        await Promise.resolve();
        expect(seen).toEqual([2]);
        unsubscribe();
        expect(commit(frame).ok).toBe(true);
        await Promise.resolve();
        expect(seen).toEqual([2]);
    });

    it('detaches Ref payloads and resends only the accepted frame without calling the producer', () => {
        const { frame, commit, publish, core } = fixture();
        const a = { value: 1 };
        const b = { value: 2 };
        const build = vi.fn(() => frame([view(aa, 'body', [ref('items', a)]), view(bb, 'body', [ref('selected', b)])]));
        expect(commit(build).ok).toBe(true);
        expect(publish().status).toBe('published');
        a.value = 3;
        expect(publish().status).toBe('unchanged');
        expect(build).toHaveBeenCalledTimes(1);
        expect(publishedRefs(core).map(ref => ref.value)).toEqual([{ value: 1 }, { value: 2 }]);
        b.value = 4;
        expect(commit(build).ok).toBe(true);
        expect(publish().status).toBe('published');
        expect(publishedRefs(core).map(ref => ref.value)).toEqual([{ value: 3 }, { value: 4 }]);
        expect(Object.isFrozen(a)).toBe(false);
    });

    it('rejects reentrant submissions even when the producer swallows the exception', () => {
        const { c, frame, commit, publish, core } = fixture();
        expect(commit(() => frame([view(aa, 'body', [ref('selected', { value: 1 })])])).ok).toBe(true);
        const initial = publish();
        if (initial.status !== 'published') throw Error('Expected the original frame');
        const retained = core.store.acquire(initial.snapshot.id);
        if (retained.status !== 'acquired') throw Error(retained.issue.message);
        try {
            const nested = vi.fn(() => frame([]));
            expect(commit(() => {
                expect(commit(nested)).toMatchObject({ok:false,issue:{message:expect.stringContaining('cannot change during preparation')}});
                return frame([view('replacement', 'uncommitted', [ref('selected', { value: 2 })])]);
            })).toMatchObject({ ok: false });
            expect(publish().status).toBe('rejected');
            expect(nested).not.toHaveBeenCalled();


            expect(c.nextPublication()).not.toHaveProperty('draft');
            expect(retained.hold.snapshot.views[0]).toMatchObject({ id: 'aa', viewInstanceId: 'm:1' });
            expect(Object.values(retained.hold.snapshot.refs)[0]?.value).toEqual({ value: 1 });
        } finally { retained.hold.release(); }
    });

    it('requires unambiguous IDs while keeping dotted keys in JSON values', () => {
        const { c, frame, commit, publish, core } = fixture();
        for (const id of ['items.0', 'items[0]']) {
            expect(commit(() => frame([view(aa, 'body', [ref(id, {})])]))).toMatchObject({ ok: false });
        }
        expect(commit(() => frame([{ ...view(), type: 'Draft', key: '' }]))).toMatchObject({ ok: false });
        expect(c.nextPublication()).toMatchObject({ failure: { issue: { code: 'SNAPSHOT_INVALID' } } });
        expect(commit(() => frame([view(aa, 'body', [ref('items', { 'file.path': 'notes/a.txt' })])])))
            .toMatchObject({ ok: true });
        expect(publish().status).toBe('published');
        expect(publishedRefs(core)).toMatchObject([{ id: 'items', value: { 'file.path': 'notes/a.txt' } }]);
    });

    it('rejects unbranded Error code spoofing while preserving branded cross-copy SnapshotDataError fields', () => {
        const { commit } = fixture();
        const spoofed = Object.assign(new Error('ordinary author failure'), {
            code: 'SNAPSHOT_CAPACITY',
            path: '$.fake',
            reason: 'spoofed reason',
        });
        expect(commit(() => { throw spoofed; })).toMatchObject({
            ok: false,
            issue: { code: 'SNAPSHOT_INVALID', path: '$.build', message: 'Semantic projection commit failed' },
        });
        const branded = Object.assign(new Error('TOOL_SCHEMA_UNSUPPORTED at $.properties.x.pattern: unsupported'), {
            [Symbol.for('@aotui/core/snapshot-data-error')]: true,
            code: 'TOOL_SCHEMA_UNSUPPORTED',
            path: '$.properties.x.pattern',
        });
        Object.defineProperty(branded, 'reason', { value: 'Declaration uses unsupported vocabulary.' });
        expect(commit(() => { throw branded; })).toMatchObject({
            ok: false,
            issue: {
                code: 'TOOL_SCHEMA_UNSUPPORTED',
                path: '$.properties.x.pattern',
                message: 'Declaration uses unsupported vocabulary.',
            },
        });
        // A branded error with a getter or invalid code is not accepted as a framework diagnostic.
        const getterTrap = new Error('trap');
        Object.defineProperty(getterTrap, Symbol.for('@aotui/core/snapshot-data-error'), { value: true });
        Object.defineProperty(getterTrap, 'code', { get() { throw new Error('getter must not run'); } });
        Object.defineProperty(getterTrap, 'path', { value: '$' });
        expect(commit(() => { throw getterTrap; })).toMatchObject({
            ok: false,
            issue: { code: 'SNAPSHOT_INVALID', path: '$.build' },
        });
    });

    it('advances sourceEpoch monotonically across uncommitted, healthy, fault, repeat, identical recovery, reentrant fault, and safe-integer exhaustion (G4.1)', () => {
        const { c, frame, commit, core } = fixture();
        // Initial uncommitted state stays at epoch 0 and nextPublication() is pure read.
        expect(c.token()).toEqual({ epoch: 0, ready: true });
        const uncommitted1 = c.nextPublication();
        const uncommitted2 = c.nextPublication();
        expect(uncommitted1).toMatchObject({ failure: { sourceEpoch: 0, issue: { code: 'SNAPSHOT_INVALID' } } });
        expect(uncommitted2).toEqual(uncommitted1);
        expect(c.token().epoch).toBe(0);

        // First commit -> 1
        expect(commit(() => frame([view(aa, 'same body', [ref('r', { v: 1 })])])).ok).toBe(true);
        expect(c.token().epoch).toBe(1);
        expect(c.publishTo(core.committer, { includeViewTypes: true })).toMatchObject({ status: 'published', snapshot: { revision: 1 } });
        const pub1 = c.nextPublication();
        expect(pub1).toMatchObject({ draft: { sourceEpoch: 1 } });
        expect(c.nextPublication()).toEqual(pub1);

        // Confirmed publish fault -> 2; repeated nextPublication stays at 2 with frozen diagnostic.
        const failed = commit(() => { throw new SnapshotDataError('SNAPSHOT_CAPACITY', '$.views', 'too large'); });
        expect(failed).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY', message: 'too large' } });
        expect(c.token().epoch).toBe(2);
        const faultPub1 = c.nextPublication();
        const faultPub2 = c.nextPublication();
        expect(faultPub1).toEqual({ failure: { appId: 'app', instanceId: 'run', sourceEpoch: 2, issue: c.failure } });
        expect(faultPub2).toEqual(faultPub1);
        expect(c.publishTo(core.committer)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY', message: 'too large' } });
        expect(c.publishTo(core.committer)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY', message: 'too large' } });

        // Recovery with identical body & Ref still advances to 3 and restores ready state.
        expect(commit(() => frame([view(aa, 'same body', [ref('r', { v: 1 })])])).ok).toBe(true);
        expect(c.token().epoch).toBe(3);
        expect(c.publishTo(core.committer)).toMatchObject({ status: 'published', snapshot: { revision: 2 } });

        // Ref-only update advances to 4.
        expect(commit(() => frame([view(aa, 'same body', [ref('r', { v: 2 })])])).ok).toBe(true);
        expect(c.token().epoch).toBe(4);
        expect(c.publishTo(core.committer)).toMatchObject({ status: 'published', snapshot: { revision: 3 } });

        // Reentrant commit failure inside commit() merges into a single +1 state transition (4 -> 5, NOT 6).
        const reentrant = commit(() => {
            expect(commit(() => frame([]))).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_INVALID' } });
            return frame([view(aa, 'discarded')]);
        });
        expect(reentrant).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_INVALID' } });
        expect(c.token().epoch).toBe(5);
        expect(c.nextPublication()).toMatchObject({ failure: { sourceEpoch: 5 } });

        // Safe-integer exhaustion closes future publication without wraparound or reusing MAX_SAFE_INTEGER.
        (c as unknown as { epoch: number }).epoch = Number.MAX_SAFE_INTEGER - 1;
        expect(commit(() => frame([view(aa, 'last safe')]))).toMatchObject({ ok: true });
        expect(c.token().epoch).toBe(Number.MAX_SAFE_INTEGER);
        const beforeExhausted = c.nextPublication();
        expect(beforeExhausted).toMatchObject({ draft: { sourceEpoch: Number.MAX_SAFE_INTEGER } });
        const builder = vi.fn(() => frame([view(aa, 'overflow')]));
        expect(commit(builder)).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(builder).not.toHaveBeenCalled();
        expect(c.token().epoch).toBe(Number.MAX_SAFE_INTEGER);
        expect(c.nextPublication()).toEqual(beforeExhausted);
        expect(commit(builder)).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY' } });

        c.close();
        core.lifecycle.dispose();
    });
});
