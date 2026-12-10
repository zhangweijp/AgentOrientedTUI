import { describe, expect, it, vi } from 'vitest';
import { compileToolParameters, type AppObservation, type JsonObject, type JsonValue, type ViewSnapshot } from '@aotui/core';
import { createAppInteraction, createSnapshotCore, createTurnCoordinator } from '@aotui/core/host';
import type { MinimalViewType, PreparedAppSnapshotDraft } from '@aotui/core';
import { createAppId } from '../spi/core/id-factory.js';
import type { AppDiscoveryInfo } from '../spi/runtime/kernel.interface.js';
import { DEFAULT_AOTUI_SYSTEM_INSTRUCTION, DESKTOP_TOOL_NAMES, projectDesktop, type ViewPresentation } from './index.js';
import { captureSystemInput, SYSTEM_TOOLS } from './desktop-presentation.js';
import { routeBusinessInvocation } from './native-invocation.js';
import { projectToolNames } from './public-tool-name.js';

const toolId = (appId: string, name = 'write') => JSON.stringify([appId, 'File', name]);

function appFixture(id: string) {
    const appId = createAppId(id);
    const instanceId = id + '-instance';
    const snapshot: AppObservation = {
        appId, instanceId,
        views: [
            { id: 'a_1', viewInstanceId: 'm:1', name: 'A', type: 'File', canClose: true,
                body: 'A\r\n<original>', toolIds: [toolId(appId)] },
            { id: 'b_2', viewInstanceId: 'm:2', name: 'B', type: 'File', canClose: true,
                body: 'B original', toolIds: [toolId(appId)] },
        ],
        tools: [{ id: toolId(appId), name: 'write', description: 'Write a File', viewType: 'File', multiplicity: 'multiple',
            inputSchema: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'], additionalProperties: false } }],
        refs: [{
            viewId: 'a_1', refId: 'number', valueSchema: { type: 'integer' },
        }],
    };
    const app = { appId, instanceId, installationId: id, registrationId: id + '-registration', name: id, status: 'running' } as const satisfies AppDiscoveryInfo;
    return { snapshot, app };
}

type ProjectInput = Parameters<typeof projectDesktop>[0];
type FixtureApp = { snapshot: AppObservation; layout?: ReadonlyMap<string, ViewPresentation>; refValue?: JsonValue; context?: JsonObject };
type FixtureInput = Omit<ProjectInput, 'turn' | 'apps'> & { apps: readonly FixtureApp[] };
const identityOf = ({ appId, instanceId }: AppObservation) => ({ appId, instanceId });

function bindApp(initial: FixtureApp) {
    const identity = identityOf(initial.snapshot);
    const core = createSnapshotCore(identity);
    let epoch = 0;
    const retain = vi.fn();
    const interaction = createAppInteraction(core.store, {
        ...identity,
        execution: { retain() {
            retain();
            return {
                execution: { resolve: () => ({ execute({ effectiveArgs }, original) {
                    return { status: 'completed', result: { success: true, data: { effectiveArgs, original: original ?? null } } };
                } }) },
                retainExecution: () => () => {}, release() {},
            };
        } },
    });

    function publish({ snapshot, refValue, context }: FixtureApp) {
        const tools = snapshot.tools.map(tool => {
            const compiled = compileToolParameters(tool.inputSchema);
            if (!compiled.ok) throw new Error(JSON.stringify(compiled.issue));
            return { ...tool, id: JSON.stringify([snapshot.appId, tool.viewType, tool.name]), inputSchema: compiled.contract.schema };
        });
        const ids = new Map(snapshot.tools.map((tool, index) => [tool.id, tools[index]!.id]));
        const views = snapshot.views.map(view => ({ ...view, toolIds: view.toolIds.map(id => ids.get(id)!) }));
        const types = [...new Set(views.map(view => view.type))].map((name): MinimalViewType => {
            const view = views.find(page => page.type === name)!;
            const single = tools.some(tool => tool.viewType === name && tool.multiplicity === 'single');
            return view.static ? { name, id: view.id, staticText: view.body } : {
                name, ...(single ? { multiplicity: 'single' as const, id: view.id } : { multiplicity: 'multiple' as const }),
                contextual: context !== undefined, hasClose: true,
                tools: tools.filter(tool => tool.viewType === name).map(({ name: toolName, description, inputSchema }) => ({
                    name: toolName, description, inputSchema,
                })),
            };
        });
        const refs = Object.fromEntries(snapshot.refs.map(({ refId: id, viewId, valueSchema }) => {
            const owner = views.find(view => view.id === viewId)!;
            const payload = refValue ?? (valueSchema.type === 'array' ? [] : valueSchema.type === 'string' ? 'Seven' : 7);
            return [JSON.stringify([viewId, owner.viewInstanceId, id]), {
                id, ownerViewId: viewId, ownerViewInstanceId: owner.viewInstanceId, valueSchema,
                value: payload,
            }];
        }));
        const result = core.committer.accept({ ...identity, sourceEpoch: ++epoch,
            views, refs, tools: Object.fromEntries(tools.map(tool => [tool.id, tool])),
            ...(context === undefined ? {} : { viewContexts: Object.fromEntries(views.filter(view => !view.static).map(view => [view.id, context])) }),
        } satisfies PreparedAppSnapshotDraft, epoch === 1 ? types : undefined);
        if (result.status === 'rejected') throw new Error(JSON.stringify(result.issue));
    }

    publish(initial);
    return { core, interaction, retain, publish, async close() {
        interaction.close();
        await interaction.whenClosed();
        core.lifecycle.dispose();
    } };
}

async function usingProjection<T>(input: FixtureInput, run: (
    ready: ProjectInput, original: readonly AppObservation[], sources: readonly ReturnType<typeof bindApp>[],
) => T | Promise<T>): Promise<T> {
    const sources = input.apps.map(bindApp);
    const coordinator = createTurnCoordinator();
    try {
        const turn = coordinator.beginTurn();
        const result = await turn.observe(sources.map(source => source.interaction));
        if (result.status !== 'observed') throw new Error(JSON.stringify(result.issue));
        const original = result.apps.map(app => {
            if (app.status !== 'observed') throw new Error(JSON.stringify(app.issue));
            return app.observation;
        });
        return await run({ ...input, turn, apps: input.apps.map(({ snapshot, layout }) => ({
            ...identityOf(snapshot), ...(layout === undefined ? {} : { layout }),
        })) }, original, sources);
    } finally {
        coordinator.close();
        await Promise.all(sources.map(source => source.close()));
    }
}

const projectFixture = (input: FixtureInput) => usingProjection(input, projectDesktop);

it('keeps duplicate names visible as single-line labels without admitting the omitted page', async () => {
    const { app, snapshot } = appFixture('names');
    const name = '同名 <& "\n[click](item)\u001b';
    const complete = { ...snapshot, views: snapshot.views.map(view => ({ ...view, name })) };
    const layout = new Map<string, ViewPresentation>([['m:2', { kind: 'omitted' }]]);
    const plan = await projectFixture({ apps: [{ snapshot: complete, layout }], catalog: [{ app }], capabilities: [] });
    expect(plan.views.map(view => view.viewId)).toEqual(['a_1']);
    expect(plan.views[0]?.content).toContain('view_name="同名 &lt;&amp; &quot;&#10;[click](item)\\u{001b}"');
    const names = plan.desktop.split('\n').filter(line => line.includes('view_name: "同名'));
    expect(names).toHaveLength(2);
    expect(names[0]).toContain('view_id: a_1');
    expect(names[1]).toContain('view_id: b_2');
    for (const line of names) expect(line).toContain('&#10;&#91;click&#93;&#40;item&#41;&#92;u{001b}');
    expect(plan.adoption.apps[0]?.views).toEqual([{ viewId: 'a_1', toolIds: [toolId('names')] }]);
    expect(nativeInvocation(plan, 'names-File-write', { view_id: 'b_2', args: { value: 7 } }, 'omitted'))
        .toMatchObject({ status: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' } });
});

type Plan = ReturnType<typeof projectDesktop>;
function nativeInvocation(plan: Plan, name: string, input: unknown, invocationId: string) {
    const route = plan.tools.find(tool => tool.name === name)?.route;
    const views = plan.adoption.apps.find(app => app.appId === route?.appId)?.views ?? [];
    return routeBusinessInvocation(route && { ...route, views: new Set(views.filter(view => view.toolIds.includes(route.toolId))
        .map(view => view.viewId)) }, input, invocationId, { kind: 'native' });
}

const selectionFor = (plan: Plan) => ({ turn: plan.turn, apps: plan.adoption.apps.map(app => ({ ...app,
    views: app.views.map(view => ({ viewId: view.viewId, toolIds: [...view.toolIds] })),
})) });

it('shares one per-page grant across enabled entrances and rejects additional selection fields', async () => {
    const { app, snapshot } = appFixture('notes');
    await usingProjection({ apps: [{ snapshot }], catalog: [{ app }], capabilities: [] }, input => {
        const plan = projectDesktop({
            ...input,
            entrances: ['native', 'ptc'],
            apps: [{ ...input.apps[0]!, viewGrants: [{ viewId: 'b_2', toolIds: [toolId('notes')] }] }],
        });
        expect(plan.adoption.entrances).toEqual(['native', 'ptc']);
        expect(plan.adoption.apps[0]?.views).toEqual([
            { viewId: 'a_1', toolIds: [] },
            { viewId: 'b_2', toolIds: [toolId('notes')] },
        ]);
        expect(plan.tools[0]?.description).toBe(plan.ptcTools[0]?.description);
        expect(plan.tools[0]?.description).not.toContain('Receiving view_id');
        expect(plan.views[0]?.content).toContain('tools=""');
        expect(plan.views[1]?.content).toContain('tools="write"');

        expect(() => projectDesktop({ ...input, apps: [{ ...input.apps[0]!, unexpected: true } as never] }))
            .toThrow(expect.objectContaining({ code: 'TURN_SELECTION_INVALID', path: '$.apps[0].unexpected' }));
        expect(() => projectDesktop({ ...input, entrances: ['native', 'native'] as never }))
            .toThrow(expect.objectContaining({ code: 'TURN_SELECTION_INVALID' }));
        expect(() => projectDesktop({ ...input, entrances: [], apps: [{ ...input.apps[0]!, viewGrants: [{ viewId: 'b_2', toolIds: [toolId('notes')] }] }] }))
            .toThrow(expect.objectContaining({ code: 'TURN_SELECTION_INVALID' }));
    });
});

it('withdraws a rejected business tool from both entrances in dual-entrance mode, while pure PTC retains its original schema', async () => {
    const { app, snapshot } = appFixture('notes');
    await usingProjection({ apps: [{ snapshot }], catalog: [{ app }], capabilities: [] }, input => {
        const dualExcluded = projectDesktop({ ...input,
            entrances: ['native', 'ptc'],
            apps: [{ ...input.apps[0]!, viewGrants: [{ viewId: 'b_2', toolIds: [toolId('notes')] }] }],
            excludedTools: [{ name: 'notes-File-write' }],
        });
        expect(dualExcluded.tools.some(tool => tool.name === 'notes-File-write')).toBe(false);
        expect(dualExcluded.ptcTools).toEqual([]);
        expect(dualExcluded.views.every(view => view.content.includes('tools=""'))).toBe(true);
        expect(dualExcluded.adoption.apps[0]?.views).toEqual([
            { viewId: 'a_1', toolIds: [] },
            { viewId: 'b_2', toolIds: [] },
        ]);
        expect(dualExcluded.issues).toEqual([expect.objectContaining({
            issue: expect.objectContaining({ code: 'MODEL_TOOL_EXCLUDED', toolId: toolId('notes') }),
        })]);

        const dualChecked = projectDesktop({ ...input,
            entrances: ['native', 'ptc'],
            checkTool: name => name === 'notes-File-write' ? { code: 'PROVIDER_TOOL_SCHEMA_UNSUPPORTED', message: 'provider rejected' } : undefined,
        });
        expect(dualChecked.tools.some(tool => tool.route)).toBe(false);
        expect(dualChecked.ptcTools).toEqual([]);
        expect(dualChecked.views.every(view => view.content.includes('tools=""'))).toBe(true);

        const purePtc = projectDesktop({ ...input,
            entrances: ['ptc'],
            apps: [{ ...input.apps[0]!, viewGrants: [{ viewId: 'b_2', toolIds: [toolId('notes')] }] }],
            checkTool: name => name === 'notes-File-write' ? { code: 'PROVIDER_TOOL_SCHEMA_UNSUPPORTED', message: 'native only' } : undefined,
        });
        expect(purePtc.tools.some(tool => tool.route)).toBe(false);
        expect(purePtc.ptcTools[0]?.businessSchema).toEqual(snapshot.tools[0]?.inputSchema);
        expect(purePtc.views[0]?.content).toContain('tools=""');
        expect(purePtc.views[1]?.content).toContain('tools="write"');
        expect(purePtc.adoption.entrances).toEqual(['ptc']);

        expect(() => projectDesktop({ ...input, excludedTools: [{ name: 'unknown' }] }))
            .toThrow(expect.objectContaining({ code: 'TURN_SELECTION_INVALID' }));
    });
});

describe('shared Desktop projection', () => {
    it('derives bodies, Ref grants and independent close routes from the same sample and layout', async () => {
        const { snapshot, app } = appFixture('notes');
        const capabilities = ['open', 'close', 'collapseView', 'expandView', 'closeView', 'inspectRef'] as const;
        await usingProjection({ apps: [{ snapshot }], catalog: [{ app }], capabilities }, (input, original, sources) => {
            const project = (kind: 'hint' | 'body') => projectDesktop({
                ...input, apps: [{ ...identityOf(snapshot), layout: new Map<string, ViewPresentation>([
                    ['m:1', { kind }], ['m:2', { kind: 'collapsed', note: 'Keep\r&<this>' }],
                ]) }],
            });
            const hinted = project('hint');
            expect(hinted.views.map(view => view.kind)).toEqual(['hint', 'collapsed']);
            expect(hinted.views[0]?.content).not.toMatch(/original|Available references|input tokens|region|m:1/);
            expect(hinted.views[1]?.content).toContain('Collapsed · Agent note\n\nKeep&#13;&amp;&lt;this&gt;');
            expect(hinted.refs).toEqual([]);
            expect(hinted.adoption.apps).toEqual([{ ...identityOf(snapshot), views: [], refs: [], closeViewIds: ['a_1', 'b_2'] }]);
            expect(hinted.views.every(view => !view.content.includes('tools='))).toBe(true);
            expect(hinted.tools.map(tool => tool.name)).toEqual([
                'system-open_app', 'system-close_app', 'system-collapse_view', 'system-expand_view', 'system-close_view',
            ]);
            expect(hinted.desktop).toContain('view_id: a_1 [open; collapse, close]');
            expect(hinted.desktop).toContain('view_id: b_2 [collapsed; expand, close]');
            expect(nativeInvocation(hinted, 'notes-File-write', { view_id: 'a_1', args: { value: 7 } }, 'same')).toMatchObject({
                status: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
            });
            const restored = project('body');
            expect(restored.views[0]?.content).toContain('A&#13;\n&lt;original&gt;\n</view>');
            expect(restored.views[0]?.content).not.toContain('Available references');
            expect(restored.instruction).toContain('[Selected](selected:Person)');
            expect(restored.instruction).toContain('[People](people:Person[])');
            expect(restored.instruction).toContain('[First contact](people[0]:Person)');
            expect(restored.instruction).not.toContain('Available references');
            expect(restored.adoption.apps).toEqual([{
                ...identityOf(snapshot), views: [{ viewId: 'a_1', toolIds: [toolId('notes')] }],
                refs: [{ viewId: 'a_1', refId: 'number' }],
                closeViewIds: ['a_1', 'b_2'],
            }]);
            expect(restored.turn).toBe(input.turn);
            expect(sources[0]?.retain).toHaveBeenCalledTimes(1);
            expect(sources[0]?.core.store.inspect().activeHolds).toBe(1);
            expect(restored.tools.map(tool => tool.name)).toContain(DESKTOP_TOOL_NAMES.inspectRef);
            expect(nativeInvocation(restored, 'notes-File-write', { view_id: 'a_1', args: { value: 'notes.a_1.number' }, refSlots: ['value'] }, 'same'))
                .toEqual({ status: 'ready', invocation: {
                    kind: 'tool', appId: 'notes', toolId: toolId('notes'), viewId: 'a_1', invocationId: 'same',
                    args: { value: 'notes.a_1.number' }, refSlots: ['value'],
                } });
            expect(nativeInvocation(restored, 'notes-File-write', { args: { value: 7 } }, 'bad')).toMatchObject({
                status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS', path: '$.view_id' },
            });
        });
    });

    it('omits a folded App from adoption while retaining its App expand and close controls', async () => {
        const { app, snapshot } = appFixture('notes');
        const folded = await projectFixture({
            apps: [{ snapshot }], catalog: [{ app, expanded: false, note: 'resume later' }],
            capabilities: ['open', 'close', 'collapse', 'expand', 'closeView'],
        });
        expect(folded.adoption.apps).toEqual([]);
        expect(folded.views).toEqual([]);
        expect(folded.desktop).toMatch(/Actions: expand, close[\s\S]+Collapsed · Agent note\n\nresume later/);
        expect(folded.tools.map(tool => tool.name)).toEqual(['system-open_app', 'system-close_app', 'system-expand_app']);
    });

    it('keeps fixed App controls in an empty compact Desktop', async () => {
        const projection = await projectFixture({ apps: [], catalog: [], capabilities: ['open', 'close'], compact: true });
        expect(projection.views).toEqual([]);
        expect(projection.instruction).toBeUndefined();
        expect(projection.desktop).toContain('No applications installed.');
        expect(projection.tools.map(tool => tool.name)).toEqual(['system-open_app', 'system-close_app']);
        expect(projection.tools.map(tool => tool.inputSchema.required)).toEqual([['installation_id'], ['app_id']]);
    });

    it('omits filtered and mismatched instances before inspecting their tools or Ref schemas', async () => {
        const visible = appFixture('visible');
        const hidden = appFixture('hidden');
        const stale = appFixture('stale');
        const checks: string[] = [];
        const { views, desktop, tools, refs, issues, adoption } = await projectFixture({
            apps: [visible, { snapshot: { ...hidden.snapshot,
                tools: [{ ...hidden.snapshot.tools[0]!, name: 'x'.repeat(70) }],
            } }, stale],
            catalog: [visible, { app: { ...stale.app, instanceId: 'replacement' } }],
            capabilities: ['open', 'close'],
            checkTool: name => { checks.push(name); return undefined; },
        });
        expect(checks).toEqual(['visible-File-write', 'system-open_app', 'system-close_app']);
        expect(views.map(view => view.appId)).toEqual(['visible', 'visible']);
        expect(refs.map(ref => ref.source.appId)).toEqual(['visible']);
        expect(adoption.apps.map(choice => choice.appId)).toEqual(['visible']);
        expect(issues).toEqual([]);
        expect(desktop).not.toMatch(/hidden|view_id: .*stale/);
        expect(tools.map(tool => tool.name)).not.toContain('stale-File-write');
        expect(tools[0]?.inputSchema.properties).toMatchObject({ args: { properties: { value: { anyOf: [expect.anything(), expect.anything()] } } } });
    });

    it('uses a four-state catalog even when there are no sampled pages for an App', async () => {
        const { app: registered } = appFixture('registered');
        const starting = appFixture('starting');
        const running = appFixture('running');
        const closing = appFixture('closing');
        const { desktop, adoption } = await projectFixture({
            apps: [starting, running, closing],
            catalog: [
                { app: { installationId: registered.installationId, registrationId: registered.registrationId, name: registered.name, status: 'registered' } },
                { app: { ...starting.app, status: 'starting' } }, running,
                { app: { ...closing.app, status: 'closing' }, issue: { code: 'CLOSE_PENDING', message: 'Resource held' } },
            ],
            capabilities: ['open', 'close'],
        });
        expect(desktop).toMatch(/Status: registered[\s\S]+Status: starting[\s\S]+Status: running[\s\S]+Status: closing/);
        expect(desktop).toContain('CLOSE_PENDING');
        expect(desktop.match(/view_id: a_1/g)).toHaveLength(1);
        expect(adoption.apps.map(app => app.appId)).toEqual(['running']);
    });
});

it('keeps canonical Schema and original route across Ref shape and receiver changes', async () => {
    const { snapshot, app } = appFixture('notes');
    const variants: AppObservation[] = [
        { ...snapshot, refs: [], views: [snapshot.views[0]!] },
        snapshot,
        { ...snapshot, refs: snapshot.refs.map(ref => ({ ...ref, valueSchema: { type: 'string' } })) },
        { ...snapshot, refs: snapshot.refs.map(ref => ({ ...ref, valueSchema: { type: 'array', items: { type: 'integer' } } })) },
    ];
    const results = await Promise.all(variants.map(value => projectFixture({ apps: [{ snapshot: value }], catalog: [{ app }], capabilities: [] })));
    for (const result of results) {
        expect(result.issues).toEqual([]);
        expect(result.tools.filter(tool => tool.route)).toHaveLength(1);
        expect(result.tools[0]?.name).toBe('notes-File-write');
        expect(result.tools[0]?.inputSchema).toEqual(results[0]?.tools[0]?.inputSchema);
        expect(result.tools[0]?.inputSchema.required).toContain('view_id');
        expect(result.tools[0]?.route).toEqual({
            ...identityOf(snapshot), toolId: snapshot.tools[0]?.id, multiplicity: 'multiple',
        });
    }
});

it('does not offer a Tool when only a folded page of that type enabled it in the sample', async () => {
    const { app, snapshot } = appFixture('notes');
    const masked = { ...snapshot, views: [{ ...snapshot.views[0]!, toolIds: [] }, snapshot.views[1]!] };
    const projection = await projectFixture({
        apps: [{ snapshot: masked, layout: new Map([['m:2', { kind: 'collapsed' }]]) }],
        catalog: [{ app }], capabilities: ['closeView'],
    });
    expect(projection.tools.filter(tool => tool.route)).toEqual([]);
    expect(projection.adoption.apps[0]).toMatchObject({ views: [{ viewId: 'a_1', toolIds: [] }], closeViewIds: ['a_1', 'b_2'] });
});

it('separates native routing from a captured JSON business object', async () => {
    const { app, snapshot } = appFixture('notes');
    const plan = await projectFixture({ apps: [{ snapshot }], catalog: [{ app }], capabilities: [] });
    const input = { view_id: 'b_2', args: { value: { nested: [1] } } };
    const routed = nativeInvocation(plan, 'notes-File-write', input, 'call');
    input.args.value.nested.push(2);
    expect(routed).toMatchObject({ status: 'ready', invocation: { viewId: 'b_2', args: { value: { nested: [1] } } } });
    if (routed.status !== 'ready') throw new Error('Expected captured input');
    expect(routed.invocation.args).not.toHaveProperty('view_id');
    expect(Object.isFrozen(routed.invocation.args.value)).toBe(true);
    const get = vi.fn(() => 'b_2');
    const badReceiver = Object.defineProperty({ args: { value: 1 } }, 'view_id', { enumerable: true, get });
    expect(nativeInvocation(plan, 'notes-File-write', badReceiver, 'call')).toMatchObject({
        status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS', path: '$.view_id' },
    });
    const badValue = { view_id: 'b_2', args: Object.defineProperty({}, 'value', { enumerable: true, get }) };
    expect(nativeInvocation(plan, 'notes-File-write', badValue, 'call')).toMatchObject({
        status: 'rejected', issue: { code: 'INVOCATION_INVALID', path: '$["args"]["value"]' },
    });
    expect(get).not.toHaveBeenCalled();
});

it('preserves both Apps and filters the incompatible original Tool route', async () => {
    const bad = appFixture('bad'), good = appFixture('good');
    const invalidTool = {
        ...bad.snapshot.tools[0]!, id: toolId('bad', 'bad'), name: 'bad',
        inputSchema: { type: 'object', properties: {
            choice: { type: 'string', description: 'x'.repeat(65_300) },
        }, required: ['choice'] },
    };
    const invalid = { ...bad.snapshot, tools: [...bad.snapshot.tools, invalidTool],
        views: bad.snapshot.views.map(view => ({ ...view, toolIds: [...view.toolIds, invalidTool.id] })),
    } satisfies AppObservation;
    const projection = await projectFixture({ apps: [{ snapshot: invalid }, good], catalog: [bad, good], capabilities: ['open', 'close'] });
    expect(projection.issues).toEqual([{ ...identityOf(invalid), issue: {
        code: 'MODEL_TOOL_SCHEMA_UNSUPPORTED', toolId: invalidTool.id, path: expect.stringContaining('$'),
        message: expect.stringContaining('bad-File-bad'),
    } }]);
    expect(projection.adoption.apps.map(({ appId, views }) => [appId, views.map(view => view.toolIds)])).toEqual([
        ['bad', [[toolId('bad')], [toolId('bad')]]], ['good', [[toolId('good')], [toolId('good')]]],
    ]);
    expect(projection.views.map(value => value.appId)).toEqual(['bad', 'bad', 'good', 'good']);
    expect(projection.refs.map(value => value.source.appId)).toEqual(['bad', 'good']);
    expect(projection.tools.map(value => value.name)).toEqual(['bad-File-write', 'good-File-write', 'system-open_app', 'system-close_app']);
    expect(bad.app.status).toBe('running');
});

it('does not choose a winner when two sampled instances claim one App ID', async () => {
    const first = appFixture('collision'), peer = appFixture('healthy');
    const second = { snapshot: { ...first.snapshot, instanceId: 'replacement' } };
    const naming = projectToolNames([first.snapshot, second.snapshot, peer.snapshot], 'native');
    expect(naming.slice(0, 2)).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({
        status: 'rejected', issue: expect.objectContaining({ code: 'AOTUI_TOOL_NAME_COLLISION' }),
    })));
    expect(naming[2]).toMatchObject({ status: 'ready', tools: new Map([['healthy-File-write', peer.snapshot.tools[0]]]) });
    const coordinator = createTurnCoordinator();
    const sources = [first, second, peer].map(bindApp);
    try {
        const preparing = coordinator.beginTurn();
        await expect(preparing.observe(sources.map(source => source.interaction))).resolves.toMatchObject({ status: 'rejected' });
        expect(() => projectDesktop({ turn: preparing, apps: [], catalog: [], capabilities: [] }))
            .toThrow(expect.objectContaining({ code: 'TURN_NOT_ACTIVE' }));
        expect(sources.every(source => source.retain.mock.calls.length === 0)).toBe(true);
    } finally {
        coordinator.close();
        await Promise.all(sources.map(source => source.close()));
    }
});

it('keeps final original close grants in routes, directory and close-only adoption', async () => {
    const yes = appFixture('yes'), no = appFixture('no'), missing = appFixture('missing');
    const denied = { ...no.snapshot, views: no.snapshot.views.map(view => ({ ...view, canClose: false })) };
    const input = { apps: [yes, { snapshot: denied }], catalog: [yes, no, missing],
        capabilities: ['closeView'] as const, compact: true };
    const projected = await projectFixture(input);
    expect(projected.adoption.systemRoutes).toContainEqual({ name: 'system-close_view' });
    expect(projected.adoption.apps).toEqual([
        { ...identityOf(yes.snapshot), views: [], refs: [], closeViewIds: ['a_1', 'b_2'] },
    ]);
    expect(projected.desktop.match(/view_id: a_1 \[open; close\]/g)).toHaveLength(1);
    expect(projected.views).toEqual([]);
    const filtered = await projectFixture({ ...input, checkTool: () => ({ code: 'TEST_FILTER', message: 'filtered' }) });
    expect(filtered.adoption.systemRoutes).not.toContainEqual({ name: 'system-close_view' });
    expect(filtered.adoption.apps).toEqual([]);
    expect(filtered.desktop).not.toMatch(/\[open; close\]|\[collapsed; close\]/);
    const unsupportedName = 'x'.repeat(70);
    const bad = { ...yes.snapshot, tools: yes.snapshot.tools.map(tool => ({ ...tool, name: unsupportedName })) };
    const broken = await projectFixture({ ...input, apps: [{ snapshot: bad }], compact: false });
    expect(broken.status).toBe('ready');
    expect(broken.issues[0]?.issue.toolId).toBe(toolId('yes', unsupportedName));
    expect(broken.views).toHaveLength(2);
    expect(broken.refs).toHaveLength(1);
    expect(broken.adoption.systemRoutes).toContainEqual({ name: 'system-close_view' });
    expect(broken.adoption.apps[0]).toMatchObject({ views: ['a_1', 'b_2'].map(viewId => ({ viewId, toolIds: [] })),
        closeViewIds: ['a_1', 'b_2'] });
});

it('keeps the Static model message identical across openings and offers no page folding for it', async () => {
    const { app, snapshot } = appFixture('notes');
    const page: ViewSnapshot = { id: 'guide', type: 'Guide', name: 'guide', viewInstanceId: 'm:1',
        body: '# Static guide', static: true, toolIds: [], canClose: false };
    const project = (view = page) => projectFixture({
        apps: [{ snapshot: { ...snapshot, views: [view], tools: [], refs: [] } }],
        catalog: [{ app }], capabilities: ['collapseView', 'expandView', 'closeView'],
    });
    const first = await project();
    const second = await project({ ...page, viewInstanceId: 'm:2' });
    expect(first.views[0]).toMatchObject({ static: true, kind: 'body', viewInstanceId: 'm:1' });
    expect(second.views[0]?.content).toBe(first.views[0]?.content);
    expect(first.views[0]?.content).not.toMatch(/region|m:1|tools=/);
    expect(first.tools.map(tool => tool.name)).toEqual(['system-open_app', 'system-close_app']);
    expect(first.desktop).toContain('view_id: guide [open]');
    expect(first.adoption.systemRoutes).not.toContainEqual({ name: 'system-close_view' });
});

it('requires fixed system controls and removes exactly the unoffered close route', async () => {
    const { app, snapshot } = appFixture('notes');
    const input = { apps: [{ snapshot }], catalog: [{ app }],
        capabilities: ['open', 'close', 'closeView', 'inspectRef', 'collapse', 'readWindowBudget'] as const };
    const normal = await projectFixture(input);
    const issue = { code: 'MODEL_TOOL_SCHEMA_UNSUPPORTED', message: 'fixture rejects' };
    const rejected = await projectFixture({ ...input, checkTool: name => name === 'system-open_app' ? issue : undefined });
    expect(rejected.status).toBe('rejected');
    const optional = await projectFixture({
        ...input, checkTool: name => ['system-close_view', 'system-inspect_ref'].includes(name) ? issue : undefined,
    });
    expect(optional.status).toBe('ready');
    expect(optional.adoption.systemRoutes).not.toContainEqual({ name: 'system-close_view' });
    expect(optional.adoption.apps[0]?.closeViewIds).toEqual([]);
    expect(optional.refs).toEqual(normal.refs);
    expect(optional.views).toEqual(normal.views);
    expect(optional.tools.map(tool => tool.name)).not.toContain('system-inspect_ref');
    expect(optional.desktop).not.toMatch(/view_id: [ab]_[12] .*close/);
    await expect(projectFixture({ ...input, requiredCapabilities: ['readWindowBudget'],
        checkTool: name => name === 'system-read_window_budget' ? issue : undefined,
    })).resolves.toMatchObject({ status: 'rejected' });
});

it('escapes free directory, diagnostics, bodies and notes without inspecting an omitted body', async () => {
    const { JSDOM } = await import('jsdom');
    const window = new JSDOM().window;
    const { app, snapshot } = appFixture('notes');
    const input = { apps: [{ snapshot }], catalog: [{ app }], capabilities: ['open', 'close'] as const };
    try {
        const parser = new window.DOMParser();
        const decode = (xml: string) => {
            const document = parser.parseFromString(xml, 'text/xml');
            expect(document.querySelector('parsererror')).toBeNull();
            return document.documentElement.textContent;
        };
        const directory = await projectFixture({ ...input, catalog: [{ app: { ...app, name: 'Notes\u001b<&',
            description: 'description\0', whenToUse: 'Use\ufffe',
        }, issue: { code: 'ISSUE', message: 'diagnostic\uffff', path: 'path\udfff' } }], desktopSuffix: 'suffix\ud800' });
        expect(decode(directory.desktop)).toContain('Notes\\u{001b}<&');
        expect(decode(directory.desktop)).toContain('description\\u{0000}');
        expect(decode(directory.desktop)).toContain('Use\\u{fffe}');
        expect(decode(directory.desktop)).toContain('ISSUE: diagnostic\\u{ffff} (at path\\u{dfff})');
        expect(decode(directory.desktop)).toContain('suffix\\u{d800}');
        const collapsed = await projectFixture({ ...input, catalog: [{ app, expanded: false, note: 'App note\u001b' }] });
        expect(decode(collapsed.desktop)).toContain('App note\\u{001b}');
        const raw = { ...snapshot, views: snapshot.views.map(view => ({ ...view, body: 'before\0after' })) };
        const rendered = await projectFixture({ ...input, apps: [{ snapshot: raw }] });
        expect(decode(rendered.views[0]!.content)).toBe('\nbefore\\u{0000}after\n');
        expect(raw.views[0]!.body).toBe('before\0after');
        const omitted = await projectFixture({ ...input, apps: [{ snapshot: raw,
            layout: new Map(raw.views.map(view => [view.viewInstanceId, { kind: 'omitted' }])),
        }] });
        expect(omitted.status).toBe('ready');
        expect(omitted.views).toEqual([]);
        const notes = await projectFixture({ ...input,
            apps: [{ snapshot, layout: new Map([['m:1', { kind: 'collapsed', note: 'bad\0' }]]) }],
        });
        expect(decode(notes.views[0]!.content)).toContain('Collapsed · Agent note\n\nbad\\u{0000}');
        await expect(projectFixture({ ...input, catalog: [{ app: { ...app, installationId: 'invalid\0' } }] }))
            .rejects.toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: '$.catalog[0].installationId' }));
    } finally { window.close(); }
});

