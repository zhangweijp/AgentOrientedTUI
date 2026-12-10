import { afterEach, describe, expect, it, vi } from 'vitest';
import { SemanticAOTUIDrivenSource } from './semantic-aotui-driven-source.js';
import { DEFAULT_AOTUI_SYSTEM_INSTRUCTION } from '@aotui/runtime/adapters';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SemanticAOTUIDrivenSourceOptions } from './semantic-aotui-driven-source.js';
import type {
    AdoptTurnResult, AppID, AppDiscoveryInfo, AppObservation, AppObserveResult, IDesktop, Invocation, InvokeResult, Issue,
    PreviewResult, Receipt, RunningApp, Turn, TurnSelection, UpdateSignal, ViewSnapshot, WaitOptions,
} from '@aotui/runtime';
import { createProviderToolSchemaPolicy, type MeasureModelRequest } from '@aotui/agent-driver';

// The Adapter unit fixture injects Desktop outcomes, including intentionally
// malformed metadata. The Worker E2E uses the real Core Turn and Presenter.

const projectionMessage = (context: { messages: readonly { role: string; region?: string; content: unknown; timestamp: number }[] }) => {
    const found = context.messages.filter(message => message.region === 'projection');
    expect(found.length).toBeLessThanOrEqual(1);
    return found[0];
};
const projectionText = (context: { messages: readonly { role: string; region?: string; content: unknown; timestamp: number }[] }) =>
    String(projectionMessage(context)?.content ?? '');
const extractBlocks = (text: string, tag: string) =>
    [...text.matchAll(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'g'))].map(match => match[0]);
const projectionViews = (context: { messages: readonly { role: string; region?: string; content: unknown; timestamp: number }[] }) =>
    extractBlocks(projectionText(context), 'view');
const desktopBlock = (context: { messages: readonly { role: string; region?: string; content: unknown; timestamp: number }[] }) =>
    extractBlocks(projectionText(context), 'desktop')[0];
const consoleBindingsBlock = (context: { messages: readonly { role: string; region?: string; content: unknown; timestamp: number }[] }) =>
    extractBlocks(projectionText(context), 'console_bindings')[0];

const app = (id: string, status: AppDiscoveryInfo['status'] = 'running', instanceId = id + '-instance'): AppDiscoveryInfo =>
    status === 'registered' ? { installationId: id, registrationId: id + '-registration', name: id, status } :
        { installationId: id, registrationId: id + '-registration', name: id, status, appId: id as AppID, instanceId };

type FixtureSnapshot = AppObservation & Readonly<{ id: string }>;
function snapshot(appId: string, revision = 1, name = 'multi_open_file'): FixtureSnapshot {
    return {
        id: appId + '-snapshot-' + revision, appId: appId as AppID, instanceId: appId + '-instance',
        views: [{ id: 'workspace', viewInstanceId: appId + '-view', type: 'AnyView', name: 'Workspace',
            body: 'current ' + appId + ' revision ' + revision, toolIds: ['tool'], canClose: false }],
        refs: [], tools: [{ multiplicity: 'single', id: 'tool', name, viewType: 'AnyView', description: 'Current View Tool',
            inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false } }],
    };
}

const receipt = (invocationId: string, result: Extract<Receipt, { status: 'completed' }>['result'] = { success: true }): Receipt =>
    ({ status: 'completed', admitted: true, appId: 'one' as AppID, instanceId: 'one-instance', turnId: 'test-turn', invocationId, result });

