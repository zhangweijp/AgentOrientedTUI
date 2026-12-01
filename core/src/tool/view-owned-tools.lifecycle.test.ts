import { describe, expect, it, vi } from 'vitest';
import * as producer from '../producer.js';
import type { JsonObject, ToolResult } from '../index.js';
import { createViewOwnedTools, prepareMountedFrame, type AppViewTypeDefinition } from './view-owned-tools.js';

type Definition = Extract<AppViewTypeDefinition, { multiplicity: 'multiple' }>;
const schema = { type: 'object', properties: { amount: { type: 'integer' } }, required: ['amount'], additionalProperties: false };
const a = { idPrefix: 'a', type: 'Counter', owner: {} };
const b = { idPrefix: 'b', type: 'Counter', owner: {} };
const success = () => ({ success: true as const });

function fixture(behavior: Partial<Definition['tools'][number]> = {}, onClose?: Definition['onClose']) {
    const registry = createViewOwnedTools('app', 'run');
    registry.defineViewTypes([{ name: 'Counter', multiplicity: 'multiple', contextual: true,
        tools: [{ name: 'add', description: 'Add', inputSchema: schema, execute: success,
            enabled: context => context?.enabled !== false, ...behavior }],
        ...(onClose ? { onClose } : {}),
    }]);
    return registry;
}

function page(view: typeof a, context: JsonObject = {}) { return { ...view, context }; }
function receiver(view: ReturnType<typeof prepareMountedFrame>['instances'][number]) {
    return { viewId: view.viewId, viewInstanceId: view.viewInstanceId };
}

