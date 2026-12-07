import { describe, expect, it } from 'vitest';
import { checkJsonLimits, copyJson, SnapshotDataError } from './json.js';
import { createSnapshotCore } from './store.js';
import { SNAPSHOT_RECEIVE_LIMITS, refKey } from './snapshot-support.js';
import { prepareSnapshotContent } from './validate-snapshot.js';
import { compileToolParameters } from '../tool/tool-parameters.js';
import type { PreparedAppSnapshotDraft, SnapshotCore, SnapshotStoreOptions } from './types.js';

const identity = { appId: 'task_app', instanceId: 'instance_a' };
const KEY = refKey('workspace', 'm:1', 'tasks');
const TOOL = JSON.stringify(['task_app', 'Workspace', 'complete_task']);
const taskSchema = (() => {
    const compiled = compileToolParameters({ type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false });
    if (!compiled.ok) throw new Error('Fixture Tool Schema must compile');
    return compiled.contract.schema;
})();
const declarations = [{ name: 'Workspace', multiplicity: 'single', contextual: false, hasClose: true, id: 'workspace', tools: [{ name: 'complete_task', description: 'Complete selected task', inputSchema: taskSchema }] }, { name: 'FileDetail', multiplicity: 'single', contextual: false, hasClose: true, id: 'detail', tools: [] }] as const;

function draft(
    sourceEpoch = 1,
    id = 'task-a',
    override: Record<string, unknown> = {},
): PreparedAppSnapshotDraft {
    return {
        ...identity,
        sourceEpoch,

        views: [{
            toolIds: [TOOL], canClose: false, id: 'workspace',
            viewInstanceId: 'm:1',
            type: 'Workspace',
            name: 'Tasks',
            body: '[Stable task](tasks)',
        }],
        refs: {
            [KEY]: { valueSchema: { type: 'object' },
                id: 'tasks', ownerViewId: 'workspace', ownerViewInstanceId: 'm:1',

                value: { id, status: 'pending' },
            },
        },
        tools: {
            [TOOL]: { multiplicity: 'single',
                id: TOOL, name: 'complete_task', viewType: 'Workspace',
                 description: 'Complete selected task',
                inputSchema: taskSchema,
            },
        },
        ...override,
    } as PreparedAppSnapshotDraft;
}

function ready(core: SnapshotCore) {
    const result = core.store.readLatest('task_app');
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw Error('not ready');
    return result.snapshot;
}

function published(core: SnapshotCore, next: PreparedAppSnapshotDraft) {
    const result = core.committer.accept(next, core.store.inspect().currentSnapshots ? undefined : declarations);
    expect(result.status).toBe('published');
    if (result.status !== 'published') throw Error('not published: ' + JSON.stringify(result));
    return result.snapshot;
}