it('leaves authored links in place without generating a Ref directory or changing grants', async () => {
    const { app, snapshot } = appFixture('notes');
    const body = 'Available references\n\n[Number](number) and [author link](other)';
    const linked = { ...snapshot, views: [{ ...snapshot.views[0]!, body }, snapshot.views[1]!] };
    const projection = await projectFixture({ apps: [{ snapshot: linked }], catalog: [{ app }], capabilities: ['inspectRef'] });
    const markup = projection.views[0]?.content;
    expect(markup).toContain(`\n${body}\n</view>`);
    expect(markup?.match(/Available references/g)).toHaveLength(1);
    expect(markup).not.toContain('$ref.');
    expect(projection.refs.map(({ ref }) => ref.refId)).toEqual(['number']);
    expect(projection.adoption.apps[0]?.refs).toEqual([{
        viewId: 'a_1', refId: 'number',
    }]);
});

it('rejects invalid layouts and adopts a corrected layout on the same Preparing Turn', async () => {
    const { snapshot, app } = appFixture('notes');
    await usingProjection({ apps: [{ snapshot }], catalog: [{ app }], capabilities: [] }, input => {
        const opening = snapshot.views[0]!.viewInstanceId;
        const readHint = vi.fn(() => 'Unexpected');
        const invalidLayouts = [
            ['plain object', { [opening]: { kind: 'collapsed' } }],
            ['string', 'bad'],
            ['null', null],
            ['object with Map prototype', Object.create(Map.prototype)],
            ['null entry', new Map([[opening, null]])],
            ['unknown kind', new Map([[opening, { kind: 'bogus' }]])],
            ['non-string hint', new Map([[opening, { kind: 'hint', text: 1 }]])],
            ['non-string note', new Map([[opening, { kind: 'collapsed', note: null }]])],
            ['unexpected field', new Map([[opening, { kind: 'body', text: 'Unexpected' }]])],
            ['accessor field', new Map([[opening, { kind: 'hint', get text() { return readHint(); } }]])],
        ] as const;
        for (const [label, layout] of invalidLayouts) {
            expect(() => projectDesktop({ ...input, apps: [{ ...input.apps[0]!, layout: layout as never }] }), label)
                .toThrow(expect.objectContaining({ code: 'TURN_SELECTION_INVALID', path: '$.apps[0].layout' }));
        }
        expect(readHint).not.toHaveBeenCalled();

        const folded: ViewPresentation = { kind: 'collapsed', note: 'Keep this' };
        const plan = projectDesktop({
            ...input,
            apps: [{ ...input.apps[0]!, layout: new Map([[opening, folded]]) }],
            checkTool: () => { folded.note = 'Changed during tool check'; return undefined; },
        });
        expect(plan.views).toMatchObject([
            { kind: 'collapsed', content: expect.stringContaining('Keep this') }, { kind: 'body' },
        ]);
        expect(plan.adoption.apps[0]?.views).toEqual([{ viewId: 'b_2', toolIds: [toolId('notes')] }]);
        expect(input.turn.adopt(selectionFor(plan))).toMatchObject({ status: 'adopted' });
    });
});