describe('Fixed ViewType behavior and current opening identity', () => {
    it('bounds cumulative fixed declarations before visiting later Tool schemas', () => {
        const registry = createViewOwnedTools('app', 'run');
        const visit = vi.fn((value: typeof schema) => Reflect.ownKeys(value));
        const tool = (name: string, description: string, inputSchema = schema) => ({ name, description, inputSchema, execute: success });
        try {
            expect(() => registry.defineViewTypes([
                { name: 'First', multiplicity: 'single', contextual: false, tools: [tool('first', 'a'.repeat(26 * 1024 * 1024))] },
                { name: 'Second', multiplicity: 'single', contextual: false, tools: [tool('second', 'b'.repeat(26 * 1024 * 1024))] },
                { name: 'Third', multiplicity: 'single', contextual: false, tools: [tool('last', 'Last', new Proxy(schema, { ownKeys: visit }))] },
            ])).toThrow(expect.objectContaining({ code: 'TOOL_CAPACITY' }));
            expect(visit).not.toHaveBeenCalled();
            expect(registry.viewTypes()).toEqual([]);
            registry.defineViewTypes([{ name: 'Page', multiplicity: 'single', contextual: false, tools: [tool('read', 'Read')] }]);
            expect(registry.viewTypes()).toHaveLength(1);
        } finally { registry.dispose(); }
    });

    it('keeps mount preparation off the registry returned by the public Producer entry', () => {
        const registry = producer.createViewOwnedTools('app', 'run');
        try {
            expect('prepareFrame' in registry).toBe(false);
            expect(Object.getOwnPropertySymbols(registry)).toEqual([]);
            expect(producer).not.toHaveProperty('prepareMountedFrame');
            expect(() => prepareMountedFrame({ ...registry }, [])).toThrow(expect.objectContaining({ code: 'VIEW_INVALID' }));
        } finally { registry.dispose(); }
    });

    it('shares one compiled Tool, with separate original Context for each opening', async () => {
        const execute = vi.fn((_input: JsonObject, _context?: JsonObject) => success());
        const registry = fixture({ execute });
        const first = prepareMountedFrame(registry, [page(a, { id: 'left' }), page(b, { id: 'right' })]);
        try {
            expect(first.tools).toHaveLength(1);
            expect(registry.inspect().views).toBe(0);
            first.accept();
            const [one, two] = first.instances;
            const tool = first.tools[0]!;
            expect(one!.viewInstanceId).not.toBe(two!.viewInstanceId);
            const changed = prepareMountedFrame(registry, [page(a, { id: 'new left' }), page(b, { id: 'right' })]);
            changed.accept();
            expect(changed.tools[0]).toBe(tool);
            expect(receiver(changed.instances[0]!)).toEqual(receiver(one!));
            await expect(registry.invokeTypeTool(tool, receiver(one!), { amount: 1 }, one!.context)).resolves.toMatchObject({ status: 'completed' });
            await expect(registry.invokeTypeTool(tool, receiver(two!), { amount: 2 }, two!.context)).resolves.toMatchObject({ status: 'completed' });
            await expect(registry.invokeTypeTool(tool, receiver(two!), { amount: 'invalid' }, two!.context)).resolves.toMatchObject({
                status: 'rejected', issue: { code: 'E_INVALID_ARGS' },
            });
            expect(execute.mock.calls).toEqual([[{ amount: 1 }, { id: 'left' }], [{ amount: 2 }, { id: 'right' }]]);
        } finally { registry.dispose(); }
    });

    it('retains original Tool and close eligibility during an ordinary update and revokes a replaced opening', async () => {
        const predicate = vi.fn((context?: JsonObject) => context?.enabled !== false);
        const close = vi.fn((_context?: JsonObject) => success());
        const execute = vi.fn((_input: JsonObject, _context?: JsonObject) => success());
        const registry = fixture({ enabled: predicate, execute }, { enabled: predicate, execute: close });
        try {
            const first = prepareMountedFrame(registry, [page(a, { enabled: true })]);
            first.accept();
            const tool = first.tools[0]!, opening = first.instances[0]!;
            const updated = prepareMountedFrame(registry, [page(a, { enabled: false })]);
            updated.accept();
            expect(updated.instances[0]).toMatchObject({ toolIds: [], canClose: false });
            expect(receiver(updated.instances[0]!)).toEqual(receiver(opening));
            expect(await registry.invokeTypeTool(tool, receiver(opening), { amount: 1 }, opening.context)).toMatchObject({ status: 'completed' });
            expect(await registry.closeView('Counter', receiver(opening), opening.context)).toMatchObject({ status: 'completed' });
            expect(predicate).toHaveBeenCalledTimes(4);
            expect(execute).toHaveBeenCalledWith({ amount: 1 }, { enabled: true });
            expect(close).toHaveBeenCalledWith({ enabled: true });
            prepareMountedFrame(registry, [page({ ...a, owner: {} })]).accept();
            expect(await registry.invokeTypeTool(tool, receiver(opening), { amount: 1 }, opening.context))
                .toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect(await registry.closeView('Counter', receiver(opening), opening.context))
                .toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
        } finally { registry.dispose(); }
    });

    it('rejects redefinition, per-frame handlers and stale prepared opening identities', () => {
        const registry = fixture();
        try {
            expect(() => registry.defineViewTypes([])).toThrow(/TOOL_DUPLICATE/);
            expect(() => prepareMountedFrame(registry, [page(a), page(a)])).toThrow(/VIEW_DUPLICATE/);
            const forged = { ...page(a), bindings: [{ execute: success }], onClose: { execute: success } };
            expect(() => prepareMountedFrame(registry, [forged])).toThrow(expect.objectContaining({
                code: 'SNAPSHOT_INVALID', message: 'Unexpected instance field for Counter',
            }));
            const stale = prepareMountedFrame(registry, [page(a)]);
            const current = prepareMountedFrame(registry, [page(b)]);
            current.accept();
            expect(() => stale.accept()).toThrow(/superseded/);
            expect(registry.inspect()).toEqual({ state: 'active', views: 1 });
            expect(registry.readViewId(b.owner)).toBe('b_1');
            expect(registry).not.toHaveProperty('retainExecution');
        } finally { registry.dispose(); }
        expect(registry.inspect()).toEqual({ state: 'disposed', views: 0 });
        expect(() => prepareMountedFrame(registry, [])).toThrow(/VIEW_REGISTRY_CLOSED/);
    });

    it('keeps the old owner live until a same-ID replacement is accepted', () => {
        const registry = createViewOwnedTools('app', 'run');
        registry.defineViewTypes([{ name: 'SingleCounter', multiplicity: 'single', id: 'a', contextual: false, tools: [] }]);
        const singleView = { type: 'SingleCounter', owner: {} };
        const previous = prepareMountedFrame(registry, [singleView]);
        previous.accept();
        const next = prepareMountedFrame(registry, [{ ...singleView, owner: {} }]);
        expect(registry.getView('a')?.viewInstanceId).toBe(previous.instances[0]!.viewInstanceId);
        next.accept();
        expect(registry.getView('a')?.viewInstanceId).toBe(next.instances[0]!.viewInstanceId);
        expect(receiver(next.instances[0]!).viewInstanceId).not.toBe(receiver(previous.instances[0]!).viewInstanceId);
    });

    it('skips occupied fixed identifiers in either frame order and keeps the shared sequence on rejection', () => {
        for (const singleFirst of [true, false]) {
            const registry = createViewOwnedTools('app', 'run');
            registry.defineViewTypes([{ name: 'Tab', multiplicity: 'multiple', contextual: false, tools: [] },
                { name: 'Guide', id: '3view_1', staticText: 'guide' }]);
            const guide = { type: 'Guide', owner: {} };
            const tab = { type: 'Tab', idPrefix: '3view', owner: {} };
            const first = prepareMountedFrame(registry, singleFirst ? [guide, tab] : [tab, guide]);
            expect(first.instances.map(view => view.viewId)).toEqual(singleFirst ? ['3view_1', '3view_2'] : ['3view_2', '3view_1']);
            first.accept();
            const reordered = prepareMountedFrame(registry, singleFirst ? [tab, guide] : [guide, tab]);
            expect(reordered.instances).toEqual([...first.instances].reverse());
            reordered.accept();
            const nextTab = { ...tab, owner: {} };
            expect(() => prepareMountedFrame(registry, [tab, nextTab, guide, { ...guide, owner: {} }])).toThrow(/VIEW_DUPLICATE/);
            const recovered = prepareMountedFrame(registry, [guide, tab, nextTab]);
            expect(recovered.instances.map(view => view.viewId)).toEqual(['3view_1', '3view_2', singleFirst ? '3view_3' : '3view_4']);
            registry.dispose();
        }
    });

    it('rejects ViewType names without an ASCII letter while preserving ID naming rules', () => {
        const registry = createViewOwnedTools('app', 'run');
        for (const name of ['4_2', '___', '123', '']) {
            expect(() => registry.defineViewTypes([{ name, multiplicity: 'single', contextual: false, tools: [] }]))
                .toThrow(expect.objectContaining({ code: 'VIEW_INVALID' }));
        }
        registry.defineViewTypes([
            { name: 'x_y', multiplicity: 'single', id: '4_2', contextual: false, tools: [] },
            { name: 'x_4', multiplicity: 'single', id: '___', contextual: false, tools: [] },
            { name: 'xy', multiplicity: 'multiple', contextual: false, tools: [] },
        ]);
        const frame = prepareMountedFrame(registry, [
            { type: 'x_y', owner: {} }, { type: 'x_4', owner: {} }, { type: 'xy', idPrefix: '4_2', owner: {} },
        ]);
        expect(frame.instances.map(view => view.viewId)).toEqual(['4_2', '___', '4_2_3']);
        registry.dispose();
    });

    it.each(['success', 'failure', 'throw'])('lets a running %s settle after disposal', async kind => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const registry = fixture({ async execute(): Promise<ToolResult> {
            await gate;
            if (kind === 'throw') throw Error('Handler threw');
            if (kind === 'failure') return { success: false, error: { code: 'EXPECTED', message: 'Expected' } };
            return { success: true };
        } });
        const accepted = prepareMountedFrame(registry, [page(a)]);
        const tool = accepted.tools[0]!, selected = receiver(accepted.instances[0]!);
        accepted.accept();
        const running = registry.invokeTypeTool(tool, selected, { amount: 1 }, {});
        registry.dispose();
        release();
        if (kind === 'throw') await expect(running).resolves.toMatchObject({ status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });
        else expect(await running).toMatchObject({ status: 'completed', result: { success: kind === 'success' } });
        expect(await registry.invokeTypeTool(tool, selected, { amount: 1 }, {})).toMatchObject({ status: 'rejected' });
    });

    it('does not retain closed prefixes and never reuses a consumed opening identity', () => {
        const registry = fixture();
        try {
            for (let i = 1; i <= 1000; i++) {
                const prefix = 'p' + i + 'x'.repeat(100);
                const owner = {};
                const plan = prepareMountedFrame(registry, [page({ ...a, idPrefix: prefix, owner })]);
                expect(plan.instances[0]).toMatchObject({ viewId: prefix + '_' + i, viewInstanceId: 'm:' + i });
                plan.accept();
                prepareMountedFrame(registry, []).accept();
                expect(registry.readViewId(owner)).toBeUndefined();
                expect(registry.inspect().views).toBe(0);
            }
            const prefix = 'p1' + 'x'.repeat(100);
            expect(prepareMountedFrame(registry, [page({ ...a, idPrefix: prefix })]).instances[0])
                .toMatchObject({ viewId: prefix + '_1001', viewInstanceId: 'm:1001' });
        } finally { registry.dispose(); }
    });
});