function harness(installed = [app('one')], options: SemanticAOTUIDrivenSourceOptions = {}) {
    const settled = new WeakMap<Turn<never>, readonly AppObserveResult[]>();
    const owned = new WeakSet<Turn<never>>();
    const snapshots = new Map(installed.map(item => [String(item.appId ?? item.installationId), snapshot(String(item.appId ?? item.installationId))]));
    const updates = new Set<(signal: UpdateSignal) => void>();
    type Probe = { appId: string; client: ReturnType<typeof clientFor> };
    const clients: Probe[] = [];
    const held = new WeakMap<Turn<never>, Map<AppID, () => readonly Issue[]>>();
    let preparing: Turn<RunningApp> | undefined, current: Turn<RunningApp> | undefined;
    type Sample = Readonly<{ status: 'observed'; observation: AppObservation; cleanup: () => readonly Issue[] }> |
        Readonly<{ status: 'rejected'; issue: Issue }>;
    const inactive = { status: 'rejected' as const, issue: { code: 'TURN_NOT_ACTIVE', message: 'The Turn was released.' } };
    function clientFor(appId: string) {
        const admitted = new Set<string>();
        const release = vi.fn((_id: string): readonly Issue[] => []);
        const identify = () => installed.find(app => app.appId === appId)?.instanceId ?? appId + '-instance';
        return {
            observe: vi.fn(async (): Promise<Sample> => {
                const { id, ...original } = snapshots.get(appId)!;
                let supplied = false;
                const cleanup = () => {
                    if (supplied) return [];
                    supplied = true;
                    return release(id);
                };
                return { status: 'observed', observation: Object.freeze({ ...original, instanceId: identify() }), cleanup };
            }),
            preview: vi.fn(async (): Promise<PreviewResult> => ({
                status: 'previewed', appId: appId as AppID, instanceId: identify(),
                views: snapshots.get(appId)!.views.map(({ id, type, name, viewInstanceId, static: stable, body }) =>
                    ({ id, type, name, viewInstanceId, ...(stable ? { static: true as const } : {}), body })),
            })),
            release,
            invoke: vi.fn(async (request: Invocation, _options?: WaitOptions): Promise<InvokeResult> => {
                if (admitted.has(request.invocationId)) {
                    return { status: 'rejected', admitted: false, issue: {
                        code: 'INVOCATION_ALREADY_ADMITTED', message: 'This ID has already been admitted.',
                    } };
                }
                admitted.add(request.invocationId);
                return { ...receipt(request.invocationId), appId: request.appId, instanceId: identify(), turnId: current!.id };
            }),
        };
    }
    const adopt = vi.fn((selection: TurnSelection): AdoptTurnResult => {
        const candidate = preparing;
        if (!candidate || selection.turn !== candidate || !settled.has(candidate)) return inactive;
        current = candidate;
        preparing = undefined;
        settled.delete(candidate);
        const selected = new Set(selection.apps.map(({ appId }) => appId));
        const cleanupIssues: Issue[] = [];
        const releases = held.get(candidate)!;
        for (const [appId, cleanup] of releases) {
            if (selected.has(appId)) continue;
            releases.delete(appId);
            cleanupIssues.push(...cleanup());
        }
        return { status: 'adopted', cleanupIssues };
    });
    const desktop = {
        id: 'desktop' as IDesktop['id'], listApps: vi.fn(() => installed),
        ownsTurn: (turn: Turn<never>) => owned.has(turn),
        beginTurn: vi.fn((): Turn<RunningApp> => {
            if (preparing) throw Object.assign(new Error('A Turn is already preparing.'), { code: 'TURN_PREPARING_EXISTS' });
            if (current) throw Object.assign(new Error('A Turn is already active.'), { code: 'TURN_ACTIVE_EXISTS' });
            const releases = new Map<AppID, () => readonly Issue[]>();
            let attempted = false;
            const turn: Turn<RunningApp> = {
                id: crypto.randomUUID(),
                get isCurrent() { return current === turn; },
                readObservations() { return settled.get(this); },
                async observe(apps) {
                    if (preparing !== turn) return inactive;
                    if (attempted) return { status: 'rejected', issue: { code: 'TURN_ALREADY_OBSERVED', message: 'The Turn already observed.' } };
                    attempted = true;
                    const outcomes: AppObserveResult[] = [];
                    for (const { appId, instanceId } of apps) {
                        const result = await clients.find(client => client.appId === appId)!.client.observe();
                        if (preparing !== turn) return { ...inactive,
                            ...(result.status === 'observed' ? { cleanupIssues: result.cleanup() } : {}) };
                        if (result.status === 'rejected') outcomes.push({ ...result, appId, instanceId });
                        else {
                            releases.set(appId, result.cleanup);
                            outcomes.push({ status: 'observed', observation: result.observation });
                        }
                    }
                    settled.set(turn, Object.freeze(outcomes));
                    return { status: 'observed', apps: outcomes };
                },
                adopt(selection) { return adopt(selection); },
                invoke: (request, options) => clients.find(client => client.appId === request.appId)!.client.invoke(request, options),
                inspectRef: () => ({ status: 'rejected', issue: { code: 'REF_NOT_VISIBLE', message: 'No mock data' } }),
                readRefs: () => ({ status: 'ready', refs: [] }),
                release() {
                    if (preparing === turn) preparing = undefined;
                    if (current === turn) current = undefined;
                    settled.delete(turn);
                    const cleanup = [...releases.values()];
                    releases.clear();
                    return cleanup.flatMap(release => release());
                },
            };
            owned.add(turn);
            held.set(turn, releases);
            preparing = turn;
            return turn;
        }),
        openApp: vi.fn(async (id: string) => {
            installed.splice(installed.findIndex(item => item.installationId === id), 1, app(id));
            return { appId: id as AppID, instanceId: id + '-instance' };
        }),
        beginAppClose: vi.fn(async (_appId: string, _instance: string) => ({ ok: true, resourcesReleased: true })),
        beginCloseApp: (appId: string, instanceId: string) => {
            const completion = desktop.beginAppClose(appId, instanceId);
            return { completion, wait: async () => ({ status: 'settled', report: { scope:'app', appId, failures:[], ...await completion } }) };
        },
        output: { subscribe: vi.fn((listener: (signal: UpdateSignal) => void) => updates.add(listener)),
            unsubscribe: vi.fn((listener: (signal: UpdateSignal) => void) => updates.delete(listener)) },
        getRunningApp: vi.fn((appId: string, instanceId: string) => {
            let probe = clients.find(entry => entry.appId === appId);
            if (!probe) { probe = { appId, client: clientFor(appId) }; clients.push(probe); }
            return { status: 'ready', app: { preview: probe.client.preview,
                appId, instanceId, beginClose: () => ({ completion: desktop.beginAppClose(appId, instanceId) }) } };
        }),
    };
    const source = new SemanticAOTUIDrivenSource(desktop as unknown as IDesktop, options);
    return { source, desktop, snapshots, clients, installed, updates, adopt };
}
const consumed = new WeakMap<SemanticAOTUIDrivenSource, Awaited<ReturnType<SemanticAOTUIDrivenSource['getContext']>>>();
async function consume(source: SemanticAOTUIDrivenSource) {
    await consumed.get(source)?.release?.();
    const context = await source.getContext();
    await context.adopt!();
    consumed.set(source, context);
    return context;
}
const findTool = (context: Awaited<ReturnType<SemanticAOTUIDrivenSource['getContext']>>, fragment: string) => {
    const name = Object.keys(context.tools).find(name => name.includes(fragment));
    expect(name).toBeDefined(); return name!;
};
const openApp = 'system-open_app', closeApp = 'system-close_app';
function baseControls(context: Awaited<ReturnType<SemanticAOTUIDrivenSource['getContext']>>) {
    return [openApp, closeApp].map(name => {
        const tool = context.tools[name];
        const field = name === openApp ? 'installation_id' : 'app_id';
        expect(tool?.description).toContain(field);
        const { jsonSchema } = tool!.inputSchema as { jsonSchema: unknown };
        expect(jsonSchema).toEqual({ type: 'object', properties: { [field]: { type: 'string' } },
            required: [field], additionalProperties: false });
        return { name, description: tool!.description, jsonSchema };
    });
}
async function executeMappedResult(result: InvokeResult) {
    const h = harness(), context = await consume(h.source), name = findTool(context, 'one-');
    h.clients[0]!.client.invoke.mockResolvedValueOnce(result);
    try {
        const mapped = await context.executeTool!(name, { args: {} }, 'call');
        expect(mapped).toBeDefined();
        return mapped!;
    } finally {
        await context.release!(); h.source.dispose();
    }
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('SemanticAOTUIDrivenSource', () => {
    it('previews updated pages independently and opens the next formal slot after release', async () => {
        const h = harness(), first = await consume(h.source), name = findTool(first, '-multi_open_file');
        h.snapshots.set('one', snapshot('one', 2));
        await expect(h.source.getContext()).rejects.toMatchObject({ code: 'TURN_ACTIVE_EXISTS' });
        expect(await h.clients[0].client.preview()).toMatchObject({ status: 'previewed', views: [{ body: 'current one revision 2' }] });
        expect(JSON.stringify(first.messages)).toContain('current one revision 1');
        await first.executeTool!(name, { args: {} }, 'before');
        expect(h.clients[0].client.invoke).toHaveBeenCalledTimes(1);
        await first.release!();
        const preview = await h.source.getContext();
        expect(JSON.stringify(preview.messages)).toContain('current one revision 2');
        expect((await preview.executeTool!(name, { args: {} }, 'preview'))?.error?.code).toBe('SEMANTIC_CONTEXT_NOT_ADOPTED');
        expect((await preview.executeTool!('system-close_app', { app_id: 'one' }, 'preview-close'))?.error?.code).toBe('SEMANTIC_CONTEXT_NOT_ADOPTED');
        expect(h.desktop.beginAppClose).not.toHaveBeenCalled();
        await preview.adopt!(); await preview.adopt!();
        expect(h.adopt).toHaveBeenCalledTimes(2);
        expect((await first.executeTool!(name, { args: {} }, 'old'))?.error?.code).toBe('SEMANTIC_CONTEXT_RELEASED');
        expect((await first.executeTool!('system-close_app', { app_id: 'one' }, 'old-close'))?.error?.code).toBe('SEMANTIC_CONTEXT_RELEASED');
        await preview.executeTool!(name, { args: {} }, 'after');
        const selections = h.adopt.mock.calls.map(([selection]) => selection);
        expect(selections.map(({ apps }) => apps[0])).toMatchObject([
            { appId: 'one', instanceId: 'one-instance' }, { appId: 'one', instanceId: 'one-instance' },
        ]);
        expect(selections[0]?.turn).not.toBe(selections[1]?.turn);
        await preview.release!(); h.source.dispose();
    });

    it('rejects a second formal capture while Active and releases a failed successor preparation', async () => {
        const h = harness(), first = await consume(h.source), name = findTool(first, '-multi_open_file');
        h.snapshots.set('one', snapshot('one', 2));
        await expect(h.source.getContext()).rejects.toMatchObject({ code: 'TURN_ACTIVE_EXISTS' });
        expect((await first.executeTool!(name, { args: {} }, 'still-current'))?.outcomeStatus).toBe('succeeded');
        await first.release!();
        const next = await h.source.getContext();
        h.adopt.mockReturnValueOnce({ status: 'rejected', issue: { code: 'OBSERVATION_UNAVAILABLE', message: 'gone' } } as never);
        expect(() => next.adopt!()).toThrow(expect.objectContaining({ code: 'SEMANTIC_ADOPTION_FAILED' }));

        expect((await next.executeTool!(name, { args: {} }, 'failed'))?.error?.code).toBe('SEMANTIC_CONTEXT_RELEASED');
        await first.release!(); h.source.dispose();
    });

    it('reports an adoption cleanup issue and keeps the new turn usable', async () => {
        const cleanup = { code: 'OBSERVATION_INTERNAL_ERROR', message: 'retirement failed' };
        const onCleanupIssues = vi.fn();
        const h = harness([app('one')], { onCleanupIssues });
        const adopt = h.adopt.getMockImplementation()!;
        h.adopt.mockImplementationOnce(selection => ({ ...adopt(selection), cleanupIssues: [cleanup] }));
        const context = await consume(h.source);
        expect(onCleanupIssues).toHaveBeenCalledExactlyOnceWith([cleanup]);
        expect(await context.executeTool!('one-AnyView-multi_open_file', { args: {} }, 'after-cleanup')).toMatchObject({ outcomeStatus: 'succeeded' });
        await context.release!();
        await h.source.dispose();
    });

    it.each(['permission withdrawal', 'disposal'])('releases all held contexts after a cleanup issue during %s', async action => {
        const issue = { code: 'SNAPSHOT_RELEASE_FAILED', message: 'First sample retirement failed.' };
        const onCleanupIssues = vi.fn();
        const updated = vi.fn();
        const h = harness([app('one')], { onCleanupIssues });
        h.source.onUpdate(updated);
        const adopted = await consume(h.source);
        await adopted.release?.();
        h.snapshots.set('one', snapshot('one', 2));
        const prepared = await h.source.getContext();
        const release = h.clients[0]!.client.release;
        release.mockReturnValueOnce([issue]);
        try {
            if (action === 'disposal') {
                await h.source.dispose();
                expect(h.desktop.output.unsubscribe).toHaveBeenCalledTimes(1);
            } else {
                h.source.setAppsEnabled(false);
                expect(updated).toHaveBeenCalledTimes(1);
            }
            expect(release.mock.calls.flat()).toEqual(['one-snapshot-1', 'one-snapshot-2']);
            expect(onCleanupIssues).toHaveBeenCalledExactlyOnceWith([issue]);
            expect(() => prepared.adopt!()).toThrow(expect.objectContaining({ code: 'SEMANTIC_CONTEXT_RELEASED' }));
        } finally {
            await adopted.release?.();
            await prepared.release?.();
            await h.source.dispose();
        }
    });

    it('retains the original adoption rejection when candidate cleanup also reports failure', async () => {
        const h = harness();
        const cleanup = { code: 'OBSERVATION_INTERNAL_ERROR', message: 'release failed' };
        const context = await h.source.getContext();
        h.clients[0]!.client.release.mockReturnValueOnce([cleanup]);
        const rejected = { code: 'OBSERVATION_UNAVAILABLE', message: 'gone' };
        h.adopt.mockReturnValueOnce({ status: 'rejected', issue: rejected } as never);
        expect(() => context.adopt!()).toThrow(expect.objectContaining({
            code: cleanup.code, issues: [cleanup],
            cause: expect.objectContaining({ code: 'SEMANTIC_ADOPTION_FAILED', cause: rejected }),
        }));
        expect(h.clients[0]?.client.release).toHaveBeenCalledOnce();
        await h.source.dispose();
    });

    it('submits the complete list and releases an invalid App candidate', async () => {
        const h = harness([app('one'), app('two')]), first = await consume(h.source);
        await first.release!();
        const next = await h.source.getContext();
        h.adopt.mockReturnValueOnce({ status: 'rejected', issue: { code: 'OBSERVATION_UNAVAILABLE', message: 'gone' } } as never);
        expect(() => next.adopt!()).toThrow(expect.objectContaining({ code: 'SEMANTIC_ADOPTION_FAILED',
            cause: { code: 'OBSERVATION_UNAVAILABLE', message: 'gone' } }));
        expect(h.adopt.mock.calls[1]?.[0].apps).toHaveLength(2);
        expect((await first.executeTool!('one-AnyView-multi_open_file', { args: {} }, 'old'))?.error?.code).toBe('SEMANTIC_CONTEXT_RELEASED');
        for (const item of h.clients) expect(item.client.release).toHaveBeenCalled();
        await next.release!(); await h.source.dispose();
    });
    it('projects multiple App instances and opens pending apps through the Desktop lifecycle', async () => {
        const h = harness([app('one'), app('two'), app('pending', 'registered')]);
        const context = await consume(h.source);
        const one = findTool(context, 'one-'), two = findTool(context, 'two-');
        expect(one).not.toBe(two);
        expect(context.tools.aotui_read_receipt).toBeUndefined();
        expect(projectionViews(context)).toHaveLength(2);
        expect(context.messages.some(message => String(message.content).includes('installation_id: pending'))).toBe(true);
        for (const entry of h.clients) expect(entry.client.observe).toHaveBeenCalledWith();
        await context.executeTool!(one, { args: {} }, 'one-call');
        await context.executeTool!(two, { args: {} }, 'two-call');
        expect(h.clients[0].client.invoke).toHaveBeenCalledWith(expect.objectContaining({ appId: 'one', toolId: 'tool' }), { signal: undefined });
        expect(h.clients[1].client.invoke).toHaveBeenCalledWith(expect.objectContaining({ appId: 'two', toolId: 'tool' }), { signal: undefined });
        expect((await context.executeTool!('system-open_app', { installation_id: 'pending' }, 'open'))?.outcomeStatus).toBe('succeeded');
        expect(h.desktop.openApp).toHaveBeenCalledWith('pending', { registrationId: 'pending-registration' });
        await context.release!();
        const next = await h.source.getContext();
        expect(Object.keys(next.tools).some(name => name.includes('pending-'))).toBe(true);
        await next.release!(); h.source.dispose();
    });

    it('keeps open and close definitions stable while checking captured targets and current state', async () => {
        const h = harness([app('one'), app('two', 'registered')]);
        const first = await consume(h.source);
        const definitions = baseControls(first);
        const getter = vi.fn(() => 'one');
        for (const args of [{}, { app_id: 1 }, { app_id: 'one', extra: true }, Object.assign(Object.create({ app_id: 'one' }), { extra: true }),
            Object.defineProperty({}, 'app_id', { enumerable: true, get: getter })]) {
            expect(await first.executeTool!(closeApp, args, 'malformed')).toMatchObject({
                outcomeStatus: 'rejected', error: { code: 'INVALID_SYSTEM_INPUT' },
            });
        }
        expect(getter).not.toHaveBeenCalled();
        h.installed[1] = app('two', 'running');
        expect(await first.executeTool!(openApp, { installation_id: 'two' }, 'shared'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        h.installed[1] = app('two', 'closing');
        expect((await first.executeTool!(openApp, { installation_id: 'two' }, 'shared'))?.error?.code).toBe('APP_STATE_CHANGED');
        expect((await first.executeTool!(openApp, { installation_id: 'two' }, 'closing'))?.error?.code).toBe('APP_STATE_CHANGED');
        await first.release!();

        for (const [apps, rejected] of [
            [[], [openApp, closeApp]],
            [[app('one')], [openApp]],
            [[app('one', 'registered')], [closeApp]],
        ] as const) {
            h.installed.splice(0, h.installed.length, ...apps);
            const current = await consume(h.source);
            expect(baseControls(current)).toEqual(definitions);
            for (const name of rejected) {
                expect(await current.executeTool!(name, { [name === openApp ? 'installation_id' : 'app_id']: 'one' }, 'ineligible')).toMatchObject({
                    outcomeStatus: 'rejected', error: { code: 'INVALID_APP_TARGET',
                        message: expect.stringContaining(name === openApp ? 'installation_id' : 'app_id') },
                });
            }
            await current.release!();
        }
        expect(h.desktop.openApp).toHaveBeenCalledOnce();
        expect(h.desktop.beginAppClose).not.toHaveBeenCalled();
        h.source.dispose();
    });

    it('adopts the sampled opening even when a later projection changes', async () => {
        const h = harness(), before = snapshot('one');
        h.snapshots.set('one', before);
        const prepared = await h.source.getContext();
        const turn = h.desktop.beginTurn.mock.results[0]!.value!;
        h.snapshots.set('one', { ...before, id: 'replaced', views: [{ ...before.views[0]!, viewInstanceId: 'new-opening' }] });
        try {
            expect(turn.readObservations()?.[0]).toMatchObject({
                status: 'observed', observation: { views: [{ viewInstanceId: 'one-view' }] },
            });
            await prepared.adopt!();
            expect(h.adopt.mock.calls[0]?.[0].turn).toBe(turn);
            expect(h.clients[0]?.client.preview).not.toHaveBeenCalled();
            expect(prepared.messages.some(message => String(message.content).includes('current one revision 1'))).toBe(true);
        } finally { await prepared.release?.(); await h.source.dispose(); }
    });

    it('releases a late sample after permission is withdrawn during capture', async () => {
        const cleanup = { code: 'RELEASE_DIAGNOSTIC', message: 'Owner reported a release problem.' };
        const onCleanupIssues = vi.fn();
        const h = harness([app('one'), app('two')], { onCleanupIssues });
        let entered!: () => void, resume!: () => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        const proceed = new Promise<void>(resolve => { resume = resolve; });
        const base = h.desktop.getRunningApp.getMockImplementation()!;
        h.desktop.getRunningApp.mockImplementationOnce((id, instanceId) => {
            const result = base(id, instanceId);
            const capture = h.clients[0]!.client.observe;
            const observe = capture.getMockImplementation()!;
            capture.mockImplementationOnce(async () => {
                entered();
                await proceed;
                return observe();
            });
            return result;
        });
        const pending = h.source.getContext();
        try {
            await started;
            h.clients[0]!.client.release.mockReturnValueOnce([cleanup]);
            h.source.setAppsEnabled(false);
            resume();
            expect(await pending).toEqual({ messages: [], tools: {} });
            expect(h.clients[0]!.client.release).toHaveBeenCalledExactlyOnceWith('one-snapshot-1');
            expect(h.clients[1]!.client.observe).not.toHaveBeenCalled();
            expect(h.adopt).not.toHaveBeenCalled();
            expect(onCleanupIssues).toHaveBeenCalledExactlyOnceWith([cleanup]);
        } finally { resume(); await h.source.dispose(); }
    });

    it('changes layout for the next Turn while preserving the adopted operation and independent close', async () => {
        const h = harness(), source = snapshot('one');
        h.snapshots.set('one', { ...source, views: [{ ...source.views[0]!, canClose: true }],
            refs: [{ viewId: 'workspace', refId: 'selected', valueSchema: { type: 'string' } }],
        });
        const initial = await consume(h.source);
        const edit = findTool(initial, '-multi_open_file');
        const target = { app_id: 'one', view_id: 'workspace' };
        try {
            expect(h.adopt.mock.calls[0]?.[0].apps[0]).toMatchObject({
                views: [{viewId: 'workspace', toolIds: ['tool']}], refs: [{ viewId: 'workspace', refId: 'selected' }], closeViewIds: ['workspace'],
            });
            expect(initial.tools['system-inspect_ref']).toBeDefined();
            expect(consoleBindingsBlock(initial)).toContain('selected');
            expect(await initial.executeTool!('system-collapse_view', { ...target, note: 'Keep selection' }, 'fold')).toMatchObject({ outcomeStatus: 'succeeded' });
            expect(await initial.executeTool!(edit, { args: {} }, 'after-fold')).toMatchObject({ outcomeStatus: 'succeeded' });
            const folded = await consume(h.source);
            expect(folded.tools[edit]).toBeUndefined();
            expect(folded.tools['system-inspect_ref']).toBeUndefined();
            expect(JSON.stringify(folded.messages)).toContain('Keep selection');
            expect(consoleBindingsBlock(folded)).not.toContain('selected');
            expect(h.adopt.mock.calls.at(-1)?.[0].apps[0]).toMatchObject({
                views: [], refs: [], closeViewIds: ['workspace'],
            });
            expect(await folded.executeTool!('system-close_view', target, 'missing-note')).toMatchObject({
                outcomeStatus: 'rejected', error: { code: 'INVALID_SYSTEM_INPUT' },
            });
            expect(await folded.executeTool!('system-close_view', { ...target, retained_note: '   ' }, 'blank-note')).toMatchObject({
                outcomeStatus: 'rejected', error: { code: 'INVALID_SYSTEM_INPUT' },
            });
            expect(await folded.executeTool!('system-close_view', { ...target, retained_note: 'Done with workspace' }, 'independent-close'))
                .toMatchObject({ outcomeStatus: 'succeeded' });
            const close = h.clients[0]!.client.invoke.mock.calls.at(-1)?.[0];
            expect(close).toEqual({ kind: 'closeView', appId: 'one', viewId: 'workspace', invocationId: expect.any(String) });
            expect(close?.invocationId).not.toBe('independent-close');
            expect(await folded.executeTool!('system-expand_view', target, 'expand')).toMatchObject({ outcomeStatus: 'succeeded' });
            expect(folded.tools[edit]).toBeUndefined();
            const expanded = await consume(h.source);
            expect(expanded.tools[edit]).toBeDefined();
            expect(JSON.stringify(expanded.messages)).not.toContain('Keep selection');
            await expanded.release!();
        } finally { await initial.release!(); await h.source.dispose(); }
    });

    it.each(['retitle', 'remount', 'close'] as const)('updates layout preferences without calling preview and reconciles disappeared openings on the next complete observation (%s)', async change => {
        const h = harness(), before = snapshot('one');
        const open = await consume(h.source);
        const target = { app_id: 'one', view_id: 'workspace' };
        const preview = h.clients[0]!.client.preview;
        const observe = h.clients[0]!.client.observe;
        preview.mockClear();
        observe.mockClear();
        expect(await open.executeTool!('system-collapse_view', { ...target, note: 'keep' }, 'collapse'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        expect(preview).not.toHaveBeenCalled();
        expect(observe).not.toHaveBeenCalled();
        const collapsed = await consume(h.source);
        expect(JSON.stringify(collapsed.messages)).toContain('keep');
        observe.mockClear();
        preview.mockClear();
        const views = change === 'close' ? [] : [{ ...before.views[0]!, name: 'Updated title',
            ...(change === 'remount' ? { viewInstanceId: 'replacement' } : {}) }];
        h.snapshots.set('one', { ...before, views });
        try {
            if (change === 'retitle') {
                // Same opening survives: expanding clears preference without touching preview/observe.
                expect(await collapsed.executeTool!('system-expand_view', target, 'expand'))
                    .toMatchObject({ outcomeStatus: 'succeeded' });
                expect(preview).not.toHaveBeenCalled();
                expect(observe).not.toHaveBeenCalled();
                await collapsed.release?.();
                const expanded = await consume(h.source);
                expect(JSON.stringify(expanded.messages)).not.toContain('keep');
                await expanded.release?.();
            } else {
                // Closed or remounted opening: pure layout tool still does 0 preview/observe, and next complete
                // observation prunes the stale viewInstanceId so a reopened same-ID view never inherits it.
                await collapsed.release?.();
                const next = await consume(h.source);
                expect(preview).not.toHaveBeenCalled();
                expect(JSON.stringify(next.messages)).not.toContain('keep');
                expect(((h.source as unknown as { windowNotes: Map<string, Map<string, string>> }).windowNotes).size).toBe(0);
                await next.release?.();
            }
        } finally { await collapsed.release?.(); h.source.dispose(); }
    });

    it('keeps layout unchanged when expansion signal is already aborted or layout changed concurrently', async () => {
        const h = harness(), target = { app_id: 'one', view_id: 'workspace' };
        const initial = await consume(h.source);
        await initial.executeTool!('system-collapse_view', { ...target, note: 'keep' }, 'collapse');
        const folded = await consume(h.source);
        const controller = new AbortController();
        controller.abort();
        try {
            expect(await folded.executeTool!('system-expand_view', target, 'expand-aborted', controller.signal))
                .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'VIEW_STATE_CHANGED' } });
            expect(h.clients[0]!.client.preview).not.toHaveBeenCalled();
            await folded.release?.();
            const successor = await consume(h.source);
            expect(JSON.stringify(successor.messages)).toContain('keep');
            await successor.release?.();
        } finally { await folded.release?.(); await h.source.dispose(); }
    });

    it('preserves surviving View collapse preferences across failed observation, App minimization, and budget hints', async () => {
        const h = harness([app('one')], { includeInstruction: false });
        const source = snapshot('one');
        const target = { app_id: 'one', view_id: 'workspace' };
        const initial = await consume(h.source);
        try {
            expect(await initial.executeTool!('system-collapse_view', { ...target, note: 'stay-folded' }, 'fold-view'))
                .toMatchObject({ outcomeStatus: 'succeeded' });
            await initial.release?.();

            // 1. Rejected/degraded observation must NOT prune surviving view collapse notes.
            h.clients[0]!.client.observe.mockResolvedValueOnce({
                status: 'rejected',
                issue: { code: 'PROJECTION_FAILED', message: 'temporary failure' },
            });
            const degraded = await consume(h.source);
            expect(JSON.stringify(degraded.messages)).toContain('PROJECTION_FAILED');
            await degraded.release?.();

            // Recover with same opening: collapse preference must still be intact.
            const recovered = await consume(h.source);
            expect(JSON.stringify(recovered.messages)).toContain('stay-folded');

            // 2. App minimization skips sampling and must NOT delete nested view collapse notes.
            expect(await recovered.executeTool!('system-collapse_app', { app_id: 'one', note: 'app-minimized' }, 'fold-app'))
                .toMatchObject({ outcomeStatus: 'succeeded' });
            await recovered.release?.();
            h.clients[0]!.client.observe.mockClear();
            const minimized = await consume(h.source);
            expect(h.clients[0]!.client.observe).not.toHaveBeenCalled();
            expect(JSON.stringify(minimized.messages)).toContain('app-minimized');
            expect(await minimized.executeTool!('system-expand_app', { app_id: 'one' }, 'expand-app'))
                .toMatchObject({ outcomeStatus: 'succeeded' });
            await minimized.release?.();

            // After expanding App, View collapse note is still preserved!
            const afterAppExpand = await consume(h.source);
            expect(JSON.stringify(afterAppExpand.messages)).toContain('stay-folded');
            await afterAppExpand.release?.();

            // 3. Budget pressure / managementOnly must NOT delete surviving view collapse notes.
            const preparingBudget = await h.source.getContext();
            const fitted = await preparingBudget.fitModelBudget!(
                candidate => ({
                    fits: Boolean(candidate.managementOnly),
                    estimated: candidate.managementOnly ? 100 : 10_000,
                    inputLimit: 500,
                    margin: 0,
                    outputReserved: 0,
                }),
                true,
            );
            expect(fitted.context.managementOnly).toBe(true);
            await preparingBudget.release?.();

            // Next normal turn with full budget still shows the view collapsed.
            const afterBudget = await consume(h.source);
            expect(JSON.stringify(afterBudget.messages)).toContain('stay-folded');
            expect(source.views[0]!.viewInstanceId).toBe('one-view');
            await afterBudget.release?.();
        } finally { await initial.release?.(); await h.source.dispose(); }
    });

    it('binds close, collapse and expand to the observed instance and keeps the layout in the Source', async () => {
        const h = harness(), originalId = h.installed[0].instanceId!;
        const running = await consume(h.source);
        expect(running.tools['system-expand_app']).toBeUndefined();
        h.installed[0] = app('one', 'running', 'successor-instance');
        for (const [name, callId] of [['system-close_app', 'old-close'], ['system-collapse_app', 'old-collapse']] as const) {
            const result = await running.executeTool!(name, { app_id: 'one' }, callId);
            expect(result?.error?.code).toBe('APP_INSTANCE_CHANGED');
        }
        expect(h.desktop.beginAppClose).not.toHaveBeenCalled();

        h.installed[0] = app('one', 'running', originalId);
        expect((await running.executeTool!('system-collapse_app', { app_id: 'one' }, 'original-collapse'))?.outcomeStatus).toBe('succeeded');
        const collapsed = await consume(h.source);
        expect(collapsed.tools['system-collapse_app']).toBeUndefined();
        expect((collapsed.tools['system-expand_app']!.inputSchema as { jsonSchema: unknown }).jsonSchema)
            .toMatchObject({ properties: { app_id: { type: 'string' } } });
        h.installed[0] = app('one', 'running', 'successor-instance');
        const staleShow = await collapsed.executeTool!('system-expand_app', { app_id: 'one' }, 'old-show');
        expect(staleShow?.error?.code).toBe('APP_INSTANCE_CHANGED');

        const latest = await consume(h.source);
        expect(latest.tools['system-expand_app']).toBeUndefined();
        expect((await latest.executeTool!('system-collapse_app', { app_id: 'one' }, 'fresh-collapse'))?.outcomeStatus).toBe('succeeded');
        const freshFolded = await consume(h.source);
        expect((await freshFolded.executeTool!('system-expand_app', { app_id: 'one' }, 'fresh-show'))?.outcomeStatus).toBe('succeeded');
        const freshRunning = await consume(h.source);
        expect((await freshRunning.executeTool!('system-close_app', { app_id: 'one' }, 'fresh-close'))?.outcomeStatus).toBe('succeeded');
        expect(h.desktop.beginAppClose).toHaveBeenCalledWith('one', 'successor-instance');

        expect(h.desktop.beginAppClose).toHaveBeenCalledOnce();
        for (const context of [running, collapsed, latest, freshFolded, freshRunning]) await context.release!();
        h.source.dispose();
    });

    it('isolates malformed live identity metadata to its App during lifecycle control', async () => {
        const h = harness([app('bad'), app('healthy')]), context = await consume(h.source);
        let badIdentityReads = 0;
        h.installed[0] = new Proxy(h.installed[0] as any, {
            getOwnPropertyDescriptor(target, key) {
                if (key === 'instanceId') { badIdentityReads++; throw new Error('bad identity metadata'); }
                return Reflect.getOwnPropertyDescriptor(target, key);
            },
        });
        const healthy = await context.executeTool!('system-close_app', { app_id: 'healthy' }, 'healthy-close');
        expect(healthy?.outcomeStatus).toBe('succeeded');
        expect(h.desktop.beginAppClose).toHaveBeenCalledOnce();
        expect(h.desktop.beginAppClose).toHaveBeenCalledWith('healthy', 'healthy-instance');
        expect(badIdentityReads).toBe(0);
        const bad = await context.executeTool!('system-close_app', { app_id: 'bad' }, 'bad-close');
        expect(bad?.error?.code).toBe('APP_STATE_CHANGED');
        expect(h.desktop.beginAppClose).toHaveBeenCalledOnce();
        expect(badIdentityReads).toBe(1);
        await context.release!(); h.source.dispose();
    });

    it('distinguishes stale admission, known failures and unconfirmed close', async () => {
        const h = harness(), context = await consume(h.source);
        h.desktop.beginAppClose.mockRejectedValueOnce(Object.assign(new Error('stale'), { code: 'APP_INSTANCE_CHANGED' }));
        expect(await context.executeTool!('system-close_app', { app_id: 'one' }, 'admission-race')).toMatchObject({
            outcomeStatus: 'rejected', error: { code: 'APP_INSTANCE_CHANGED' },
        });
        h.desktop.beginAppClose.mockResolvedValueOnce({ ok: false, resourcesReleased: true });
        expect(await context.executeTool!('system-close_app', { app_id: 'one' }, 'confirmed-failure')).toMatchObject({
            outcomeStatus: 'failed', error: { code: 'APP_CLOSE_FAILED' }, result: { resources_released: true },
        });
        h.desktop.beginAppClose.mockRejectedValueOnce(new Error('cleanup failed'));
        expect(await context.executeTool!('system-close_app', { app_id: 'one' }, 'cleanup-failed')).toMatchObject({
            outcomeStatus: 'unknown', error: { code: 'APP_LIFECYCLE_UNKNOWN' },
        });
        await context.release!();h.source.dispose();
    });

    it('pins each call to its observed binding and releases only the owning observation', async () => {
        const h = harness();
        const first = await consume(h.source), tool = findTool(first, '-multi_open_file');
        h.snapshots.set('one', snapshot('one', 2));
        await first.executeTool!(tool, { args: {} }, 'old');
        await first.release!();
        const second = await h.source.getContext();
        await second.adopt!();
        await second.executeTool!(tool, { args: {} }, 'new');
        expect(h.clients[0].client.invoke.mock.calls.map(([request]) => request.kind === 'tool' && request.toolId)).toEqual(['tool', 'tool']);
        await first.release!();

        expect((await first.executeTool!(tool, { args: {} }, 'late'))?.error?.code).toBe('SEMANTIC_CONTEXT_RELEASED');
        expect(h.clients[0].client.invoke).toHaveBeenCalledTimes(2);
        await second.release!();

        h.source.dispose();
    });

    it('supports a ready app with no views or view tools', async () => {
        const h = harness(), empty = snapshot('one');
        h.snapshots.set('one', { ...empty, views: [], refs: [], tools: [] });
        const context = await consume(h.source);
        expect(projectionViews(context)).toHaveLength(0);
        expect(Object.keys(context.tools).some(name => name.includes('-multi_open_file'))).toBe(false);
        expect(context.tools['system-close_app']).toBeDefined();
        await context.release!(); h.source.dispose();
    });

    it('exposes one atomic Context interface only', async () => {
        const h = harness();
        expect('getMessages' in h.source).toBe(false);
        expect('getTools' in h.source).toBe(false);
        expect('executeTool' in h.source).toBe(false);
        const context = await consume(h.source);
        expect(context.messages.some(message => String(message.content).includes('current one revision 1'))).toBe(true);
        expect(Object.keys(context.tools).some(name => name.includes('-multi_open_file'))).toBe(true);
        expect(h.clients).toHaveLength(1);
        expect(h.clients[0].client.observe).toHaveBeenCalledTimes(1);
        await context.release!();
        h.source.dispose();
    });

    it('does not accumulate a session-wide invocation ledger over more than 256 rounds', async () => {
        const h = harness();
        for (let round = 0; round < 300; round++) {
            const context = await consume(h.source);
            const result = await context.executeTool!(findTool(context, '-multi_open_file'), { args: {} }, `call-${round}`);
            expect(result?.outcomeStatus).toBe('succeeded');
            await context.release!();
        }
        expect(h.clients).toHaveLength(1);
        expect(h.clients[0].client.release).toHaveBeenCalledTimes(300);
        h.source.dispose();
    });

    it('isolates a interaction lookup failure to its App and preserves healthy Apps', async () => {
        const h = harness([app('one'), app('two')]);
        const create = h.desktop.getRunningApp.getMockImplementation()!;
        h.desktop.getRunningApp.mockImplementation((appId, instanceId) => {
            if (appId === 'two') throw new Error('cannot observe');
            return create(appId, instanceId);
        });
        const context = await consume(h.source);
        expect(context.tools['one-AnyView-multi_open_file']).toBeDefined();
        expect(context.tools['two-AnyView-multi_open_file']).toBeUndefined();
        expect(context.messages.some(message => String(message.content).includes('current one revision 1'))).toBe(true);
        expect(context.messages.some(message => String(message.content).includes('current two revision 1'))).toBe(false);
        expect(context.messages.some(message => String(message.content).includes('AOTUI_APP_PROJECTION_FAILED'))).toBe(true);
        await context.release!();
        expect(h.clients[0].client.release).toHaveBeenCalledWith('one-snapshot-1');

        h.source.dispose();
    });

    it('escapes a rejected observation diagnostic and keeps other Apps visible', async () => {
        const h = harness([app('one'), app('two')]);
        const create = h.desktop.getRunningApp.getMockImplementation()!;
        h.desktop.getRunningApp.mockImplementation((appId, instanceId) => {
            const scope = create(appId, instanceId);
            if (appId === 'two') h.clients.find(item => item.appId === appId)!.client.observe.mockResolvedValueOnce({
                status: 'rejected',
                issue: { code: 'SNAPSHOT_INVALID', message: 'Unexpected <value>&\nRetry', path: '$.<ref&>' },
            });
            return scope;
        });
        const context = await consume(h.source);
        try {
            expect(context.tools['one-AnyView-multi_open_file']).toBeDefined();
            expect(context.tools['two-AnyView-multi_open_file']).toBeUndefined();
            const messages = context.messages.map(message => String(message.content)).join('\n');
            expect(messages).toContain('current one revision 1');
            expect(messages).not.toContain('current two revision 1');
            expect(messages).toContain('Semantic status: SNAPSHOT_INVALID: Unexpected &lt;value&gt;&amp; Retry (at $.&lt;ref&amp;&gt;)');
        } finally {
            await context.release!();
            h.source.dispose();
        }
    });

    it('does not retarget or retry a call whose result is unknown', async () => {
        const h = harness(), context = await consume(h.source);
        h.clients[0].client.invoke.mockRejectedValueOnce(new Error('reply lost'));
        const result = await context.executeTool!(findTool(context, '-multi_open_file'), { args: {} }, 'uncertain');
        expect(result?.outcomeStatus).toBe('unknown');
        expect(h.clients[0].client.invoke).toHaveBeenCalledOnce();
        await context.release!(); h.source.dispose();
    });

    it('passes native cancellation to the original App invocation and surfaces pending as accepted without historical lookup', async () => {
        const h = harness(), context = await consume(h.source);
        const name = findTool(context, '-multi_open_file'), signal = new AbortController().signal;
        expect(context.toolsSettlingOnAbort?.has(name)).toBe(true);
        expect(context.toolsSettlingOnAbort?.has('run_code')).toBe(true);
        const turnId = h.desktop.beginTurn.mock.results[0]!.value.id;
        h.clients[0].client.invoke.mockImplementationOnce(async ({ appId, invocationId }) =>
            ({ status: 'pending', admitted: true, appId, instanceId: 'one-instance', turnId, invocationId }));
        const result = await context.executeTool!(name, { args: {} }, 'original-native', signal);
        const [request, options] = h.clients[0].client.invoke.mock.calls[0]!;
        expect(request).toEqual({ kind: 'tool', appId: 'one', invocationId: expect.any(String), viewId: 'workspace', args: {}, toolId: 'tool' });
        expect(request.invocationId).not.toBe('original-native');
        expect(options?.signal).toBe(signal);
        expect(result).toMatchObject({ outcomeStatus: 'accepted', toolCallId: 'original-native',
            error: { code: 'INVOCATION_PENDING' } });
        expect(result?.error?.message).not.toMatch(/receipt|retry/i);
        await context.release!(); await h.source.dispose();
    });

    it('uses the same Runtime ID for duplicate detection within the originating turn', async () => {
        const h = harness(), first = await consume(h.source);
        try {
            const name = findTool(first, '-multi_open_file'), raw = 'request-local-1';
            expect(await first.executeTool!(name, { args: {} }, raw)).toMatchObject({ toolCallId: raw, outcomeStatus: 'succeeded' });
            expect(await first.executeTool!(name, { args: {} }, raw)).toMatchObject({
                toolCallId: raw, outcomeStatus: 'rejected', error: { code: 'INVOCATION_ALREADY_ADMITTED' },
            });
            await first.release!();
            const next = await consume(h.source);
            expect(await next.executeTool!(name, { args: {} }, raw)).toMatchObject({ toolCallId: raw, outcomeStatus: 'succeeded' });
            const ids = h.clients[0]!.client.invoke.mock.calls.map(([request]) => request.invocationId);
            expect(ids).toHaveLength(3);
            expect(ids[0]).toBe(ids[1]);
            expect(ids[2]).not.toBe(ids[0]);
            expect(ids).not.toContain(raw);
        } finally { await h.source.dispose(); }
    });

    it('revokes a disabled app even for a previously captured context', async () => {
        const h = harness(), context = await consume(h.source);
        h.source.setAppEnabled('one', false);
        const result = await context.executeTool!(findTool(context, '-multi_open_file'), { args: {} }, 'after-disable');
        expect(result?.outcomeStatus).toBe('rejected');
        expect(h.clients[0].client.invoke).not.toHaveBeenCalled();
        expect((await context.executeTool!(closeApp, { app_id: 'one' }, 'after-disable-close'))?.error?.code).toBe('SEMANTIC_CONTEXT_RELEASED');
        expect(h.desktop.beginAppClose).not.toHaveBeenCalled();

        await context.release!(); h.source.dispose();
    });

    it('bounds active contexts and disposes its subscription and observations', async () => {
        const h = harness();
        const listener = vi.fn(), unsubscribe = h.source.onUpdate(listener);
        const send = (reason: UpdateSignal['reason'], instanceId = 'one-instance') => {
            for (const update of h.updates) update({ desktopId: h.desktop.id, appId: 'one' as UpdateSignal['appId'], instanceId, reason, timestamp: 0 });
        };
        send('view_updated');
        send('app_opened');
        send('projection_failed');
        send('attention_requested', 'old-instance');
        expect(listener).not.toHaveBeenCalled();
        send('attention_requested');
        expect(listener).toHaveBeenCalledOnce();
        h.source.setAppEnabled('one', false);
        listener.mockClear();
        send('attention_requested');
        expect(listener).not.toHaveBeenCalled();
        h.source.setAppEnabled('one', true);
        const first = await consume(h.source);
        await expect(h.source.getContext()).rejects.toMatchObject({ code: 'TURN_ACTIVE_EXISTS' });
        await first.release!();
        const second = h.source.getContext();
        await expect(h.source.getContext()).rejects.toMatchObject({ code: 'TURN_PREPARING_EXISTS' });
        const contexts = [first, await second];
        h.source.dispose(); unsubscribe();
        expect(h.desktop.output.unsubscribe).toHaveBeenCalledTimes(1);
        expect(h.clients[0].client.release).toHaveBeenCalledTimes(2);
        for (const context of contexts) await context.release!();

    });

    it('isolates an oversized Tool alias and restores the App after its declaration is corrected', async () => {
        const h = harness([app('good'), app('bad')]);
        const oversized = 'x'.repeat(65 - 'bad-'.length);
        h.snapshots.set('bad', snapshot('bad', 1, oversized));
        const invalid = await h.source.getContext();
        expect(invalid.tools['good-AnyView-multi_open_file']).toBeDefined();
        expect(invalid.tools['bad-AnyView-' + oversized]).toBeUndefined();
        expect(invalid.messages.some(message => String(message.content).includes('current bad revision 1'))).toBe(true);
        expect(invalid.messages.some(message => String(message.content).includes('AOTUI_TOOL_NAME_INVALID'))).toBe(true);
        await invalid.adopt?.();
        const badClient = h.clients.find(entry => entry.appId === 'bad')!.client;
        expect(badClient.release).not.toHaveBeenCalled();
        expect(h.adopt.mock.calls[0]![0].apps.find(item => item.appId === 'bad')?.views[0]?.toolIds).toEqual([]);
        expect(consoleBindingsBlock(invalid)).toContain('good-AnyView-multi_open_file');
        expect(consoleBindingsBlock(invalid)).not.toContain(oversized);

        h.snapshots.set('bad', snapshot('bad', 2, 'read'));
        await invalid.release!();
        expect(badClient.release).toHaveBeenCalledWith('bad-snapshot-1');
        const recovered = await consume(h.source);
        expect(recovered.tools['bad-AnyView-read']).toBeDefined();
        await invalid.release!(); await recovered.release!();
        h.source.dispose();
    });
});

describe('semantic receipt mapping', () => {
    it('unwraps completed business data and preserves real business errors and recovery details', async () => {
        const completed = await executeMappedResult(receipt('c', { success: true, data: { message: 'Edited.', view_id: 'file' } }));
        expect(completed).toMatchObject({ outcomeStatus: 'succeeded', result: { message: 'Edited.', view_id: 'file' } });
        const failed = await executeMappedResult(receipt('c', { success: false,
            error: { code: 'BUSINESS_CHANGED', message: 'File was changed.' }, data: { recovery: 'Reload.' },
        }));
        expect(failed).toMatchObject({ outcomeStatus: 'failed', result: { recovery: 'Reload.' },
            error: { code: 'BUSINESS_CHANGED', message: 'File was changed.' } });
        expect(failed).not.toHaveProperty('receipt');
    });

    it.each([
        [{ status: 'rejected', admitted: false }, 'rejected'],
        [{ status: 'unavailable', admitted: true, turnId: 'test-turn', invocationId: 'call', appId: 'one' as AppID, instanceId: 'one-instance' }, 'unknown'],
        [{ status: 'unknown', admitted: true, turnId: 'test-turn', invocationId: 'call', appId: 'one' as AppID, instanceId: 'one-instance' }, 'unknown'],
        [{ status: 'rejected', admitted: true, turnId: 'test-turn', invocationId: 'call', appId: 'one' as AppID, instanceId: 'one-instance' }, 'rejected'],
    ] as const)('maps the actual admission/result status %j', async (shape, status) => {
        const mapped = await executeMappedResult({ ...shape, issue: { code: 'GONE', message: 'Previous result unavailable', path: '$.input' } });
        expect(mapped).toMatchObject({ outcomeStatus: status,
            error: { code: 'GONE', message: 'Previous result unavailable At $.input.' } });
        expect(mapped).not.toHaveProperty('admitted');
    });
});

it('reuses a budget report without extending its original lifetime', async () => {
    const h = harness([app('one')], { includeInstruction: false });
    const prior = h.snapshots.get('one')!;
    h.snapshots.set('one', { ...prior, views: [{ ...prior.views[0]!,
        body: 'body '.repeat(800) }] });
    const measure: MeasureModelRequest = async context => {
        const inputBytes = Buffer.byteLength(JSON.stringify(context.messages.map(({ role, content }) => ({ role, content }))));
        return { method: 'utf8-bytes', inputBytes, estimated: inputBytes + 256, safety: 256, inputLimit: 2500, outputReserved: 500 };
    };
    const reportTool = 'system-read_window_budget';
    const time = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const prepare = async () => {
        const candidate = await h.source.getContext();
        const plan = await candidate.fitModelBudget!(measure, false);
        const view = plan.context!;
        const id = view.messages.map(message => String(message.content).match(/report_id ([a-f0-9-]+)/)?.[1]).find(Boolean);
        expect(id).toBeDefined();
        await view.adopt!();
        return { view, id };
    };
    try {
        const first = await prepare();
        await first.view.release!();
        time.mockReturnValue(300_999);
        const reused = await prepare();
        expect(reused.id).toBe(first.id);
        expect(await reused.view.executeTool!(reportTool, { report_id: first.id, page: 1 }, 'before-expiration'))
            .toMatchObject({ outcomeStatus: 'succeeded', result: { report_id: first.id } });
        time.mockReturnValue(301_000);
        expect(await reused.view.executeTool!(reportTool, { report_id: first.id, page: 1 }, 'after-expiration'))
            .toMatchObject({ error: { code: 'WINDOW_BUDGET_REPORT_UNAVAILABLE' } });
        await reused.view.release!();
        const fresh = await prepare();
        expect(fresh.id).not.toBe(first.id);
        expect(await fresh.view.executeTool!(reportTool, { report_id: fresh.id, page: 1 }, 'fresh'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
    } finally { h.source.dispose(); time.mockRestore(); }
});

it('withdraws hinted business routes and fixed optional Console according to the Provider contract', async () => {
    const h = harness([app('one')], { includeInstruction: false });
    const prior = h.snapshots.get('one')!;
    h.snapshots.set('one', { ...prior, views: [{ ...prior.views[0]!,
        body: 'body '.repeat(800) }] });
    h.snapshots.set('one', { ...h.snapshots.get('one')!, views: h.snapshots.get('one')!.views.map(view => ({ ...view, canClose: true })) });
    const strictPolicy = await createProviderToolSchemaPolicy({ model: 'fixture', provider: { id: 'openai', toolSchemaMode: 'strict' } });
    const strictContext = await h.source.getContext(strictPolicy);
    expect(strictContext.tools.run_code).toBeUndefined();
    expect(strictContext.tools['system-collapse_view']).toBeUndefined();
    expect(consoleBindingsBlock(strictContext)).toBeUndefined();
    await strictContext.release!();
    const policy = await createProviderToolSchemaPolicy({ model: 'fixture', provider: { id: 'openai', toolSchemaMode: 'non-strict' } });
    const fit = (messagesBudget: boolean) => h.source.getContext(policy).then(async candidate => {
        const plan = await candidate.fitModelBudget!(async context => {
            const inputBytes = messagesBudget ? Buffer.byteLength(JSON.stringify(context.messages)) : context.managementOnly ? 100 : 4000;
            return { method: 'utf8-bytes', inputBytes, estimated: inputBytes, safety: 0, inputLimit: 2500, outputReserved: 500 };
        }, false);
        return { candidate, context: plan.context! };
    });
    try {
        const complete = await h.source.getContext(policy);
        expect(projectionMessage(complete)).toMatchObject({ role: 'user', region: 'projection' });
        expect(consoleBindingsBlock(complete)).toContain('one-AnyView-multi_open_file');
        await complete.release?.();
        const hinted = await fit(true);
        expect(hinted.context.messages.some(message => String(message.content).includes('This View is open.'))).toBe(true);
        expect(hinted.context.tools['one-AnyView-multi_open_file']).toBeUndefined();
        expect(consoleBindingsBlock(hinted.context)).toBeDefined();
        expect(consoleBindingsBlock(hinted.context)).not.toContain('one-AnyView-multi_open_file');
        expect(hinted.context.tools.run_code?.description).toBe(complete.tools.run_code?.description);
        expect(hinted.context.tools.run_code?.inputSchema).toEqual(complete.tools.run_code?.inputSchema);
        expect(hinted.context.messages.some(message => String(message.content).includes('input tokens'))).toBe(false);
        await hinted.context.adopt?.();
        expect(h.adopt.mock.calls.at(-1)?.[0].apps).toMatchObject([
            { views: [], refs: [], closeViewIds: ['workspace'] },
        ]);
        expect(hinted.context.tools.run_code).toBeDefined();
        const reportId = hinted.context.messages.map(message => String(message.content).match(/report_id ([a-f0-9-]+)/)?.[1]).find(Boolean);
        expect(reportId).toBeDefined();
        const reportTool = hinted.context.tools['system-read_window_budget']!;
        expect((reportTool.inputSchema as any).jsonSchema.properties.page).toEqual({ type: 'integer', minimum: 1 });
        expect(await hinted.context.executeTool!('system-read_window_budget', { report_id: reportId, page: 0 }, 'bad-page'))
            .toMatchObject({ error: { code: 'WINDOW_BUDGET_REPORT_UNAVAILABLE' } });
        expect(await hinted.context.executeTool!('system-read_window_budget', { report_id: reportId, page: 1 }, 'valid-page'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        hinted.candidate.release?.();
        const management = await fit(false);
        expect(management.context.managementOnly).toBe(true);
        expect(Object.keys(management.context.tools)).toContain('system-open_app');
        expect(management.context.tools.run_code).toBeUndefined();
        expect(management.context.tools['one-AnyView-multi_open_file']).toBeUndefined();
        expect(consoleBindingsBlock(management.context)).toBeUndefined();
        management.candidate.release?.();
    } finally { await h.source.dispose(); }
});

describe('model-visible presentation contract', () => {
    it('records Static text on adoption, deduplicates same-ID reopen, and rebuilds after compaction and revocation', async () => {
        const h = harness([app('one')], { includeInstruction: false });
        const ordinary = snapshot('one');
        const guide = (body: string, opening: string): ViewSnapshot => ({
            id: 'guide', type: 'Guide', name: 'guide', viewInstanceId: opening, body, static: true, toolIds: [], canClose: false,
        });
        const texts = (context: Awaited<ReturnType<SemanticAOTUIDrivenSource['getContext']>>) => context.messages.filter(message => message.region === 'static');
        try {
            h.snapshots.set('one', { ...ordinary, views: [guide('Trial guide', 'trial')] });
            const trial = await h.source.getContext();
            expect(texts(trial)).toHaveLength(1);
            await trial.release!();

            h.snapshots.set('one', { ...ordinary, views: [guide('Original guide', 'original')] });
            const active = await consume(h.source);
            const stable = texts(active);
            expect(stable).toHaveLength(1);
            expect(stable[0]?.content).toContain('Original guide');
            expect(active.tools['system-collapse_view']).toBeUndefined();
            await active.release!();

            h.installed[0] = app('one', 'registered');
            const closed = await consume(h.source);
            expect(texts(closed)).toEqual(stable);
            expect(h.adopt.mock.calls.at(-1)?.[0].apps).toEqual([]);
            await closed.release!();

            h.installed[0] = app('one', 'running', 'new-instance');
            h.snapshots.set('one', { ...ordinary, views: [guide('Original guide', 'reopened')] });
            const reopened = await consume(h.source);
            expect(texts(reopened)).toEqual(stable);
            await reopened.release!();
            h.snapshots.set('one', { ...ordinary, views: [guide('Changed guide', 'replacement')] });
            const changed = await consume(h.source);
            expect(texts(changed).map(message => message.content)).toEqual([stable[0]?.content, expect.stringContaining('Changed guide')]);
            await changed.release!();

            h.source.resetStaticPresentation();
            const rebuilt = await consume(h.source);
            expect(texts(rebuilt).map(message => message.content)).toEqual([expect.stringContaining('Changed guide')]);
            h.source.setAppEnabled('one', false);
            const revoked = await consume(h.source);
            expect(texts(revoked)).toEqual([]);
            expect(JSON.stringify(revoked.messages)).not.toMatch(/Original guide|Changed guide|Trial guide/);
            await revoked.release!();
        } finally { await h.source.dispose(); }
    });

    it('keeps Tools with the same name distinct across different View types', async () => {
        const h = harness(), source = snapshot('one', 1, 'inspect');
        const tool = source.tools[0]!;
        h.snapshots.set('one', { ...source,
            views: [...source.views, { ...source.views[0]!, id: 'other', viewInstanceId: 'other-instance', type: 'OtherType', toolIds: ['other-tool'] }],
            tools: [tool, { ...tool, id: 'other-tool', viewType: 'OtherType' }],
        });
        const context = await consume(h.source);
        expect(Object.keys(context.tools).filter(name => name.endsWith('-inspect'))).toEqual(['one-AnyView-inspect', 'one-OtherType-inspect']);
        await context.release!(); h.source.dispose();
    });

    it('reserves all Desktop aliases even when a corresponding system control is unavailable', async () => {
        const h = harness([{ ...app('system'), installationId: 'business' }, app('pending', 'registered')]);
        const source = snapshot('system');
        const names = ['open_app', 'close_app', 'collapse_app', 'expand_app'];
        h.snapshots.set('system', { ...source, views: [{ ...source.views[0]!, toolIds: names }], tools: names.map(name => ({ ...source.tools[0]!, id: name, name, multiplicity: 'multiple' })) });

        const first = await consume(h.source);
        for (const name of names) expect(first.tools['system-AnyView-' + name]).toBeDefined();
        expect(first.tools['system-expand_app']).toBeUndefined();
        expect((await first.executeTool!('system-AnyView-open_app', { view_id: 'workspace', args: {} }, 'app-open'))?.outcomeStatus).toBe('succeeded');
        expect(h.clients[0]!.client.invoke.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ toolId: 'open_app' }));
        expect(h.desktop.openApp).not.toHaveBeenCalled();
        expect((await first.executeTool!(openApp, { installation_id: 'pending' }, 'desktop-open'))?.outcomeStatus).toBe('succeeded');
        expect(h.desktop.openApp).toHaveBeenCalledWith('pending', { registrationId: 'pending-registration' });
        await first.release!();

        h.installed.push(app('hidden'));
        h.snapshots.set('hidden', snapshot('hidden'));
        const beforeFold = await consume(h.source);
        expect((await beforeFold.executeTool!('system-collapse_app', { app_id: 'hidden' }, 'fold'))?.outcomeStatus).toBe('succeeded');
        const second = await consume(h.source);
        expect((await second.executeTool!('system-AnyView-expand_app', { view_id: 'workspace', args: {} }, 'app-show'))?.outcomeStatus).toBe('succeeded');
        expect(h.clients[0]!.client.invoke.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ toolId: 'expand_app' }));
        expect((await second.executeTool!('system-expand_app', { app_id: 'hidden' }, 'desktop-show'))?.outcomeStatus).toBe('succeeded');
        await second.release!(); h.source.dispose();
    });

    it('preserves rendered Markdown and distinguishes a Static guide from a page with Refs', async () => {
        const h = harness(), source = snapshot('one');
        const body = '# Content\n\n```xml\n<record id="business">keep</record>\n```';
        h.snapshots.set('one', { ...source, views: [
            { ...source.views[0]!, id: 'guide', type: 'Guide', viewInstanceId: 'guide-instance', static: true, toolIds: [], body },
            { ...source.views[0]!, body: body + '\n\n[Items](items)' },
        ], refs: [{ viewId: 'workspace', refId: 'items',
            valueSchema: { type: 'array', items: { type: 'object' } } }] });
        const context = await consume(h.source);
        const staticViews = context.messages.filter(message => message.region === 'static' && String(message.content).startsWith('<view '));
        const ordinaryViews = projectionViews(context);
        expect(staticViews).toHaveLength(1);
        expect(ordinaryViews).toHaveLength(1);
        for (const content of [String(staticViews[0]!.content), ordinaryViews[0]!]) {
            expect(content.match(/<view\b/g)).toHaveLength(1);
            expect(content.match(/<\/view>/g)).toHaveLength(1);
            expect(content).toContain('# Content\n\n```xml\n&lt;record id="business"&gt;keep&lt;/record&gt;\n```');
            expect(content).not.toMatch(/ instance=| revision=/);
            expect(content).toContain('app_id="one" app_name="one"');
        }
        expect(projectionMessage(context)?.region).toBe('projection');
        expect(ordinaryViews[0]).toContain('[Items](items)');
        expect(ordinaryViews[0]).not.toContain('Available references');
        expect(projectionText(context)).not.toContain('view_id="guide"');
        expect(context.tools['system-inspect_ref']).toBeDefined();
        expect(Object.keys(context.tools)).toContain('one-AnyView-multi_open_file');
        expect((context.tools['one-AnyView-multi_open_file'].inputSchema as any).jsonSchema).toEqual({
            type: 'object',
            properties: { args: source.tools[0].inputSchema, refSlots: expect.objectContaining({ type: 'array' }) },
            required: ['args', 'refSlots'],
            additionalProperties: false,
        });
        await context.release!(); h.source.dispose();
    });

    it('preserves literal View-like text and encodes metadata and opaque body once at the XML boundary', async () => {
        const h = harness(), source = snapshot('one');
        const body = '<view id="literal">body from file</view>';
        h.snapshots.set('one', { ...source, views: [{ ...source.views[0]!, name: 'foo>bar',
            body }] });
        const context = await consume(h.source);
        const message = projectionViews(context)[0]!;
        expect(message.split('\n')[0]).toBe('<view view_id="workspace" view_type="AnyView" view_name="foo&gt;bar" app_id="one" app_name="one" tools="multi_open_file">');
        expect(message).toContain('\n&lt;view id="literal"&gt;body from file&lt;/view&gt;\n</view>');
        expect(message.match(/<view\b/g)).toHaveLength(1);
        await context.release!(); h.source.dispose();
    });

    it('retains timestamps for unchanged content across unrelated revisions and releases presentation cache on disable', async () => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
        const h = harness(), source = snapshot('one');
        const first = await consume(h.source);
        await first.release!();
        clock.mockReturnValue(200);
        h.snapshots.set('one', { ...source, id: 'one-snapshot-2' });
        const second = await h.source.getContext();
        expect(second.messages).toEqual(first.messages);
        await second.release!();
        h.snapshots.set('one', snapshot('one', 3));
        const changed = await h.source.getContext();
        expect(projectionMessage(changed)?.timestamp).toBeGreaterThanOrEqual(200);
        await changed.release!();
        h.source.setAppsEnabled(false); h.source.setAppsEnabled(true); clock.mockReturnValue(300);
        const resumed = await h.source.getContext();
        expect(projectionMessage(resumed)?.timestamp).toBeGreaterThanOrEqual(300);
        await resumed.release!(); h.source.dispose();
    });

    it('shows only enabled applications in the Desktop and preserves the base controls', async () => {
        const h = harness();
        const first = await h.source.getContext();
        const desktop = desktopBlock(first)!;
        expect(desktop).toContain('## Installed TUI Applications');
        expect(desktop).toContain('app_id: one');
        await first.release!();
        h.source.setAppEnabled('one', false);
        const hidden = await consume(h.source);
        expect(JSON.stringify(hidden.messages)).toContain('No applications enabled for this context.');
        expect(JSON.stringify(hidden.messages)).not.toContain('No applications installed.');
        expect(projectionViews(hidden)).toHaveLength(0);
        expect(Object.keys(hidden.tools).sort()).toEqual(['run_code', closeApp, openApp]);
        expect(baseControls(hidden)).toEqual(baseControls(first));
        for (const name of [openApp, closeApp]) {
            expect((await hidden.executeTool!(name, { [name === openApp ? 'installation_id' : 'app_id']: 'one' }, 'disabled-target'))?.error?.code).toBe('INVALID_APP_TARGET');
        }
        h.source.dispose();
        expect(await h.source.getContext()).toEqual({ messages: [], tools: {} });
        expect((await hidden.executeTool!(openApp, { installation_id: 'one' }, 'closed-source'))?.error?.code).toBe('SEMANTIC_CONTEXT_RELEASED');
        expect(h.desktop.openApp).not.toHaveBeenCalled();
        expect(h.desktop.beginAppClose).not.toHaveBeenCalled();
        await hidden.release!();
    });

    it('rejects custom executors without the scoped lifecycle contract', () => {
        const executor = vi.fn(async () => ({ output: [] }));
        expect(() => harness([], { consoleExecutor: executor as never })).toThrow(/scoped Console executor/);
        expect(() => harness([], { consoleExecutor: Object.assign(executor, { mode: 'scoped' }) as never }))
            .toThrow(/dispose/);
        expect(executor).not.toHaveBeenCalled();
    });

    it('reports an uninstalled Desktop separately from a filtered Desktop', async () => {
        const h = harness([]), context = await consume(h.source);
        expect(JSON.stringify(context.messages)).toContain('No applications installed.');
        expect(JSON.stringify(context.messages)).not.toContain('No applications enabled');
        await context.release!(); h.source.dispose();
    });

    it('honors instruction opt-out without reading disk, inline/path/env replacement, and throws locatable errors on unreadable paths', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'aotui-instruction-'));
        try {
            const path = join(directory, 'path.md'), env = join(directory, 'env.md');
            const missing = join(directory, 'missing.md');
            writeFileSync(path, 'path instruction'); writeFileSync(env, 'environment instruction');
            vi.stubEnv('AOTUI_SYSTEM_INSTRUCTION_PATH', env);
            for (const [options, expected] of [
                [{ instruction: ' direct instruction ', instructionPath: missing }, ' direct instruction '],
                [{ instruction: ' \nmultiline inline\n ', instructionPath: missing }, ' \nmultiline inline\n '],
                [{ instruction: ' ', instructionPath: path }, 'path instruction'],
                [{}, 'environment instruction'],
                [{ includeInstruction: false }, undefined],
                [{ includeInstruction: false, instructionPath: missing }, undefined],
            ] as const) {
                const h = harness([], options), context = await consume(h.source);
                expect(context.messages.find(message => message.region === 'static')?.content).toBe(expected);
                await context.release!(); h.source.dispose();
            }
            // Opt-out also skips disk reads when AOTUI_SYSTEM_INSTRUCTION_PATH points to a missing file.
            vi.stubEnv('AOTUI_SYSTEM_INSTRUCTION_PATH', missing);
            {
                const h = harness([], { includeInstruction: false }), context = await consume(h.source);
                expect(context.messages.find(message => message.region === 'static')).toBeUndefined();
                await context.release!(); h.source.dispose();
            }
            // Explicit missing instructionPath throws a locatable error (no silent fallback to default).
            expect(() => harness([], { instructionPath: missing })).toThrow(expect.objectContaining({
                code: 'AOTUI_INSTRUCTION_LOAD_FAILED',
                path: missing,
                message: expect.stringContaining(missing),
            }));
            // Unreadable directory path also throws a locatable error with path & reason.
            expect(() => harness([], { instructionPath: directory })).toThrow(expect.objectContaining({
                code: 'AOTUI_INSTRUCTION_LOAD_FAILED',
                path: directory,
                message: expect.stringContaining(directory),
            }));
            // Missing env AOTUI_SYSTEM_INSTRUCTION_PATH also throws rather than falling back.
            expect(() => harness([], {})).toThrow(expect.objectContaining({
                code: 'AOTUI_INSTRUCTION_LOAD_FAILED',
                path: missing,
                message: expect.stringContaining(missing),
            }));
        } finally { rmSync(directory, {recursive: true, force: true}); }
    });

    it('exposes one Tool for many Views and forwards the requested receiver and business arguments', async () => {
        const h = harness(), source = snapshot('one');
        const schema = { type: 'object', properties: { filePath: { type: 'string' } }, required: ['filePath'], additionalProperties: false };
        const single: FixtureSnapshot = { ...source, tools: [{ ...source.tools[0]!, multiplicity: 'multiple', inputSchema: schema }] };
        h.snapshots.set('one', single);
        const one = await consume(h.source), name = 'one-AnyView-multi_open_file';
        h.snapshots.set('one', { ...single, id: 'two-views',
            views: [...source.views, { ...source.views[0]!, id: 'second', viewInstanceId: 'second-instance' }],
        });
        const two = await consume(h.source);
        expect(Object.keys(two.tools).filter(key => key.endsWith('-multi_open_file'))).toEqual([name]);
        const projected = (one.tools[name].inputSchema as any).jsonSchema;
        expect(projected).toEqual({
            type: 'object',
            properties: {
                view_id: { type: 'string', description: 'Receiving AnyView page XML view_id.' },
                args: schema, refSlots: expect.objectContaining({ type: 'array' }),
            },
            required: ['view_id', 'args', 'refSlots'],
            additionalProperties: false,
        });
        expect((two.tools[name].inputSchema as any).jsonSchema).toEqual(projected);
        expect(one.tools[name].description).not.toContain('Receiving view_id');
        expect(two.tools[name].description).toBe(one.tools[name].description);
        const getReceiver = vi.fn(() => 'second');
        const invalid = Object.defineProperty({ args: { filePath: '/b.txt' } }, 'view_id', { enumerable: true, get: getReceiver });
        expect(await two.executeTool!(name, invalid, 'getter')).toMatchObject({ outcomeStatus: 'rejected', error: { code: 'TOOL_INVALID_ARGS' } });
        expect(getReceiver).not.toHaveBeenCalled();
        await two.executeTool!(name, { view_id: 'second', args: { filePath: '/b.txt' } }, 'business-id');
        expect(h.clients[0].client.invoke.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
            toolId: 'tool', viewId: 'second', args: {  filePath: '/b.txt' },
        }));
        await one.release!(); await two.release!(); h.source.dispose();
    });

    it('uses the observed receiver choices while preserving every open View body', async () => {
        const h = harness(), source = snapshot('one');
        h.snapshots.set('one', { ...source,
            views: [{ ...source.views[0]!, toolIds: [] }, { ...source.views[0]!, id: 'second', viewInstanceId: 'second-instance' }],
            tools: [{ ...source.tools[0]!, multiplicity: 'multiple' }],
        });
        const context = await consume(h.source), name = 'one-AnyView-multi_open_file';
        expect((context.tools[name].inputSchema as any).jsonSchema.properties.view_id).toMatchObject({ type: 'string' });
        expect((context.tools[name].inputSchema as any).jsonSchema.properties.view_id).not.toHaveProperty('enum');
        expect(projectionViews(context)).toHaveLength(2);
        await context.executeTool!(name, { view_id: 'second', args: {} }, 'receiver');
        expect(h.clients[0].client.invoke.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
            toolId: 'tool', viewId: 'second', args: {  },
        }));
        await context.release!(); h.source.dispose();
    });

    it('uses distinct tool aliases for simultaneous instances of one declared App name', async () => {
        const h = harness([{ ...app('two'), name: 'same' }, { ...app('one'), name: 'same' }, app('healthy')]);
        const context = await consume(h.source);
        expect(context.tools['one-AnyView-multi_open_file']).toBeDefined();
        expect(context.tools['two-AnyView-multi_open_file']).toBeDefined();
        expect(context.tools['healthy-AnyView-multi_open_file']).toBeDefined();
        expect(context.messages.some(message => String(message.content).includes('current one revision 1'))).toBe(true);
        expect(context.messages.some(message => String(message.content).includes('current two revision 1'))).toBe(true);
        expect(context.messages.some(message => String(message.content).includes('current healthy revision 1'))).toBe(true);
        await context.executeTool!('one-AnyView-multi_open_file', { args: {} }, 'first');
        await context.executeTool!('two-AnyView-multi_open_file', { args: {} }, 'second');
        await context.executeTool!('healthy-AnyView-multi_open_file', { args: {} }, 'healthy');
        expect(h.clients.find(entry => entry.appId === 'one')!.client.invoke).toHaveBeenCalledOnce();
        expect(h.clients.find(entry => entry.appId === 'healthy')!.client.invoke).toHaveBeenCalledOnce();
        expect(h.clients.find(entry => entry.appId === 'two')!.client.invoke).toHaveBeenCalledOnce();
        await context.release!();

        h.source.dispose();
    });

    it('rejects a hyphen in an included ViewType without taking down healthy Apps', async () => {
        const h = harness([app('bad'), app('healthy')]);
        const source = snapshot('bad');
        const tool = { ...source.tools[0]!, viewType: 'A-B', name: 'read' };
        h.snapshots.set('bad', { ...source, views: [{ ...source.views[0]!, toolIds: ['tool', 'other-tool'] }], tools: [{ ...source.tools[0]!, name: 'read' }, { ...tool, id: 'other-tool' }] });
        const context = await consume(h.source);
        expect(context.tools['healthy-AnyView-multi_open_file']).toBeDefined();
        expect(context.tools['bad-A-B-read']).toBeUndefined();
        const desktop = desktopBlock(context)!;
        expect(desktop).toContain('AOTUI_TOOL_NAME_INVALID: viewType');
        expect(desktop).toContain('Replace hyphens or other separators with underscores.');
        await context.release!();
        h.snapshots.set('bad', { ...source, tools: [{ ...source.tools[0]!, name: 'read' }] });
        const short = await consume(h.source);
        expect(short.tools['bad-AnyView-read']).toBeDefined();
        await short.release!();
        h.source.dispose();
    });

    it('rejects a hyphen inside Tool name with a field-specific repair hint', async () => {
        const h = harness([app('healthy'), app('bad')]);
        const source = snapshot('bad');
        h.snapshots.set('bad', { ...source, tools: [{ ...source.tools[0]!, name: 'read-file' }] });
        const context = await consume(h.source);
        expect(context.tools['healthy-AnyView-multi_open_file']).toBeDefined();
        expect(context.tools['bad-AnyView-read-file']).toBeUndefined();
        const desktop = desktopBlock(context)!;
        expect(desktop).toContain('AOTUI_TOOL_NAME_INVALID: toolName');
        expect(desktop).toContain('Replace hyphens or other separators with underscores.');
        await context.release!(); h.source.dispose();
    });

    it.each(['has space', 'has-hyphen', '名字', 'has/slash'])('isolates invalid App name %s without sanitizing it', async name => {
        const h = harness([app('healthy'), { ...app('bad'), name }]);
        const context = await consume(h.source);
        expect(context.tools['healthy-AnyView-multi_open_file']).toBeDefined();
        expect(Object.keys(context.tools).some(tool => tool.startsWith('bad-'))).toBe(false);
        const desktop = desktopBlock(context)!;
        expect(desktop).toContain('AOTUI_APP_IDENTITY_INVALID:');
        await context.release!();
        h.source.dispose();
    });

    it('isolates an invalid Tool schema and recovers after the declaration is corrected', async () => {
        const h = harness([app('healthy'), app('bad')]);
        const source = snapshot('bad');
        h.snapshots.set('bad', { ...source, tools: [{ ...source.tools[0]!, inputSchema: null as never }] });
        const invalid = await h.source.getContext();
        expect(invalid.tools['healthy-AnyView-multi_open_file']).toBeDefined();
        expect(invalid.tools['bad-AnyView-multi_open_file']).toBeUndefined();
        expect(invalid.messages.some(message => String(message.content).includes('current bad revision 1'))).toBe(true);
        expect(invalid.messages.some(message => String(message.content).includes('MODEL_TOOL_SCHEMA_UNSUPPORTED'))).toBe(true);
        h.snapshots.set('bad', snapshot('bad', 2));
        await invalid.release!();
        const recovered = await consume(h.source);
        expect(recovered.tools['bad-AnyView-multi_open_file']).toBeDefined();
        await invalid.release!(); await recovered.release!();
        h.source.dispose();
    });

    it('preserves the previous binding while planning with a newly unrepresentable Tool', async () => {
        const h = harness([app('healthy'), app('bad')]);
        const previous = await consume(h.source);
        const badClient = h.clients.find(entry => entry.appId === 'bad')!.client;
        h.snapshots.set('bad', { ...snapshot('bad', 2), tools: [
            { ...snapshot('bad', 2).tools[0]!, name: 'bad-tool' },
        ] });
        await previous.executeTool!('bad-AnyView-multi_open_file', { args: {} }, 'prior-binding');
        expect(badClient.invoke).toHaveBeenCalledOnce();
        await previous.release!();
        const current = await h.source.getContext();
        expect(current.tools['healthy-AnyView-multi_open_file']).toBeDefined();
        expect(current.tools['bad-AnyView-bad-tool']).toBeUndefined();
        expect(badClient.release).not.toHaveBeenCalledWith('bad-snapshot-2');

        await current.release!();
        expect(badClient.release).toHaveBeenCalledWith('bad-snapshot-2');
        h.source.dispose();
    });

    it.each([63, 64, 65])('validates the full composite length at %i characters', async length => {
        const h = harness(), name = 'x'.repeat(length - 'one-AnyView-'.length);
        h.snapshots.set('one', snapshot('one', 1, name));
        if (length > 64) {
            const context = await consume(h.source);
            expect(context.tools[`one-AnyView-${name}`]).toBeUndefined();
            expect(context.messages.some(message => String(message.content).includes('AOTUI_TOOL_NAME_INVALID'))).toBe(true);
            await context.release!();
        }
        else {
            const context = await consume(h.source);
            expect(context.tools[`one-AnyView-${name}`]).toBeDefined();
            await context.release!();
        }
        h.source.dispose();
    });

    it('uses the generic Desktop instruction verbatim by default without run_code or undelivered optional tool tutorials', async () => {
        vi.stubEnv('AOTUI_SYSTEM_INSTRUCTION_PATH', undefined);
        const h = harness(), context = await consume(h.source);
        expect(context.messages[0].content).toBe(DEFAULT_AOTUI_SYSTEM_INSTRUCTION);
        expect(String(context.messages[0].content)).not.toMatch(/run_code|\bimports\b|refs\.|system-inspect_ref|system-collapse_|system-expand_/);
        expect(context.tools.run_code?.description).toContain('imports');
        expect(context.tools.run_code?.description).toContain('refs.');
        await context.release!(); h.source.dispose();
    });
});

