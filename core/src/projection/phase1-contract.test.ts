import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator, type AppFrameView } from '../producer.js';
import { createSnapshotCore } from '../host.js';
import type { JsonObject } from '../snapshot/types.js';
import { DEFAULT_SNAPSHOT_LIMITS } from '../snapshot/snapshot-support.js';
import { commitPreparedFrame } from './coordinator.js';
import * as viewTools from '../tool/view-owned-tools.js';

const identity = { appId: 'app', instanceId: 'run' };
const definition = {
    name: 'read', description: 'Read the captured target',
    inputSchema: { type: 'object', properties: {} },
};
function fixture() {
    const registry = createViewOwnedTools(identity.appId, identity.instanceId);
    registry.defineViewTypes([
        { name: 'Single', multiplicity: 'single', id: 'tab_1', tools: [definition] },
        { name: 'Tab', multiplicity: 'multiple', tools: [] },
        { name: 'Guide', staticText: '' },
    ]);
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    const core = createSnapshotCore(identity);
    const commit = (...views: AppFrameView[]) => commitAppFrame(projection, registry, () => ({ views }));
    const sample = () => projection.publishTo(core.committer,
        core.store.inspect().currentSnapshots ? undefined : registry.viewTypes());
    const dispose = () => { projection.close(); registry.dispose(); core.lifecycle.dispose(); };
    return { registry, projection, core, commit, sample, dispose };
}
const tab = (owner = {}, body = ''): AppFrameView => ({ owner, type: 'Tab', idPrefix: 'tab', body, refs: [], bindings: [] });
const page = (owner: object, binding: { name: string; execute: (...args: any[]) => { success: true }; enabled?: (...args: any[]) => boolean },
    context?: JsonObject): AppFrameView => ({
    owner, type: 'Single', body: 'body', refs: [], bindings: [binding], ...(context === undefined ? {} : { context }),
});
const execute = () => ({ success: true as const });
const rejectInAnotherRealm = (): Promise<never> => runInNewContext('Promise.reject(new Error("foreign rejection"))');

