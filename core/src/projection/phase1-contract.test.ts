import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator, type AppFrameView, type AppViewTypeDefinition } from '../producer.js';
import { createSnapshotCore } from '../host.js';
import type { JsonObject } from '../snapshot/types.js';
import { LOCAL_JSON_LIMITS } from '../snapshot/snapshot-support.js';
import { commitPreparedFrame } from './coordinator.js';
import * as viewTools from '../tool/view-owned-tools.js';

const identity = { appId: 'app', instanceId: 'run' };
const definition = {
    name: 'read', description: 'Read the captured target',
    inputSchema: { type: 'object', properties: {} },
};
type Ordinary = Extract<AppViewTypeDefinition, { multiplicity: string }>;
type Tool = Ordinary['tools'][number];
type Close = NonNullable<Ordinary['onClose']>;
const execute = () => ({ success: true as const });
function fixture(options: { contextual?: boolean; read?: Pick<Tool, 'execute' | 'enabled'>;
    close?: Close; tabClose?: Close; maxCurrentBytes?: number } = {}) {
    const registry = createViewOwnedTools(identity.appId, identity.instanceId);
    registry.defineViewTypes([
        { name: 'Single', multiplicity: 'single', id: 'tab_1', contextual: options.contextual ?? false,
            tools: [{ ...definition, execute, ...options.read }], ...(options.close ? { onClose: options.close } : {}) },
        { name: 'Tab', multiplicity: 'multiple', contextual: !!options.tabClose, tools: [],
            ...(options.tabClose ? { onClose: options.tabClose } : {}) },
        { name: 'Guide', staticText: '' },
    ]);
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    const core = createSnapshotCore({ ...identity, maxCurrentBytes: options.maxCurrentBytes });
    const commit = (...views: AppFrameView[]) => commitAppFrame(projection, registry, () => ({ views }));
    const sample = () => projection.publishTo(core.committer,
        core.store.inspect().currentSnapshots ? undefined : registry.viewTypes());
    const dispose = () => { projection.close(); registry.dispose(); core.lifecycle.dispose(); };
    return { registry, projection, core, commit, sample, dispose };
}
const tab = (owner = {}, body = ''): AppFrameView => ({ owner, type: 'Tab', idPrefix: 'tab', body, refs: [] });
const page = (owner: object, context?: JsonObject): AppFrameView => ({
    owner, type: 'Single', body: 'body', refs: [], ...(context === undefined ? {} : { context }),
});
const rejectInAnotherRealm = (): Promise<never> => runInNewContext('Promise.reject(new Error("foreign rejection"))');