it('B4-T04 rejects a required system schema before adopting, and validates actual fixed Console input', async () => {
    const h = harness();
    try {
        const previous = await consume(h.source);
        const getter = vi.fn(() => 'console.log(1)');
        for (const [index, input] of [
            {}, { code: ' ' }, { code: 'x'.repeat(24 * 1024 + 1) },
            { code: 'console.log(1)', imports: null },
            { code: 'console.log(1)', imports: ['not-an-address'] },
            { code: 'console.log(1)', imports: ['$ref.one.workspace.valid'] },
            { code: 'console.log(1)', imports: Array(257).fill('one.workspace.valid') },
            { code: 'console.log(1)', reset: null },
            { code: 'console.log(1)', extra: false },
            Object.defineProperty({}, 'code', { get: getter, enumerable: true }),
        ].entries()) {
            expect(await previous.executeTool!('run_code', input, 'invalid-' + index)).toMatchObject({
                outcomeStatus: 'rejected', error: { code: 'CONSOLE_INVALID_INPUT' },
            });
        }
        expect(getter).not.toHaveBeenCalled();
        expect(h.clients[0]!.client.invoke).not.toHaveBeenCalled();
        await previous.release!();
        await expect(h.source.getContext({ label: 'restricted', check: schema => {
            const properties = (schema as { properties?: Record<string, unknown> }).properties;
            return properties && Object.hasOwn(properties, 'installation_id')
                ? { path: '$.properties.installation_id', reason: 'required control cannot be represented' } : undefined;
        }})).rejects.toMatchObject({ code: 'MODEL_TOOL_SCHEMA_UNSUPPORTED' });
        expect(h.adopt).toHaveBeenCalledTimes(1);
    } finally { await h.source.dispose(); }
});