it('rejects non-originating layouts and presentations from an unavailable Preparing handle', async () => {
    const { snapshot, app } = appFixture('notes');
    await usingProjection({ apps: [{ snapshot }], catalog: [{ app }], capabilities: [] }, input => {
        expect(() => projectDesktop({ ...input, turn: { ...input.turn } }))
            .toThrow(expect.objectContaining({ code: 'TURN_NOT_ACTIVE' }));
        expect(() => projectDesktop({ ...input, apps: [{ ...identityOf(snapshot), instanceId: 'replacement' }] }))
            .toThrow(expect.objectContaining({ code: 'TURN_SELECTION_INVALID', path: '$.apps[0]' }));
        expect(() => projectDesktop({ ...input, apps: [input.apps[0]!, input.apps[0]!] }))
            .toThrow(expect.objectContaining({ code: 'TURN_SELECTION_INVALID', path: '$.apps[1]' }));
        expect(() => projectDesktop({ ...input, apps: [{ ...input.apps[0]!,
            layout: new Map([['another-opening', { kind: 'body' }]]) }] }))
            .toThrow(expect.objectContaining({ code: 'TURN_SELECTION_INVALID', path: '$.apps[0].layout' }));
        expect(() => projectDesktop({ ...input, checkTool: () => { input.turn.release(); return undefined; } }))
            .toThrow(expect.objectContaining({ code: 'TURN_NOT_ACTIVE' }));
        expect(() => projectDesktop(input)).toThrow(expect.objectContaining({ code: 'TURN_NOT_ACTIVE' }));
    });
});

