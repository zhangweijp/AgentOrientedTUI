import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { createRuntime, type AppDiscoveryInfo, type AppObservation, type IDesktop,
    type JsonObject, type RunningApp, type Turn } from '../index.js';
import { adoptPresentation, projectDesktop, type BoundPresentation, type StandardInvocationResult } from './index.js';

const command = ['python3', '-B', fileURLToPath(new URL('../../examples/python-files.py', import.meta.url))];

async function withFiles(run: (desktop: IDesktop, folder: string) => Promise<void>) {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-standard-host-'));
    const runtime = createRuntime();
    try {
        await Promise.all([writeFile(join(folder, 'A.txt'), 'Alpha'), writeFile(join(folder, 'B.txt'), 'Bravo')]);
        const desktop = await runtime.createDesktop();
        for (const installationId of ['alpha', 'beta'])
            desktop.registerApp({ installationId, name: 'python_files', command, config: { folder } });
        await run(desktop, folder);
    } finally {
        try { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
        finally { await rm(folder, { recursive: true, force: true }); }
    }
}

const catalogFor = (desktop: IDesktop) => desktop.listApps().map(app => ({ app }));
const identityOf = ({ appId, instanceId }: RunningApp) => ({ appId, instanceId });

it('keeps original management targets through adoption and reentrant allowApp', async () => {
    await withFiles(async (desktop, folder) => {
        const replace = () => {
            desktop.unregisterApp('alpha');
            desktop.registerApp({ installationId: 'alpha', name: 'python_files', command, config: { folder } });
        };
        const other = await desktop.openApp('beta');
        const { turn } = await observation(desktop, other);
        const plan = () => projectDesktop({ turn, apps: [identityOf(other)], catalog: catalogFor(desktop), capabilities: [] });
        const original = plan();
        expect(adoptPresentation(desktop, turn, original, { allowApp: entry => {
            if (entry.installationId === 'alpha') replace();
            return true;
        } })).toMatchObject({ status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID' } });
        expect(adoptPresentation(desktop, turn, original)).toMatchObject({ status: 'rejected' });
        let replaceOnCall = false;
        const binding = adopted(desktop, turn, plan(), () => {
            if (replaceOnCall) replace();
            return true;
        });
        replaceOnCall = true;
        expect(await binding.invokeNative('system-open_app', { installation_id: 'alpha' }, 'old'))
            .toMatchObject({ kind: 'rejected', issue: { code: 'APP_STATE_CHANGED' } });
        expect(turn.isCurrent).toBe(true);
        expect(await other.preview()).toMatchObject({ status: 'previewed' });
        expect(desktop.listApps().find(app => app.installationId === 'alpha')).toMatchObject({ status: 'registered' });

        expect(turn.release()).toEqual([]);
        const next = await observation(desktop, other);
        const current = adopted(desktop, next.turn, projectDesktop({
            turn: next.turn, apps: [identityOf(other)], catalog: catalogFor(desktop), capabilities: [],
        }));
        expect(await current.invokeNative('system-open_app', { installation_id: 'alpha' }, 'new'))
            .toMatchObject({ kind: 'openApp' });
    });
});

it('shares startup with a Host open of the original registration during allowApp', async () => {
    await withFiles(async desktop => {
        const turn = desktop.beginTurn();
        expect(await turn.observe([])).toEqual({ status: 'observed', apps: [] });
        const plan = projectDesktop({ turn, apps: [], catalog: catalogFor(desktop), capabilities: [] });
        let startDuringCall = false;
        let hostOpen: Promise<RunningApp> | undefined;
        const binding = adopted(desktop, turn, plan, () => {
            if (startDuringCall) {
                startDuringCall = false;
                hostOpen = desktop.openApp('alpha');
            }
            return true;
        });

        startDuringCall = true;
        const nativeOpen = binding.invokeNative('system-open_app', { installation_id: 'alpha' }, 'raced');
        const [opened, app] = await Promise.all([nativeOpen, hostOpen]);
        expect(app).toMatchObject({ appId: 'python_files' });
        expect(opened).toMatchObject({ kind: 'openApp', result: { appId: app?.appId, instanceId: app?.instanceId } });
        expect(turn.isCurrent).toBe(true);
        expect(desktop.listApps().map(app => app.status)).toEqual(['running', 'registered']);
    });
});

it('returns only the original running owner for a repeated system open', async () => {
    await withFiles(async desktop => {
        const signals: string[] = [];
        desktop.output.subscribe(signal => {
            if (signal.reason === 'app_opened') signals.push(signal.instanceId);
        });
        const turn = desktop.beginTurn();
        await expect(turn.observe([])).resolves.toEqual({ status: 'observed', apps: [] });
        const plan = projectDesktop({ turn, apps: [], catalog: catalogFor(desktop), capabilities: [] });
        const pendingHostOpen = desktop.openApp('alpha');
        const binding = adopted(desktop, turn, plan);
        const open = (installationId: string, id: string) =>
            binding.invokeNative('system-open_app', { installation_id: installationId }, id);
        const [first, duplicate, owner] = await Promise.all([open('alpha', 'one'), open('alpha', 'one'), pendingHostOpen]);
        expect(first).toEqual({ kind: 'openApp', result: owner });
        expect(duplicate).toEqual(first);
        expect(await desktop.openApp('alpha')).toBe(owner);
        expect(signals).toEqual([owner.instanceId]);
        expect(await open('beta', 'one')).toMatchObject({ kind: 'rejected', issue: { code: 'INVOCATION_ID_CONFLICT' } });

        const closing = owner.beginClose();
        await expect(desktop.openApp('alpha')).rejects.toMatchObject({ code: 'LIFECYCLE_CONFLICT' });
        expect(await open('alpha', 'one')).toMatchObject({ kind: 'rejected', issue: { code: 'APP_STATE_CHANGED' } });
        await expect(closing.completion).resolves.toMatchObject({ resourcesReleased: true });
        expect(await open('alpha', 'one')).toMatchObject({ kind: 'rejected', issue: { code: 'APP_STATE_CHANGED' } });
        expect(desktop.listApps()[0]?.status).toBe('registered');
        const replacement = await open('alpha', 'two');
        if (replacement.kind !== 'openApp') throw Error(JSON.stringify(replacement));
        expect(replacement.result.instanceId).not.toBe(owner.instanceId);
        expect(await open('alpha', 'one')).toMatchObject({ kind: 'rejected', issue: { code: 'APP_STATE_CHANGED' } });
        expect(signals).toEqual([owner.instanceId, replacement.result.instanceId]);
    });
});

it('checks the original application state again after a repeated system open consults the Host', async () => {
    await withFiles(async desktop => {
        const turn = desktop.beginTurn();
        await turn.observe([]);
        const plan = projectDesktop({ turn, apps: [], catalog: catalogFor(desktop), capabilities: [] });
        let closeWhenChecked: RunningApp | undefined;
        const binding = adopted(desktop, turn, plan, () => {
            closeWhenChecked?.beginClose();
            return true;
        });
        const open = () => binding.invokeNative('system-open_app', { installation_id: 'alpha' }, 'one');
        const original = await open();
        if (original.kind !== 'openApp') throw Error(JSON.stringify(original));
        closeWhenChecked = original.result;
        expect(await open()).toMatchObject({ kind: 'rejected', issue: { code: 'APP_STATE_CHANGED' } });
        await expect(original.result.beginClose().completion).resolves.toMatchObject({ resourcesReleased: true });
        expect(desktop.listApps()[0]?.status).toBe('registered');
    });
});

function adopted(desktop: IDesktop, turn: Turn<never>, plan: ReturnType<typeof projectDesktop>,
    allowApp: (entry: AppDiscoveryInfo) => boolean = () => true): BoundPresentation {
    const result = adoptPresentation(desktop, turn, plan, { allowApp });
    if (result.status === 'rejected') throw Error(JSON.stringify(result.issue));
    expect(result.cleanupIssues).toEqual([]);
    return result;
}

async function observation(desktop: IDesktop, app: RunningApp): Promise<{ turn: Turn<RunningApp>; sample: AppObservation }> {
    const turn = desktop.beginTurn();
    const observed = await turn.observe([app]);
    if (observed.status !== 'observed' || observed.apps[0]?.status !== 'observed') throw Error(JSON.stringify(observed));
    return { turn, sample: observed.apps[0].observation };
}

function completed(outcome: StandardInvocationResult) {
    expect(outcome).toMatchObject({ kind: 'invocation', result: { status: 'completed', admitted: true, result: { success: true } } });
    if (outcome.kind !== 'invocation' || outcome.result.status !== 'completed') throw Error(JSON.stringify(outcome));
    return outcome.result;
}

async function filesOpened(desktop: IDesktop, app: RunningApp) {
    const base = await observation(desktop, app);
    const initial = adopted(desktop, base.turn, projectDesktop({ ...base, apps: [identityOf(app)], catalog: catalogFor(desktop), capabilities: [] }));
    const open = `${app.appId}-directory-open_file`;
    const receiptA = completed(await initial.invokeNative(open, { args: { name: 'A.txt' } }, 'A.txt'));
    completed(await initial.invokeNative(open, { args: { name: 'B.txt' } }, 'B.txt'));
    expect(base.turn.release()).toEqual([]);
    return { ...await observation(desktop, app), receiptA };
}

it('checks the original Ref registration before and after allowApp', async () => {
    await withFiles(async (desktop, folder) => {
        const app = await desktop.openApp('alpha');
        const { turn, sample } = await filesOpened(desktop, app);
        const page = sample.views.find(view => view.name === 'B.txt')!;
        const inputs = { address: `${app.appId}.${page.id}.content`, mode: 'value' };
        const originalId = desktop.listApps().find(entry => entry.installationId === 'alpha')!.registrationId;
        const checkedIds: string[] = [];
        let replaceDuringRead = false;
        const plan = projectDesktop({ turn, apps: [identityOf(app)], catalog: catalogFor(desktop), capabilities: ['inspectRef'] });
        const binding = adopted(desktop, turn, plan, entry => {
            if (entry.installationId !== 'alpha') return true;
            checkedIds.push(entry.registrationId);
            if (replaceDuringRead) {
                replaceDuringRead = false;
                desktop.unregisterApp('alpha');
                desktop.registerApp({ installationId: 'alpha', name: 'python_files', command, config: { folder } });
            }
            return entry.registrationId === originalId;
        });
        expect((await desktop.beginCloseApp(app.appId, app.instanceId).completion).resourcesReleased).toBe(true);
        const inspect = (id: string) => binding.invokeNative('system-inspect_ref', inputs, id);
        const ready = { status: 'ready', value: 'Bravo' };
        expect(await inspect('closed-but-registered')).toEqual({ kind: 'inspectRef', result: ready });

        checkedIds.length = 0;
        replaceDuringRead = true;
        const changed = { kind: 'rejected', issue: { code: 'APP_STATE_CHANGED' } };
        expect(await inspect('replaced-during-policy')).toMatchObject(changed);
        const replacementId = desktop.listApps().find(entry => entry.installationId === 'alpha')!.registrationId;
        expect(replacementId).not.toBe(originalId);
        expect(await inspect('replaced-before-policy')).toMatchObject(changed);
        expect(checkedIds).toEqual([originalId]);
        expect(turn.inspectRef(inputs.address, 'value')).toEqual(ready);

        expect(turn.release()).toEqual([]);
        const next = desktop.beginTurn();
        expect(await next.observe([])).toEqual({ status: 'observed', apps: [] });
        const nextPlan = projectDesktop({ turn: next, apps: [], catalog: catalogFor(desktop), capabilities: [] });
        const current = adopted(desktop, next, nextPlan, entry => entry.installationId !== 'alpha' || entry.registrationId === replacementId);
        expect(await current.invokeNative('system-open_app', { installation_id: 'alpha' }, 'open-replacement'))
            .toMatchObject({ kind: 'openApp', result: { appId: app.appId } });
    });
});

it('binds the chosen candidate, shares per-page permissions across Native and PTC, and rejects unknown selection fields', async () => {
    await withFiles(async (desktop, folder) => {
        const turn = desktop.beginTurn();
        expect(await turn.observe([])).toEqual({ status: 'observed', apps: [] });
        const [alpha, beta] = catalogFor(desktop);
        const prepare = (catalog: typeof alpha[]) => projectDesktop({ turn, apps: [], catalog, capabilities: [] });
        const a = prepare([alpha!]), b = prepare([beta!]);
        expect(a.tools).toEqual(b.tools);
        expect(a.adoption.apps).toEqual(b.adoption.apps);
        const chosen = adopted(desktop, turn, a);
        const open = 'system-open_app';
        expect(await chosen.invokeNative(open, { installation_id: 'beta' }, 'start')).toMatchObject({
            kind: 'rejected', issue: { code: 'INVALID_APP_TARGET' },
        });
        const opened = await chosen.invokeNative(open, { installation_id: 'alpha' }, 'start');
        if (opened.kind !== 'openApp') throw Error(JSON.stringify(opened));
        expect(await chosen.invokeNative(open, { installation_id: 'alpha' }, 'start')).toEqual(opened);
        const app = opened.result;

        expect(turn.release()).toEqual([]);
        const { turn: current, sample, receiptA } = await filesOpened(desktop, app);
        const viewA = sample.views.find(view => view.name === 'A.txt')!, viewB = sample.views.find(view => view.name === 'B.txt')!;
        const choice = { ...identityOf(app), viewGrants: [{ viewId: viewB.id, toolIds: viewB.toolIds }] };
        expect(() => projectDesktop({
            turn: current,
            entrances: ['native', 'ptc'],
            apps: [{ ...choice, unexpected: true } as never],
            catalog: catalogFor(desktop), capabilities: ['inspectRef'],
        })).toThrow(expect.objectContaining({ code: 'TURN_SELECTION_INVALID', path: '$.apps[0].unexpected' }));

        const bOnly = projectDesktop({
            turn: current,
            entrances: ['native', 'ptc'],
            apps: [choice],
            catalog: catalogFor(desktop), capabilities: ['inspectRef'],
        });
        expect(bOnly.views.find(view => view.viewId === viewA.id)?.content).toContain('tools=""');
        expect(bOnly.views.find(view => view.viewId === viewB.id)?.content).toMatch(/tools="[^"]*\bedit\b/);
        expect(bOnly.tools.find(tool => tool.route)?.description).toBe(bOnly.ptcTools[0]?.description);
        expect(bOnly.tools.find(tool => tool.route)?.description).not.toContain('Receiving view_id');

        const invalidAdoption = {
            ...bOnly,
            adoption: {
                ...bOnly.adoption,
                apps: bOnly.adoption.apps.map(app => ({ ...app, views: app.views.map(view => ({ ...view, unexpected: true })) })),
            },
        };
        expect(adoptPresentation(desktop, current, invalidAdoption)).toMatchObject({
            status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID' },
        });
        // The same Preparing Turn can still adopt a valid unified selection.
        const bound = adopted(desktop, current, bOnly);
        const edit = `${app.appId}-file-edit`;
        const address = `${app.appId}.${viewA.id}.content`;
        // Both Native and PTC deny editing unauthorized A.txt, keeping A.txt untouched on disk.
        expect(await bound.invokeNative(edit, { view_id: viewA.id, args: { text: 'forbidden-native' } }, 'wrong-native')).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        expect(await bound.invokePtc(edit, { view_id: viewA.id, args: { text: 'forbidden-ptc' } }, 'wrong-console', 1)).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('Alpha');

        // Both Native and PTC succeed on authorized B.txt in the same Turn.
        const args = { view_id: viewB.id, args: { text: address }, refSlots: ['text'] };
        const locator = { appId: app.appId, instanceId: app.instanceId, turnId: current.id, invocationId: bound.deriveInvocationId('call_0') };
        const receipt = completed(await bound.invokeNative(edit, args, 'call_0'));
        expect(receipt).toMatchObject(locator);
        expect(await bound.invokeNative(edit, args, 'call_0')).toMatchObject({ kind: 'invocation', result: { status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } } });
        expect(await bound.invokeNative(edit, { ...args, args: { text: 'different' } }, 'call_0')).toMatchObject({
            kind: 'invocation', result: { status: 'rejected', issue: { code: 'INVOCATION_ALREADY_ADMITTED' } },
        });
        expect(await readFile(join(folder, 'B.txt'), 'utf8')).toBe('Alpha');

        // In the same Turn, PTC is also authorized on B.txt (reaches handler, which honestly detects stale file version) while A.txt stays denied.
        expect(await bound.invokePtc(edit, { view_id: viewB.id, args: { text: '$ref.literal' } }, 'call_0', 1)).toMatchObject({
            kind: 'invocation', result: { status: 'completed', admitted: true, result: { success: false } },
        });
        expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('Alpha');
        expect(await readFile(join(folder, 'B.txt'), 'utf8')).toBe('Alpha');

        // Refresh observation and verify PTC succeeds writing B.txt under the same B-only dual-entrance grant while A.txt remains denied on both entrances.
        expect(current.isCurrent).toBe(true);
        expect(receipt).toMatchObject(locator);
        expect(current.release()).toEqual([]);
        const refreshed = await observation(desktop, app);
        const refB = refreshed.sample.views.find(view => view.name === 'B.txt')!;
        const refA = refreshed.sample.views.find(view => view.name === 'A.txt')!;
        expect(adoptPresentation(desktop, refreshed.turn, bOnly)).toMatchObject({ status: 'rejected' });
        expect(adoptPresentation(desktop, refreshed.turn, { ...invalidAdoption, turn: refreshed.turn })).toMatchObject({
            status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID' },
        });
        expect(refreshed.turn.isCurrent).toBe(false);
        const refreshedPlan = projectDesktop({
            ...refreshed, entrances: ['native', 'ptc'],
            apps: [{ ...identityOf(app), viewGrants: [{ viewId: refB.id, toolIds: refB.toolIds }] }],
            catalog: catalogFor(desktop), capabilities: [],
        });
        const refreshedBound = adopted(desktop, refreshed.turn, refreshedPlan);
        expect(refreshedBound.deriveInvocationId('call_0')).not.toBe(locator.invocationId);
        expect(await bound.invokeNative(edit, args, 'call_0')).toMatchObject({ kind: 'rejected', issue: { code: 'TURN_NOT_ACTIVE' } });
        expect(await refreshedBound.invokeNative(edit, { view_id: refA.id, args: { text: 'no' } }, 'a-native')).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        expect(await refreshedBound.invokePtc(edit, { view_id: refA.id, args: { text: 'no' } }, 'a-ptc', 1)).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        completed(await refreshedBound.invokePtc(edit, { view_id: refB.id, args: { text: '$ref.literal' } }, 'call_0', 1));
        expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('Alpha');
        expect(await readFile(join(folder, 'B.txt'), 'utf8')).toBe('$ref.literal');

        // A denied adoption can be corrected in this Preparing Turn. Native adoption excludes PTC.
        expect(refreshed.turn.release()).toEqual([]);
        const next = await observation(desktop, app);
        const targetPlan = projectDesktop({ ...next, entrances: ['native'], apps: [identityOf(app)], catalog: catalogFor(desktop), capabilities: [] });
        expect(adoptPresentation(desktop, next.turn, targetPlan, { allowApp: () => false })).toMatchObject({ status: 'rejected' });
        expect(next.turn.isCurrent).toBe(false);
        const latest = adopted(desktop, next.turn, targetPlan);
        expect(await latest.invokePtc(edit, { view_id: viewB.id, args: { text: 'no-ptc' } }, 'ptc-disabled', 1)).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        next.turn.release();

        // Single-entrance PTC Turn rejects Native business calls while permitting PTC on granted views.
        const ptcOnlyObs = await observation(desktop, app);
        const ptcOnlyPlan = projectDesktop({ ...ptcOnlyObs, entrances: ['ptc'], apps: [identityOf(app)], catalog: catalogFor(desktop), capabilities: [] });
        const ptcBound = adopted(desktop, ptcOnlyObs.turn, ptcOnlyPlan);
        expect(await ptcBound.invokeNative(edit, { view_id: viewB.id, args: { text: 'no-native' } }, 'native-disabled')).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        completed(await ptcBound.invokePtc(edit, { view_id: viewB.id, args: { text: 'ptc-only-ok' } }, 'ptc-ok', 1));
        expect(await readFile(join(folder, 'B.txt'), 'utf8')).toBe('ptc-only-ok');
        expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('Alpha');
        ptcOnlyObs.turn.release();
    });
});

it('returns a pure local window transition with zero preview or new-turn calls while preserving opening revocation on business tools', async () => {
    await withFiles(async desktop => {
        const app = await desktop.openApp('alpha');
        let previewCalls = 0;
        let getRunningAppCalls = 0;
        let beginTurnCalls = 0;
        const spyDesktop = new Proxy(desktop, {
            get(target, prop) {
                if (prop === 'beginTurn') {
                    return () => {
                        beginTurnCalls += 1;
                        return target.beginTurn();
                    };
                }
                if (prop === 'getRunningApp') {
                    return (appId: Parameters<IDesktop['getRunningApp']>[0], instanceId: string) => {
                        getRunningAppCalls += 1;
                        const res = target.getRunningApp(appId, instanceId);
                        if (res.status !== 'ready') return res;
                        return {
                            status: 'ready' as const,
                            app: new Proxy(res.app, {
                                get(appTarget, appProp) {
                                    if (appProp === 'preview') {
                                        return (...args: Parameters<RunningApp['preview']>) => {
                                            previewCalls += 1;
                                            return appTarget.preview(...args);
                                        };
                                    }
                                    const val = Reflect.get(appTarget, appProp, appTarget);
                                    return typeof val === 'function' ? val.bind(appTarget) : val;
                                },
                            }),
                        };
                    };
                }
                const val = Reflect.get(target, prop, target);
                return typeof val === 'function' ? val.bind(target) : val;
            },
        });
        const folded = desktop.beginTurn();
        await folded.observe([]);
        const plan = projectDesktop({ turn: folded, apps: [], catalog: catalogFor(desktop).map(entry => ({
            ...entry, ...(entry.app.installationId === 'alpha' ? { expanded: false } : {}),
        })), capabilities: ['expand'] });
        const bound = adopted(spyDesktop, folded, plan);
        expect(await bound.invokeNative('system-expand_app', { app_id: app.appId }, 'expand', { windowState: { appCollapsed: true } }))
            .toEqual({ kind: 'windowTransition', action: 'expandApp', target: { installationId: 'alpha', appId: app.appId, instanceId: app.instanceId } });
        expect(previewCalls).toBe(0);
        expect(getRunningAppCalls).toBe(0);
        expect(beginTurnCalls).toBe(0);

        expect(folded.release()).toEqual([]);
        const { turn, sample } = await filesOpened(desktop, app);
        const page = sample.views.find(view => view.name === 'A.txt')!;
        const input = { app_id: app.appId, view_id: page.id };
        let allowed = true;
        const projected = projectDesktop({ turn, apps: [{ ...identityOf(app), layout: new Map([[page.viewInstanceId, { kind: 'collapsed' }]]) }],
            catalog: catalogFor(desktop), capabilities: ['expandView', 'closeView'] });
        const shown = adopted(spyDesktop, turn, projected, () => allowed);
        const options = { windowState: { appCollapsed: false, viewCollapsed: true } };
        expect(await shown.invokeNative('system-expand_view', input, 'expand', options)).toMatchObject({ kind: 'windowTransition',
            action: 'expandView', target: { installationId: 'alpha', viewId: page.id, viewInstanceId: page.viewInstanceId } });
        expect(await shown.invokeNative('system-expand_view', input, 'expand-conflict', { windowState: { appCollapsed: false, viewCollapsed: false } })).toMatchObject({
            kind: 'rejected', issue: { code: 'VIEW_STATE_CHANGED' },
        });
        allowed = false;
        expect(await shown.invokeNative('system-expand_view', input, 'expand', options)).toMatchObject({
            kind: 'rejected', issue: { code: 'APP_DISABLED' },
        });
        allowed = true;
        expect(await shown.invokeNative('system-close_view', input, 'missing-note')).toMatchObject({
            kind: 'rejected', issue: { code: 'INVALID_SYSTEM_INPUT', path: '$.retained_note' },
        });
        expect(await shown.invokeNative('system-close_view', { ...input, retained_note: '   ' }, 'blank-note')).toMatchObject({
            kind: 'rejected', issue: { code: 'INVALID_SYSTEM_INPUT', path: '$.retained_note' },
        });
        const closeInput = { ...input, retained_note: 'Done with A.txt' };
        expect(await shown.invokeNative('system-close_view', closeInput, 'close')).toMatchObject({
            kind: 'invocation', result: { status: 'completed' }, removal: 'unconfirmed',
        });
        completed(await shown.invokeNative(`${app.appId}-directory-open_file`, { args: { name: 'A.txt' } }, 'reopen'));
        // Window layout preference no longer calls app.preview(): it returns a transition keyed to the original viewInstanceId.
        expect(await shown.invokeNative('system-expand_view', input, 'expand-after-reopen', options)).toMatchObject({
            kind: 'windowTransition',
            action: 'expandView',
            target: { installationId: 'alpha', viewId: page.id, viewInstanceId: page.viewInstanceId },
        });
        expect(previewCalls).toBe(0);
        expect(getRunningAppCalls).toBe(0);
        expect(beginTurnCalls).toBe(0);
        // Business closeView on the old opening still rejects with VIEW_INSTANCE_REVOKED.
        expect(await shown.invokeNative('system-close_view', closeInput, 'close-stale')).toMatchObject({
            kind: 'invocation', result: { status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } },
        });
    });
});