it('measures multiple layouts and adopts the selected Tools from a single original observation', async () => {
    const h = harness([app('one')], { includeInstruction: false });
    const source = h.snapshots.get('one')!;
    h.snapshots.set('one', { ...source, views: [{ ...source.views[0]!,
        body: 'original body '.repeat(1000), toolIds: ['tool', 'bad'] }],
        tools: [...source.tools, { ...source.tools[0]!, id: 'bad', name: 'x'.repeat(80) }] });
    try {
        const prepared = await h.source.getContext();
        const client = h.clients[0]!.client;
        expect(client.observe).toHaveBeenCalledTimes(1);
        expect(client.release).not.toHaveBeenCalled();
        expect(prepared.tools).not.toHaveProperty(`one-AnyView-${'x'.repeat(80)}`);
        expect(prepared.messages.some(message => String(message.content).includes('AOTUI_TOOL_NAME_INVALID'))).toBe(true);
        const trial = await prepared.fitModelBudget!(async context => {
            const inputBytes = Buffer.byteLength(JSON.stringify(context.messages));
            return { method: 'utf8-bytes', inputBytes, estimated: inputBytes, safety: 0, inputLimit: 2800, outputReserved: 500 };
        }, false);
        expect(trial.context!.messages.some(message => String(message.content).includes('This View is open.'))).toBe(true);
        expect(client.observe).toHaveBeenCalledTimes(1);
        await trial.context!.adopt!();
        expect(client.observe).toHaveBeenCalledTimes(1);
        expect(h.adopt).toHaveBeenCalledTimes(1);
        await prepared.release!();
    } finally { await h.source.dispose(); }
});