describe('phase 1: local committed data and original execution table', () => {
    it('installs original View identities only through commitAppFrame', () => {
        const f = fixture(), owner = {}, replacement = {}, install = vi.fn();
        try {
            expect(f.commit(page(owner, { name: 'read', execute })).ok).toBe(true);
            const initial = f.sample();
            if (initial.status === 'rejected') throw Error(initial.issue.message);
            const original = initial.snapshot.views[0]!;
            const forged = { views: [{ ...original, viewInstanceId: 'm:2', body: 'forged', toolIds: [] }],
                refs: [], tools: [], accept: install };
            for (const [name, args] of [['commit', [() => forged]], ['prepare', [forged]]] as const) {
                const method = Reflect.get(f.projection, name);
                if (typeof method === 'function') Reflect.apply(method, f.projection, args);
                expect(install, 'A public ' + name + ' cannot install a raw frame').not.toHaveBeenCalled();
                expect(method).toBeUndefined();
            }
            const publication = f.projection.nextPublication();
            if (!('draft' in publication)) throw Error(publication.failure.issue.message);
            Reflect.set(f.projection, 'prepared', { ...publication.draft, sourceEpoch: publication.draft.sourceEpoch + 1,
                views: forged.views, tools: {} });
            const unchanged = f.sample();
            expect(unchanged).toMatchObject({ status: 'unchanged', snapshot: { views: [original] } });
            expect(f.registry.getView(original.id)?.viewInstanceId).toBe(original.viewInstanceId);

            const invalid = () => ({ views: [page(replacement, { name: 'read', execute })], accept: install });
            expect(commitAppFrame(f.projection, f.registry, invalid).ok).toBe(false);
            expect(install).not.toHaveBeenCalled();
            expect(f.registry.getView(original.id)?.viewInstanceId).toBe(original.viewInstanceId);

            expect(f.commit(page(replacement, { name: 'read', execute })).ok).toBe(true);
            const next = f.sample();
            if (next.status === 'rejected') throw Error(next.issue.message);
            expect(next.snapshot.views[0]).toMatchObject({ id: original.id, viewInstanceId: 'm:2', body: 'body' });
            expect(f.registry.getView(original.id)?.viewInstanceId).toBe('m:2');
        } finally { f.dispose(); }
    });

    it('reserves every fixed ID before opening, uses one sequence, and freezes static declaration', () => {
        const f = fixture(), first = {}, single = {}, guide = {};
        try {
            const a = tab(first);
            const b = page(single, { name: 'read', execute });
            const c = { owner: guide, type: 'Guide' } as const;
            const result = f.commit(a, b, c);
            expect(result.ok).toBe(true);
            if (!result.ok) throw Error(result.issue.message);
            expect([result.viewId(first), result.viewId(single), result.viewId(guide)]).toEqual(['tab_2', 'tab_1', 'Guide']);
            const firstFrame = f.sample();
            if (firstFrame.status === 'rejected') throw Error(firstFrame.issue.message);
            expect(firstFrame.snapshot.views.map(v => [v.id, v.viewInstanceId])).toEqual([['tab_2','m:2'], ['tab_1','m:3'], ['Guide','m:4']]);
            expect(firstFrame.snapshot.views[2]).toEqual({ id: 'Guide', viewInstanceId: 'm:4', type: 'Guide',
                name: 'Guide', body: '', static: true, canClose: false, toolIds: [] });
            expect(f.registry.viewTypes()[0]).toMatchObject({ name: 'Single', id: 'tab_1', tools: [{
                name: 'read', description: definition.description, inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
            }] });
            expect(Object.isFrozen(f.registry.viewTypes()[0])).toBe(true);
            expect(f.commit(c, b, a).ok).toBe(true);
            expect(f.registry.getView('tab_2')?.viewInstanceId).toBe('m:2');
            expect(f.registry.getView('tab_1')?.viewInstanceId).toBe('m:3');
            expect(f.registry.getView('Guide')?.viewInstanceId).toBe('m:4');
            expect(f.commit({ ...c, body: '' } as any).ok).toBe(false);
            expect(f.commit(a, b, c, tab()).ok).toBe(true);
            expect(f.registry.getView('tab_5')?.viewInstanceId).toBe('m:5');
        } finally { f.dispose(); }
    });

    it('shares exactly one deeply frozen Context with enabled/execute/onClose and never rebinds a retained handler', async () => {
        const f = fixture(), owner = {};
        const state = { target: { name: 'a', fields: [1, 2] } };
        const enabled = vi.fn((_context?: JsonObject) => true);
        const original = vi.fn(execute), close = vi.fn(execute), later = vi.fn(execute);
        try {
            expect(f.commit({ ...page(owner, { name: 'read', enabled, execute: original }, state),
                onClose: { enabled, execute: close } } as AppFrameView).ok).toBe(true);
            const captured = enabled.mock.calls[0]![0]!;
            expect(captured).not.toBe(state);
            expect(enabled.mock.calls[1]![0]).toBe(captured);
            expect(Object.isFrozen(captured)).toBe(true);
            expect(Object.isFrozen(captured.target)).toBe(true);
            expect(Object.isFrozen((captured.target as JsonObject).fields)).toBe(true);
            expect(Object.isFrozen(state.target.fields)).toBe(false);
            const snapshot = f.sample();
            if (snapshot.status === 'rejected') throw Error(snapshot.issue.message);
            const v = snapshot.snapshot.views[0]!, tool = Object.values(snapshot.snapshot.tools)[0]!;
            const receiver = { viewId: v.id, viewInstanceId: v.viewInstanceId };
            const held = f.registry.retainExecution();
            const other = f.registry.retainExecution();
            state.target.name = 'b'; state.target.fields.push(3);
            expect(f.commit(page(owner, { name: 'read', enabled: () => false, execute: later }, state)).ok).toBe(true);
            expect(f.registry.getView(v.id)?.viewInstanceId).toBe(v.viewInstanceId);
            expect(await held.invokeTypeTool(tool, receiver, {})).toMatchObject({ status: 'completed' });
            expect(await held.closeView(v.id, v.viewInstanceId)).toMatchObject({ status: 'completed' });
            expect(original.mock.calls[0]![1]).toBe(captured);
            expect(close.mock.calls[0]![0]).toBe(captured);
            expect(captured.target).toEqual({ name: 'a', fields: [1,2] });
            expect(later).not.toHaveBeenCalled();
            held.release();
            expect(await held.invokeTypeTool(tool, receiver, {})).toMatchObject({ status: 'rejected' });
            expect(await other.invokeTypeTool(tool, receiver, {})).toMatchObject({ status: 'completed' });
            // A failed candidate must not terminate the original opening.
            const replacement = {};
            const dup = { id: 'r', value: 1, scope: 'private' as const, valueSchema: {type:'number'} };
            expect(f.commit({ ...page(replacement, { name: 'read', execute: later }), refs: [dup, dup] } as AppFrameView).ok).toBe(false);
            expect(f.projection.healthy).toBe(false);
            expect(f.sample()).toMatchObject({ status: 'rejected' });
            expect(f.core.store.readLatest('app')).toMatchObject({ status: 'degraded' });
            expect(f.registry.getView(v.id)?.viewInstanceId).toBe(v.viewInstanceId);
            expect(await other.invokeTypeTool(tool, receiver, {})).toMatchObject({ status: 'completed' });
            expect(f.commit(page(replacement, { name: 'read', execute: later })).ok).toBe(true);
            expect(f.registry.getView(v.id)?.viewInstanceId).toBe('m:2');
            expect(await other.invokeTypeTool(tool, receiver, {})).toMatchObject({ status: 'rejected', issue: {code:'VIEW_INSTANCE_REVOKED'} });
            expect(await other.closeView(v.id, v.viewInstanceId)).toMatchObject({ status: 'rejected', issue: {code:'VIEW_INSTANCE_REVOKED'} });
            expect(later).not.toHaveBeenCalled();
            other.release();
        } finally { f.dispose(); }
    });

    it('captures the full frame and its bindings before running enabled callbacks', async () => {
        const f = fixture(), owner = {}, replacement = {};
        const data = { target: { name: 'a' } };
        const originalClose = vi.fn((_context?: JsonObject) => execute()), replacementClose = vi.fn(execute);
        const canClose = vi.fn((_context?: JsonObject) => true);
        const view = {
            owner, type: 'Tab', idPrefix: 'tab', body: 'a', context: data, bindings: [],
            refs: [{ id: 'target', value: data.target, scope: 'private' as const, valueSchema: { type: 'object' } }],
            onClose: { enabled: canClose, execute: originalClose },
        };
        try {
            const result = f.commit(page({}, { name: 'read', execute, enabled: () => {
                view.owner = replacement;
                view.body = 'b';
                data.target.name = 'b';
                view.onClose.execute = replacementClose;
                return true;
            } }), view);
            if (!result.ok) throw Error(result.issue.message);
            const sample = f.sample();
            if (sample.status === 'rejected') throw Error(sample.issue.message);
            const visible = sample.snapshot.views[1]!;
            expect(visible).toMatchObject({ id: 'tab_2', body: 'a', canClose: true });
            expect(result.viewId(owner)).toBe(visible.id);
            expect(f.projection.readViewId(owner, f.registry)).toBe(visible.id);
            expect(f.projection.readViewId(replacement, f.registry)).toBeUndefined();
            expect(Object.values(sample.snapshot.refs)[0]?.target.payload).toEqual({ name: 'a' });
            const held = f.registry.retainExecution();
            try {
                await held.closeView(visible.id, visible.viewInstanceId);
                const captured = canClose.mock.calls[0]![0];
                expect(captured).toEqual({ target: { name: 'a' } });
                expect(originalClose.mock.calls[0]![0]).toBe(captured);
                expect(replacementClose).not.toHaveBeenCalled();
            } finally { held.release(); }
        } finally { f.dispose(); }
    });

    it('uses the same captured View fields when Ref copying changes an author record', () => {
        const f = fixture(), owner = {}, replacement = {};
        const value = new Proxy({ target: 'original' }, {
            ownKeys(target) {
                view.owner = replacement;
                view.body = 'changed';
                return Reflect.ownKeys(target);
            },
        });
        const view = {
            owner, type: 'Tab', idPrefix: 'tab', body: 'original', bindings: [],
            refs: [{ id: 'target', value, scope: 'private' as const, valueSchema: { type: 'object' } }],
        };
        try {
            const result = f.commit(view);
            if (!result.ok) throw Error(result.issue.message);
            const sample = f.sample();
            if (sample.status === 'rejected') throw Error(sample.issue.message);
            const { id, body } = sample.snapshot.views[0]!;
            expect(body).toBe('original');
            expect(result.viewId(owner)).toBe(id);
            expect(f.projection.readViewId(owner, f.registry)).toBe(id);
            expect(f.projection.readViewId(replacement, f.registry)).toBeUndefined();
        } finally { f.dispose(); }
    });

    it.each([
        ['local', () => Promise.reject(Error('async enabled failed'))],
        ['foreign', rejectInAnotherRealm],
    ] as const)('rejects a %s promise from enabled while the original opening stays executable', async (_, rejectedPromise) => {
        const f = fixture(), owner = {}, replacement = {};
        const read = vi.fn(execute);
        try {
            expect(f.commit(page(owner, { name: 'read', execute: read })).ok).toBe(true);
            const sample = f.sample();
            if (sample.status === 'rejected') throw Error(sample.issue.message);
            const view = sample.snapshot.views[0]!;
            const tool = Object.values(sample.snapshot.tools)[0]!;
            const held = f.registry.retainExecution();
            try {
                const bad = f.commit(page(replacement, { name: 'read', execute, enabled: () => rejectedPromise() as unknown as boolean }));
                expect(bad).toMatchObject({ ok: false, issue: {
                    code: 'TOOL_BINDING_INVALID', path: '$.views[0].bindings[0].enabled', message: 'enabled must return a boolean',
                } });
                expect(f.sample()).toMatchObject({ status: 'rejected' });
                expect(await held.invokeTypeTool(tool, { viewId: view.id, viewInstanceId: view.viewInstanceId }, {}))
                    .toMatchObject({ status: 'completed' });
                expect(read).toHaveBeenCalledOnce();
                expect(f.commit(page(replacement, { name: 'read', execute })).ok).toBe(true);
                expect(f.registry.getView(view.id)?.viewInstanceId).toBe('m:2');
            } finally { held.release(); }
        } finally { f.dispose(); }
    });

    it('rejects foreign promises in public and internal preparation without reading thenables', () => {
        const f = fixture();
        const getThen = vi.fn(() => { throw Error('unexpected then getter'); });
        const thenable = Object.defineProperty({}, 'then', { get: getThen, enumerable: true });
        const build = <T,>(): T => rejectInAnotherRealm() as unknown as T;
        try {
            for (const result of [
                commitPreparedFrame(f.projection, build),
                commitAppFrame(f.projection, f.registry, build),
            ]) {
                expect(result).toMatchObject({ ok: false, issue: {
                    code: 'SNAPSHOT_INVALID', path: '$.build', message: 'Projection builder must be synchronous',
                } });
            }
            expect(commitPreparedFrame(f.projection, () => thenable as never).ok).toBe(false);
            expect(commitAppFrame(f.projection, f.registry, () => thenable as never).ok).toBe(false);
            expect(f.commit(page({}, { name: 'read', execute, enabled: () => thenable as never })).ok).toBe(false);
            expect(getThen).not.toHaveBeenCalled();
            expect(f.commit(tab()).ok).toBe(true);
            expect(f.sample().status).toBe('published');
        } finally { f.dispose(); }
    });

    it('passes no fabricated Context to a direct tool, predicate, or close callback', async () => {
        const f = fixture(), predicate = vi.fn(() => true), read = vi.fn(execute), close = vi.fn(execute);
        try {
            expect(f.commit({ ...page({}, { name:'read', execute:read, enabled:predicate }),
                onClose:{ enabled:predicate, execute:close } } as AppFrameView).ok).toBe(true);
            const result = f.sample();
            if (result.status === 'rejected') throw Error(result.issue.message);
            const v = result.snapshot.views[0]!;
            await f.registry.invokeTypeTool(Object.values(result.snapshot.tools)[0]!, {viewId:v.id,viewInstanceId:v.viewInstanceId}, {});
            await f.registry.closeView(v.id, v.viewInstanceId);
            expect(predicate.mock.calls).toEqual([[], []]);
            expect(read.mock.calls).toEqual([[{}]]);
            expect(close.mock.calls).toEqual([[]]);
        } finally { f.dispose(); }
    });

    it('rejects non-JSON Context before author predicates, without consuming any opening', () => {
        const f = fixture(), predicate = vi.fn(() => true), get = vi.fn(() => 'secret');
        const cycle: any = {}; cycle.self = cycle;
        const accessor = Object.defineProperty({}, 'secret', { enumerable:true, get });
        try {
            for (const context of [null, [], { value: undefined }, { value: NaN }, { value: Infinity }, { value: 1n },
                { value: () => 0 }, { value: new Map() }, { value: new Date() }, cycle, accessor,
                { value: Array(2) }, { [Symbol()]: 0 }, Object.create({hidden:1})]) {
                const result = f.commit({ ...page({}, {name:'read', execute, enabled:predicate}), context } as AppFrameView);
                expect(result.ok).toBe(false);
                if (!result.ok) expect(result.issue.path).toContain('.context');
                expect(f.registry.inspect().views).toBe(0);
            }
            expect(predicate).not.toHaveBeenCalled();
            expect(get).not.toHaveBeenCalled();
            expect(f.commit(page({}, { name:'read', execute, enabled:predicate }, {good:1})).ok).toBe(true);
            expect(f.registry.getView('tab_1')?.viewInstanceId).toBe('m:1');
        } finally { f.dispose(); }
    });

    it('rejects reentry in enabled even when its result is swallowed, and rejects an async builder', () => {
        const f = fixture();
        try {
            const nested = vi.fn(() => f.commit(tab()));
            expect(f.commit(page({}, { name:'read', execute, enabled: () => { expect(nested().ok).toBe(false); return true; } })).ok).toBe(false);
            expect(nested).toHaveBeenCalledOnce();
            expect(f.registry.inspect().views).toBe(0);
            expect(commitAppFrame(f.projection, f.registry, (async () => ({views: []})) as any).ok).toBe(false);
            expect(f.commit(tab()).ok).toBe(true);
            expect(f.registry.getView('tab_2')?.viewInstanceId).toBe('m:2');
        } finally { f.dispose(); }
    });

    it('exposes only the local result contract and keeps historical handle resolution scoped to its commit', () => {
        const f = fixture(), owner = {};
        try {
            const first = f.commit(tab(owner));
            expect(first.ok).toBe(true);
            if (!first.ok) throw Error(first.issue.message);
            expect(Object.keys(first).sort()).toEqual(['ok', 'viewId']);
            expect(first.viewId(owner)).toBe('tab_2');
            expect(f.commit().ok).toBe(true);
            expect(f.projection.readViewId(owner, f.registry)).toBeUndefined();
            const later = f.commit(tab(owner));
            if (!later.ok) throw Error(later.issue.message);
            expect(later.viewId(owner)).toBe('tab_3');
            expect(first.viewId(owner)).toBe('tab_2');
            const rejected = f.commit({...tab(owner), body: 42} as any);
            expect(rejected.ok).toBe(false);
            expect(rejected).not.toHaveProperty('state');
            expect(rejected).not.toHaveProperty('epoch');
        } finally { f.dispose(); }
    });

    it('fails closed for held original handlers if installation cannot be confirmed', async () => {
        const f = fixture(), owner = {}, read = vi.fn(execute);
        const originalPrepare = viewTools.prepareMountedFrame;
        const prepare = vi.spyOn(viewTools, 'prepareMountedFrame');
        try {
            expect(f.commit(page(owner,{name:'read',execute:read})).ok).toBe(true);
            const received = f.sample();
            if (received.status === 'rejected') throw Error(received.issue.message);
            const v = received.snapshot.views[0]!, tool = Object.values(received.snapshot.tools)[0]!;
            const held = f.registry.retainExecution();
            prepare.mockImplementationOnce((registry, views) => {
                const plan = originalPrepare(registry, views);
                return { ...plan, accept() { plan.accept(); throw Error('uncertain installation'); } };
            });
            const failed = f.commit(page(owner, { name: 'read', execute: read }));
            expect(failed.ok).toBe(false);
            expect(f.registry.inspect().state).toBe('disposed');
            expect(f.projection.healthy).toBe(false);
            expect(await held.invokeTypeTool(tool,{viewId:v.id,viewInstanceId:v.viewInstanceId},{})).toMatchObject({status: 'rejected'});
            expect(read).not.toHaveBeenCalled();
            expect(f.commit(tab()).ok).toBe(false);
            held.release();
        } finally { prepare.mockRestore(); f.dispose(); }
    });

    it('rejects stale legacy/unknown Ref fields and itemType on a nonarray before installation', () => {
        const f = fixture(), owner = {};
        const ref = { id:'data', scope:'public', value:1, valueSchema:{type:'number'} } as const;
        try {
            for (const r of [{...ref, continuity:[1,1,1]}, {...ref, itemType:'Number'}, {...ref, refType:''}, {...ref, array:true}]) {
                expect(f.commit({...tab(owner),refs:[r]} as AppFrameView).ok).toBe(false);
                expect(f.registry.inspect().views).toBe(0);
            }
            const value = [1,2];
            expect(f.commit({...tab(owner),refs:[{...ref,value,valueSchema:{type:'array',items:{type:'number'}},itemType:'Number'}]} as AppFrameView).ok).toBe(true);
            const result = f.sample();
            if (result.status === 'rejected') throw Error(result.issue.message);
            value.push(3);
            const frozen = Object.values(result.snapshot.refs)[0]!;
            expect(frozen.target.payload).toEqual([1,2]);
            expect(frozen.itemType).toBe('Number');
            expect(frozen).not.toHaveProperty('refType');
        } finally { f.dispose(); }
    });

    it('checks a complete large frame without the retired Observation preflight and keeps physical guards', () => {
        const f = fixture();
        try {
            const many = Array.from({length:1200}, () => tab());
            const views = [...many, tab({}, 'x'.repeat(1024*1024)), { ...tab(), refs: [{ id:'large', scope:'public', value: 'y'.repeat(650*1024), valueSchema: {type:'string'} }] } as AppFrameView];
            expect(f.commit(...views).ok).toBe(true);
            const result = f.sample();
            if (result.status === 'rejected') throw Error(result.issue.message);
            expect(result.snapshot.views).toHaveLength(1202);
            expect(result.snapshot.views[1200]!.body.length).toBe(1024*1024);
            expect(Object.values(result.snapshot.refs)[0]!.target.payload).toHaveLength(650*1024);
            const body = 'z'.repeat(Math.ceil(DEFAULT_SNAPSHOT_LIMITS.maxSnapshotBytes / 12));
            expect(f.commit(...Array.from({length:12}, () => tab({}, body))))
                .toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY' } });
            expect(f.registry.inspect().views).toBe(1202);
            const half = DEFAULT_SNAPSHOT_LIMITS.maxSnapshotBytes / 2;
            expect(f.commit({ ...page({}, {name:'read', execute}, { text:'c'.repeat(half) }), body: 'b'.repeat(half) }))
                .toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY' } });
            expect(f.registry.inspect().views).toBe(1202);
            expect(f.commit(page({}, {name:'read', execute}, { nodes: Array(100001).fill(null) })).ok).toBe(false);
            expect(f.registry.inspect().views).toBe(1202);
            expect(f.commit(page({}, {name:'read', execute}, { nodes: Array(1_000_000_000) })).ok).toBe(false);
            expect(f.registry.inspect().views).toBe(1202);
            let deep: any = {};
            for (let i = 0; i <= DEFAULT_SNAPSHOT_LIMITS.maxDepth; i++) deep = {deep};
            expect(f.commit(page({}, {name:'read', execute}, deep)).ok).toBe(false);
            expect(f.registry.inspect().views).toBe(1202);
        } finally { f.dispose(); }
    });

    it('never invokes author accessors while reading the frame, Ref data or binding records', () => {
        const f = fixture(), get = vi.fn(() => []);
        try {
            expect(commitAppFrame(f.projection, f.registry, () => Object.defineProperty({},'views',{get, enumerable:true}) as any).ok).toBe(false);
            const v = tab();
            Object.defineProperty(v, 'refs', {get, enumerable:true});
            expect(f.commit(v).ok).toBe(false);
            const binding = Object.defineProperty({name:'read',execute},'enabled',{get, enumerable:true});
            expect(f.commit(page({},binding)).ok).toBe(false);
            expect(get).not.toHaveBeenCalled();
            expect(f.registry.inspect().views).toBe(0);
        } finally { f.dispose(); }
    });

    it('rejects a forged receiver frame without rolling back the local commit', () => {
        const f = fixture();
        try {
            expect(f.commit(page({}, {name:'read',execute}), {owner:{},type:'Guide'}).ok).toBe(true);
            const publication = f.projection.nextPublication();
            if (!('draft' in publication)) throw Error('Expected local publication');
            const draft = publication.draft;
            const seal = f.registry.viewTypes();
            for (const modify of [
                (d: any) => { d.views[0].id = 'wrong'; },
                (d: any) => { d.views[1].body = 'forged'; },
                (d: any) => { d.views[1].canClose = true; },
                (d: any) => { Object.values<any>(d.tools)[0].description = 'changed'; },
                (d: any) => { Object.values<any>(d.tools)[0].inputSchema.additionalProperties = true; },
                (d: any) => { d.views[0].toolIds.push(d.views[0].toolIds[0]); },
                (d: any) => { d.views[1].viewInstanceId = d.views[0].viewInstanceId; },
            ]) {
                const bad = structuredClone(draft);
                modify(bad);
                const receiver = createSnapshotCore(identity);
                expect(receiver.committer.accept(bad,seal).status).toBe('rejected');
                receiver.lifecycle.dispose();
            }
            expect(f.projection.healthy).toBe(true);
            expect(f.core.committer.accept(draft,seal).status).toBe('published');
        } finally { f.dispose(); }
    });
});