it('keeps plans bound to the original Turn when both observations have identical public coordinates', async () => {
    const { snapshot: base, app } = appFixture('notes');
    const literal = '\\u{001b}';
    const snapshot: AppObservation = { ...base,
        views: [{ ...base.views[0]!, body: 'Actual ' + '\u001b' + '\nconst ESC = "' + literal + '";\n[Value](number)' }, base.views[1]!],
        tools: base.tools.map(tool => ({ ...tool, inputSchema: { ...tool.inputSchema, properties: { value: { type: 'string' } } } })),
        refs: base.refs.map(ref => ({ ...ref, valueSchema: { type: 'string' } })),
    };
    const originalValue = 'before\u001b\0after';
    const source = bindApp({ snapshot, refValue: originalValue, context: { version: 1 } });
    const desktop = createTurnCoordinator(), other = createTurnCoordinator();
    try {
        const prepare = async (coordinator = desktop) => {
            const turn = coordinator.beginTurn();
            expect(await turn.observe([source.interaction])).toMatchObject({ status: 'observed', apps: [{ status: 'observed' }] });
            const plan = projectDesktop({ turn, apps: [identityOf(snapshot)], catalog: [{ app }], capabilities: ['inspectRef'] });
            return { turn, plan };
        };
        const first = await prepare();
        expect(first.plan.views[0]?.content).toContain('Actual ' + literal + '\nconst ESC = "' + literal + '";');
        expect(first.turn.adopt(selectionFor(first.plan))).toMatchObject({ status: 'adopted' });
        const latestValue = 'later\u001b\0value';
        source.publish({ snapshot, refValue: latestValue, context: { version: 2 } });
        const latest = await prepare(other);
        expect(latest.plan.adoption.apps).toEqual(first.plan.adoption.apps);
        expect(latest.plan.views).toEqual(first.plan.views);
        expect(latest.turn.adopt(selectionFor(first.plan))).toMatchObject({ status: 'rejected' });
        expect(first.turn.isCurrent).toBe(true);
        const invoke = ({ plan, turn }: typeof first, invocationId: string, value: string, refSlots: string[]) => {
            const request = nativeInvocation(plan, 'notes-File-write', { view_id: 'b_2', args: { value }, refSlots }, invocationId);
            if (request.status !== 'ready') throw new Error(JSON.stringify(request.issue));
            return turn.invoke(request.invocation);
        };
        const ref = 'notes.a_1.number';
        expect(await invoke(first, 'first', ref, ['value'])).toMatchObject({ status: 'completed',
            result: { data: { effectiveArgs: { value: originalValue }, original: { version: 1 } } },
        });
        expect(latest.turn.adopt(selectionFor(latest.plan))).toMatchObject({ status: 'adopted' });
        expect(await invoke(latest, 'latest', ref, ['value'])).toMatchObject({ status: 'completed',
            result: { data: { effectiveArgs: { value: latestValue }, original: { version: 2 } } },
        });
        expect(await invoke(latest, 'literal', literal, [])).toMatchObject({ status: 'completed',
            result: { data: { effectiveArgs: { value: literal }, original: { version: 2 } } },
        });
    } finally {
        desktop.close(); other.close();
        expect(source.core.store.inspect().activeHolds).toBe(0);
        await source.close();
    }
});