it.each(['native', 'ptc'] as const)('explicit %s entrance preserves the original page grant and withholds the other route', async entrance => {
    const requested: ('native' | 'ptc')[] = [entrance];
    const h = harness([app('one')], { includeInstruction: false, toolEntrances: requested });
    // Host policy is copied once. Later mutation of the input array cannot widen it.
    requested.push(entrance === 'native' ? 'ptc' : 'native');
    try {
        const context = await consume(h.source);
        const name = 'one-AnyView-multi_open_file';
        expect(Object.hasOwn(context.tools, name)).toBe(entrance === 'native');
        expect(Object.hasOwn(context.tools, 'run_code')).toBe(entrance === 'ptc');
        expect(Boolean(consoleBindingsBlock(context))).toBe(entrance === 'ptc');
        expect(projectionViews(context)[0]).toContain('tools="multi_open_file"');
        expect(h.adopt.mock.calls.at(-1)?.[0].apps[0]?.views).toEqual([{ viewId: 'workspace', toolIds: ['tool'] }]);
        expect(context.tools[openApp]).toBeDefined();
        expect(context.tools[closeApp]).toBeDefined();
        // An unoffered route cannot dispatch even with a syntactically valid call.
        const withheld = entrance === 'native' ? 'run_code' : name;
        expect(await context.executeTool!(withheld, entrance === 'native' ? { code: '1' } : { args: {}, refSlots: [] }, 'withheld')).toBeUndefined();
        expect(h.clients[0]?.client.invoke).not.toHaveBeenCalled();
        if (entrance === 'native') {
            expect(await context.executeTool!(name, { args: {}, refSlots: [] }, 'native')).toMatchObject({ outcomeStatus: 'succeeded' });
            expect(h.clients[0]?.client.invoke).toHaveBeenCalledTimes(1);
        }
        await context.release!();
    } finally { await h.source.dispose(); }
});

