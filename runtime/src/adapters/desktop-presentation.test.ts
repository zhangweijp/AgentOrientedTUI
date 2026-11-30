import { describe, expect, it, vi } from 'vitest';
import type { AppSnapshot, ViewSnapshot } from '@aotui/core';
import { createAppId } from '../spi/core/id-factory.js';
import type { AppDiscoveryInfo } from '../spi/runtime/kernel.interface.js';
import { DESKTOP_TOOL_NAMES, projectDesktop, routeNativeInvocation, type ViewPresentation } from './index.js';

function appFixture(id: string) {
    const appId = createAppId(id);
    const instanceId = id + '-instance';
    const snapshot: AppSnapshot = {
        appId, instanceId, id: id + '-snapshot',
        release: vi.fn(() => []),
        views: [
            { id: 'a', viewInstanceId: 'mount-a', name: 'A', type: 'File', canClose: true,
                body: 'A\r\n<original>', toolIds: ['write'] },
            { id: 'b', viewInstanceId: 'mount-b', name: 'B', type: 'File', canClose: true,
                body: 'B original', toolIds: ['write'] },
        ],
        tools: [{ id: 'write', name: 'write', description: 'Write a File', viewType: 'File', multiplicity: 'multiple',
            inputSchema: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'], additionalProperties: false } }],
        refs: [{
            viewId: 'a', refId: 'number', refType: 'Number', scope: 'public', valueSchema: { type: 'integer' },
            consumers: [{ appId, instanceId, viewId: 'b', viewInstanceId: 'mount-b' }],
        }],
    };
    const app = { appId, instanceId, installationId: id, name: id, status: 'running' } as const satisfies AppDiscoveryInfo;
    return { snapshot, app };
}

describe('shared Desktop projection', () => {
    it('derives bodies, Ref grants and independent close routes from the same sample and layout', () => {
        const { snapshot, app } = appFixture('notes');
        const capabilities = ['open', 'close', 'collapseView', 'expandView', 'closeView', 'inspectRef'] as const;
        const project = (kind: 'hint' | 'body') => projectDesktop({
            apps: [{ snapshot, layout: new Map<string, ViewPresentation>([
                ['mount-a', { kind }],
                ['mount-b', { kind: 'collapsed', note: 'Keep\r&<this>' }],
            ]) }],
            catalog: [{ app }], capabilities,
        });
        const hinted = project('hint');
        expect(hinted.views.map(view => view.kind)).toEqual(['hint', 'collapsed']);
        expect(hinted.views[0]?.content).not.toMatch(/original|Available references|input tokens|region|mount-a/);
        expect(hinted.views[1]?.content).toContain('Collapsed · Agent note\n\nKeep&#13;&amp;&lt;this&gt;');
        expect(hinted.refs).toEqual([]);
        expect(hinted.selection).toEqual({
            apps: [{ snapshot, viewIds: [], toolIds: [], refs: [], closeViewIds: ['a', 'b'] }],
        });
        expect(hinted.tools.map(tool => tool.name)).toEqual([
            'system-open_app', 'system-close_app', 'system-collapse_view', 'system-expand_view', 'system-close_view',
        ]);
        expect(hinted.desktop).toContain('view_id: a [open; collapse, close]');
        expect(hinted.desktop).toContain('view_id: b [collapsed; expand, close]');
        expect(routeNativeInvocation(hinted.tools, 'notes-File-write', { view_id: 'a', value: 7 }, 'same')).toMatchObject({
            status: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        const restored = project('body');
        expect(restored.views[0]?.content).toContain('A&#13;\n&lt;original&gt;\n\nAvailable references\n- public $ref.notes.a.number');
        expect(restored.selection.apps).toEqual([{
            snapshot, viewIds: ['a'], toolIds: ['write'],
            refs: [{ viewId: 'a', refId: 'number', consumers: snapshot.refs[0]!.consumers }],
            closeViewIds: ['a', 'b'],
        }]);
        expect(restored.selection.apps[0]?.snapshot).toBe(snapshot);
        expect(snapshot.release).not.toHaveBeenCalled();
        expect(restored.tools.map(tool => tool.name)).toContain(DESKTOP_TOOL_NAMES.inspectRef);
        expect(routeNativeInvocation(restored.tools, 'notes-File-write', { view_id: 'a', value: '$ref.notes.a.number' }, 'same'))
            .toEqual({ status: 'ready', invocation: {
                kind: 'tool', appId: 'notes', toolId: 'write', viewId: 'a', invocationId: 'same',
                input: { value: '$ref.notes.a.number' },
            } });
        expect(routeNativeInvocation(restored.tools, 'notes-File-write', { value: 7 }, 'bad')).toMatchObject({
            status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS', path: '$.view_id' },
        });
    });

    it('omits a folded App from adoption while retaining its App expand and close controls', () => {
        const { app, snapshot } = appFixture('notes');
        const folded = projectDesktop({
            apps: [{ snapshot }], catalog: [{ app, expanded: false, note: 'resume later' }],
            capabilities: ['open', 'close', 'collapse', 'expand', 'closeView'],
        });
        expect(folded.selection.apps).toEqual([]);
        expect(folded.views).toEqual([]);
        expect(folded.desktop).toMatch(/Actions: expand, close[\s\S]+Collapsed · Agent note\n\nresume later/);
        expect(folded.tools.map(tool => tool.name)).toEqual(['system-open_app', 'system-close_app', 'system-expand_app']);
    });

    it('keeps fixed App controls in an empty compact Desktop', () => {
        const projection = projectDesktop({ apps: [], catalog: [], capabilities: ['open', 'close'], compact: true });
        expect(projection.views).toEqual([]);
        expect(projection.instruction).toBeUndefined();
        expect(projection.desktop).toContain('No applications installed.');
        expect(projection.tools.map(tool => tool.name)).toEqual(['system-open_app', 'system-close_app']);
        expect(projection.tools.map(tool => tool.inputSchema.required)).toEqual([['installation_id'], ['app_id']]);
    });

    it('omits filtered and mismatched instances before inspecting their tools or Ref schemas', () => {
        const visible = appFixture('visible');
        const hidden = appFixture('hidden');
        const stale = appFixture('stale');
        const checks: string[] = [];
        const { views, desktop, tools, refs, issues, selection } = projectDesktop({
            apps: [visible, { snapshot: { ...hidden.snapshot,
                tools: [{ ...hidden.snapshot.tools[0]!, name: 'bad-tool-name' }],
            } }, stale],
            catalog: [visible, { app: { ...stale.app, instanceId: 'replacement' } }],
            capabilities: ['open', 'close'],
            checkTool: name => { checks.push(name); return undefined; },
        });
        expect(checks).toEqual(['visible-File-write', 'system-open_app', 'system-close_app']);
        expect(views.map(view => view.appId)).toEqual(['visible', 'visible']);
        expect(refs.map(ref => ref.source.appId)).toEqual(['visible']);
        expect(selection.apps.map(choice => choice.snapshot.appId)).toEqual(['visible']);
        expect(issues).toEqual([]);
        expect(desktop).not.toMatch(/hidden|view_id: .*stale/);
        expect(tools.map(tool => tool.name)).not.toContain('stale-File-write');
        expect(tools[0]?.inputSchema.properties).toMatchObject({ value: { anyOf: [expect.anything(), expect.anything()] } });
    });

    it('uses a four-state catalog even when there are no sampled pages for an App', () => {
        const { app: registered } = appFixture('registered');
        const starting = appFixture('starting');
        const running = appFixture('running');
        const closing = appFixture('closing');
        const { desktop, selection } = projectDesktop({
            apps: [starting, running, closing],
            catalog: [
                { app: { installationId: registered.installationId, name: registered.name, status: 'registered' } },
                { app: { ...starting.app, status: 'starting' } }, running,
                { app: { ...closing.app, status: 'closing' }, issue: { code: 'CLOSE_PENDING', message: 'Resource held' } },
            ],
            capabilities: ['open', 'close'],
        });
        expect(desktop).toMatch(/Status: registered[\s\S]+Status: starting[\s\S]+Status: running[\s\S]+Status: closing/);
        expect(desktop).toContain('CLOSE_PENDING');
        expect(desktop.match(/view_id: a/g)).toHaveLength(1);
        expect(selection.apps.map(app => app.snapshot.appId)).toEqual(['running']);
    });
});

it('keeps canonical Schema and original route across Ref shape, scope and receiver changes', () => {
    const { snapshot, app } = appFixture('notes');
    const variants: AppSnapshot[] = [
        { ...snapshot, refs: [], views: [snapshot.views[0]!] },
        snapshot,
        { ...snapshot, refs: snapshot.refs.map(ref => ({ ...ref, scope: 'protected', valueSchema: { type: 'string' } })) },
        { ...snapshot, refs: snapshot.refs.map(ref => ({ ...ref, scope: 'private', valueSchema: { type: 'array', items: { type: 'integer' } } })) },
    ];
    const results = variants.map(value => projectDesktop({ apps: [{ snapshot: value }], catalog: [{ app }], capabilities: [] }));
    for (const result of results) {
        expect(result.issues).toEqual([]);
        expect(result.tools.filter(tool => tool.route)).toHaveLength(1);
        expect(result.tools[0]?.name).toBe('notes-File-write');
        expect(result.tools[0]?.inputSchema).toEqual(results[0]?.tools[0]?.inputSchema);
        expect(result.tools[0]?.inputSchema.required).toContain('view_id');
        expect(result.tools[0]?.route).toEqual({
            appId: snapshot.appId, toolId: snapshot.tools[0]?.id, multiplicity: 'multiple',
            businessSchema: snapshot.tools[0]?.inputSchema,
        });
        expect(result.tools[0]?.route?.businessSchema).toBe(snapshot.tools[0]?.inputSchema);
    }
});

it('does not offer a Tool when only a folded page of that type enabled it in the sample', () => {
    const { app, snapshot } = appFixture('notes');
    const masked = { ...snapshot, views: [{ ...snapshot.views[0]!, toolIds: [] }, snapshot.views[1]!] };
    const projection = projectDesktop({
        apps: [{ snapshot: masked, layout: new Map([['mount-b', { kind: 'collapsed' }]]) }],
        catalog: [{ app }], capabilities: ['closeView'],
    });
    expect(projection.tools.filter(tool => tool.route)).toEqual([]);
    expect(projection.selection.apps[0]).toMatchObject({ viewIds: ['a'], toolIds: [], closeViewIds: ['a', 'b'] });
});

it('separates native routing from a captured JSON business object', () => {
    const { app, snapshot } = appFixture('notes');
    const { tools } = projectDesktop({ apps: [{ snapshot }], catalog: [{ app }], capabilities: [] });
    const input = { view_id: 'b', value: { nested: [1] } };
    const routed = routeNativeInvocation(tools, 'notes-File-write', input, 'call');
    input.value.nested.push(2);
    expect(routed).toMatchObject({ status: 'ready', invocation: { viewId: 'b', input: { value: { nested: [1] } } } });
    if (routed.status !== 'ready') throw new Error('Expected captured input');
    expect(routed.invocation.input).not.toHaveProperty('view_id');
    expect(Object.isFrozen(routed.invocation.input.value)).toBe(true);
    const get = vi.fn(() => 'b');
    const badReceiver = Object.defineProperty({ value: 1 }, 'view_id', { enumerable: true, get });
    expect(routeNativeInvocation(tools, 'notes-File-write', badReceiver, 'call')).toMatchObject({
        status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS', path: '$.view_id' },
    });
    const badValue = Object.defineProperty({ view_id: 'b' }, 'value', { enumerable: true, get });
    expect(routeNativeInvocation(tools, 'notes-File-write', badValue, 'call')).toMatchObject({
        status: 'rejected', issue: { code: 'INVOCATION_INVALID', path: '$["value"]' },
    });
    expect(get).not.toHaveBeenCalled();
});

it('preserves both Apps and filters the incompatible original Tool route', () => {
    const bad = appFixture('bad'), good = appFixture('good');
    const invalidTool = {
        ...bad.snapshot.tools[0]!, id: 'exact-bad-tool-id', name: 'bad',
        inputSchema: { type: 'object', properties: {
            choice: { type: 'array', items: { type: 'string' }, anyOf: [{ const: ['fast'] }] },
        }, required: ['choice'] },
    };
    const invalid = { ...bad.snapshot, tools: [...bad.snapshot.tools, invalidTool],
        views: bad.snapshot.views.map(view => ({ ...view, toolIds: [...view.toolIds, invalidTool.id] })),
    } satisfies AppSnapshot;
    const projection = projectDesktop({ apps: [{ snapshot: invalid }, good], catalog: [bad, good], capabilities: ['open', 'close'] });
    expect(projection.issues).toEqual([{ appId: 'bad', snapshotId: invalid.id, issue: {
        code: 'MODEL_TOOL_SCHEMA_UNSUPPORTED', toolId: 'exact-bad-tool-id', path: '$.properties.choice.anyOf',
        message: expect.stringContaining('bad-File-bad'),
    } }]);
    expect(projection.selection.apps.map(({ snapshot, toolIds }) => [snapshot.appId, toolIds])).toEqual([
        ['bad', ['write']], ['good', ['write']],
    ]);
    expect(projection.views.map(value => value.appId)).toEqual(['bad', 'bad', 'good', 'good']);
    expect(projection.refs.map(value => value.source.appId)).toEqual(['bad', 'good']);
    expect(projection.tools.map(value => value.name)).toEqual(['bad-File-write', 'good-File-write', 'system-open_app', 'system-close_app']);
    expect(bad.app.status).toBe('running');
});

it('does not choose a winner when two sampled instances claim one App ID', () => {
    const first = appFixture('collision'), peer = appFixture('healthy');
    const second = { app: { ...first.app, instanceId: 'replacement' },
        snapshot: { ...first.snapshot, id: 'replacement-snapshot', instanceId: 'replacement' } };
    const result = projectDesktop({ apps: [first, second, peer], catalog: [first, second, peer], capabilities: ['open', 'close'] });
    expect(result.issues.map(({ appId, issue }) => [appId, issue.code])).toEqual([
        ['collision', 'AOTUI_TOOL_NAME_COLLISION'], ['collision', 'AOTUI_TOOL_NAME_COLLISION'],
    ]);
    expect(result.status).toBe('rejected');
    expect(result.tools.map(tool => tool.name)).toEqual(['healthy-File-write', 'system-open_app', 'system-close_app']);
    expect(result.selection.apps.map(selection => selection.snapshot.appId)).toEqual(['healthy']);
});

it('keeps final original close grants in routes, directory and close-only adoption', () => {
    const yes = appFixture('yes'), no = appFixture('no'), missing = appFixture('missing');
    const denied = { ...no.snapshot, views: no.snapshot.views.map(view => ({ ...view, canClose: false })) };
    const input = { apps: [yes, { snapshot: denied }], catalog: [yes, no, missing],
        capabilities: ['closeView'] as const, compact: true };
    const projected = projectDesktop(input);
    expect(projected.closeRoutes).toEqual(['a', 'b'].map(viewId => ({ appId: 'yes', viewId })));
    expect(projected.selection.apps).toEqual([
        { snapshot: yes.snapshot, viewIds: [], toolIds: [], refs: [], closeViewIds: ['a', 'b'] },
    ]);
    expect(projected.desktop.match(/view_id: a \[open; close\]/g)).toHaveLength(1);
    expect(projected.views).toEqual([]);
    const filtered = projectDesktop({ ...input, checkTool: () => ({ code: 'TEST_FILTER', message: 'filtered' }) });
    expect(filtered.closeRoutes).toEqual([]);
    expect(filtered.selection.apps).toEqual([]);
    expect(filtered.desktop).not.toMatch(/\[open; close\]|\[collapsed; close\]/);
    const bad = { ...yes.snapshot, tools: yes.snapshot.tools.map(tool => ({ ...tool, name: 'bad-tool-name' })) };
    const broken = projectDesktop({ ...input, apps: [{ snapshot: bad }], compact: false });
    expect(broken.status).toBe('ready');
    expect(broken.issues[0]?.issue.toolId).toBe('write');
    expect(broken.views).toHaveLength(2);
    expect(broken.refs).toHaveLength(1);
    expect(broken.closeRoutes).toEqual(projected.closeRoutes);
    expect(broken.selection.apps[0]).toMatchObject({ viewIds: ['a', 'b'], toolIds: [], closeViewIds: ['a', 'b'] });
});

it('keeps the Static model message identical across openings and offers no page folding for it', () => {
    const { app, snapshot } = appFixture('notes');
    const page: ViewSnapshot = { id: 'guide', type: 'Guide', name: 'guide', viewInstanceId: 'guide-first',
        body: '# Static guide', static: true, toolIds: [], canClose: false };
    const project = (view = page) => projectDesktop({
        apps: [{ snapshot: { ...snapshot, views: [view], tools: [], refs: [] } }],
        catalog: [{ app }], capabilities: ['collapseView', 'expandView', 'closeView'],
    });
    const first = project();
    const second = project({ ...page, viewInstanceId: 'guide-second' });
    expect(first.views[0]).toMatchObject({ static: true, kind: 'body', viewInstanceId: 'guide-first' });
    expect(second.views[0]?.content).toBe(first.views[0]?.content);
    expect(first.views[0]?.content).not.toMatch(/region|guide-first/);
    expect(first.tools.map(tool => tool.name)).toEqual(['system-open_app', 'system-close_app']);
    expect(first.desktop).toContain('view_id: guide [open]');
    expect(first.closeRoutes).toEqual([]);
});

it('requires fixed system controls and removes exactly the unoffered close route', () => {
    const { app, snapshot } = appFixture('notes');
    const input = { apps: [{ snapshot }], catalog: [{ app }],
        capabilities: ['open', 'close', 'closeView', 'inspectRef', 'collapse', 'readWindowBudget'] as const };
    const normal = projectDesktop(input);
    const issue = { code: 'MODEL_TOOL_SCHEMA_UNSUPPORTED', message: 'fixture rejects' };
    const rejected = projectDesktop({ ...input, checkTool: name => name === 'system-open_app' ? issue : undefined });
    expect(rejected.status).toBe('rejected');
    const optional = projectDesktop({
        ...input, checkTool: name => ['system-close_view', 'system-inspect_ref'].includes(name) ? issue : undefined,
    });
    expect(optional.status).toBe('ready');
    expect(optional.closeRoutes).toEqual([]);
    expect(optional.selection.apps[0]?.closeViewIds).toEqual([]);
    expect(optional.refs).toEqual(normal.refs);
    expect(optional.views).toEqual(normal.views);
    expect(optional.tools.map(tool => tool.name)).not.toContain('system-inspect_ref');
    expect(optional.desktop).not.toMatch(/view_id: [ab] .*close/);
    expect(projectDesktop({ ...input, requiredCapabilities: ['readWindowBudget'],
        checkTool: name => name === 'system-read_window_budget' ? issue : undefined,
    }).status).toBe('rejected');
});

it('rejects rendered directory and note fields without inspecting an omitted body', () => {
    const { app, snapshot } = appFixture('notes');
    const input = { apps: [{ snapshot }], catalog: [{ app }], capabilities: ['open', 'close'] as const };
    expect(() => projectDesktop({ ...input, catalog: [{ app: { ...app, description: 'bad\0' } }] }))
        .toThrow(expect.objectContaining({ code: 'AOTUI_XML_UNSUPPORTED', path: '$.catalog[0].description', appId: 'notes' }));
    const invalid = { ...snapshot, views: snapshot.views.map(view => ({ ...view, body: 'bad\0' })) };
    expect(() => projectDesktop({ ...input, apps: [{ snapshot: invalid }] }))
        .toThrow(expect.objectContaining({ code: 'AOTUI_XML_UNSUPPORTED', path: '$.view.content' }));
    const omitted = projectDesktop({
        ...input, apps: [{ snapshot: invalid, layout: new Map(invalid.views.map(view => [view.viewInstanceId, { kind: 'omitted' }])) }],
    });
    expect(omitted.status).toBe('ready');
    expect(omitted.views).toEqual([]);
    expect(() => projectDesktop({
        ...input, apps: [{ snapshot, layout: new Map([['mount-a', { kind: 'collapsed', note: 'bad\0' }]]) }],
    })).toThrow(expect.objectContaining({ code: 'AOTUI_XML_UNSUPPORTED', path: '$.view.content' }));
});