describe('Snapshot Store resource configuration', () => {
    it('captures the current allocation budget and protects the original when admission fails', () => {
        const options: SnapshotStoreOptions & { maxCurrentBytes?: number } = { ...identity, maxCurrentBytes: 8192 };
        const core = createSnapshotCore(options);
        try {
            const first = published(core, draft());
            const oversized = [...draft().views.map(view => ({ ...view, body: 'x'.repeat(8192) }))];
            options.maxCurrentBytes = 65536;
            expect(core.committer.accept(draft(2, 'task-a', { views: oversized })))
                .toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
            expect(core.store.readLatest('task_app')).toMatchObject({ status: 'degraded' });
            expect(core.store.getById(first.id)).toMatchObject({ status: 'found', snapshot: first });
            expect(published(core, draft(3, 'task-b')).revision).toBe(2);
        } finally { core.lifecycle.dispose(); }
    });

    it('uses defaults for omitted and undefined values and accepts zero as a real budget', () => {
        for (const options of [{}, { maxCurrentBytes: undefined }, Object.create(null)]) {
            const core = createSnapshotCore(Object.assign(options, identity));
            try { expect(published(core, draft()).revision).toBe(1); }
            finally { core.lifecycle.dispose(); }
        }
        const core = createSnapshotCore({ ...identity, maxCurrentBytes: 0 });
        try {
            expect(core.committer.accept(draft(), declarations)).toMatchObject({ status: 'rejected' });
            expect(core.committer.accept(draft(2, 'task-a', { views: [], refs: {}, tools: {} }), [])).toMatchObject({ status: 'rejected' });
        } finally { core.lifecycle.dispose(); }
    });

    it('rejects inherited, hidden and accessor resource configuration without reading it', () => {
        let read = 0;
        const accessor = { get maxCurrentBytes() { read++; return 1; } };
        for (const options of [accessor, Object.create(accessor), Object.create({ maxCurrentBytes: undefined }),
            Object.defineProperty({}, 'maxCurrentBytes', { value: undefined })]) {
            expect(() => createSnapshotCore(Object.assign(options, identity)))
                .toThrow(expect.objectContaining({ name: 'TypeError', message: expect.stringContaining('maxCurrentBytes') }));
        }
        expect(read).toBe(0);
    });

    it('rejects nonnumeric, nonfinite or negative resource budgets', () => {
        for (const maxCurrentBytes of [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', null, false]) {
            expect(() => Reflect.apply(createSnapshotCore, undefined, [{ ...identity, maxCurrentBytes }]))
                .toThrow(expect.objectContaining({ name: 'RangeError', message: expect.stringContaining('maxCurrentBytes') }));
        }
    });
});

describe('B2-Q01 independent application lifecycle identity', () => {
    it('binds the identity from construction and reports projection health independently', () => {
        const core = createSnapshotCore({ ...identity });
        expect(core.store.readAppIdentity('other_app')).toEqual({ status: 'absent' });
        expect(core.store.readLatest('other_app')).toEqual({ status: 'unready' });
        const first = core.store.readAppIdentity('task_app');
        expect(first).toEqual({ status: 'active', instanceId: 'instance_a' });
        expect(Object.isFrozen(first)).toBe(true);
        expect(core.store.readLatest('task_app')).toEqual({ status: 'unready' });
        const source = published(core, draft());
        expect(core.store.readLatest('task_app')).toEqual({ status: 'ready', sourceEpoch: 1, snapshot: source });
        expect(core.store.readLatest('other_app')).toEqual({ status: 'unready' });
        expect(core.committer.accept(draft(2, 'invalid', { refs: { malformed: null } })).status).toBe('rejected');
        const degraded = core.store.readLatest('task_app');
        expect(Object.keys(degraded).sort()).toEqual(['issue', 'status']);
        expect(core.store.readAppIdentity('task_app')).toEqual(first);
        core.lifecycle.stop();
        expect(core.store.readAppIdentity('task_app')).toEqual({ status: 'stopped', instanceId: 'instance_a' });
        expect(core.store.readLatest('task_app')).toEqual({ status: 'stopped' });
        expect(first).toEqual({ status: 'active', instanceId: 'instance_a' });
    });
    it('reads the existing identity without changing the published Snapshot or hold accounting', () => {
        const core = createSnapshotCore(identity);
        const source = published(core, draft());
        const lease = core.store.acquire(source.id); expect(lease.status).toBe('acquired');
        const before = core.store.inspect();
        expect(core.store.readAppIdentity('task_app')).toEqual({ status: 'active', instanceId: 'instance_a' });
        expect(core.store.readAppIdentity('unknown')).toEqual({ status: 'absent' });
        expect(core.store.inspect()).toEqual(before); expect(ready(core)).toBe(source);
        if (lease.status === 'acquired') lease.hold.release();
    });
});

describe('Snapshot schema & safe value contract', () => {
    it('accepts App/View/Ref/ViewTypeTool in a detached, strictly typed draft', () => {
        const checked = prepareSnapshotContent(draft());
        expect(checked.ok).toBe(true);
        if (!checked.ok) return;
        expect(checked.value.draft.refs[KEY].ownerViewInstanceId).toBe('m:1');
        expect(checked.value.draft.views[0]!.toolIds).toEqual([TOOL]);
        expect(Object.isFrozen(checked.value.draft.refs[KEY].value)).toBe(true);
    });

    it.each([
        ['unknown top-level field', { unexpected: true }, '$.unexpected', 'SNAPSHOT_INVALID'],
        ['retired producer sequence', { producerSeq: 1 }, '$.producerSeq', 'SNAPSHOT_INVALID'],
        ['retired health marker', { healthySince: 1 }, '$.healthySince', 'SNAPSHOT_INVALID'],
        ['zero successful commit epoch', { sourceEpoch: 0 }, '$.sourceEpoch', 'SNAPSHOT_INVALID'],
        ['duplicate View ID', { views: [draft().views[0], draft().views[0]] }, '$.views[1].id', 'SNAPSHOT_INVALID'],
        ['Ref owner missing', { refs: { [KEY]: { ...draft().refs[KEY], ownerViewId: 'ghost' } } }, '$.refs', 'SNAPSHOT_INVALID'],
        ['Ref key wrong', { refs: { 'tasks[0]': draft().refs[KEY] } }, '$.refs', 'SNAPSHOT_INVALID'],
        ['Tool schema invalid', { tools: { [TOOL]: { ...draft().tools[TOOL], inputSchema: { type: 'string' } } } }, '$.tools', 'SNAPSHOT_INVALID'],
        ['Tool identity mismatched', { tools: { [TOOL]: { ...draft().tools[TOOL], viewType: 'FileDetail' } } }, '$.views[0].toolIds', 'SNAPSHOT_INVALID'],
        ['ordinary Tool carries a business target', { tools: { [TOOL]: { ...draft().tools[TOOL], target: { filePath: 'a.txt' } } } }, '$.tools', 'SNAPSHOT_INVALID'],
    ])('rejects %s before publishing', (_, override, path, code) => {
        const tested = prepareSnapshotContent({ ...draft(), ...override });
        expect(tested.ok).toBe(false);
        if (tested.ok) return;
        expect(tested.issue.code).toBe(code);
        expect(tested.issue.path).toContain(path);
    });

    it('rejects accessors without invoking them and forbids non-JSON values', () => {
        let calls = 0;
        const getter = Object.defineProperty({}, 'id', {
            enumerable: true, get() { calls++; return 'dangerous'; },
        });
        const date = new Date();
        const cases: unknown[] = [
            getter, date, { when: new Map() }, { fn() { return true; } },
            { number: NaN }, { count: 5n }, { symbol: Symbol('bad') },
            (() => { const a: any = {}; a.self = a; return a; })(),
            (() => { const a = Array(2); a[0] = 'x'; return a; })(),
        ];
        for (const value of cases) {
            const tested = prepareSnapshotContent({
                ...draft(),
                refs: {
                    [KEY]: { ...draft().refs[KEY], value },
                },
            });
            expect(tested.ok).toBe(false);
            if (!tested.ok) expect(tested.issue.code).toBe('SNAPSHOT_SERIALIZATION_ERROR');
        }
        expect(calls).toBe(0);
    });

    it('guards __proto__ and constructor keys in nested JSON data without pollution', () => {
        const value: Record<string, unknown> = { constructor: { id: 'safe' } };
        Object.defineProperty(value, '__proto__', { enumerable: true, value: { polluted: true } });
        const input = {
            ...draft(), refs: {
                [KEY]: { ...draft().refs[KEY], value },
            },
        };
        const result = prepareSnapshotContent(input);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const payload = result.value.draft.refs[KEY].value as any;
        expect(Object.getPrototypeOf(payload)).toBeNull();
        expect(Object.hasOwn(payload, '__proto__')).toBe(true);
        expect(({} as any).polluted).toBeUndefined();
        expect(payload.constructor.id).toBe('safe');
    });

    it('rejects actual depth and whole Snapshot byte budgets explicitly', () => {
        const deep = { a: { b: { c: { d: 1 } } } };
        expect(prepareSnapshotContent({
            ...draft(), refs: { [KEY]: { ...draft().refs[KEY], value: deep } },
        }, { ...SNAPSHOT_RECEIVE_LIMITS, maxDepth: 6 }).ok).toBe(false);
        const big = 'x'.repeat(1_000);
        const value = { ...draft(), refs: {
            [KEY]: { ...draft().refs[KEY], value: { big } },
        } };
        expect(prepareSnapshotContent(value, { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: 100 }).ok).toBe(false);
    });

    it.each([[Array(10_000).fill(0)], [[...Array(8_000).fill(0), 'x'.repeat(328 * 1024)]]])
        ('accepts formerly per-Ref-limited JSON and rejects it under the actual whole-frame budget', payload => {
        const input = draft();
        const value = { ...input, refs: { [KEY]: { ...input.refs[KEY], valueSchema: { type: 'array', items: {} }, value: payload } } };
        expect(prepareSnapshotContent(value).ok).toBe(true);
        expect(prepareSnapshotContent(value, { ...SNAPSHOT_RECEIVE_LIMITS, maxNodes: 1000 }).ok).toBe(false);
        expect(prepareSnapshotContent(value, { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: 1024 }).ok).toBe(false);
    });
});

describe('Snapshot versioned commit, failure & strict origin', () => {
    it('publishes revision 1 and reuses the same snapshot ID when semantic data has not changed', () => {
        const core = createSnapshotCore(identity);
        expect(core.store.readLatest('task_app').status).toBe('unready');
        const first = published(core, draft(1));
        const second = core.committer.accept(draft(2));
        expect(second.status).toBe('unchanged');
        if (second.status === 'unchanged') {
            expect(second.snapshot.id).toBe(first.id);
            expect(second.snapshot.revision).toBe(1);
        }
        expect(ready(core)).toBe(first);
        expect(first.id).toContain('instance_a');
        expect(core.store.inspect().currentSnapshots).toBe(1);
    });

    it('cannot mutate a committed value via source aliases, nested values, or a returned snapshot', () => {
        const core = createSnapshotCore(identity);
        const input = draft();
        const committed = published(core, input);
        (input.refs[KEY].value as any).id = 'hijacked';
        const original = committed.refs[KEY];
        expect(original.value).toMatchObject({ id: 'task-a' });
        expect(Object.isFrozen(original)).toBe(true);
        expect(Object.isFrozen(original.value)).toBe(true);
        expect(Reflect.set(original, 'value', null)).toBe(false);
        expect(ready(core).refs[KEY]).toBe(original);
    });

    it('advances revision for Ref-only and Tool-only changes even if displayed View is identical', () => {
        const core = createSnapshotCore(identity);
        const first = published(core, draft());
        const held = core.store.acquire(first.id); if (held.status !== 'acquired') throw Error('holder');
        const second = published(core, draft(2, 'task-b'));
        const third = published(core, draft(3, 'task-b', { tools: {}, views: [{ ...draft().views[0]!, toolIds: [], canClose: false }] }));
        expect([first.revision, second.revision, third.revision]).toEqual([1, 2, 3]);
        expect(first.views[0]!.body).toEqual(third.views[0]!.body);
        expect(third.views[0]!.toolIds).toEqual([]);
        expect(core.store.getById(first.id)).toMatchObject({ status: 'found', snapshot: { tools: { [TOOL]: { id: TOOL } } } });
        expect(third.tools).toEqual({});
        expect(core.store.inspect().heldSnapshots).toBe(1);
        held.hold.release(); expect(core.store.inspect().heldSnapshots).toBe(0);
    });

    it('rejects changed semantic content with unchanged sourceEpoch, keeping lastGood degraded', () => {
        const core = createSnapshotCore(identity);
        const first = published(core, draft());
        const rejected = core.committer.accept(draft(1, 'task-b'));
        expect(rejected.status).toBe('rejected');
        if (rejected.status === 'rejected') expect(rejected.issue.code).toBe('SNAPSHOT_SOURCE_EPOCH_CONFLICT');
        const degraded = core.store.readLatest('task_app');
        expect(degraded.status).toBe('degraded');
        expect(degraded).not.toHaveProperty('lastGood');
        expect(core.store.getById(first.id)).toMatchObject({ status: 'found', snapshot: first });
        expect(published(core, draft(2, 'task-b')).revision).toBe(2);
        expect(ready(core).revision).toBe(2);
    });

    it('does not advance revision or replace lastGood after an invalid frame and requires a newer commit', () => {
        const core = createSnapshotCore(identity);
        const first = published(core, draft());
        const invalid = { ...draft(2), refs: { [KEY]: { ...draft().refs[KEY], ownerViewId: 'does-not-exist' } } };
        const error = core.committer.accept(invalid);
        expect(error.status).toBe('rejected');
        expect(core.store.readLatest('task_app').status).toBe('degraded');
        expect(core.committer.accept(draft(2))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        expect(core.committer.accept(draft(1))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        expect(core.store.getById(first.id)).toMatchObject({ status: 'found', snapshot: first });
        expect(published(core, draft(3, 'task-b')).revision).toBe(2);
    });

    it('rejects foreign App, stale, wrong-instance and stopped sources', () => {
        const core = createSnapshotCore(identity);
        const foreign = draft(100, 'foreign', { appId: 'other_app', views: [], refs: {}, tools: {} });
        expect(core.committer.accept(foreign, declarations)).toMatchObject({ status: 'rejected', issue: { code: 'APP_NOT_REGISTERED' } });
        const first = published(core, draft(2));
        expect(core.committer.accept(draft())).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        expect(core.committer.accept(draft(3, 'impostor', { instanceId: 'impostor' })))
            .toMatchObject({ status: 'rejected', issue: { code: 'APP_INSTANCE_MISMATCH' } });
        expect(ready(core).id).toBe(first.id);
        core.lifecycle.stop();
        expect(core.store.readLatest('task_app').status).toBe('stopped');
        expect(core.committer.accept(draft(3))).toMatchObject({ status: 'rejected', issue: { code: 'APP_STOPPED' } });
    });
});




describe('Snapshot Ref identity, source scope and View generation', () => {
    it('keeps a historical index-based Ref bound to its original object after reordering', () => {
        const core = createSnapshotCore(identity);
        const first = published(core, draft(1, 'entity-a'));
        const held = core.store.acquire(first.id); if (held.status !== 'acquired') throw Error('holder');
        const later = published(core, draft(2, 'entity-b'));
        expect(held.hold.snapshot.refs[KEY]).toMatchObject({ ownerViewId: 'workspace', value: { id: 'entity-a' } });
        expect(later.refs[KEY].value).toMatchObject({ id: 'entity-b' });
        held.hold.release(); expect(core.store.inspect().heldSnapshots).toBe(0);
    });

    it('resolves two same-named Ref IDs only by exact View identity, never suffix search', () => {
        const core = createSnapshotCore(identity);
        const first = draft(1);
        const secondKey = refKey('detail', 'm:2', 'tasks');
        const changed = draft(1, 'entity-a', {
            views: [...first.views, {
                toolIds: [], canClose: false, id: 'detail', viewInstanceId: 'm:2', type: 'FileDetail',
                name: 'Another View', body: '[Task](tasks[0])',
            }],
            refs: {
                ...first.refs,
                [secondKey]: { valueSchema: { type: 'object' },
                    id: 'tasks', ownerViewId: 'detail', ownerViewInstanceId: 'm:2',
                    value: { id: 'entity-b' },
                },
            },
        });
        const snap = published(core, changed);
        expect(snap.refs[KEY].value).toMatchObject({ id: 'task-a' });
        expect(snap.refs[secondKey].value).toMatchObject({ id: 'entity-b' });
        expect(Object.hasOwn(snap.refs, refKey('unrelated', 'other', 'tasks'))).toBe(false);
    });

    it('treats View close/reopen with same ID as a new generation', () => {
        const core = createSnapshotCore(identity);
        const old = published(core, draft());
        const newKey = refKey('workspace', 'm:2', 'tasks');
        const source = draft(2, 'entity-b');
        const newer = published(core, {
            ...source,
            views: source.views.map(view => ({ ...view, viewInstanceId: 'm:2',
                toolIds: [TOOL], canClose: false })),
            refs: {
                [newKey]: {
                    ...source.refs[KEY], ownerViewInstanceId: 'm:2', },
            },
        });
        expect(newer.revision).toBe(2);
        expect(Object.hasOwn(old.refs, newKey)).toBe(false);
        expect(Object.hasOwn(newer.refs, KEY)).toBe(false);
        expect(newer.refs[newKey]).toMatchObject({ ownerViewId: 'workspace', ownerViewInstanceId: 'm:2' });
    });

    it('retains the exact historical payload, including its business version', () => {
        const core = createSnapshotCore(identity);
        const value = { id: 'same-id', version: 'old-v1' };
        const updated = { ...value, version: 'new-v2' };
        const old = published(core, draft(1, 'unused', {
            refs: { [KEY]: { ...draft().refs[KEY], value } },
        }));
        const held = core.store.acquire(old.id); if (held.status !== 'acquired') throw Error('holder');
        const newer = published(core, draft(2, 'unused', {
            refs: { [KEY]: { ...draft().refs[KEY], value: updated } },
        }));
        expect(held.hold.snapshot.refs[KEY].value).toEqual(value);
        expect(newer.refs[KEY].value).toEqual(updated);
        held.hold.release(); expect(core.store.inspect().heldSnapshots).toBe(0);
    });
});

describe('Snapshot retention, leases, restart and capacity', () => {
    it('protects leased historical snapshots and rejects a commit when all retention is pinned', () => {
        const core = createSnapshotCore({ ...identity, maxHeldSnapshotBytes: 512 });
        const first = published(core, draft());
        const held = core.store.acquire(first.id);
        expect(held.status).toBe('acquired');
        const blocked = core.committer.accept(draft(2, 'entity-b'));
        expect(blocked.status).toBe('rejected');
        if (blocked.status === 'rejected') expect(blocked.issue.code).toBe('SNAPSHOT_CAPACITY');
        const degraded = core.store.readLatest('task_app');
        expect(degraded.status).toBe('degraded');
        expect(degraded).not.toHaveProperty('lastGood');
        expect(core.store.getById(first.id)).toMatchObject({ status: 'found', snapshot: first });
        expect(core.store.inspect().activeHolds).toBe(1);
        if (held.status === 'acquired') held.hold.release();
        expect(core.store.inspect().activeHolds).toBe(0);
        const second = published(core, draft(3, 'entity-b'));
        expect(second.revision).toBe(2);
        const lookup = core.store.getById(first.id);
        expect(lookup.status).toBe('rejected');
        if (lookup.status === 'rejected') expect(lookup.issue.code).toBe('SNAPSHOT_UNAVAILABLE');
    });

    it('keeps the old run’s held Ref separate from a same-name new run', () => {
        const original = createSnapshotCore(identity);
        const old = published(original, draft());
        const held = original.store.acquire(old.id);
        if (held.status !== 'acquired') throw Error('Expected old snapshot holder');
        original.lifecycle.stop();
        expect(original.store.readLatest('task_app')).toEqual({ status: 'stopped' });
        expect(held.hold.snapshot.refs[KEY].value).toMatchObject({ id: 'task-a' });

        const replacement = createSnapshotCore({ ...identity, instanceId: 'instance_b' });
        expect(replacement.store.readLatest('task_app')).toEqual({ status: 'unready' });
        const fresh = published(replacement, draft(1, 'fresh', { instanceId: 'instance_b' }));
        expect(fresh).toMatchObject({ revision: 1, instanceId: 'instance_b' });
        expect(fresh.id).not.toBe(old.id);
        expect(replacement.store.getById(old.id)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
        expect(original.store.getById(fresh.id)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
        expect(held.hold.snapshot.instanceId).toBe('instance_a');
        expect(fresh.refs[KEY].value).toMatchObject({ id: 'fresh' });

        expect(replacement.committer.accept(draft(100))).toMatchObject({ status: 'rejected', issue: { code: 'APP_INSTANCE_MISMATCH' } });
        expect(replacement.committer.accept(draft(101, 'malformed', { refs: { invalid: null } })))
            .toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
        expect(replacement.committer.reportPrepareFailure({
            appId: 'task_app', instanceId: 'instance_a', sourceEpoch: 102,
            issue: { code: 'SNAPSHOT_INVALID', message: 'Old source failed late', path: '$.views' },
        })).toMatchObject({ status: 'rejected', issue: { code: 'APP_INSTANCE_MISMATCH' } });
        expect(ready(replacement)).toBe(fresh);
        expect(published(replacement, draft(2, 'changed', { instanceId: 'instance_b' })).revision).toBe(2);

        held.hold.release();
        expect(original.store.getById(old.id)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
        original.lifecycle.dispose();
        expect(ready(replacement).revision).toBe(2);
    });

    it('resamples the same healthy commit and refuses an earlier epoch without degrading the newest data', () => {
        const core = createSnapshotCore(identity);
        const input = draft(5);
        const first = published(core, input);
        const regressed = core.committer.accept(draft(4, 'entity-b'));
        expect(regressed).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        expect(core.committer.accept({ ...draft(4), refs: { malformed: null } })).toMatchObject({
            status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' },
        });
        expect(core.committer.reportPrepareFailure({ ...identity, sourceEpoch: 4,
            issue: { code: 'SNAPSHOT_INVALID', message: 'Earlier producer failure' },
        })).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        expect(ready(core)).toBe(first);
        expect(core.committer.accept(input)).toEqual({ status: 'unchanged', snapshot: first });
    });

    it('releases unleased versions immediately while retaining the current snapshot', () => {
        const core = createSnapshotCore({ ...identity, maxHeldSnapshotBytes: 512 });
        const a = published(core, draft(1, 'a'));
        const b = published(core, draft(2, 'b'));
        const c = published(core, draft(3, 'c'));
        expect(core.store.inspect().heldSnapshots).toBe(0);
        expect(core.store.getById(a.id).status).toBe('rejected');
        expect(core.store.getById(b.id).status).toBe('rejected');
        expect(ready(core).id).toBe(c.id);
    });
});

describe('Snapshot in-memory behavior under repeated independent commits', () => {
    it('keeps the original Ref in each of 65 retained historic snapshots within the byte budget', () => {
        const core = createSnapshotCore(identity);
        const snapshots = []; const holders: Array<() => void> = [];
        for (let n = 1; n <= 66; n++) {
            const snapshot = published(core, draft(n, 'entity-' + n)); snapshots.push(snapshot);
            const lease = core.store.acquire(snapshot.id); if (lease.status !== 'acquired') throw Error('holder'); holders.push(lease.hold.release);
        }
        expect(ready(core).revision).toBe(66);
        for (let n = 0; n < snapshots.length; n++) {
            const entry = core.store.getById(snapshots[n].id);
            expect(entry).toMatchObject({ status: 'found', snapshot: { refs: {
                [KEY]: { value: { id: 'entity-' + (n + 1) } },
            } } });
        }
        expect(core.store.inspect()).toMatchObject({ activeHolds: 66, heldSnapshots: 65 });
        for (const release of holders) release();
        expect(core.store.inspect()).toMatchObject({ activeHolds: 0, heldSnapshots: 0, heldSnapshotBytes: 0 });
    });
});

describe('Snapshot adversarial resource and publication invariants', () => {
    it('shares one retained sample across 1025 holders and releases it at the last owner', () => {
        const core = createSnapshotCore(identity);
        const firstFrame = draft();
        const first = published(core, firstFrame);
        const captured = prepareSnapshotContent(firstFrame);
        if (!captured.ok) throw new Error('Expected a valid first Frame');
        const bytes = captured.value.bytes;
        const holds = Array.from({ length: 1025 }, () => {
            const acquired = core.store.acquire(first.id);
            if (acquired.status !== 'acquired') throw new Error(acquired.issue.message);
            expect(acquired.hold.snapshot).toBe(first);
            return acquired.hold;
        });
        published(core, draft(2, 'next'));
        expect(core.store.inspect()).toMatchObject({ activeHolds: 1025, heldSnapshots: 1, heldSnapshotBytes: bytes });
        for (const hold of holds.slice(0, -1)) {
            hold.release();
            hold.release();
        }
        expect(core.store.getById(first.id).status).toBe('found');
        expect(core.store.inspect()).toMatchObject({ activeHolds: 1, heldSnapshots: 1, heldSnapshotBytes: bytes });
        holds.at(-1)!.release();
        expect(core.store.inspect()).toMatchObject({ activeHolds: 0, heldSnapshots: 0, heldSnapshotBytes: 0 });
        expect(core.store.getById(first.id)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
    });

    it('does not let a degraded App masquerade as ready after rejected schema or invalid source', () => {
        const core = createSnapshotCore(identity);
        published(core, draft());
        const invalid = core.committer.accept({
            ...draft(2), tools: { [TOOL]: { ...draft().tools[TOOL], retiredField: true } },
        });
        expect(invalid.status).toBe('rejected');
        const health = core.store.readLatest('task_app');
        expect(health.status).toBe('degraded');
        if (health.status === 'degraded') {
            expect(health).not.toHaveProperty('lastGood');
            expect(core.store.inspect().currentSnapshots).toBe(1);
            expect(health.issue.path).toContain('.retiredField');
            expect('snapshot' in health).toBe(false);
        }
        const sourceSpoof = core.committer.accept({ ...draft(3), instanceId: 'unknown' });
        expect(sourceSpoof.status).toBe('rejected');
        expect(core.store.readLatest('task_app').status).toBe('degraded');
        const recovery = core.committer.accept(draft(4));
        expect(recovery.status).toBe('published'); // A new healthy publication can be sampled after recovery.
        expect(ready(core)).toMatchObject({ revision: 2 });
    });

    it('rejects a changed sealed Tool schema even when View content is unchanged', () => {
        const core = createSnapshotCore(identity);
        const first = published(core, draft());
        const changedSchema = (() => {
            const compiled = compileToolParameters({ type: 'object', properties: { id: { type: 'string', description: 'Task identifier' } }, additionalProperties: false });
            if (!compiled.ok) throw new Error('Changed Tool Schema must compile');
            return compiled.contract.schema;
        })();
        const next = core.committer.accept(draft(2, 'task-a', {
            tools: { [TOOL]: { ...draft().tools[TOOL],
                inputSchema: changedSchema,
            } },
        }));
        expect(next).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
        expect(core.store.getById(first.id)).toMatchObject({ status: 'found', snapshot: first });
        expect(core.store.readLatest(identity.appId).status).toBe('degraded');
        expect(published(core, draft(3)).revision).toBe(2);
    });

    it('can recover from a full pinned history without altering a retained historical Ref', () => {
        const firstDraft = draft(1, 'a');
        const captured = prepareSnapshotContent(firstDraft);
        if (!captured.ok) throw new Error('Expected a valid first Frame');
        const maxHeldSnapshotBytes = captured.value.bytes + 512;
        const core = createSnapshotCore({ ...identity, maxHeldSnapshotBytes });
        const first = published(core, firstDraft);
        const lease = core.store.acquire(first.id);
        expect(lease.status).toBe('acquired');
        const second = published(core, draft(2, 'b'));
        const leaseSecond = core.store.acquire(second.id); // both old and current are now pinned
        expect(leaseSecond.status).toBe('acquired');
        const refused = core.committer.accept(draft(3, 'c'));
        expect(refused.status).toBe('rejected');
        if (refused.status === 'rejected') expect(refused.issue.code).toBe('SNAPSHOT_CAPACITY');
        expect(core.store.getById(second.id)).toMatchObject({ status: 'found', snapshot: second });
        expect(core.store.getById(first.id)).toMatchObject({ status: 'found', snapshot: {
            refs: { [KEY]: { value: { id: 'a' } } },
        } });
        if (lease.status === 'acquired') lease.hold.release();
        expect(published(core, draft(4, 'c')).revision).toBe(3);
        expect(core.store.getById(first.id).status).toBe('rejected');
        if (leaseSecond.status === 'acquired') leaseSecond.hold.release();
    });

    it('does not promote an unknown or missing Ref string to a valid Ref', () => {
        const core = createSnapshotCore(identity);
        const current = published(core, draft());
        expect(Object.hasOwn(current.refs, refKey('workspace', 'm:1', 'task-a'))).toBe(false);
    });
});


describe('Snapshot nonpublishable Producer input and explicit prepare failure', () => {
    it('detects same-epoch conflicts between healthy snapshots and failures and recovers only at a higher source epoch', () => {
        const core = createSnapshotCore(identity);
        const first = published(core, draft(1));
        // Same epoch healthy + failure => SNAPSHOT_SOURCE_EPOCH_CONFLICT.
        const conflict = core.committer.reportPrepareFailure({ appId: 'task_app', instanceId: 'instance_a',
            sourceEpoch: 1, issue: { code: 'SNAPSHOT_INVALID', message: 'Failed commit' } });
        expect(conflict).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        expect(core.committer.accept(draft(1))).toEqual(conflict);
        expect(core.store.readLatest('task_app')).toMatchObject({ status: 'degraded', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        expect(core.store.getById(first.id)).toMatchObject({ status: 'found', snapshot: first });
        expect(core.committer.accept(draft(1, 'conflict'))).toEqual(conflict);
        expect(core.committer.accept(draft(2))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
        expect(ready(core).id).not.toBe(first.id);
        expect(core.store.readLatest('task_app').status).toBe('ready');

        // Confirmed failure at epoch 3: identical duplicate stays same failure; healthy or different failure at 3 => conflict.
        const fault = { code: 'SNAPSHOT_INVALID', message: 'Render failed at 3', path: '$.views' } as const;
        const failed3 = core.committer.reportPrepareFailure({ ...identity, sourceEpoch: 3, issue: fault });
        expect(failed3).toEqual({ status: 'rejected', issue: fault });
        expect(core.committer.reportPrepareFailure({ ...identity, sourceEpoch: 3, issue: fault })).toEqual(failed3);
        expect(core.committer.accept(draft(3))).toMatchObject({
            status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' },
        });
        expect(core.committer.accept(draft(4))).toMatchObject({ status: 'published', snapshot: { revision: 3 } });

        // Confirmed failure at epoch 5 followed by conflicting failure diagnostic at epoch 5 => conflict.
        expect(core.committer.reportPrepareFailure({ ...identity, sourceEpoch: 5, issue: fault })).toEqual({ status: 'rejected', issue: fault });
        expect(core.committer.reportPrepareFailure({ ...identity, sourceEpoch: 5,
            issue: { code: 'SNAPSHOT_CAPACITY', message: 'Different fault at 5' } }))
            .toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });

        // Recovery to healthy 6; late failure at 5 => SNAPSHOT_SEQUENCE_STALE preserving healthy 6.
        const healthy6 = published(core, draft(6));
        expect(core.committer.reportPrepareFailure({ ...identity, sourceEpoch: 5, issue: fault }))
            .toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        expect(ready(core)).toBe(healthy6);

        // Invalid sourceEpoch (<= 0 / non-safe-int) never pollutes seenSourceEpoch or degrades ready state.
        for (const [badEpoch, draftCode] of [
            [0, 'SNAPSHOT_INVALID'],
            [-1, 'SNAPSHOT_INVALID'],
            [1.5, 'SNAPSHOT_INVALID'],
            [Number.NaN, 'SNAPSHOT_SERIALIZATION_ERROR'],
            [Number.MAX_SAFE_INTEGER + 1, 'SNAPSHOT_SERIALIZATION_ERROR'],
        ] as const) {
            expect(core.committer.accept(draft(badEpoch))).toMatchObject({ status: 'rejected', issue: { code: draftCode } });
            if (badEpoch < 0 || !Number.isSafeInteger(badEpoch)) {
                expect(core.committer.reportPrepareFailure({ ...identity, sourceEpoch: badEpoch, issue: fault }))
                    .toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
            }
            expect(ready(core)).toBe(healthy6);
        }
    });

    it('degrades lastGood when nested Ref serialization fails before full envelope clone', () => {
        const core = createSnapshotCore(identity);
        const first = published(core, draft(1));
        const cyclic: any = { id: 'invalid' };
        cyclic.self = cyclic;
        const failed = core.committer.accept({
            ...draft(2),
            refs: { [KEY]: {
                ...draft().refs[KEY],
                value: cyclic,
            } },
        });
        expect(failed.status).toBe('rejected');
        if (failed.status === 'rejected') expect(failed.issue.code).toBe('SNAPSHOT_SERIALIZATION_ERROR');
        const state = core.store.readLatest('task_app');
        expect(state.status).toBe('degraded');
        expect(state).not.toHaveProperty('lastGood');
        expect(core.store.getById(first.id)).toMatchObject({ status: 'found', snapshot: first });
        expect(published(core, draft(3, 'new')).revision).toBe(2);
    });

    it.each([0, 1])('reports a trusted Producer fault at epoch %d without inventing a successful Snapshot', sourceEpoch => {
        const core = createSnapshotCore(identity);
        const reported = core.committer.reportPrepareFailure({
            appId: 'task_app',
            instanceId: 'instance_a',
            sourceEpoch,
            issue: { code: 'SNAPSHOT_SERIALIZATION_ERROR', message: 'Unserializable Ref', path: '$.refs' },
        });
        expect(reported.status).toBe('rejected');
        const degraded = core.store.readLatest('task_app');
        expect(degraded.status).toBe('degraded');
        if (degraded.status === 'degraded') {
            expect(degraded).not.toHaveProperty('lastGood');
            expect(degraded.issue.path).toBe('$.refs');
        }
        expect(core.store.inspect().currentSnapshots).toBe(0);
        if (sourceEpoch > 0) {
            expect(core.committer.accept(draft(sourceEpoch), declarations))
                .toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        }
        expect(published(core, draft(sourceEpoch + 1)).revision).toBe(1);
        const unknown = core.committer.reportPrepareFailure({
            appId: 'task_app', instanceId: 'spoofed', sourceEpoch: 3,
            issue: { code: 'SNAPSHOT_INVALID', message: 'Something bad happened' },
        });
        expect(unknown.status).toBe('rejected');
        expect(ready(core).revision).toBe(1);
    });

    it('rejects giant Ref strings with bounded copy even before serialization finishes', () => {
        const input = draft(1, 'a', {
            refs: {
                [KEY]: {
                    ...draft().refs[KEY],
                    value: { huge: 'x'.repeat(60_000) },
                },
            },
        });
        const validation = prepareSnapshotContent(input, { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: 1_024 });
        expect(validation.ok).toBe(false);
        if (!validation.ok) expect(validation.issue.code).toBe('SNAPSHOT_CAPACITY');
    });
});


describe('Snapshot edge-case schema and retention gates', () => {
    it('rejects sparse arrays, object accessors, and non-enumerable payload fields without evaluation', () => {
        let getterCalls = 0;
        const accessor = Object.defineProperty({}, 'secret', { enumerable: true, get() { getterCalls++; return 'secret'; } });
        const hidden = Object.defineProperty({ id: 'known' }, 'secret', { value: 'unlisted', enumerable: false });
        for (const payload of [accessor, hidden, [, 1]]) {
            const result = prepareSnapshotContent({
                ...draft(), refs: { [KEY]: {
                    ...draft().refs[KEY], value: payload,
                } },
            });
            expect(result.ok).toBe(false);
            if (!result.ok) expect(result.issue.path).toContain('refs');
        }
        expect(getterCalls).toBe(0);
    });

    it('does not accept a mistaken Tool descriptor or invalid View kind', () => {
        const wrongView = { ...draft().views[0], kind: 'not-state' };
        const invalidView = prepareSnapshotContent({ ...draft(), views: [wrongView] });
        expect(invalidView.ok).toBe(false);
        const { inputSchema: _removed, ...withoutSchema } = draft().tools[TOOL];
        const invalidTool = prepareSnapshotContent({
            ...draft(),
            tools: { [TOOL]: withoutSchema },
        });
        expect(invalidTool.ok).toBe(false);
        if (!invalidTool.ok) expect(invalidTool.issue.code).toBe('SNAPSHOT_INVALID');
    });

    it('enforces aggregate JSON nodes and bytes instead of allowing unbounded cloning', () => {
        const tooManyNodes = prepareSnapshotContent(draft(), { ...SNAPSHOT_RECEIVE_LIMITS, maxNodes: 10 });
        expect(tooManyNodes).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_SERIALIZATION_ERROR' } });
        const tooManyBytes = prepareSnapshotContent(draft(), { ...SNAPSHOT_RECEIVE_LIMITS, maxApproxBytes: 0 });
        expect(tooManyBytes).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY' } });
    });

    it('requires a valid, fixed App and instance identity at construction', () => {
        for (const key of ['appId', 'instanceId'] as const) {
            for (const value of [undefined, '', '  ', 42]) {
                expect(() => createSnapshotCore({ ...identity, [key]: value } as SnapshotStoreOptions)).toThrow(new RegExp(key));
            }
        }
        const options = { ...identity };
        const core = createSnapshotCore(options);
        options.appId = 'other_app';
        options.instanceId = 'different';
        expect(core.store.readAppIdentity('task_app')).toEqual({ status: 'active', instanceId: 'instance_a' });
        expect(core.store.readAppIdentity('other_app')).toEqual({ status: 'absent' });
    });

    it('does not overwrite a healthy App when a Producer failure reports another instance', () => {
        const core = createSnapshotCore(identity);
        const s = published(core, draft());
        const report = core.committer.reportPrepareFailure({
            appId: 'task_app', instanceId: 'another-instance', sourceEpoch: 5,
            issue: { code: 'SNAPSHOT_INVALID', message: 'Rejected', path: '$' },
        });
        expect(report.status).toBe('rejected');
        expect(ready(core).id).toBe(s.id);
    });
});


describe('Snapshot defensive JSON boundary edge cases', () => {
    it('uses the same strict JSON checks when a copy is unnecessary', () => {
        let reads = 0;
        const getter = Object.defineProperty({}, 'secret', { enumerable: true, get() { reads++; return 0; } });
        const hidden = Object.defineProperty({}, 'secret', { value: 0 });
        const cycle: unknown[] = [];
        cycle.push(cycle);
        const limits = { maxDepth: 2, maxNodes: 16, maxApproxBytes: 256 };
        for (const value of [getter, hidden, cycle, [, 0], { [Symbol('key')]: 0 }, Object.create({ a: 0 }),
            { value: Infinity }, [[[[null]]]], Array(16).fill(null), '大'.repeat(130)]) {
            let issue: unknown;
            try { copyJson(value, limits); } catch (error) { issue = error; }
            expect(issue).toBeInstanceOf(SnapshotDataError);
            const { code, path, message } = issue as SnapshotDataError;
            expect(() => checkJsonLimits(value, limits)).toThrow(expect.objectContaining({ code, path, message }));
        }
        expect(reads).toBe(0);
        const shared = { value: -0 };
        expect(checkJsonLimits([shared, shared], limits)).toBe(false);
        expect(Object.is(shared.value, -0)).toBe(true);
        expect(Object.isFrozen(shared)).toBe(false);
        const frozenNegZero = Object.freeze({ reading: -0 });
        const frozenNestedNegZero = Object.freeze({ nested: Object.freeze([-0]) });
        expect(checkJsonLimits(frozenNegZero, limits)).toBe(false);
        expect(checkJsonLimits(frozenNestedNegZero, limits)).toBe(false);
        expect(Object.is(frozenNegZero.reading, -0)).toBe(true);
        const normalized = copyJson(frozenNegZero, limits) as { reading: number };
        expect(Object.is(normalized.reading, 0)).toBe(true);
        expect(checkJsonLimits(normalized, limits)).toBe(true);
    });

    it('rejects own symbol properties and array-index getters', () => {
        const withSymbol = { id: 'a' } as Record<PropertyKey, unknown>;
        withSymbol[Symbol('secret')] = true;
        expect(() => copyJson(withSymbol, { maxDepth: 10, maxNodes: 100 })).toThrow(/Symbol/);
        let getterCalls = 0;
        const array: unknown[] = [1];
        Object.defineProperty(array, '0', {
            enumerable: true, configurable: true,
            get() { getterCalls++; return 1; },
        });
        expect(() => copyJson(array, { maxDepth: 10, maxNodes: 100 })).toThrow(/array element/);
        expect(getterCalls).toBe(0);
    });

    it('rejects oversized keys before trying to canonicalize a giant object', () => {
        const payload = { ['large_key_' + 'x'.repeat(100)]: 1 };
        expect(() => copyJson(payload, {
            maxDepth: 10, maxNodes: 100, maxApproxBytes: 16,
        })).toThrow(/byte budget/);
    });


    it('retains held Snapshots across publications and frees them on final release', () => {
        const core = createSnapshotCore(identity);
        const old = published(core, draft()), owner = core.store.acquire(old.id);
        expect(owner.status).toBe('acquired'); if (owner.status !== 'acquired') return;
        published(core, draft(2, 'different'));
        const reader = core.store.acquire(old.id);
        expect(reader.status).toBe('acquired'); if (reader.status !== 'acquired') return;
        expect(reader.hold.snapshot).toBe(old);
        expect(core.store.inspect().activeHolds).toBe(2);
        reader.hold.release(); owner.hold.release(); owner.hold.release();
        expect(core.store.inspect().activeHolds).toBe(0);
        expect(core.store.getById(old.id).status).toBe('rejected');
    });
    it('keeps held prior snapshots bounded and releases all holds on dispose', () => {
        const firstDraft = draft();
        const captured = prepareSnapshotContent(firstDraft);
        if (!captured.ok) throw new Error('Expected a valid first Frame');
        const maxHeldSnapshotBytes = captured.value.bytes + 512;
        const core = createSnapshotCore({ ...identity, maxHeldSnapshotBytes });
        const first = published(core, firstDraft);
        const firstOwner = core.store.acquire(first.id);
        expect(firstOwner.status).toBe('acquired');
        const second = published(core, draft(2, 'second'));
        const secondOwner = core.store.acquire(second.id);
        expect(secondOwner.status).toBe('acquired');
        expect(core.committer.accept(draft(3, 'third'))).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(core.store.inspect().activeHolds).toBe(2);
        core.lifecycle.dispose(); expect(core.store.inspect().activeHolds).toBe(0);
        expect(core.store.getById(first.id).status).toBe('rejected');
        if (firstOwner.status === 'acquired') firstOwner.hold.release();
        if (secondOwner.status === 'acquired') secondOwner.hold.release();
    });
});