it('rejects invalid explicit entrance policies and does not silently fall back from PTC-only', async () => {
    expect(() => harness([], { toolEntrances: [] })).toThrow(/Choose native, ptc, or both/);
    expect(() => harness([], { toolEntrances: ['native', 'native'] })).toThrow(/Choose native, ptc, or both/);
    expect(() => harness([], { toolEntrances: ['unexpected'] as never })).toThrow(/Choose native, ptc, or both/);
    const h = harness([app('one')], { includeInstruction: false, toolEntrances: ['ptc'] });
    const rejectConsole = {
        label: 'no-console-provider',
        check(schema: Record<string, unknown>) {
            const properties = schema.properties as Record<string, unknown> | undefined;
            return properties && 'code' in properties && 'imports' in properties
                ? { path: '$.properties.imports', reason: 'Console rejected by provider' } : undefined;
        },
    };
    try {
        await expect(h.source.getContext(rejectConsole)).rejects.toMatchObject({ code: 'MODEL_TOOL_SCHEMA_UNSUPPORTED' });
        expect(h.adopt).not.toHaveBeenCalled();
        const next = await consume(h.source);
        expect(next.tools.run_code).toBeDefined();
        expect(next.tools['one-AnyView-multi_open_file']).toBeUndefined();
        await next.release!();
    } finally { await h.source.dispose(); }
});

