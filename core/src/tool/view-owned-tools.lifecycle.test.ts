import { describe, expect, it, vi } from 'vitest';
import * as producer from '../producer.js';
import { createViewOwnedTools, prepareMountedFrame } from './view-owned-tools.js';

const definition = { name:'add',description:'Add',inputSchema:{
    type:'object',properties:{amount:{type:'integer'}},required:['amount'],additionalProperties:false,
} };
const a = {idPrefix:'a',type:'Counter',owner:{}}, b = {idPrefix:'b',type:'Counter',owner:{}};
const execute = () => ({success:true as const});
const bind = (view: typeof a, enabled=true, handler=execute) => ({
    ...view,bindings:[{name:'add',enabled: () => enabled,execute:handler}],
});

function fixture(limits = {}) {
    const registry = createViewOwnedTools('app','run',limits);
    registry.defineViewTypes([{ name: 'Counter', multiplicity: 'multiple', tools: [definition] }]);
    return registry;
}
function receiver(instance: ReturnType<typeof prepareMountedFrame>['instances'][number]) {
    return {viewId:instance.viewId,viewInstanceId:instance.viewInstanceId};
}

describe('View instances and bounded committed Tool bindings', () => {
    it('keeps mount preparation off the registry returned by the public Producer entry', () => {
        const registry = producer.createViewOwnedTools('app', 'run');
        try {
            expect('prepareFrame' in registry).toBe(false);
            expect(Object.getOwnPropertySymbols(registry)).toEqual([]);
            expect(producer).not.toHaveProperty('prepareMountedFrame');
            expect(() => prepareMountedFrame({ ...registry }, [])).toThrow(expect.objectContaining({ code: 'VIEW_INVALID' }));
        } finally { registry.dispose(); }
    });

    it('publishes one definition and keeps independent View opening identities', async () => {
        const registry=fixture();
        const left=vi.fn(execute),right=vi.fn(execute), updated=vi.fn(execute);
        const first=prepareMountedFrame(registry, [bind(a,true,left),bind(b,true,right)]);
        expect(first.tools).toHaveLength(1);
        expect(registry.inspect()).toMatchObject({views:0,bindings:0});
        first.accept();
        const [tool]=first.tools, [x,y]=first.instances.map(receiver);
        expect(x!.viewInstanceId).not.toBe(y!.viewInstanceId);
        await registry.invokeTypeTool(tool!,x!,{amount:1});
        expect(left).toHaveBeenCalledWith({amount:1});
        expect(right).not.toHaveBeenCalled();
        const candidate=prepareMountedFrame(registry, [bind(a,true,updated),bind(b,true,right)]);
        await registry.invokeTypeTool(tool!,x!,{amount:2});
        expect(updated).not.toHaveBeenCalled();
        candidate.accept();
        expect(receiver(candidate.instances[0]!)).toEqual(x);
        await registry.invokeTypeTool(tool!,x!,{amount:3});
        expect(updated).toHaveBeenCalledWith({amount:3});
        expect(await registry.invokeTypeTool(tool!,y!,{amount:'invalid'})).toMatchObject({status: 'rejected'});
        expect(right).not.toHaveBeenCalled();
    });

    it('keeps an opening on disable but revokes it on replacement and same-owner close/reopen', async () => {
        const registry=fixture(), first=prepareMountedFrame(registry, [bind(a),bind(b)]);
        first.accept();
        const tool=first.tools[0]!, x=receiver(first.instances[0]!), y=receiver(first.instances[1]!);
        prepareMountedFrame(registry, [bind(a,false),bind(b)]).accept();
        expect(registry.validateTypeToolBinding(tool,x).success).toBe(true);
        expect(await registry.invokeTypeTool(tool,x,{amount:1})).toMatchObject({status: 'rejected'});
        expect(registry.validateTypeToolBinding(tool,y).success).toBe(true);
        const enabled=prepareMountedFrame(registry, [bind(a),bind(b)]);
        enabled.accept();
        const current=receiver(enabled.instances[0]!);
        expect(current.viewInstanceId).toBe(x.viewInstanceId);
        expect(current).toEqual(x);
        const replaced=prepareMountedFrame(registry, [bind({...a,owner:{}}),bind(b)]);
        replaced.accept();
        expect(registry.validateTypeToolBinding(tool,current)).toMatchObject({error:{code:'VIEW_INSTANCE_REVOKED'}});
        prepareMountedFrame(registry, [bind(b)]).accept();
        const reopened=prepareMountedFrame(registry, [bind(a),bind(b)]);
        reopened.accept();
        expect(receiver(reopened.instances[0]!).viewInstanceId).not.toBe(x.viewInstanceId);
        expect(receiver(reopened.instances[1]!)).toEqual(y);
    });

    it('uses the retained tool and close callbacks while the original opening exists', async () => {
        const registry = fixture();
        const originalTool = vi.fn(execute), laterTool = vi.fn(execute);
        const originalClose = vi.fn(execute), laterClose = vi.fn(execute);
        const first = prepareMountedFrame(registry, [{ ...bind(a, true, originalTool), onClose: { execute: originalClose } }]);
        first.accept();
        const held = registry.retainExecution();
        const additional = registry.retainExecution();
        const firstMount = first.instances[0]!;
        const later = prepareMountedFrame(registry, [{ ...bind(a, true, laterTool), onClose: { execute: laterClose } }]);
        later.accept();
        const currentBytes = registry.inspect().retainedBytes;
        additional.release();
        additional.release();
        expect(registry.inspect().retainedBytes).toBeLessThan(currentBytes);
        await held.invokeTypeTool(first.tools[0]!, receiver(firstMount), { amount: 1 });
        await held.closeView(firstMount.viewId, firstMount.viewInstanceId);
        expect(originalTool).toHaveBeenCalledWith({ amount: 1 });
        expect(originalClose).toHaveBeenCalledOnce();
        expect(laterTool).not.toHaveBeenCalled();
        expect(laterClose).not.toHaveBeenCalled();
        prepareMountedFrame(registry, [bind(a, false)]).accept();
        expect(await held.invokeTypeTool(first.tools[0]!, receiver(firstMount), { amount: 1 }))
            .toMatchObject({ status: 'completed', result: { success: true } });
        expect(await held.closeView(firstMount.viewId, firstMount.viewInstanceId))
            .toMatchObject({ status: 'completed', result: { success: true } });
        held.release();
        const baseline = registry.inspect();
        for (let i = 0; i < 100; i++) registry.retainExecution().release();
        expect(registry.inspect()).toEqual(baseline);
    });

    it('keeps a dispatched call bound to its table after the sample releases ownership', async () => {
        const registry = fixture();
        const original = vi.fn(execute), replacement = vi.fn(execute);
        const first = prepareMountedFrame(registry, [bind(a, true, original)]);
        first.accept();
        const sample = registry.retainExecution();
        const endCall = sample.retainExecution();
        const { viewId, viewInstanceId } = first.instances[0]!;
        prepareMountedFrame(registry, [bind(a, true, replacement)]).accept();
        sample.release();
        expect(() => sample.retainExecution()).toThrow();
        expect(await sample.invokeTypeTool(first.tools[0]!, { viewId, viewInstanceId }, { amount: 1 }))
            .toMatchObject({ status: 'completed', result: { success: true } });
        endCall();
        endCall();
        expect(await sample.invokeTypeTool(first.tools[0]!, { viewId, viewInstanceId }, { amount: 1 }))
            .toMatchObject({ status: 'rejected' });
        expect(original).toHaveBeenCalledOnce();
        expect(replacement).not.toHaveBeenCalled();
        registry.dispose();
    });

    it('validates complete binding inventory without an artificial binding count limit', () => {
        const registry=fixture();
        const plan=prepareMountedFrame(registry, [bind(a)]);
        plan.accept();
        const before=registry.inspect();
        expect(prepareMountedFrame(registry, [bind(a),bind(b,false)]).instances).toHaveLength(2);
        expect(() => prepareMountedFrame(registry, [bind(a),bind(a)])).toThrow();
        expect(() => prepareMountedFrame(registry, [{...a,bindings:[]}])).toThrow(expect.objectContaining({ code: 'TOOL_BINDING_INVALID' }));
        expect(registry.inspect()).toEqual(before);
        expect(registry.validateTypeToolBinding(plan.tools[0]!,receiver(plan.instances[0]!)).success).toBe(true);
    });

    it('counts retained metadata bytes and prevents stale accepts', () => {
        const probe=fixture();
        prepareMountedFrame(probe, [bind(a)]).accept();
        const bytes=probe.inspect().retainedBytes;
        const registry=fixture({maxRetainedBytes:bytes-1});
        expect(() => prepareMountedFrame(registry, [bind(a)])).toThrow(/TOOL_CAPACITY/);
        const pending=prepareMountedFrame(probe, [bind(b)]);
        prepareMountedFrame(probe, []).accept();
        expect(() => pending.accept()).toThrow(/superseded/);
        probe.dispose();
        expect(probe.inspect()).toMatchObject({state:'disposed',views:0,bindings:0,retainedBytes:0});
        expect(() => prepareMountedFrame(probe, [bind(a)])).toThrow(/VIEW_REGISTRY_CLOSED/);
    });

    it('charges a retained table once and blocks an oversized replacement until its last owner releases', () => {
        const measure = fixture();
        prepareMountedFrame(measure, [bind(a)]).accept();
        const startingBytes = measure.inspect().retainedBytes;
        const sample = measure.retainExecution();
        const limit = measure.inspect().retainedBytes;
        sample.release();
        const registry = fixture({ maxRetainedBytes: limit });
        prepareMountedFrame(registry, [bind(a)]).accept();
        const retained = registry.retainExecution();
        expect(registry.inspect().retainedBytes).toBe(limit);
        expect(() => registry.retainExecution()).toThrow(/TOOL_CAPACITY/);
        expect(() => prepareMountedFrame(registry, [bind(a)])).toThrow(/TOOL_CAPACITY/);
        retained.release();
        expect(registry.inspect().retainedBytes).toBe(startingBytes);
        expect(() => prepareMountedFrame(registry, [bind(a)]).accept()).not.toThrow();
    });

    it('keeps the old owner live until a same-ID replacement is accepted', () => {
        const registry = createViewOwnedTools('app', 'run');
        registry.defineViewTypes([{ name: 'SingleCounter', multiplicity: 'single', id: 'a', tools: [definition] }]);
        const singleView = { type: 'SingleCounter', owner: {}, bindings: [{ name: 'add', enabled: () => true, execute }] };
        const previous = prepareMountedFrame(registry, [singleView]);
        previous.accept();
        const next = prepareMountedFrame(registry, [{ ...singleView, owner: {} }]);
        expect(registry.getView('a')?.viewInstanceId).toBe(previous.instances[0]!.viewInstanceId);
        next.accept();
        expect(registry.getView('a')?.viewInstanceId).toBe(next.instances[0]!.viewInstanceId);
        expect(receiver(next.instances[0]!).viewInstanceId).not.toBe(receiver(previous.instances[0]!).viewInstanceId);
    });

    it('skips occupied fixed single IDs in either frame order, stays stable on reorder, and never leaks sequence numbers on reject', () => {
        for (const singleFirst of [true, false]) {
            const registry = createViewOwnedTools('app', 'run');
            registry.defineViewTypes([
                { name: 'Tab', multiplicity: 'multiple', tools: [] },
                { name: 'Guide', multiplicity: 'single', id: '3view_1', tools: [] },
            ]);
            const guide = { type: 'Guide', owner: {}, bindings: [] };
            const tab = { type: 'Tab', idPrefix: '3view', owner: {}, bindings: [] };
            const first = prepareMountedFrame(registry, singleFirst ? [guide, tab] : [tab, guide]);
            expect(first.instances.map(view => view.viewId)).toEqual(singleFirst ? ['3view_1', '3view_2'] : ['3view_2', '3view_1']);
            first.accept();
            const reordered = prepareMountedFrame(registry, singleFirst ? [tab, guide] : [guide, tab]);
            expect(reordered.instances).toEqual([...first.instances].reverse());
            reordered.accept();

            // A frame rejected during preparation (without accept()) must not advance sequences.
            const collidingSingle = { type: 'Guide', id: 'bad', owner: {}, bindings: [] };
            const nextTab = { type: 'Tab', idPrefix: '3view', owner: {}, bindings: [] };
            expect(() => prepareMountedFrame(registry, [tab, nextTab, guide, collidingSingle])).toThrow();
            const recovered = prepareMountedFrame(registry, [guide, tab, nextTab]);
            expect(recovered.instances.map(view => view.viewId)).toEqual(['3view_1', '3view_2', singleFirst ? '3view_3' : '3view_4']);
            registry.dispose();
        }
    });

    it('rejects ViewType names without an ASCII letter while preserving ID naming rules', () => {
        for (const badType of ['4_2', '___', '123', '']) {
            const registry = createViewOwnedTools('app', 'run');
            expect(() => registry.defineViewTypes([{ name: badType, multiplicity: 'single', tools: [] }]))
                .toThrow(expect.objectContaining({ code: 'VIEW_INVALID' }));
            registry.dispose();
        }
        const registry = createViewOwnedTools('app', 'run');
        registry.defineViewTypes([
            { name: 'x_y', multiplicity: 'single', id: '4_2', tools: [] },
            { name: 'x_4', multiplicity: 'single', id: '___', tools: [] },
            { name: 'xy', multiplicity: 'multiple', tools: [] },
        ]);
        const frame = prepareMountedFrame(registry, [
            { type: 'x_y', owner: {}, bindings: [] },
            { type: 'x_4', owner: {}, bindings: [] },
            { type: 'xy', idPrefix: '4_2', owner: {}, bindings: [] },
        ]);
        expect(frame.instances.map(v => v.viewId)).toEqual(['4_2', '___', '4_2_3']);
        registry.dispose();
    });

    it.each(['success','failure','throw'])('lets a running %s settle after the registry is disposed', async kind => {
        let release!:()=>void;
        const gate=new Promise<void>(resolve=>{release=resolve;});
        const registry=fixture(), accepted=prepareMountedFrame(registry, [{
            ...a,bindings:[{name:'add',enabled:()=>true,async execute() {
                await gate;
                if(kind==='throw') throw Error('Handler threw');
                if(kind==='failure') return {success:false,error:{code:'EXPECTED',message:'Expected'}};
                return {success:true};
            }}],
        }]);
        const tool=accepted.tools[0]!, selected=receiver(accepted.instances[0]!);
        accepted.accept();
        const running=registry.invokeTypeTool(tool,selected,{amount:1});
        registry.dispose();
        release();
        if(kind==='throw') await expect(running).resolves.toMatchObject({ status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });
        else expect(await running).toMatchObject({status: 'completed',result:{success:kind==='success'}});
        expect(await registry.invokeTypeTool(tool,selected,{amount:1})).toMatchObject({status: 'rejected'});
    });
});