it('resolves explicit Native cross-App nested slots and writes literal text unchanged', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-lt05-native-'));
    const sdkUrl = new URL('../../../sdk/dist/index.js', import.meta.url).href;
    const sourceModule = join(folder, 'source-app.mjs');
    const receiverModule = join(folder, 'receiver-app.mjs');
    const runApp = (code: string) => `
import { createInterface } from 'node:readline';
import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};
const app = ${code};
const receive = app.connect(packet => process.stdout.write(JSON.stringify(packet) + '\\n'));
createInterface({ input: process.stdin }).on('line', line => { if (line) receive(JSON.parse(line)); });
`;
    await writeFile(sourceModule, runApp(`createApp({ app_name: 'src_app', initialize(app) {
    const Page = defineViewType({ name: 'Page', id: 'page', multiplicity: 'single' });
    app.defineViewTypes([Page]);
    const res = app.publish(() => [Page.frame(({ ref }) => {
        ref('priority', 42, { schema: { type: 'integer' } });
        ref('record', { title: 'Hello', items: ['first', 'second'] }, {
            schema: { type: 'object', properties: { title: { type: 'string' }, items: { type: 'array', items: { type: 'string' } } }, required: ['title', 'items'], additionalProperties: false },
        });
        ref('badge', 'ok-badge', { schema: { type: 'string' } });
        ref('secret', 'private-val', { schema: { type: 'string' } });
        return { body: 'Source ready' };
    })]);
    if (!res.ok) throw new Error(res.issue.message);
} })`));
    await writeFile(receiverModule, runApp(`createApp({ app_name: 'dst_app', initialize(app) {
    const Editor = defineViewType({ name: 'Editor', id: 'editor', multiplicity: 'single', tools: {
        apply: {
            description: 'Apply Native LT-05 inputs',
            inputSchema: {
                type: 'object',
                properties: {
                    priority: { type: 'integer' },
                    text: { type: 'string' },
                    bounded: { type: 'string', maxLength: 6 },
                    tags: { type: 'array', items: { type: 'string' } },
                    payload: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'], additionalProperties: false },
                    badge: { type: 'string' },
                },
                required: ['priority', 'text'],
                additionalProperties: false,
            },
            execute({ input }) { return { success: true, data: { input, priorityType: typeof input.priority } }; },
        },
    } });
    app.defineViewTypes([Editor]);
    const res = app.publish(() => [Editor.frame({ body: 'Editor ready' })]);
    if (!res.ok) throw new Error(res.issue.message);
} })`));
    const runtime = createRuntime();
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'src', name: 'src_app', command: [process.execPath, sourceModule] });
        desktop.registerApp({ installationId: 'dst', name: 'dst_app', command: [process.execPath, receiverModule] });
        const src = await desktop.openApp('src');
        const dst = await desktop.openApp('dst');
        const turn = desktop.beginTurn();
        const observed = await turn.observe([src, dst]);
        if (observed.status !== 'observed') throw Error(JSON.stringify(observed));
        const plan = projectDesktop({ turn, apps: [identityOf(src), identityOf(dst)], catalog: catalogFor(desktop), capabilities: ['inspectRef'] });
        const toolName = `${dst.appId}-Editor-apply`;
        const projectedTool = plan.tools.find(tool => tool.name === toolName)!;
        const argsSchema = (projectedTool.inputSchema.properties as JsonObject).args as JsonObject;
        const props = argsSchema.properties as Record<string, Record<string, unknown>>;
        expect(props.text).toEqual({ type: 'string' });
        expect(projectedTool.inputSchema.required).toEqual(['args', 'refSlots']);
        expect((props.bounded?.anyOf as Array<{ maxLength?: number }>)?.[0]?.maxLength).toBe(6);
        if (plan.status !== 'ready') throw Error('Expected ready presentation');
        const bound = adopted(desktop, turn, { ...plan, adoption: { ...plan.adoption,
            apps: plan.adoption.apps.map(app => app.appId === src.appId ? {
                ...app, refs: app.refs.map(ref => ref.refId === 'secret' ? { ...ref, consumers: [] } : ref),
            } : app),
        } });

        // Explicit fields and deeply nested slots use the same adopted source.
        const ok = completed(await bound.invokeNative(toolName, { args: {
            priority: `${src.appId}.page.priority`,
            text: '$$$ref.literal',
            bounded: '$ref.x',
            tags: ['plain', '$$ref.item', `${src.appId}.page.record.items[1]`],
            payload: { note: `${src.appId}.page.record.title` },
            badge: `${src.appId}.page.badge`,
        }, refSlots: ['priority', 'tags[2]', 'payload.note', 'badge'] }, 'lt05-ok'));
        expect(ok.result.data).toEqual({
            priorityType: 'number',
            input: {
                priority: 42,
                text: '$$$ref.literal',
                bounded: '$ref.x',
                tags: ['plain', '$$ref.item', 'second'],
                payload: { note: 'Hello' },
                badge: 'ok-badge',
            },
        });

        // The final business value still has the declared length bound.
        expect(await bound.invokeNative(toolName, { args: {
            priority: 1, text: 'ok', bounded: '1234567',
        } }, 'lt05-too-long')).toMatchObject({
            kind: 'invocation', result: { status: 'rejected', admitted: false, issue: { code: 'TOOL_INVALID_ARGS' } },
        });

        // A selected value remains readable while its explicit transfer is restricted.
        expect(await bound.invokeNative(toolName, { args: {
            priority: 1, text: `${src.appId}.page.secret`,
        }, refSlots: ['text'] }, 'lt05-private')).toMatchObject({
            kind: 'invocation', result: { status: 'rejected', admitted: false, issue: { code: 'REF_NOT_VISIBLE' } },
        });
        expect(turn.inspectRef(`${src.appId}.page.secret`, 'value')).toEqual({ status: 'ready', value: 'private-val' });
        turn.release();
    } finally {
        try { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
        finally { await rm(folder, { recursive: true, force: true }); }
    }
});