it('synchronizes dual-entrance business tool withdrawal for Native exclusions and Console 2nd-pass omissions while keeping Native when run_code is rejected', async () => {
    const h = harness([app('one')], { includeInstruction: false });
    const base = h.snapshots.get('one')!;
    const goodTool = { ...base.tools[0]!, id: 'good', name: 'good_op', inputSchema: {
        type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false,
    } };
    const nativeRejectedTool = { ...base.tools[0]!, id: 'native_bad', name: 'native_bad', inputSchema: {
        type: 'object', properties: { flag: { type: 'string', description: 'REJECT_ME' } }, required: ['flag'], additionalProperties: false,
    } };
    // prefixItems with items:false and wrong minItems is accepted by Native schema projection, but rejected by Console declarations!
    const consoleRejectedTool = { ...base.tools[0]!, id: 'console_bad', name: 'console_bad', inputSchema: {
        type: 'object', properties: { tuple: { type: 'array', items: false, prefixItems: [{ type: 'string' }], minItems: 0 } },
        required: ['tuple'], additionalProperties: false,
    } };
    h.snapshots.set('one', {
        ...base,
        views: [{ ...base.views[0]!, toolIds: ['good', 'native_bad', 'console_bad'] }],
        tools: [goodTool, nativeRejectedTool, consoleRejectedTool],
    });
    const customPolicy = {
        label: 'fixture-provider',
        check(schema: Record<string, unknown>) {
            const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
            const argsProps = props?.args?.properties as Record<string, Record<string, unknown>> | undefined;
            if (argsProps?.flag?.description?.toString().includes('REJECT_ME')) {
                return { path: '$.properties.args.properties.flag', reason: 'Rejected by fixture provider.' };
            }
            return undefined;
        },
    };
    try {
        // Dual-entrance: both native_bad (Native rejected) and console_bad (Console 2nd-pass omitted) withdraw from BOTH sides & XML!
        const dual = await h.source.getContext(customPolicy);
        expect(dual.tools.run_code).toBeDefined();
        expect(dual.tools['one-AnyView-good_op']).toBeDefined();
        expect(dual.tools['one-AnyView-native_bad']).toBeUndefined();
        expect(dual.tools['one-AnyView-console_bad']).toBeUndefined();
        const bindings = consoleBindingsBlock(dual) ?? '';
        expect(bindings).toContain('one-AnyView-good_op');
        expect(bindings).not.toContain('"one-AnyView-native_bad"(');
        expect(bindings).toContain('Program binding omitted for "one-AnyView-console_bad"');
        const viewMsg = projectionViews(dual)[0] ?? '';
        expect(viewMsg).toContain('tools="good_op"');
        const desktopMsg = desktopBlock(dual) ?? '';
        expect(desktopMsg).toContain('MODEL_TOOL_SCHEMA_UNSUPPORTED');
        expect(desktopMsg).toContain('CONSOLE_TOOL_SCHEMA_UNSUPPORTED');
        await dual.adopt!();
        expect(h.adopt.mock.calls.at(-1)?.[0].apps[0]?.views).toEqual([{ viewId: 'workspace', toolIds: ['good'] }]);
        await dual.release!();

        // Whole run_code rejected (e.g. OpenAI strict): round falls back to Native-only, keeping Native-valid tools (including console_bad!) alive.
        const noRunCodePolicy = {
            label: 'no-console-provider',
            check(schema: Record<string, unknown>) {
                const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
                if (props && 'code' in props && 'imports' in props) return { path: '$.properties.imports', reason: 'Optional imports rejected.' };
                const argsProps = props?.args?.properties as Record<string, Record<string, unknown>> | undefined;
                if (argsProps?.flag?.description?.toString().includes('REJECT_ME')) return { path: '$.properties.args.properties.flag', reason: 'Rejected by fixture provider.' };
                return undefined;
            },
        };
        const nativeOnly = await h.source.getContext(noRunCodePolicy);
        expect(nativeOnly.tools.run_code).toBeUndefined();
        expect(nativeOnly.tools['one-AnyView-good_op']).toBeDefined();
        expect(nativeOnly.tools['one-AnyView-console_bad']).toBeDefined();
        expect(nativeOnly.tools['one-AnyView-native_bad']).toBeUndefined();
        expect(extractBlocks(projectionText(nativeOnly), 'aotui_diagnostic').join('\n')).toContain('Optional imports rejected.');
        const nativeOnlyView = projectionViews(nativeOnly)[0] ?? '';
        expect(nativeOnlyView).toContain('tools="good_op,console_bad"');
        await nativeOnly.release!();
    } finally { await h.source.dispose(); }
});

