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
const identityOf = ({ appId, instanceId }: RunningApp) => ({ appId, instanceId });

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
    const initial = adopted(desktop, base.turn, projectDesktop({ ...base, apps: [identityOf(app)], catalog: catalogFor(desktop), capabilities: [] }));
    const open = `${app.appId}-directory-open_file`;
    const receiptA = completed(await initial.invokeNative(open, { name: 'A.txt' }, 'A.txt'));
    completed(await initial.invokeNative(open, { name: 'B.txt' }, 'B.txt'));
    return { ...await observation(desktop, app), active: initial, openFile: open, receiptA };
}

it('binds the chosen candidate, shares per-page permissions across Native and PTC, and rejects unknown selection fields', async () => {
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

        const { turn: current, sample, active, openFile, receiptA } = await filesOpened(desktop, app);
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
        expect(completed(await active.invokeNative(openFile, { name: 'A.txt' }, 'A.txt'))).toEqual(receiptA);
        // The same Preparing Turn can still adopt a valid unified selection.
        const bound = adopted(desktop, current, bOnly);
        const edit = `${app.appId}-file-edit`;
        const address = `${app.appId}.${viewA.id}.content`;
        // Both Native and PTC deny editing unauthorized A.txt, keeping A.txt untouched on disk.
        expect(await bound.invokeNative(edit, { view_id: viewA.id, text: 'forbidden-native' }, 'wrong-native')).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        expect(await bound.invokePtc(edit, { view_id: viewA.id, text: 'forbidden-ptc' }, undefined, 'wrong-console', 1)).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('Alpha');

        // Both Native and PTC succeed on authorized B.txt in the same Turn.
        const args = { view_id: viewB.id, text: '$ref.' + address };
        const locator = { appId: app.appId, instanceId: app.instanceId, invocationId: bound.deriveInvocationId('call_0') };
        const receipt = completed(await bound.invokeNative(edit, args, 'call_0'));
        expect(await desktop.readReceipt(locator)).toEqual(receipt);
        expect(completed(await bound.invokeNative(edit, args, 'call_0'))).toEqual(receipt);
        expect(await bound.invokeNative(edit, { ...args, text: 'different' }, 'call_0')).toMatchObject({
            kind: 'invocation', result: { status: 'rejected', issue: { code: 'INVOCATION_ID_CONFLICT' } },
        });
        expect(await readFile(join(folder, 'B.txt'), 'utf8')).toBe('Alpha');

        // In the same Turn, PTC is also authorized on B.txt (reaches handler, which honestly detects stale file version) while A.txt stays denied.
        expect(await bound.invokePtc(edit, { view_id: viewB.id, text: '$ref.literal' }, undefined, 'call_0', 1)).toMatchObject({
            kind: 'invocation', result: { status: 'completed', admitted: true, result: { success: false } },
        });
        expect(calls.slice(-2).map(({ rawArgs, effectiveArgs, refSources }) => ({ rawArgs, effectiveArgs, sources: refSources.map(ref => ref.address) }))).toEqual([
            { rawArgs: { text: address }, effectiveArgs: { text: 'Alpha' }, sources: [address] },
            { rawArgs: { text: '$ref.literal' }, effectiveArgs: { text: '$ref.literal' }, sources: [] },
        ]);
        expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('Alpha');
        expect(await readFile(join(folder, 'B.txt'), 'utf8')).toBe('Alpha');

        // Refresh observation and verify PTC succeeds writing B.txt under the same B-only dual-entrance grant while A.txt remains denied on both entrances.
        const refreshed = await observation(desktop, app);
        const refB = refreshed.sample.views.find(view => view.name === 'B.txt')!;
        const refA = refreshed.sample.views.find(view => view.name === 'A.txt')!;
        expect(adoptPresentation(desktop, refreshed.turn, bOnly)).toMatchObject({ status: 'rejected' });
        expect(adoptPresentation(desktop, refreshed.turn, { ...invalidAdoption, turn: refreshed.turn })).toMatchObject({
            status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID' },
        });
        expect(current.isCurrent).toBe(true);
        expect(await bound.invokeNative(edit, args, 'call_0')).toMatchObject({ kind: 'invocation', result: receipt });
        const refreshedPlan = projectDesktop({
            ...refreshed, entrances: ['native', 'ptc'],
            apps: [{ ...identityOf(app), viewGrants: [{ viewId: refB.id, toolIds: refB.toolIds }] }],
            catalog: catalogFor(desktop), capabilities: [],
        });
        const refreshedBound = adopted(desktop, refreshed.turn, refreshedPlan);
        expect(refreshedBound.deriveInvocationId('call_0')).not.toBe(locator.invocationId);
        expect(await bound.invokeNative(edit, args, 'call_0')).toMatchObject({ kind: 'rejected', issue: { code: 'TURN_NOT_ACTIVE' } });
        expect(await refreshedBound.invokeNative(edit, { view_id: refA.id, text: 'no' }, 'a-native')).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        expect(await refreshedBound.invokePtc(edit, { view_id: refA.id, text: 'no' }, undefined, 'a-ptc', 1)).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        completed(await refreshedBound.invokePtc(edit, { view_id: refB.id, text: '$ref.literal' }, undefined, 'call_0', 1));
        expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('Alpha');
        expect(await readFile(join(folder, 'B.txt'), 'utf8')).toBe('$ref.literal');

        // Single-entrance Native Turn rejects PTC calls even on granted views, and preserves previous Active on disallowed adoption.
        const next = await observation(desktop, app);
        const targetPlan = projectDesktop({ ...next, entrances: ['native'], apps: [identityOf(app)], catalog: catalogFor(desktop), capabilities: [] });
        expect(adoptPresentation(desktop, next.turn, targetPlan, { allowApp: () => false })).toMatchObject({ status: 'rejected' });
        expect(refreshed.turn.isCurrent).toBe(true);
        const latest = adopted(desktop, next.turn, targetPlan);
        expect(await latest.invokePtc(edit, { view_id: viewB.id, text: 'no-ptc' }, undefined, 'ptc-disabled', 1)).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        next.turn.release();

        // Single-entrance PTC Turn rejects Native business calls while permitting PTC on granted views.
        const ptcOnlyObs = await observation(desktop, app);
        const ptcOnlyPlan = projectDesktop({ ...ptcOnlyObs, entrances: ['ptc'], apps: [identityOf(app)], catalog: catalogFor(desktop), capabilities: [] });
        const ptcBound = adopted(desktop, ptcOnlyObs.turn, ptcOnlyPlan);
        expect(await ptcBound.invokeNative(edit, { view_id: viewB.id, text: 'no-native' }, 'native-disabled')).toMatchObject({
            kind: 'rejected', issue: { code: 'TOOL_UNAVAILABLE' },
        });
        completed(await ptcBound.invokePtc(edit, { view_id: viewB.id, text: 'ptc-only-ok' }, undefined, 'ptc-ok', 1));
        expect(await readFile(join(folder, 'B.txt'), 'utf8')).toBe('ptc-only-ok');
        expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('Alpha');
        ptcOnlyObs.turn.release();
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
        const projected = projectDesktop({ turn, apps: [{ ...identityOf(app), layout: new Map([[page.viewInstanceId, { kind: 'collapsed' }]]) }],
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

it('preserves LT-05 Native literal escapes, maxLength+1 boundary, cross-App subpaths, and pure Native required integer Ref', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-lt05-native-'));
    const sdkUrl = new URL('../../../sdk/dist/index.js', import.meta.url).href;
    const sourceModule = join(folder, 'source-app.mjs');
    const receiverModule = join(folder, 'receiver-app.mjs');
    const runApp = (code: string) => `
import { createInterface } from 'node:readline';
import { createApp, defineViewType, refParam } from ${JSON.stringify(sdkUrl)};
const app = ${code};
const receive = app.connect(packet => process.stdout.write(JSON.stringify(packet) + '\\n'));
createInterface({ input: process.stdin }).on('line', line => { if (line) receive(JSON.parse(line)); });
`;
    await writeFile(sourceModule, runApp(`createApp({ app_name: 'src_app', initialize(app) {
    const Page = defineViewType({ name: 'Page', id: 'page', multiplicity: 'single' });
    app.defineViewTypes([Page]);
    const res = app.publish(() => [Page.frame(({ ref }) => {
        ref('priority', 42, { scope: 'public', schema: { type: 'integer' } });
        ref('record', { title: 'Hello', items: ['first', 'second'] }, {
            scope: 'public',
            schema: { type: 'object', properties: { title: { type: 'string' }, items: { type: 'array', items: { type: 'string' } } }, required: ['title', 'items'], additionalProperties: false },
        });
        ref('badge', 'ok-badge', { scope: 'public', refType: 'Badge', schema: { type: 'string' } });
        ref('secret', 'private-val', { scope: 'private', schema: { type: 'string' } });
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
                    badge: refParam('Badge', { type: 'string' }),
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
        const props = projectedTool.inputSchema.properties as Record<string, Record<string, unknown>>;
        expect(props.text?.description).toContain('$ref.');
        expect((props.bounded?.anyOf as Array<{ maxLength?: number }>)?.[0]?.maxLength).toBe(7); // maxLength + 1 escape headroom preserved!
        const bound = adopted(desktop, turn, plan);

        // 1. Pure Native required integer via authorized integer Ref + multi-dollar literal + maxLength+1 boundary ($$ref.x -> 6-char $ref.x) + direct array element + nested JSON + cross-App subpath + nominal refParam!
        const ok = completed(await bound.invokeNative(toolName, {
            priority: `$ref.${src.appId}.page.priority`,
            text: '$$$ref.literal',
            bounded: '$$ref.x',
            tags: ['plain', '$$ref.item', `$ref.${src.appId}.page.record.items[1]`],
            payload: { note: '$ref.nested-untouched' },
            badge: `$ref.${src.appId}.page.badge`,
        }, 'lt05-ok'));
        expect(ok.result.data).toEqual({
            priorityType: 'number',
            input: {
                priority: 42,
                text: '$$ref.literal',
                bounded: '$ref.x',
                tags: ['plain', '$ref.item', 'second'],
                payload: { note: '$ref.nested-untouched' },
                badge: 'ok-badge',
            },
        });

        // 2. Post-decode business maxLength=6 rejects 7-char decoded literal (7-char "$ref.xy" via 8-char "$$ref.xy", or 7-char "1234567")!
        expect(await bound.invokeNative(toolName, {
            priority: 1, text: 'ok', bounded: '1234567',
        }, 'lt05-too-long')).toMatchObject({
            kind: 'invocation', result: { status: 'rejected', admitted: false, issue: { code: 'TOOL_INVALID_ARGS' } },
        });

        // 3. Cross-App private Ref scope denial!
        expect(await bound.invokeNative(toolName, {
            priority: 1, text: `$ref.${src.appId}.page.secret`,
        }, 'lt05-private')).toMatchObject({
            kind: 'invocation', result: { status: 'rejected', admitted: false, issue: { code: 'TOOL_PERMISSION_DENIED' } },
        });
        turn.release();
    } finally {
        try { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
        finally { await rm(folder, { recursive: true, force: true }); }
    }
});
