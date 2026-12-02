import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createRuntime, type AppObservation, type IDesktop, type InvocationContext, type RunningApp, type Turn } from '../index.js';
import { adoptPresentation, projectDesktop, type BoundPresentation, type StandardInvocationResult } from './index.js';

const command = ['python3', '-B', fileURLToPath(new URL('../../examples/python-files.py', import.meta.url))];

async function withFiles(run: (desktop: IDesktop, folder: string, calls: InvocationContext[]) => Promise<void>) {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-standard-host-'));
    const runtime = createRuntime();
    try {
        await Promise.all([writeFile(join(folder, 'A.txt'), 'Alpha'), writeFile(join(folder, 'B.txt'), 'Bravo')]);
        const calls: InvocationContext[] = [];
        const desktop = await runtime.createDesktop({ policyForApp: () => ({
            project: ({ source }) => ({ views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
                refs: Object.values(source.refs).map(ref => ({ viewId: ref.ownerViewId, refId: ref.id })),
                closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
            }),
            authorize: input => { calls.push(input); return true; }, canReadReceipt: () => true,
        }) });
        for (const installationId of ['alpha', 'beta'])
            desktop.registerApp({ installationId, name: 'python_files', command, config: { folder } });
        await run(desktop, folder, calls);
    } finally {
        try { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
        finally { await rm(folder, { recursive: true, force: true }); }
    }
}

const catalogFor = (desktop: IDesktop) => desktop.listApps().map(app => ({ app }));

function adopted(desktop: IDesktop, turn: Turn<never>, plan: ReturnType<typeof projectDesktop>, allowApp = () => true): BoundPresentation {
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
    const initial = adopted(desktop, base.turn, projectDesktop({ ...base, apps: [app], catalog: catalogFor(desktop), capabilities: [] }));
    const open = `${app.appId}-directory-open_file`;
    for (const name of ['A.txt', 'B.txt']) completed(await initial.invokeNative(open, { name }, name));
    return observation(desktop, app);
}

it('binds the chosen candidate, keeps entrance receivers separate, and derives receipt IDs per Turn', async () => {
    await withFiles(async (desktop, folder, calls) => {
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

        const { turn: current, sample } = await filesOpened(desktop, app);
        const viewA = sample.views.find(view => view.name === 'A.txt')!, viewB = sample.views.find(view => view.name === 'B.txt')!;
        const choice = (first: typeof viewA, second: typeof viewB) => projectDesktop({ turn: current,
            apps: [{ ...app, nativeViews: [{ viewId: first.id, toolIds: first.toolIds }], ptcViews: [{ viewId: second.id, toolIds: second.toolIds }] }],
            catalog: catalogFor(desktop), capabilities: ['inspectRef'],
        });
        const left = choice(viewA, viewB);
        choice(viewB, viewA);
        const bound = adopted(desktop, current, left);
        const edit = `${app.appId}-file-edit`;
        const address = `${app.appId}.${viewB.id}.content`;
        expect(await bound.invokeNative(edit, { view_id: viewB.id, text: 'forbidden' }, 'wrong-native')).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        expect(await bound.invokePtc(edit, { view_id: viewA.id, text: 'forbidden' }, undefined, 'wrong-console', 1)).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        const args = { view_id: viewA.id, text: '$ref.' + address };
        const locator = { appId: app.appId, instanceId: app.instanceId, invocationId: bound.deriveInvocationId('call_0') };
        const receipt = completed(await bound.invokeNative(edit, args, 'call_0'));
        expect(await desktop.readReceipt(locator)).toEqual(receipt);
        expect(completed(await bound.invokeNative(edit, args, 'call_0'))).toEqual(receipt);
        expect(await bound.invokeNative(edit, { ...args, text: 'different' }, 'call_0')).toMatchObject({
            kind: 'invocation', result: { status: 'rejected', issue: { code: 'INVOCATION_ID_CONFLICT' } },
        });
        completed(await bound.invokePtc(edit, { view_id: viewB.id, text: '$ref.literal' }, undefined, 'call_0', 1));
        expect(calls.slice(-2).map(({ rawArgs, effectiveArgs, refSources }) => ({ rawArgs, effectiveArgs, sources: refSources.map(ref => ref.address) }))).toEqual([
            { rawArgs: { text: address }, effectiveArgs: { text: 'Bravo' }, sources: [address] },
            { rawArgs: { text: '$ref.literal' }, effectiveArgs: { text: '$ref.literal' }, sources: [] },
        ]);
        expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('Bravo');
        expect(await readFile(join(folder, 'B.txt'), 'utf8')).toBe('$ref.literal');

        const next = await observation(desktop, app);
        expect(adoptPresentation(desktop, next.turn, left)).toMatchObject({ status: 'rejected' });
        expect(current.isCurrent).toBe(true);
        const targetPlan = projectDesktop({ ...next, apps: [app], catalog: catalogFor(desktop), capabilities: [] });
        expect(adoptPresentation(desktop, next.turn, targetPlan, { allowApp: () => false })).toMatchObject({ status: 'rejected' });
        expect(await bound.invokeNative(edit, args, 'call_0')).toMatchObject({ kind: 'invocation', result: receipt });
        const latest = adopted(desktop, next.turn, targetPlan);
        expect(latest.deriveInvocationId('call_0')).not.toBe(locator.invocationId);
        expect(await bound.invokeNative(edit, args, 'call_0')).toMatchObject({ kind: 'rejected', issue: { code: 'TURN_NOT_ACTIVE' } });
        next.turn.release();
    });
});

it('returns a local window change for an unsampled App and rejects a replaced opening and revoked scope', async () => {
    await withFiles(async desktop => {
        const app = await desktop.openApp('alpha');
        const folded = desktop.beginTurn();
        await folded.observe([]);
        const plan = projectDesktop({ turn: folded, apps: [], catalog: catalogFor(desktop).map(entry => ({
            ...entry, ...(entry.app.installationId === 'alpha' ? { expanded: false } : {}),
        })), capabilities: ['expand'] });
        const bound = adopted(desktop, folded, plan);
        expect(await bound.invokeNative('system-expand_app', { app_id: app.appId }, 'expand', { windowState: { appCollapsed: true } }))
            .toEqual({ kind: 'windowTransition', action: 'expandApp', target: { installationId: 'alpha', appId: app.appId, instanceId: app.instanceId } });

        const { turn, sample } = await filesOpened(desktop, app);
        const page = sample.views.find(view => view.name === 'A.txt')!;
        const input = { app_id: app.appId, view_id: page.id };
        let allowed = true;
        const projected = projectDesktop({ turn, apps: [{ ...app, layout: new Map([[page.viewInstanceId, { kind: 'collapsed' }]]) }],
            catalog: catalogFor(desktop), capabilities: ['expandView', 'closeView'] });
        const shown = adopted(desktop, turn, projected, () => allowed);
        const options = { windowState: { appCollapsed: false, viewCollapsed: true } };
        expect(await shown.invokeNative('system-expand_view', input, 'expand', options)).toMatchObject({ kind: 'windowTransition',
            action: 'expandView', target: { installationId: 'alpha', viewId: page.id, viewInstanceId: page.viewInstanceId } });
        allowed = false;
        expect(await shown.invokeNative('system-expand_view', input, 'expand', options)).toMatchObject({
            kind: 'rejected', issue: { code: 'APP_DISABLED' },
        });
        allowed = true;
        expect(await shown.invokeNative('system-close_view', input, 'close')).toMatchObject({
            kind: 'invocation', result: { status: 'completed' }, removal: 'unconfirmed',
        });
        completed(await shown.invokeNative(`${app.appId}-directory-open_file`, { name: 'A.txt' }, 'reopen'));
        expect(await shown.invokeNative('system-expand_view', input, 'expand', options)).toMatchObject({
            kind: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' },
        });
    });
});