describe('single projection contract (T06-T14, I07)', () => {
    it('orders ordinary Views by last content-change time after metadata, keeps desktop changes from reordering, and handles reopen as a new opening', async () => {
        const h = harness([app('one')], { includeInstruction: false });
        const base = snapshot('one');
        const makeView = (id: string, opening: string, body: string): ViewSnapshot => ({
            id, viewInstanceId: opening, type: 'AnyView', name: id, body, toolIds: [], canClose: true,
        });
        const viewOrder = (ctx: Awaited<ReturnType<SemanticAOTUIDrivenSource['getContext']>>) =>
            projectionViews(ctx).map(block => block.match(/view_id="([^"]+)"/)?.[1]);
        try {
            h.snapshots.set('one', { ...base, views: [makeView('a', 'a1', 'A v1'), makeView('b', 'b1', 'B v1'), makeView('c', 'c1', 'C v1')] });
            const t1 = await consume(h.source);
            const p1 = projectionText(t1);
            expect(p1.indexOf('</desktop>')).toBeLessThan(p1.indexOf('<view '));
            expect(viewOrder(t1)).toEqual(['a', 'b', 'c']);
            await t1.release!();

            // Identical content produces byte-identical projection
            const t1Repeat = await consume(h.source);
            expect(projectionText(t1Repeat)).toBe(p1);
            await t1Repeat.release!();

            // Update B -> [a, c, b]
            h.snapshots.set('one', { ...base, views: [makeView('a', 'a1', 'A v1'), makeView('b', 'b1', 'B v2'), makeView('c', 'c1', 'C v1')] });
            const t2 = await consume(h.source);
            expect(viewOrder(t2)).toEqual(['a', 'c', 'b']);
            await t2.release!();

            // Unrelated Desktop change (adding a registered app) does NOT reorder Views
            h.installed.push(app('pending_other', 'registered'));
            const t3 = await consume(h.source);
            expect(viewOrder(t3)).toEqual(['a', 'c', 'b']);
            await t3.release!();

            // Close C -> [a, b]; reopen C with new viewInstanceId -> [a, b, c] at tail
            h.snapshots.set('one', { ...base, views: [makeView('a', 'a1', 'A v1'), makeView('b', 'b1', 'B v2')] });
            const t4 = await consume(h.source);
            expect(viewOrder(t4)).toEqual(['a', 'b']);
            await t4.release!();

            h.snapshots.set('one', { ...base, views: [makeView('a', 'a1', 'A v1'), makeView('b', 'b1', 'B v2'), makeView('c', 'c2', 'C v1')] });
            const t5 = await consume(h.source);
            expect(viewOrder(t5)).toEqual(['a', 'b', 'c']);
            await t5.release!();
        } finally { await h.source.dispose(); }
    });

    it('preserves ordinary View recency order across a managementOnly recovery turn (B, A -> managementOnly -> B, A)', async () => {
        const h = harness([app('one')], { includeInstruction: false });
        const base = snapshot('one');
        const makeView = (id: string, opening: string, body: string): ViewSnapshot => ({
            id, viewInstanceId: opening, type: 'AnyView', name: id, body, toolIds: [], canClose: true,
        });
        const viewOrder = (ctx: Awaited<ReturnType<SemanticAOTUIDrivenSource['getContext']>>) =>
            projectionViews(ctx).map(block => block.match(/view_id="([^"]+)"/)?.[1]);
        try {
            // Initial catalog order: A then B
            h.snapshots.set('one', { ...base, views: [makeView('a', 'a1', 'A v1'), makeView('b', 'b1', 'B v1')] });
            const t1 = await consume(h.source);
            expect(viewOrder(t1)).toEqual(['a', 'b']);
            await t1.release!();

            // Update A -> recency order becomes [b, a]
            h.snapshots.set('one', { ...base, views: [makeView('a', 'a1', 'A v2'), makeView('b', 'b1', 'B v1')] });
            const t2 = await consume(h.source);
            expect(viewOrder(t2)).toEqual(['b', 'a']);
            await t2.release!();

            // Trigger managementOnly budget recovery and adopt it
            const overBudget = await h.source.getContext();
            const plan = await overBudget.fitModelBudget!(async ctx => {
                const estimated = ctx.managementOnly ? 100 : 10_000;
                return { method: 'utf8-bytes', inputBytes: estimated, estimated, safety: 0, inputLimit: 500, outputReserved: 100 };
            }, false);
            expect(plan.context?.managementOnly).toBe(true);
            expect(projectionViews(plan.context!)).toHaveLength(0);
            await plan.context!.adopt!();
            await overBudget.release!();

            // Return to normal without changing A or B -> recency order MUST stay [b, a], NOT revert to [a, b]
            const t3 = await consume(h.source);
            expect(viewOrder(t3)).toEqual(['b', 'a']);
            await t3.release!();
        } finally { await h.source.dispose(); }
    });

    it('keeps a first-time static View downgraded to hint inside Projection without freezing until its body is adopted', async () => {
        const h = harness([app('one')], { includeInstruction: false });
        const base = snapshot('one');
        const hugeGuide: ViewSnapshot = {
            id: 'guide', viewInstanceId: 'g1', type: 'Guide', name: 'Guide',
            body: 'Static guide content '.repeat(400), static: true, toolIds: [], canClose: false,
        };
        try {
            h.snapshots.set('one', { ...base, views: [hugeGuide] });
            const full = await h.source.getContext();
            const fitted = await full.fitModelBudget!(async ctx => {
                const inputBytes = Buffer.byteLength(JSON.stringify(ctx.messages));
                return { method: 'utf8-bytes', inputBytes, estimated: inputBytes, safety: 0, inputLimit: 2500, outputReserved: 200 };
            }, false);
            expect(fitted.context?.managementOnly).toBeUndefined();
            expect(fitted.context!.messages.filter(m => m.region === 'static')).toHaveLength(0);
            expect(projectionViews(fitted.context!)[0]).toContain('This View is open.');
            await fitted.context!.adopt!();
            await full.release!();

            // Subsequent turn with enough budget adopts full body -> freezes into Static and leaves Projection
            const restored = await consume(h.source);
            const staticMsgs = restored.messages.filter(m => m.region === 'static');
            expect(staticMsgs).toHaveLength(1);
            expect(staticMsgs[0]!.content).toContain('Static guide content');
            expect(projectionViews(restored)).toHaveLength(0);
            await restored.release!();

            // Next turn keeps Static once and never duplicates it into Projection
            const steady = await consume(h.source);
            expect(steady.messages.filter(m => m.region === 'static')).toHaveLength(1);
            expect(projectionViews(steady)).toHaveLength(0);
            await steady.release!();
        } finally { await h.source.dispose(); }
    });

    it('escapes XML breakout sequences in Console bindings, diagnostics, and Views without double-escaping valid markup', async () => {
        const h = harness([app('one')], { includeInstruction: false });
        const base = snapshot('one');
        const trickySchema = {
            type: 'object',
            properties: {
                tag: { const: '</console_bindings></aotui_projection><script>&' },
            },
            required: ['tag'],
            additionalProperties: false,
        };
        h.snapshots.set('one', {
            ...base,
            views: [{ ...base.views[0]!, body: 'Literal </view></aotui_projection> & `code` <T>' }],
            tools: [{ ...base.tools[0]!, inputSchema: trickySchema }],
        });
        try {
            const ctx = await consume(h.source);
            const text = projectionText(ctx);
            expect(text.match(/<\/aotui_projection>/g)).toHaveLength(1);
            expect(text.match(/<\/console_bindings>/g)).toHaveLength(1);
            expect(text.match(/<\/view>/g)).toHaveLength(1);
            expect(text).toContain('&lt;/console_bindings&gt;&lt;/aotui_projection&gt;&lt;script&gt;&amp;');
            expect(text).toContain('Literal &lt;/view&gt;&lt;/aotui_projection&gt; &amp; `code` &lt;T&gt;');
            expect(text).not.toContain('&amp;lt;');
            await ctx.release!();
        } finally { await h.source.dispose(); }
    });

    it('renders Attention inside Projection metadata ordered by event time, consumes only on adopt, and explains managementOnly restrictions', async () => {
        const h = harness([app('alpha'), app('beta')], { includeInstruction: false });
        const unsubscribe = h.source.onUpdate(() => {});
        try {
            // Emit beta (t=200) then alpha (t=100) -> Projection must order alpha before beta, and both before Views
            const emit = (signal: UpdateSignal) => { for (const listener of h.updates) listener(signal); };
            emit({ appId: 'beta' as AppID, instanceId: 'beta-instance', reason: 'attention_requested', timestamp: 200 });
            emit({ appId: 'alpha' as AppID, instanceId: 'alpha-instance', reason: 'attention_requested', timestamp: 100 });

            // Unadopted trial must NOT consume pendingAttention
            const trial = await h.source.getContext();
            const trialText = projectionText(trial);
            const attentions = extractBlocks(trialText, 'aotui_attention');
            expect(attentions).toHaveLength(2);
            expect(attentions[0]).toContain('app_id="alpha"');
            expect(attentions[1]).toContain('app_id="beta"');
            expect(attentions[0]).toContain('Read its latest View.');
            expect(trialText.indexOf(attentions[1]!)).toBeLessThan(trialText.indexOf('<view '));
            expect(trial.messages.every(m => m.region !== ('request' as any))).toBe(true);
            await trial.release!();

            // Adopted managementOnly renders restricted wording and consumes those attention events
            const overBudget = await h.source.getContext();
            const mgmt = await overBudget.fitModelBudget!(async ctx => {
                const estimated = ctx.managementOnly ? 100 : 10_000;
                return { method: 'utf8-bytes', inputBytes: estimated, estimated, safety: 0, inputLimit: 500, outputReserved: 100 };
            }, false);
            const mgmtAttentions = extractBlocks(projectionText(mgmt.context!), 'aotui_attention');
            expect(mgmtAttentions).toHaveLength(2);
            expect(mgmtAttentions[0]).toContain('View bodies are unavailable in this management-only request');
            await mgmt.context!.adopt!();
            await overBudget.release!();

            // Next turn has no stale attention
            const after = await consume(h.source);
            expect(extractBlocks(projectionText(after), 'aotui_attention')).toHaveLength(0);
            await after.release!();
        } finally {
            unsubscribe();
            await h.source.dispose();
        }
    });

    it('keeps Console bindings when Apps are disabled and handles disabled Console cleanly without empty Desktop', async () => {
        const h = harness([app('one')], { includeInstruction: false });
        try {
            h.source.setAppsEnabled(false);
            const consoleOnly = await h.source.getContext();
            expect(consoleOnly.tools.run_code).toBeDefined();
            expect(desktopBlock(consoleOnly)).toBeUndefined();
            expect(consoleBindingsBlock(consoleOnly)).toBeDefined();
            expect(projectionViews(consoleOnly)).toHaveLength(0);
            await consoleOnly.release!();

            const noConsolePolicy = {
                label: 'no-console',
                check: () => ({ path: '$.properties.code', reason: 'disabled' }),
            };
            const empty = await h.source.getContext(noConsolePolicy);
            expect(desktopBlock(empty)).toBeUndefined();
            expect(consoleBindingsBlock(empty)).toBeUndefined();
            expect(extractBlocks(projectionText(empty), 'aotui_diagnostic')).toHaveLength(1);
            await empty.release!();
        } finally { await h.source.dispose(); }
    });

    it('returns root valueSchema and parsed path from system-inspect_ref in schema mode', async () => {
        const h = harness([app('one')], { includeInstruction: false });
        const source = snapshot('one');
        const rootSchema = { type: 'object', properties: { nested: { type: 'string' } }, required: ['nested'], additionalProperties: false };
        h.snapshots.set('one', {
            ...source,
            refs: [{ viewId: 'workspace', refId: 'doc', valueSchema: rootSchema }],
        });
        const origBeginTurn = h.desktop.beginTurn.getMockImplementation()!;
        h.desktop.beginTurn.mockImplementation(() => {
            const turn = origBeginTurn();
            turn.inspectRef = () => ({ status: 'ready', schema: rootSchema, path: ['nested'] });
            return turn;
        });
        try {
            const context = await consume(h.source);
            const result = await context.executeTool!('system-inspect_ref', { address: 'one.workspace.doc.nested', mode: 'schema' }, 'inspect-b2');
            expect(result).toMatchObject({
                outcomeStatus: 'succeeded',
                result: { schema: rootSchema, path: ['nested'] },
            });
            await context.release!();
        } finally { await h.source.dispose(); }
    });

    it('records Console call identity before entering a synchronously reentrant host executor', async () => {
        let calls = 0;
        let context: Awaited<ReturnType<typeof consume>> | undefined;
        let sameReplay: ReturnType<NonNullable<Awaited<ReturnType<typeof consume>>['executeTool']>> | undefined;
        let conflictReplay: ReturnType<NonNullable<Awaited<ReturnType<typeof consume>>['executeTool']>> | undefined;
        const input = { code: '1' };
        const consoleExecutor = Object.assign(async () => {
            const callNumber = ++calls;
            if (callNumber === 1) {
                sameReplay = context!.executeTool!('run_code', input, 'same-call');
                conflictReplay = context!.executeTool!('run_code', { code: '2' }, 'same-call');
            }
            return { output: [String(callNumber)] };
        }, { mode: 'scoped' as const, async dispose() {} });
        const h = harness([app('one')], { includeInstruction: false, consoleExecutor });
        try {
            context = await consume(h.source);
            const first = await context.executeTool!('run_code', input, 'same-call');
            const duplicate = await sameReplay!;
            const conflict = await conflictReplay!;
            const later = await context.executeTool!('run_code', input, 'same-call');
            expect(calls).toBe(1);
            expect(first).toMatchObject({ outcomeStatus: 'succeeded', result: { output: ['1'] } });
            for (const result of [duplicate, conflict, later]) {
                expect(result).toMatchObject({ outcomeStatus: 'rejected', error: { code: 'CONSOLE_ALREADY_EXECUTED' } });
            }
            await context.release!();
        } finally { await h.source.dispose(); }
    });

    it('charges only admitted Console parents and keeps a failed program marked for its original Turn', async () => {
        const executor = Object.assign(vi.fn(async ({ code }: { code: string }) => {
            if (code === 'fail') throw new Error('executor lost');
            return { output: ['calculated'] };
        }), { mode: 'scoped' as const, reset() {}, async dispose() {} });
        const h = harness([app('one')], { includeInstruction: false, consoleExecutor: executor });
        const create = h.desktop.beginTurn.getMockImplementation()!;
        h.desktop.beginTurn.mockImplementation(() => {
            const turn = create();
            turn.readRefs = addresses => addresses.length ?
                { status: 'rejected', issue: { code: 'REF_NOT_VISIBLE', message: 'Choose a selected Ref.' } } :
                { status: 'ready', refs: [] };
            return turn;
        });
        try {
            const first = await consume(h.source);
            const run = (id: string, input: unknown = { code: '1' }) => first.executeTool!('run_code', input, id);
            await expect(run('call-0', { code: '' })).resolves.toMatchObject({ error: { code: 'CONSOLE_INVALID_INPUT' } });
            await expect(run('call-0', { code: '1', imports: ['one.workspace.doc'] }))
                .resolves.toMatchObject({ error: { code: 'REF_NOT_VISIBLE' } });
            expect(executor).not.toHaveBeenCalled();
            await expect(run('call-0', { code: 'fail' })).resolves.toMatchObject({ error: { code: 'CONSOLE_UNAVAILABLE' } });
            for (let index = 1; index < 16; index++) {
                await expect(run('call-' + index)).resolves.toMatchObject({
                    outcomeStatus: 'succeeded', result: { output: ['calculated'], subcalls: [] },
                });
            }
            await expect(run('call-16')).resolves.toMatchObject({ error: { code: 'CONSOLE_CALL_CAPACITY' } });
            await expect(run('call-0')).resolves.toMatchObject({ error: { code: 'CONSOLE_ALREADY_EXECUTED' } });
            expect(executor).toHaveBeenCalledTimes(16);
            expect(h.clients[0].client.invoke).not.toHaveBeenCalled();
            await first.release!();
            const next = await consume(h.source);
            await expect(next.executeTool!('run_code', { code: '1' }, 'call-0'))
                .resolves.toMatchObject({ outcomeStatus: 'succeeded' });
            expect(executor).toHaveBeenCalledTimes(17);
        } finally { await h.source.dispose(); }
    });

    it('attaches trusted outer scope and deep-frozen subcalls on run() return while omitting them on pre-admission rejections', async () => {
        const executor = Object.assign(async ({ code, invoke }: {
            code: string;
            invoke(name: string, args: Record<string, unknown>, slot: number, signal: AbortSignal): Promise<unknown>;
        }) => {
            const ac = new AbortController();
            await invoke('one-AnyView-multi_open_file', { args: {} }, 1, ac.signal);
            await invoke('one-AnyView-multi_open_file', { args: {} }, 2, ac.signal);
            if (code === 'fail') {
                return { output: ['before fail'], scope: 'retained' as const, error: { code: 'CONSOLE_PROGRAM_FAILED', message: 'boom' } };
            }
            return { output: ['caught'], scope: 'retained' as const };
        }, { mode: 'scoped' as const, async dispose() {} });
        const h = harness([app('one')], { includeInstruction: false, consoleExecutor: executor });
        try {
            const ctx = await consume(h.source);
            const preRejected = await ctx.executeTool!('run_code', { code: '' }, 'pre-reject');
            expect(preRejected).toMatchObject({ outcomeStatus: 'rejected', error: { code: 'CONSOLE_INVALID_INPUT' } });
            expect(preRejected?.scope).toBeUndefined();
            expect(preRejected?.subcalls).toBeUndefined();

            const okRes = await ctx.executeTool!('run_code', { code: 'ok' }, 'run-ok');
            expect(okRes?.outcomeStatus).toBe('succeeded');
            expect(okRes?.scope).toBe('retained');
            expect(okRes?.subcalls).toHaveLength(2);
            expect(okRes?.subcalls?.[0]?.invocationId).not.toBe(okRes?.subcalls?.[1]?.invocationId);
            expect(okRes?.subcalls?.map(c => c.toolName)).toEqual(['one-AnyView-multi_open_file', 'one-AnyView-multi_open_file']);
            expect(Object.isFrozen(okRes?.subcalls)).toBe(true);
            expect(Object.isFrozen(okRes?.subcalls?.[0])).toBe(true);

            const failRes = await ctx.executeTool!('run_code', { code: 'fail' }, 'run-fail');
            expect(failRes?.outcomeStatus).toBe('failed');
            expect(failRes?.scope).toBe('retained');
            expect(failRes?.subcalls).toHaveLength(2);
            expect(failRes?.subcalls?.[0]?.invocationId).not.toBe(failRes?.subcalls?.[1]?.invocationId);
            await ctx.release!();
        } finally { await h.source.dispose(); }
    });
});