describe('Unified opening sequence and real retained bytes', () => {
    const tab = (prefix: string) => ({ type: 'Tab', idPrefix: prefix, owner: {}, bindings: [] });
    function tabs(maxRetainedBytes: number) {
        const registry = createViewOwnedTools('probe', 'instance', { maxRetainedBytes });
        registry.defineViewTypes([{ name: 'Tab', multiplicity: 'multiple', tools: [] }]);
        return registry;
    }

    it('does not retain history of unique prefixes after empty frames', () => {
        const registry = tabs(2048);
        let expected = registry.inspect().retainedBytes;
        let accepted = 0;
        try {
            for (let i = 0; i < 1000; i++) {
                const prefix = 'p' + i + 'x'.repeat(100);
                const before = registry.inspect();
                try {
                    const plan = prepareMountedFrame(registry, [tab(prefix)]);
                    expect(plan.instances[0]?.viewId).toBe(prefix + '_' + (i+1));
                    plan.accept();
                } catch (error) {
                    expect(error).toMatchObject({ code: 'TOOL_CAPACITY' });
                    expect(registry.inspect()).toEqual(before);
                    break;
                }
                expect(registry.inspect().retainedBytes).toBeLessThanOrEqual(2048);
                prepareMountedFrame(registry, []).accept();
                accepted++;
                expect(registry.inspect()).toMatchObject({ views: 0, bindings: 0, retainedBytes: expected });
            }
            expect(accepted).toBe(1000);
            const firstPrefix = 'p0' + 'x'.repeat(100);
            const reopened = prepareMountedFrame(registry, [tab(firstPrefix)]);
            expect(reopened.instances[0]).toMatchObject({ viewId: firstPrefix + '_' + (accepted + 1), viewInstanceId: 'm:' + (accepted + 1) });
            reopened.accept();
            prepareMountedFrame(registry, []).accept();
            expect(registry.inspect()).toMatchObject({ views: 0, bindings: 0, retainedBytes: expected });
        } finally { registry.dispose(); }
        expect(registry.inspect()).toEqual({ state: 'disposed', views: 0, bindings: 0, retainedBytes: 0 });
    });

    it('does not spend rejected opening numbers and permits a smaller retry', async () => {
        const left = vi.fn(execute), right = vi.fn(execute), closeLeft = vi.fn(execute), closeRight = vi.fn(execute);
        const old = { ...bind(a, true, left), onClose: { execute: closeLeft } };
        const added = { ...bind(b, true, right), onClose: { execute: closeRight } };
        // Set the cap to the measured one-View replacement, including the new opening identity.
        const probe = fixture();
        prepareMountedFrame(probe, [old]).accept();
        prepareMountedFrame(probe, [added]).accept();
        const limit = probe.inspect().retainedBytes;
        probe.dispose();

        const registry = fixture({ maxRetainedBytes: limit });
        try {
            const first = prepareMountedFrame(registry, [old]);
            first.accept();
            const before = registry.inspect(), selected = receiver(first.instances[0]!);
            expect(() => prepareMountedFrame(registry, [old, added])).toThrow(expect.objectContaining({ code: 'TOOL_CAPACITY' }));
            expect(registry.inspect()).toEqual(before);
            expect(registry.readViewId(added.owner)).toBeUndefined();
            expect(registry.getView('a_1')?.viewInstanceId).toBe(selected.viewInstanceId);
            expect(await registry.invokeTypeTool(first.tools[0]!, selected, { amount: 1 }))
                .toMatchObject({ status: 'completed', result: { success: true } });
            expect(await registry.closeView(selected.viewId, selected.viewInstanceId))
                .toMatchObject({ status: 'completed', result: { success: true } });
            expect(left).toHaveBeenCalledOnce();
            expect(closeLeft).toHaveBeenCalledOnce();
            expect(right).not.toHaveBeenCalled();
            expect(closeRight).not.toHaveBeenCalled();

            const retry = prepareMountedFrame(registry, [added]);
            expect(retry.instances[0]).toMatchObject({ viewId: 'b_2', viewInstanceId: 'm:2',
                toolIds: [first.tools[0]!.id], canClose: true });
            retry.accept();
            expect(registry.inspect().retainedBytes).toBe(limit);
            expect(await registry.invokeTypeTool(first.tools[0]!, selected, { amount: 2 })).toMatchObject({ status: 'rejected' });
            expect(await registry.closeView(selected.viewId, selected.viewInstanceId)).toMatchObject({ status: 'rejected' });
            expect(await registry.invokeTypeTool(retry.tools[0]!, receiver(retry.instances[0]!), { amount: 3 })).toMatchObject({ status: 'completed' });
            expect(right).toHaveBeenCalledOnce();
        } finally { registry.dispose(); }
    });

    it('charges counter digit growth on reopen, with exact-fit acceptance and one-byte-short rejection', () => {
        const prefix = 'page';
        const probe = tabs(2048);
        const base = probe.inspect().retainedBytes;
        let tenthBytes = 0;
        try {
            for (let i = 1; i <= 10; i++) {
                const plan = prepareMountedFrame(probe, [tab(prefix)]);
                expect(plan.instances[0]?.viewId).toBe(prefix + '_' + i);
                plan.accept();
                if (i === 10) tenthBytes = probe.inspect().retainedBytes;
                prepareMountedFrame(probe, []).accept();
                expect(probe.inspect().retainedBytes).toBe(base);
            }
        } finally { probe.dispose(); }
        for (const limit of [tenthBytes - 1, tenthBytes]) {
            const registry = tabs(limit);
            try {
                for (let i = 1; i <= 9; i++) {
                    const plan = prepareMountedFrame(registry, [tab(prefix)]);
                    expect(plan.instances[0]?.viewId).toBe(prefix + '_' + i);
                    plan.accept();
                    prepareMountedFrame(registry, []).accept();
                }
                const before = registry.inspect();
                expect(before.retainedBytes).toBe(base);
                if (limit < tenthBytes) {
                    expect(() => prepareMountedFrame(registry, [tab(prefix)])).toThrow(expect.objectContaining({ code: 'TOOL_CAPACITY' }));
                    expect(registry.inspect()).toEqual(before);
                } else {
                    const tenth = prepareMountedFrame(registry, [tab(prefix)]);
                    expect(tenth.instances[0]?.viewId).toBe(prefix + '_10');
                    tenth.accept();
                    expect(registry.inspect().retainedBytes).toBe(limit);
                    prepareMountedFrame(registry, []).accept();
                    expect(registry.inspect().retainedBytes).toBe(before.retainedBytes);
                }
            } finally { registry.dispose(); }
        }
    });
});