describe('LT-10 stable ViewType Tool definitions and shared per-page permissions', () => {
    it('keeps all ViewType Tool definitions byte-stable without Receiving view_id(s) across page changes and entrances', async () => {
        const { app, snapshot } = appFixture('notes');
        const onePage: AppObservation = { ...snapshot, views: [snapshot.views[0]!] };
        const reordered: AppObservation = { ...snapshot, views: [snapshot.views[1]!, snapshot.views[0]!] };
        const partialEnabled: AppObservation = { ...snapshot, views: [snapshot.views[0]!, { ...snapshot.views[1]!, toolIds: [] }] };
        const noneEnabled: AppObservation = { ...snapshot, views: snapshot.views.map(view => ({ ...view, toolIds: [] })), tools: [] };
        const singleToolId = JSON.stringify(['notes', 'Note', 'write']);
        const singleType: AppObservation = {
            ...snapshot,
            views: [{ ...snapshot.views[0]!, id: 'note', type: 'Note', toolIds: [singleToolId] }],
            tools: [{ ...snapshot.tools[0]!, id: singleToolId, viewType: 'Note', multiplicity: 'single' }],
            refs: [],
        };

        const pOne = await projectFixture({ apps: [{ snapshot: onePage }], catalog: [{ app }], capabilities: [] });
        const pTwo = await projectFixture({ apps: [{ snapshot }], catalog: [{ app }], capabilities: [] });
        const pReorder = await projectFixture({ apps: [{ snapshot: reordered }], catalog: [{ app }], capabilities: [] });
        const pPartial = await projectFixture({ apps: [{ snapshot: partialEnabled }], catalog: [{ app }], capabilities: [] });
        const pNone = await projectFixture({ apps: [{ snapshot: noneEnabled }], catalog: [{ app }], capabilities: [] });
        const pSingle = await projectFixture({ apps: [{ snapshot: singleType }], catalog: [{ app }], capabilities: [] });

        expect(pSingle.tools[0]?.description).not.toContain('view_id');
        expect(pOne.tools[0]?.description).not.toContain('Receiving view_id');
        expect(pTwo.tools[0]).toEqual(pOne.tools[0]);
        expect(pReorder.tools[0]).toEqual(pOne.tools[0]);
        expect(pPartial.tools[0]).toEqual(pOne.tools[0]);
        expect(pPartial.views[0]?.content).toContain('tools="write"');
        expect(pPartial.views[1]?.content).toContain('tools=""');
        expect(pNone.tools.filter(tool => tool.route)).toEqual([]);

        await usingProjection({ apps: [{ snapshot }], catalog: [{ app }], capabilities: [] }, input => {
            const dualAll = projectDesktop({ ...input, entrances: ['native', 'ptc'] });
            const dualBOnly = projectDesktop({ ...input, entrances: ['native', 'ptc'],
                apps: [{ ...input.apps[0]!, viewGrants: [{ viewId: 'b_2', toolIds: [toolId('notes')] }] }] });
            const ptcOnly = projectDesktop({ ...input, entrances: ['ptc'],
                apps: [{ ...input.apps[0]!, viewGrants: [{ viewId: 'b_2', toolIds: [toolId('notes')] }] }] });
            expect(dualAll.tools[0]?.description).toBe(pOne.tools[0]?.description);
            expect(dualAll.ptcTools[0]?.description).toBe(pOne.tools[0]?.description);
            expect(dualBOnly.tools[0]).toEqual(dualAll.tools[0]);
            expect(dualBOnly.ptcTools[0]).toEqual(dualAll.ptcTools[0]);
            expect(dualBOnly.views[0]?.content).toContain('tools=""');
            expect(dualBOnly.views[1]?.content).toContain('tools="write"');
            expect(ptcOnly.tools.filter(tool => tool.route)).toEqual([]);
            expect(ptcOnly.ptcTools[0]?.description).toBe(pOne.tools[0]?.description);
        });

        // In dual-entrance mode, a >64-char name rejected by Native withdraws from PTC too; pure PTC keeps it.
        const longName = 'x'.repeat(70);
        const longSnap: AppObservation = { ...snapshot, tools: snapshot.tools.map(tool => ({ ...tool, name: longName })) };
        await usingProjection({ apps: [{ snapshot: longSnap }], catalog: [{ app }], capabilities: [] }, input => {
            const dual = projectDesktop({ ...input, entrances: ['native', 'ptc'] });
            expect(dual.tools.filter(tool => tool.route)).toEqual([]);
            expect(dual.ptcTools).toEqual([]);
            expect(dual.issues[0]?.issue.code).toBe('AOTUI_TOOL_NAME_INVALID');
            const ptc = projectDesktop({ ...input, entrances: ['ptc'] });
            expect(ptc.ptcTools).toHaveLength(1);
            expect(ptc.ptcTools[0]?.name).toBe('notes-File-' + longName);
        });
    });

    it('explains object selection and gives valid Native examples for a single object, selected items and a whole array', () => {
        const instruction = DEFAULT_AOTUI_SYSTEM_INSTRUCTION;
        expect(instruction).toContain('## References (Ref)');
        expect(instruction).toContain('the label is for recognition');
        expect(instruction).toContain('Never guess IDs');
        expect(instruction).toContain('before validating the business parameters');
        const examples = [...instruction.matchAll(/`(\{"args":.*?\})`/g)].map(match => JSON.parse(match[1]!));
        expect(examples).toEqual([
            { args: { person: 'contacts.list.people[0]' }, refSlots: ['person'] },
            { args: { people: ['contacts.list.people[0]', 'contacts.list.people[1]'] }, refSlots: ['people[0]', 'people[1]'] },
            { args: { people: 'contacts.list.people' }, refSlots: ['people'] },
        ]);
        expect(instruction).toContain('not an array containing the address');
        expect(instruction).toContain('relative to `args`');
        expect(instruction).toContain('repeat an unchanged invalid call');
        expect(instruction).toContain('For an answer-only task');
    });

    it('keeps default instruction generic without run_code or undelivered tool references while tool definitions own tool specifics', async () => {
        expect(DEFAULT_AOTUI_SYSTEM_INSTRUCTION).not.toMatch(/run_code|\bimports\b|refs\.|system-inspect_ref|system-collapse_|system-expand_|system-close_view|system-open_app|system-close_app|mode:\s*"schema"|mode:\s*"value"/);
        expect(DEFAULT_AOTUI_SYSTEM_INSTRUCTION).toContain('installation_id');
        expect(DEFAULT_AOTUI_SYSTEM_INSTRUCTION).toContain('refSlots');
        expect(SYSTEM_TOOLS['system-inspect_ref'].description).toContain('schema');
        expect(SYSTEM_TOOLS['system-inspect_ref'].description).toContain('value');
        expect(SYSTEM_TOOLS['system-inspect_ref'].description).toContain('32 KiB');
        expect(SYSTEM_TOOLS['system-inspect_ref'].description).toContain(':Type');
        expect((SYSTEM_TOOLS['system-inspect_ref'].inputSchema.properties as Record<string, { description?: string }>).address?.description).toContain(':Type');
        expect(DEFAULT_AOTUI_SYSTEM_INSTRUCTION).toContain('[Selected](selected:Person)');
        expect(DEFAULT_AOTUI_SYSTEM_INSTRUCTION).toContain('[People](people:Person[])');
        expect(DEFAULT_AOTUI_SYSTEM_INSTRUCTION).toContain('[First contact](people[0]:Person)');
        expect(SYSTEM_TOOLS['system-collapse_view'].inputSchema.properties).toHaveProperty('note');
        expect(SYSTEM_TOOLS['system-collapse_app'].inputSchema.properties).toHaveProperty('note');
        const closeSchema = SYSTEM_TOOLS['system-close_view'].inputSchema;
        const closeProps = closeSchema.properties as Record<string, Record<string, unknown>>;
        expect(SYSTEM_TOOLS['system-close_view'].description).toContain('retained_note');
        expect(closeProps.retained_note).toMatchObject({ type: 'string', description: expect.stringContaining('useful') });
        expect(closeProps.retained_note).not.toHaveProperty('minLength');
        expect(closeSchema.required).toEqual(['app_id', 'view_id', 'retained_note']);
        expect(captureSystemInput(SYSTEM_TOOLS['system-close_view'], { app_id: 'notes', view_id: 'doc' }))
            .toMatchObject({ status: 'rejected', issue: { code: 'INVALID_SYSTEM_INPUT', path: '$.retained_note' } });
        expect(captureSystemInput(SYSTEM_TOOLS['system-close_view'], { app_id: 'notes', view_id: 'doc', retained_note: '' }))
            .toMatchObject({ status: 'rejected', issue: { code: 'INVALID_SYSTEM_INPUT', path: '$.retained_note' } });
        expect(captureSystemInput(SYSTEM_TOOLS['system-close_view'], { app_id: 'notes', view_id: 'doc', retained_note: '   \n\t ' }))
            .toMatchObject({ status: 'rejected', issue: { code: 'INVALID_SYSTEM_INPUT', path: '$.retained_note' } });
        expect(captureSystemInput(SYSTEM_TOOLS['system-close_view'], { app_id: 'notes', view_id: 'doc', retained_note: 'Keep decision X' }))
            .toEqual({ status: 'ready', value: { app_id: 'notes', view_id: 'doc', retained_note: 'Keep decision X' } });

        const coordinator = createTurnCoordinator();
        try {
            const turn = coordinator.beginTurn();
            await turn.observe([]);
            const nativeOnly = projectDesktop({ turn, apps: [], catalog: [], capabilities: [], entrances: ['native'] });
            const dual = projectDesktop({ turn, apps: [], catalog: [], capabilities: [], entrances: ['native', 'ptc'] });
            const disabled = projectDesktop({ turn, apps: [], catalog: [], capabilities: [], entrances: ['native', 'ptc'], includeInstruction: false });
            expect(nativeOnly.instruction).toBe(DEFAULT_AOTUI_SYSTEM_INSTRUCTION);
            expect(dual.instruction).toBe(DEFAULT_AOTUI_SYSTEM_INSTRUCTION);
            expect(disabled.instruction).toBeUndefined();
            expect(nativeOnly.tools).toEqual([]);
            expect(dual.tools).toEqual([]);
            turn.release();
        } finally {
            coordinator.close();
        }
    });
});