describe('phase 1: local committed data and fixed ViewType behavior', () => {
    it('installs original View identities only through commitAppFrame', () => {
        const f = fixture(), owner = {}, replacement = {}, install = vi.fn();
        try {
            expect(f.commit(page(owner)).ok).toBe(true);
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

            const invalid = () => ({ views: [page(replacement)], accept: install });
            expect(commitAppFrame(f.projection, f.registry, invalid).ok).toBe(false);
            expect(install).not.toHaveBeenCalled();
            expect(f.registry.getView(original.id)?.viewInstanceId).toBe(original.viewInstanceId);

            expect(f.commit(page(replacement)).ok).toBe(true);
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
            const b = page(single);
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

    it('captures private Context once before both predicates and rejects frame behavior replacement', async () => {
        const owner = {}, read = vi.fn((_args: JsonObject, _context?: JsonObject) => execute());
        const close = vi.fn((_context?: JsonObject) => execute());
        const enabled = vi.fn((context?: JsonObject) => context?.canRun === true);
        const f = fixture({ contextual: true, read: { execute: read, enabled }, close: { execute: close, enabled } });
        const state = { canRun: true, target: { name: 'a', fields: [1, 2] } };
        try {
            expect(f.commit(page(owner, state)).ok).toBe(true);
            const captured = enabled.mock.calls[0]![0]!;
            expect(captured).not.toBe(state);
            expect(enabled.mock.calls[1]![0]).toBe(captured);
            expect(Object.isFrozen(captured)).toBe(true);
            expect(Object.isFrozen(captured.target)).toBe(true);
            expect(Object.isFrozen((captured.target as JsonObject).fields)).toBe(true);
            expect(Object.isFrozen(state.target.fields)).toBe(false);
            const first = f.projection.nextPublication();
            if (!('draft' in first)) throw Error(first.failure.issue.message);
            expect(first.draft.viewContexts?.tab_1).toBe(captured);
            const sampled = f.sample();
            if (sampled.status === 'rejected') throw Error(sampled.issue.message);
            const view = sampled.snapshot.views[0]!, tool = Object.values(sampled.snapshot.tools)[0]!;
            const receiver = { viewId: view.id, viewInstanceId: view.viewInstanceId };
            expect(sampled.snapshot).not.toHaveProperty('viewContexts');
            state.target.name = 'b'; state.target.fields.push(3); state.canRun = false;
            expect(f.commit(page(owner, state)).ok).toBe(true);
            expect(f.registry.getView(view.id)?.viewInstanceId).toBe(view.viewInstanceId);
            expect(await f.registry.invokeTypeTool(tool, receiver, {}, captured)).toMatchObject({ status: 'completed' });
            expect(await f.registry.closeView(view.type, receiver, captured)).toMatchObject({ status: 'completed' });
            expect(read.mock.calls[0]![1]?.target).toEqual({ name: 'a', fields: [1, 2] });
            expect(close.mock.calls[0]![0]?.target).toEqual({ name: 'a', fields: [1, 2] });
            expect(enabled).toHaveBeenCalledTimes(4);
            const later = vi.fn(execute);
            expect(f.commit({ ...page({}, state), bindings: [{ name: 'read', execute: later }] } as unknown as AppFrameView).ok).toBe(false);
            expect(f.registry.getView(view.id)?.viewInstanceId).toBe(view.viewInstanceId);
            expect(f.commit(page({}, state)).ok).toBe(true);
            expect(f.registry.getView(view.id)?.viewInstanceId).toBe('m:2');
            expect(await f.registry.invokeTypeTool(tool, receiver, {}, captured))
                .toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect(await f.registry.closeView(view.type, receiver, captured))
                .toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect(later).not.toHaveBeenCalled();
        } finally { f.dispose(); }
    });

    it('captures every page and Ref before an enabled callback can mutate author data', async () => {
        const owner = {}, replacement = {}, data = { target: { name: 'a' } };
        const close = vi.fn((_context?: JsonObject) => execute());
        const canClose = vi.fn((_context?: JsonObject) => true);
        const enumerateRefValue = vi.fn((target: typeof data.target) => Reflect.ownKeys(target));
        const refValue = new Proxy(data.target, { ownKeys: enumerateRefValue });
        const view = {
            owner, type: 'Tab', idPrefix: 'tab', body: 'a', context: data,
            refs: [{ id: 'target', value: refValue, scope: 'private' as const, valueSchema: { type: 'object' } }],
        };
        const f = fixture({ tabClose: { enabled: canClose, execute: close }, read: {
            execute, enabled: () => {
                view.owner = replacement;
                view.body = 'b';
                data.target.name = 'b';
                return true;
            },
        } });
        try {
            const result = f.commit(page({}), view);
            if (!result.ok) throw Error(result.issue.message);
            expect(enumerateRefValue).toHaveBeenCalledOnce();
            const sample = f.sample();
            if (sample.status === 'rejected') throw Error(sample.issue.message);
            const visible = sample.snapshot.views[1]!;
            expect(visible).toMatchObject({ id: 'tab_2', body: 'a', canClose: true });
            expect(result.viewId(owner)).toBe(visible.id);
            expect(f.projection.readViewId(owner, f.registry)).toBe(visible.id);
            expect(f.projection.readViewId(replacement, f.registry)).toBeUndefined();
            expect(Object.values(sample.snapshot.refs)[0]?.target.payload).toEqual({ name: 'a' });
            const captured = canClose.mock.calls[0]![0];
            expect(captured).toEqual({ target: { name: 'a' } });
            expect(await f.registry.closeView(visible.type, { viewId: visible.id, viewInstanceId: visible.viewInstanceId }, captured))
                .toMatchObject({ status: 'completed' });
            expect(close.mock.calls[0]![0]).toEqual(captured);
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
            owner, type: 'Tab', idPrefix: 'tab', body: 'original',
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
        let reject = false;
        const read = vi.fn(execute);
        const f = fixture({ read: { execute: read, enabled: () => reject ? rejectedPromise() as unknown as boolean : true } });
        const owner = {}, replacement = {};
        try {
            expect(f.commit(page(owner)).ok).toBe(true);
            const sample = f.sample();
            if (sample.status === 'rejected') throw Error(sample.issue.message);
            const view = sample.snapshot.views[0]!;
            const tool = Object.values(sample.snapshot.tools)[0]!;
            reject = true;
            const bad = f.commit(page(replacement));
            expect(bad).toMatchObject({ ok: false, issue: {
                code: 'TOOL_BINDING_INVALID', path: '$.views[0].enabled', message: 'enabled must return a boolean',
            } });
            expect(f.sample()).toMatchObject({ status: 'rejected' });
            expect(await f.registry.invokeTypeTool(tool, { viewId: view.id, viewInstanceId: view.viewInstanceId }, {}))
                .toMatchObject({ status: 'completed' });
            expect(read).toHaveBeenCalledOnce();
            reject = false;
            expect(f.commit(page(replacement)).ok).toBe(true);
            expect(f.registry.getView(view.id)?.viewInstanceId).toBe('m:2');
        } finally { f.dispose(); }
    });

    it('rejects foreign promises in public and internal preparation without reading thenables', () => {
        const getThen = vi.fn(() => { throw Error('unexpected then getter'); });
        const thenable = Object.defineProperty({}, 'then', { get: getThen, enumerable: true });
        const f = fixture({ read: { execute, enabled: () => thenable as never } });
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
            expect(f.commit(page({})).ok).toBe(false);
            expect(getThen).not.toHaveBeenCalled();
            expect(f.commit(tab()).ok).toBe(true);
            expect(f.sample().status).toBe('published');
        } finally { f.dispose(); }
    });

    it('passes no fabricated Context to a direct tool, predicate, or close callback', async () => {
        const predicate = vi.fn(() => true), read = vi.fn(execute), close = vi.fn(execute);
        const f = fixture({ read: { execute: read, enabled: predicate }, close: { execute: close, enabled: predicate } });
        try {
            expect(f.commit(page({})).ok).toBe(true);
            const result = f.sample();
            if (result.status === 'rejected') throw Error(result.issue.message);
            const v = result.snapshot.views[0]!;
            await f.registry.invokeTypeTool(Object.values(result.snapshot.tools)[0]!, {viewId:v.id,viewInstanceId:v.viewInstanceId}, {});
            await f.registry.closeView(v.type, { viewId: v.id, viewInstanceId: v.viewInstanceId });
            expect(predicate.mock.calls).toEqual([[], []]);
            expect(read.mock.calls).toEqual([[{}]]);
            expect(close.mock.calls).toEqual([[]]);
        } finally { f.dispose(); }
    });

    it('rejects non-JSON Context before author predicates, without consuming any opening', () => {
        const predicate = vi.fn(() => true), get = vi.fn(() => 'secret');
        const f = fixture({ contextual: true, read: { execute, enabled: predicate } });
        const cycle: any = {}; cycle.self = cycle;
        const accessor = Object.defineProperty({}, 'secret', { enumerable:true, get });
        try {
            for (const context of [null, [], { value: undefined }, { value: NaN }, { value: Infinity }, { value: 1n },
                { value: () => 0 }, { value: new Map() }, { value: new Date() }, cycle, accessor,
                { value: Array(2) }, { [Symbol()]: 0 }, Object.create({hidden:1})]) {
                const result = f.commit({ ...page({}), context } as AppFrameView);
                expect(result.ok).toBe(false);
                if (!result.ok) expect(result.issue.path).toContain('.context');
                expect(f.registry.inspect().views).toBe(0);
            }
            expect(predicate).not.toHaveBeenCalled();
            expect(get).not.toHaveBeenCalled();
            expect(f.commit(page({}, {good:1})).ok).toBe(true);
            expect(f.registry.getView('tab_1')?.viewInstanceId).toBe('m:1');
        } finally { f.dispose(); }
    });

    it('rejects reentry in enabled even when its result is swallowed, and rejects an async builder', () => {
        const nested = vi.fn(() => f.commit(tab()));
        const f = fixture({ read: { execute, enabled: () => { expect(nested().ok).toBe(false); return true; } } });
        try {
            expect(f.commit(page({})).ok).toBe(false);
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
        const owner = {}, read = vi.fn(execute), f = fixture({ read: { execute: read } });
        const originalPrepare = viewTools.prepareMountedFrame;
        const prepare = vi.spyOn(viewTools, 'prepareMountedFrame');
        try {
            expect(f.commit(page(owner)).ok).toBe(true);
            const received = f.sample();
            if (received.status === 'rejected') throw Error(received.issue.message);
            const v = received.snapshot.views[0]!, tool = Object.values(received.snapshot.tools)[0]!;
            prepare.mockImplementationOnce((registry, views) => {
                const plan = originalPrepare(registry, views);
                return { ...plan, accept() { plan.accept(); throw Error('uncertain installation'); } };
            });
            const failed = f.commit(page(owner));
            expect(failed.ok).toBe(false);
            expect(f.registry.inspect().state).toBe('disposed');
            expect(f.projection.healthy).toBe(false);
            expect(await f.registry.invokeTypeTool(tool,{viewId:v.id,viewInstanceId:v.viewInstanceId},{})).toMatchObject({status: 'rejected'});
            expect(read).not.toHaveBeenCalled();
            expect(f.commit(tab()).ok).toBe(false);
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

    it('accepts data beyond the retired Frame, depth and node quotas and guards real local allocations', () => {
        const f = fixture({ contextual: true });
        const owner = {};
        try {
            let deep: JsonObject = {};
            for (let i = 0; i < 64; i++) deep = { deep };
            const body = 'x'.repeat(9 * 1024 * 1024);
            const ok = f.commit(tab(owner, body), page({}, { deep, nodes: Array(105_000).fill(null) }));
            expect(ok).toMatchObject({ ok: true });
            const result = f.sample();
            if (result.status === 'rejected') throw Error(result.issue.message);
            expect(result.snapshot.views[0]?.body).toBe(body);
            expect(f.registry.getView(ok.ok ? ok.viewId(owner)! : '')?.viewInstanceId).toBe('m:2');
            expect(f.commit(tab(owner), page({}, { nodes: Array(1_000_000_000) })).ok).toBe(false);
            for (let i = 0; i <= LOCAL_JSON_LIMITS.maxDepth; i++) deep = { deep };
            expect(f.commit(tab(owner), page({}, deep)).ok).toBe(false);
            expect(f.registry.inspect().views).toBe(2);
            expect(f.projection.token().epoch).toBe(1);
            expect(f.commit(tab(owner)).ok).toBe(true);
            expect(f.registry.getView('tab_2')?.viewInstanceId).toBe('m:2');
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
            expect(() => createViewOwnedTools('accessor', 'run').defineViewTypes([
                { name: 'Page', multiplicity: 'single', contextual: false, tools: [binding] },
            ])).toThrow();
            expect(get).not.toHaveBeenCalled();
            expect(f.registry.inspect().views).toBe(0);
        } finally { f.dispose(); }
    });

    it('distinguishes an empty contextual object from an absent field', () => {
        const ordinary = fixture(), contextual = fixture({ contextual: true });
        try {
            expect(ordinary.commit(page({}, {})).ok).toBe(false);
            expect(contextual.commit(page({})).ok).toBe(false);
            expect(contextual.commit(page({}, {})).ok).toBe(true);
            expect(contextual.projection.nextPublication()).toMatchObject({ draft: { viewContexts: { tab_1: {} } } });
            expect(contextual.commit({ owner: {}, type: 'Guide', context: {} } as AppFrameView).ok).toBe(false);
        } finally { ordinary.dispose(); contextual.dispose(); }
    });

    it.each(['malformed', 'capacity'] as const)('keeps private Context keys out of public %s diagnostics', kind => {
        const f = fixture({ contextual: true, maxCurrentBytes: 8192 });
        const owner = {};
        const key = 'PRIVATE_CONTEXT_PRODUCER_KEY';
        const value = 'PRIVATE_CONTEXT_PRODUCER_VALUE';
        try {
            expect(f.commit(page(owner, {})).ok).toBe(true);
            const first = f.sample();
            if (first.status !== 'published') throw new Error('Expected initial Frame: ' + JSON.stringify(first));
            const epoch = f.projection.token().epoch;
            const context = kind === 'malformed' ? { [key]: { [value]: undefined } } : { [key]: value.repeat(200) };
            const result = f.commit(page(owner, context as unknown as JsonObject));
            const publication = f.projection.nextPublication();
            const observed = f.sample();
            const latest = f.core.store.readLatest(identity.appId);
            const issue = { path: '$.views[0].context', code: kind === 'malformed' ? 'SNAPSHOT_SERIALIZATION_ERROR' : 'SNAPSHOT_CAPACITY',
                message: expect.stringMatching(kind === 'malformed' ? /finite JSON/ : /byte budget/) };
            if (kind === 'malformed') {
                expect(result).toMatchObject({ ok: false, issue });
                expect(publication).toMatchObject({ failure: { sourceEpoch: epoch, issue } });
            } else {
                expect(result.ok).toBe(true);
                expect(publication).toMatchObject({ draft: { sourceEpoch: epoch + 1 } });
            }
            expect(observed).toMatchObject({ status: 'rejected', issue });
            expect(latest).toMatchObject({ status: 'degraded', issue });
            const diagnostics = JSON.stringify([result, 'failure' in publication ? publication.failure : null, observed, latest]);
            expect(diagnostics).not.toContain(key);
            expect(diagnostics).not.toContain(value);
            expect(f.projection.token().epoch).toBe(epoch + (kind === 'capacity' ? 1 : 0));
            expect(f.commit(page(owner, { healthy: true })).ok).toBe(true);
            expect(f.sample()).toMatchObject({ status: 'published', snapshot: { views: [{ viewInstanceId: first.snapshot.views[0]!.viewInstanceId }] } });
        } finally { f.dispose(); }
    });

    it.each(['fixed', 'conditional'] as const)('bounds %s Tool relationships before installing the candidate', mode => {
        const registry = createViewOwnedTools(identity.appId, identity.instanceId);
        const projection = new SemanticProjectionCoordinator({ identity: () => identity });
        const anchor = page({});
        let enabled = true, evaluated = 0;
        const predicate = () => { evaluated++; return enabled; };
        const views = Array.from({ length: 1500 }, () => ({ owner: {}, type: 'Product', body: 'small', refs: [] }));
        const tools = Array.from({ length: 1500 }, (_, index) => ({ ...definition, name: 'tool_' + index, execute,
            ...(mode === 'conditional' ? { enabled: predicate } : {}),
        }));
        try {
            registry.defineViewTypes([
                { name: 'Single', multiplicity: 'single', contextual: false, tools: [] },
                { name: 'Product', multiplicity: 'multiple', contextual: false,
                    tools: mode === 'fixed' ? [...tools, { ...definition, name: 'probe', execute, enabled: predicate }] : tools },
            ]);
            const commit = (pages: readonly AppFrameView[]) => commitAppFrame(projection, registry, () => ({ views: pages }));
            expect(commit([anchor]).ok).toBe(true);
            const before = registry.getView('Single');
            const failed = commit([anchor, ...views]);
            expect(failed).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY', path: expect.stringContaining('.toolIds') } });
            if (mode === 'fixed') expect(evaluated).toBe(0);
            else {
                expect(evaluated).toBeGreaterThan(0);
                expect(evaluated).toBeLessThan(views.length * tools.length);
            }
            expect(registry.getView('Single')).toBe(before);
            expect(registry.inspect().views).toBe(1);
            expect(projection.token()).toEqual({ ready: true, epoch: 1 });
            expect(projection.nextPublication()).toMatchObject({ failure: { sourceEpoch: 1, issue: { code: 'SNAPSHOT_CAPACITY' } } });

            enabled = false;
            const recovered = commit([anchor, ...(mode === 'conditional' ? views : views.slice(0, 2))]);
            if (!recovered.ok) throw new Error(recovered.issue.message);
            expect(recovered.viewId(views[0]!.owner)).toBe('Product_2');
            const publication = projection.nextPublication();
            if (!('draft' in publication)) throw new Error(publication.failure.issue.message);
            expect(publication.draft.views[1]!.toolIds).toHaveLength(mode === 'conditional' ? 0 : tools.length);
            expect(publication.draft.sourceEpoch).toBe(2);
        } finally { projection.close(); registry.dispose(); }
    });

    it('rejects a forged receiver frame without rolling back the local commit', () => {
        const f = fixture();
        try {
            expect(f.commit(page({}), {owner:{},type:'Guide'}).ok).toBe(true);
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
