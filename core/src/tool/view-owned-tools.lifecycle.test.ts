import { describe, expect, it, vi } from 'vitest';
import * as producer from '../producer.js';
import type { JsonObject, ToolResult } from '../index.js';
import { createViewOwnedTools, prepareMountedFrame, type AppViewTypeDefinition, type ExecutionDiagnostic } from './view-owned-tools.js';

type Definition = Extract<AppViewTypeDefinition, { multiplicity: 'multiple' }>;
const schema = { type: 'object', properties: { amount: { type: 'integer' } }, required: ['amount'], additionalProperties: false };
const a = { type: 'Counter', key: 'a' };
const b = { type: 'Counter', key: 'b' };
const success = () => ({ success: true as const });

function fixture(behavior: Partial<Definition['tools'][number]> = {}, onClose?: Definition['onClose']) {
    const registry = createViewOwnedTools('app', 'run');
    registry.defineViewTypes([{ name: 'Counter', multiplicity: 'multiple', idPrefix: 'counter', contextual: true,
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
            prepareMountedFrame(registry, [page({ ...a, key: 'new' })]).accept();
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
            expect(registry.readViewId(b.type, b.key)).toBe('counter_1');
            expect(registry).not.toHaveProperty('retainExecution');
        } finally { registry.dispose(); }
        expect(registry.inspect()).toEqual({ state: 'disposed', views: 0 });
        expect(() => prepareMountedFrame(registry, [])).toThrow(/VIEW_REGISTRY_CLOSED/);
    });

    it('keeps the old opening live until a same-ID replacement is accepted', async () => {
        const registry = createViewOwnedTools('app', 'run');
        registry.defineViewTypes([{ name: 'SingleCounter', multiplicity: 'single', id: 'a', contextual: false, tools: [],
            onClose: { execute: success } }]);
        const type = 'SingleCounter';
        try {
            const previous = prepareMountedFrame(registry, [{ type, key: 'original' }]);
            previous.accept();
            const next = prepareMountedFrame(registry, [{ type, key: 'replacement' }]);
            const oldOpening = receiver(previous.instances[0]!);
            const newOpening = receiver(next.instances[0]!);
            expect(oldOpening).toMatchObject({ viewId: 'a', viewInstanceId: 'm:1' });
            expect(newOpening).toMatchObject({ viewId: 'a', viewInstanceId: 'm:2' });
            expect(registry.readViewId(type, 'original')).toBe('a');
            expect(registry.readViewId(type, 'replacement')).toBeUndefined();
            expect(await registry.closeView(type, oldOpening)).toMatchObject({ status: 'completed' });
            expect(await registry.closeView(type, newOpening)).toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            next.accept();
            expect(registry.readViewId(type, 'original')).toBeUndefined();
            expect(registry.readViewId(type, 'replacement')).toBe('a');
            expect(await registry.closeView(type, oldOpening)).toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect(await registry.closeView(type, newOpening)).toMatchObject({ status: 'completed' });
        } finally { registry.dispose(); }
    });

    it('skips occupied fixed identifiers in either frame order and keeps the shared sequence on rejection', () => {
        for (const singleFirst of [true, false]) {
            const registry = createViewOwnedTools('app', 'run');
            registry.defineViewTypes([{ name: 'Tab', multiplicity: 'multiple', idPrefix: '3view', contextual: false, tools: [] },
                { name: 'Guide', id: '3view_1', staticText: 'guide' }]);
            const guide = { type: 'Guide' };
            const tab = { type: 'Tab', key: 'tab' };
            const first = prepareMountedFrame(registry, singleFirst ? [guide, tab] : [tab, guide]);
            expect(first.instances.map(view => view.viewId)).toEqual(singleFirst ? ['3view_1', '3view_2'] : ['3view_2', '3view_1']);
            first.accept();
            const reordered = prepareMountedFrame(registry, singleFirst ? [tab, guide] : [guide, tab]);
            expect(reordered.instances).toEqual([...first.instances].reverse());
            reordered.accept();
            const nextTab = { ...tab, key: 'next' };
            expect(() => prepareMountedFrame(registry, [tab, nextTab, guide, { ...guide }])).toThrow(/VIEW_DUPLICATE/);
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
            { name: 'xy', multiplicity: 'multiple', idPrefix: '4_2', contextual: false, tools: [] },
        ]);
        const frame = prepareMountedFrame(registry, [
            { type: 'x_y' }, { type: 'x_4' }, { type: 'xy', key: 'xyz' },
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

    it('does not retain closed keys and never reuses a consumed opening identity', () => {
        const registry = fixture();
        try {
            for (let i = 1; i <= 1000; i++) {
                const key = 'p' + i + 'x'.repeat(100);
                const plan = prepareMountedFrame(registry, [page({ ...a, key })]);
                expect(plan.instances[0]).toMatchObject({ viewId: 'counter_' + i, viewInstanceId: 'm:' + i });
                plan.accept();
                prepareMountedFrame(registry, []).accept();
                expect(registry.readViewId('Counter', key)).toBeUndefined();
                expect(registry.inspect().views).toBe(0);
            }
            const key = 'p1' + 'x'.repeat(100);
            expect(prepareMountedFrame(registry, [page({ ...a, key })]).instances[0])
                .toMatchObject({ viewId: 'counter_1001', viewInstanceId: 'm:1001' });
        } finally { registry.dispose(); }
    });

    it('normalizes -0 in frozen business args and View Context for tool and close handlers while reusing normalized frozen objects', async () => {
        const seen: Array<{ kind: 'tool' | 'close'; args?: Record<string, unknown>; context?: Record<string, unknown> }> = [];
        const registry = createViewOwnedTools('app', 'run');
        try {
            registry.defineViewTypes([{
                name: 'Meter',
                multiplicity: 'single',
                contextual: true,
                tools: [{
                    name: 'record',
                    description: 'Record a numeric reading.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            reading: { type: 'number' },
                            nested: { type: 'object', properties: { vals: { type: 'array', items: { type: 'number' } } } },
                        },
                        required: ['reading'],
                        additionalProperties: false,
                    },
                    execute(args, context) {
                        seen.push({ kind: 'tool', args, context });
                        return { success: true };
                    },
                }],
                onClose: {
                    execute(context) {
                        seen.push({ kind: 'close', context });
                        return { success: true };
                    },
                },
            }]);
            const mounted = prepareMountedFrame(registry, [{ type: 'Meter', context: Object.freeze({ reading: -0 }) }]);
            const tool = mounted.tools[0]!, selected = receiver(mounted.instances[0]!);
            mounted.accept();

            // 1. Frozen -0 (top-level and nested) in both args and context arrives as +0 without mutating originals
            const frozenArgs = Object.freeze({ reading: -0, nested: Object.freeze({ vals: Object.freeze([-0]) }) });
            const frozenContext = Object.freeze({ reading: -0, nested: Object.freeze({ vals: Object.freeze([-0]) }) });
            const res = await registry.invokeTypeTool(tool, selected, frozenArgs, frozenContext);
            expect(res).toMatchObject({ status: 'completed', result: { success: true } });
            expect(seen[0]?.args).not.toBe(frozenArgs);
            expect(seen[0]?.context).not.toBe(frozenContext);
            expect(Object.is(seen[0]?.args?.reading, 0)).toBe(true);
            expect(Object.is(((seen[0]?.args?.nested as { vals: readonly number[] }).vals)[0], 0)).toBe(true);
            expect(Object.is(seen[0]?.context?.reading, 0)).toBe(true);
            expect(Object.is(((seen[0]?.context?.nested as { vals: readonly number[] }).vals)[0], 0)).toBe(true);
            expect(Object.is(frozenArgs.reading, -0)).toBe(true);
            expect(Object.is(frozenContext.reading, -0)).toBe(true);

            // 2. Normalized frozen args and context are reused directly by reference
            const normalizedArgs = seen[0]!.args!;
            const normalizedContext = seen[0]!.context!;
            const resReused = await registry.invokeTypeTool(tool, selected, normalizedArgs, normalizedContext);
            expect(resReused).toMatchObject({ status: 'completed', result: { success: true } });
            expect(seen[1]?.args).toBe(normalizedArgs);
            expect(seen[1]?.context).toBe(normalizedContext);

            // 3. closeView also normalizes frozen -0 context while keeping original untouched
            const closed = await registry.closeView('Meter', selected, frozenContext);
            expect(closed).toMatchObject({ status: 'completed', result: { success: true } });
            expect(seen[2]?.context).not.toBe(frozenContext);
            expect(Object.is(seen[2]?.context?.reading, 0)).toBe(true);
            expect(Object.is(frozenContext.reading, -0)).toBe(true);
        } finally { registry.dispose(); }
    });

    it('reports bounded execution diagnostics once per throw or invalid ToolResult without firing on legal business failures', async () => {
        let getterReads = 0;
        expect(() => createViewOwnedTools('app', 'run', {
            get onDiagnostic() { getterReads++; return () => {}; },
        })).toThrow();
        expect(getterReads).toBe(0);
        expect(() => createViewOwnedTools('app', 'run', { onDiagnostic: 'bad' as never })).toThrow(/onDiagnostic/);

        const diagnostics: ExecutionDiagnostic[] = [];
        const thrownToolError = new Error('tool-secret');
        const thrownCloseError = new Error('close-secret');
        const registry = createViewOwnedTools('app', 'run', { onDiagnostic: d => diagnostics.push(d) });
        try {
            registry.defineViewTypes([{
                name: 'Notes',
                multiplicity: 'single',
                contextual: false,
                tools: [
                    { name: 'fail_throw', description: 'Throws', inputSchema: { type: 'object', properties: {} }, execute() { throw thrownToolError; } },
                    { name: 'fail_shape', description: 'Bad data', inputSchema: { type: 'object', properties: {} },
                        execute() { return { success: true, data: 'secret-string' } as unknown as ToolResult; } },
                    { name: 'biz_fail', description: 'Business failure', inputSchema: { type: 'object', properties: {} },
                        execute() { return { success: false, error: { code: 'CONFLICT', message: 'Already exists' } }; } },
                ],
                onClose: { execute() { throw thrownCloseError; } },
            }]);
            const mounted = prepareMountedFrame(registry, [{ type: 'Notes' }]);
            const selected = receiver(mounted.instances[0]!);
            const byName = new Map(mounted.tools.map(t => [t.name, t]));
            mounted.accept();

            expect(await registry.invokeTypeTool(byName.get('fail_throw')!, selected, {})).toMatchObject({ status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });
            expect(await registry.invokeTypeTool(byName.get('fail_shape')!, selected, {})).toMatchObject({ status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });
            expect(await registry.invokeTypeTool(byName.get('biz_fail')!, selected, {})).toMatchObject({ status: 'completed', result: { success: false } });
            expect(await registry.closeView('Notes', selected)).toMatchObject({ status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });

            expect(diagnostics).toEqual([
                { phase: 'tool', code: 'TOOL_EXECUTION_THREW', viewType: 'Notes', viewId: 'Notes', tool: 'fail_throw',
                    message: 'Tool handler threw an error; final business outcome is unknown.' },
                { phase: 'tool', code: 'TOOL_RESULT_INVALID', viewType: 'Notes', viewId: 'Notes', tool: 'fail_shape', path: '$.result.data',
                    message: 'Expected ToolResult.data to be a JSON object.' },
                { phase: 'closeView', code: 'VIEW_CLOSE_THREW', viewType: 'Notes', viewId: 'Notes',
                    message: 'View close handler threw an error; final business outcome is unknown.' },
            ]);
            expect(JSON.stringify(diagnostics)).not.toContain('tool-secret');
            expect(JSON.stringify(diagnostics)).not.toContain('secret-string');
            expect(JSON.stringify(diagnostics)).not.toContain('close-secret');
            expect(diagnostics[0]!.cause).toBe(thrownToolError);
            expect(Object.keys(diagnostics[0]!)).not.toContain('cause');
            expect(diagnostics[1]!.cause).toBeUndefined();
            expect(diagnostics[2]!.cause).toBe(thrownCloseError);
            expect(Object.isFrozen(diagnostics[0])).toBe(true);
        } finally { registry.dispose(); }
    });
});
