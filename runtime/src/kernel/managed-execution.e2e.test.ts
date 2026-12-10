import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { AppResourcesReleased, IDesktop, LifecycleFact, ManagedRuntimeExecution, RunningApp, RuntimeDispatchEvidence,
    RuntimeToolFact } from '../index.js';
import type { BoundPresentation } from '../adapters/index.js';
import { executionHostFixture, authorSdk } from '../engine/app/__tests__/execution-host-fixture.js';

let fixture: Awaited<ReturnType<typeof executionHostFixture>>;
let api: typeof import('../index.js') & Pick<typeof import('../adapters/index.js'), 'adoptPresentation' | 'projectDesktop'>;
beforeAll(async () => {
    fixture = await executionHostFixture();
    const entry = join(dirname(fixture.workerFile), '../adapters/managed-consumer.mjs');
    await build({ stdin: { contents: "export * from './index.ts'; export * from './adapters/index.ts';",
        resolveDir: fileURLToPath(new URL('../', import.meta.url)) }, outfile: entry, bundle: true, platform: 'node', format: 'esm', packages: 'external' });
    api = await import(pathToFileURL(entry).href);
});
afterAll(async () => { await fixture?.remove(); });

const failure = { code: 'POLICY_CHANGED', message: 'The current Host control denied this action.' };
const armed = { status: 'armed' as const, authorizationRef: 'test-authorization' };
const implementation = `
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
export default createApp({ app_name: 'operation_app', initialize(app) {
    const dir = app.launchConfig.folder;
    const log = (kind, value) => appendFileSync(join(dir, 'events'), JSON.stringify({ kind, value }) + '\\n');
    const page = defineViewType()({ name: 'Page', id: 'page', multiplicity: 'single',
        tools: { write: { description: 'Write one value.',
            inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
            async execute({input, context}) {
                log('work', {input, context});
                if (input.value === 'hold') while (!existsSync(join(dir, 'release'))) await setTimeout(3);
                return { success: true, data: { value: input.value } };
            },
        } }, onClose: { execute() { log('close-view'); return { success: true }; } } });
    app.defineViewTypes([page]);
    app.registerLifecycle({ close() { log('author-close'); } });
    app.publish(() => [page.frame(({ ref }) => {
        ref('text', 'original', { schema: { type: 'string' } });
        return { body: 'Original', context: { location: 'original' } };
    })]);
} });
`;

async function scenario(overrides: Partial<ManagedRuntimeExecution> = {}, code = implementation) {
    const source = await fixture.app(code);
    const arms: RuntimeDispatchEvidence[] = [];
    const facts: (RuntimeToolFact | LifecycleFact)[] = [];
    const releases: AppResourcesReleased[] = [];
    const runtime = api.createRuntime({ worker: { timeoutMs: 1500 }, managedExecution: {
        armDispatch(input) { arms.push(input); return overrides.armDispatch?.(input) ?? armed; },
        armLifecyclePhase(input) { return overrides.armLifecyclePhase?.(input) ?? armed; },
        recordExecutionFact(fact) {
            facts.push(fact);
            return overrides.recordExecutionFact?.(fact) ?? { status: 'committed', recordRef: fact.eventId };
        },
        onAppResourcesReleased(proof) { releases.push(proof); overrides.onAppResourcesReleased?.(proof); },
    } });
    const desktop = await runtime.createDesktop();
    desktop.registerApp({ installationId: 'work', name: 'operation_app', modulePath: source.modulePath, config: { folder: source.folder } });
    const file = (name: string) => join(source.folder, name);
    return { desktop, runtime, arms, facts, releases, file,
        entries: async () => existsSync(file('events')) ? (await readFile(file('events'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)) : [],
        operation: (id: string) => facts.filter((fact): fact is RuntimeToolFact => 'operation' in fact && fact.operation.operationId === id),
    };
}

async function bind(desktop: IDesktop, app?: RunningApp) {
    const turn = desktop.beginTurn();
    const sample = await turn.observe(app ? [app] : []);
    expect(sample.status).toBe('observed');
    const plan = api.projectDesktop({ turn, apps: app ? [{ appId: app.appId, instanceId: app.instanceId }] : [],
        catalog: desktop.listApps().map(app => ({ app })), capabilities: ['open', 'close', 'closeView', 'inspectRef', 'collapse'], entrances: ['native'] });
    const bound = api.adoptPresentation(desktop, turn, plan);
    if (bound.status !== 'adopted') throw Error(bound.issue.message);
    return { turn, bound };
}

const call = (binding: BoundPresentation, name: string, args: unknown, operationId: string, timeoutMs?: number) =>
    binding.invokeNative(name, args, 'model-' + operationId, { operation: Object.freeze({ operationId }), timeoutMs });

it('records actual Worker entry, raw rejection, resolved Ref and original Context and records a late terminal on the original operation', async () => {
    const env = await scenario({ armDispatch: evidence => evidence.operation.operationId === 'denied' ? { status: 'rejected', issue: failure } : armed });
    try {
        const { turn: initial, bound: launcher } = await bind(env.desktop);
        const opened = await call(launcher, 'system-open_app', { installation_id: 'work' }, 'open');
        expect(opened).toMatchObject({ status: 'recorded', result: { kind: 'openApp' } });
        if (opened.status !== 'recorded' || opened.result.kind !== 'openApp') throw Error(JSON.stringify(opened));
        const app = opened.result.result;
        const phases = env.facts.filter((fact): fact is LifecycleFact => 'phase' in fact);
        expect(phases.map(f => [f.phase.phase, f.status, f.phase.operation?.operationId])).toEqual([
            ['backend_start', 'completed', 'open'], ['initialize', 'completed', 'open'], ['open', 'completed', 'open'],
        ]);
        initial.release();
        const { turn, bound } = await bind(env.desktop, app);
        const tool = app.appId + '-Page-write';
        const address = app.appId + '.page.text';
        const args = { args: { value: address }, refSlots: ['value'] };
        const invalid = await call(bound, tool, { args: { value: 3 } }, 'invalid');
        expect(invalid).toMatchObject({ status: 'recorded', result: { kind: 'invocation', result: { status: 'rejected', admitted: false } } });
        expect(env.operation('invalid')).toMatchObject([{ kind: 'rejected-before-dispatch', matching: { mode: 'raw_rejected',
            target: { tool: { kind: 'view-tool', viewType: 'Page', toolName: 'write' }, originalViewContext: { location: 'original' } },
            rawArgs: { value: 3 }, originalTurnId: turn.id } }]);
        const refused = await call(bound, tool, args, 'denied');
        expect(refused).toMatchObject({ status: 'recorded', result: { kind: 'invocation', result: { status: 'rejected', admitted: true, issue: failure } } });
        expect(env.operation('denied')).toMatchObject([{ kind: 'rejected-before-dispatch', admitted: true, matching: { mode: 'effective', effectiveArgs: { value: 'original' } } }]);
        expect(await env.entries()).toEqual([]);
        const actual = await call(bound, tool, args, 'ok');
        expect(actual).toMatchObject({ status: 'recorded', result: { result: { status: 'completed' } }, executionRecordRef: env.operation('ok')[0]?.eventId });
        expect(env.operation('ok')).toHaveLength(1);
        expect(await env.entries()).toEqual([{ kind: 'work', value: { input: { value: 'original' }, context: { location: 'original' } } }]);
        const inspected = await call(bound, 'system-inspect_ref', { address, mode: 'value' }, 'inspect');
        expect(inspected).toMatchObject({ status: 'recorded', result: { kind: 'inspectRef', result: { value: 'original' } } });
        expect(env.operation('inspect')[0]?.matching).toMatchObject({ target: { receiver: { scope: 'ref', refId: 'text', path: [], viewId: 'page' },
            originalViewContext: { location: 'original' } }, effectiveArgs: { mode: 'value' } });
        const hidden = await call(bound, 'system-inspect_ref', { address: app.appId + '.page.hidden', mode: 'value' }, 'hidden');
        expect(hidden.status).toBe('recorded');
        expect(env.arms.some(arm => arm.operation.operationId === 'hidden')).toBe(false);
        const pending = await call(bound, tool, { args: { value: 'hold' } }, 'late', 40);
        expect(pending).toMatchObject({ status: 'recorded', result: { result: { status: 'pending' } }, executionRecordRef: env.operation('late')[0]?.eventId });
        turn.release();
        await writeFile(env.file('release'), '');
        await vi.waitFor(() => expect(env.operation('late').map(fact => fact.kind)).toEqual(['pending', 'terminal']));
        const [first, late] = env.operation('late');
        expect(late?.locator).toEqual(first?.locator);
        expect(late?.operation).toBe(first?.operation);
        expect(late?.eventId).not.toBe(first?.eventId);
        const last = await bind(env.desktop, app);
        const closing = await call(last.bound, 'system-close_view', { app_id: app.appId, view_id: 'page', retained_note: 'Keep the result.' }, 'close-view');
        expect(closing).toMatchObject({ status: 'recorded', result: { kind: 'invocation', removal: 'unconfirmed' } });
        expect(env.operation('close-view')[0]).toMatchObject({ kind: 'terminal', removal: 'unconfirmed',
            matching: { target: { tool: { operation: 'close_view' } }, effectiveArgs: { retained_note: 'Keep the result.' } } });
        last.turn.release();
    } finally {
        await writeFile(env.file('release'), '');
        expect((await env.runtime.beginClose().waitForResourcesReleased()).status).toBe('released');
    }
    expect(env.releases).toHaveLength(1);
});

it('seals the runtime after failed F, retries the original event and skips author cleanup on terminate-only release', async () => {
    let writable = true;
    const env = await scenario({ recordExecutionFact(fact) {
        return writable ? { status: 'committed', recordRef: fact.eventId } : { status: 'unconfirmed', issue: failure };
    } });
    const app = await env.desktop.openApp('work');
    try {
        const { bound } = await bind(env.desktop, app);
        const name = app.appId + '-Page-write';
        writable = false;
        expect(await call(bound, name, { args: { value: 'one' } }, 'first')).toMatchObject({ status: 'unconfirmed' });
        expect(await call(bound, name, { args: { value: 'two' } }, 'second')).toMatchObject({ status: 'unconfirmed' });
        expect((await env.entries()).map(entry => entry.value.input.value)).toEqual(['one']);
        writable = true;
        expect(env.runtime.retryExecutionFacts()).toEqual({ status: 'ready' });
        expect(env.operation('first').map(f => f.eventId)).toEqual([env.operation('first')[0]!.eventId, env.operation('first')[0]!.eventId]);
        expect(await call(bound, name, { args: { value: 'three' } }, 'third')).toMatchObject({ status: 'recorded' });
    } finally {
        const closing = env.runtime.beginClose({ terminateOnly: true });
        expect(await closing.waitForResourcesReleased({ timeoutMs: 0 })).toMatchObject({ status: 'unconfirmed' });
        expect(await closing.waitForResourcesReleased()).toMatchObject({ status: 'released', report: { resourcesReleased: true } });
    }
    expect(env.releases).toEqual([expect.objectContaining({ instanceId: app.instanceId, installationId: 'work', registrationId: expect.any(String), resourcesReleased: true })]);
    expect(await env.entries()).not.toContainEqual({ kind: 'author-close' });
    expect(env.facts.filter(fact => 'phase' in fact && ['stop', 'close'].includes(fact.phase.phase))).toEqual([]);
});

it('gates the negotiated initialize after hello and each subsequent physical control write independently', async () => {
    const phases: string[] = [];
    const env = await scenario({ armLifecyclePhase(input) {
        phases.push(input.phase);
        return input.phase === 'initialize' ? { status: 'rejected', issue: failure } : armed;
    } });
    try {
        await expect(env.desktop.openApp('work')).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
        expect(phases).toEqual(['backend_start', 'initialize']);
        expect(env.facts).toMatchObject([
            { phase: { phase: 'backend_start' }, status: 'completed' }, { phase: { phase: 'initialize' }, status: 'not-dispatched' },
        ]);
    } finally { await env.runtime.beginClose().waitForResourcesReleased(); }

    const actual = await scenario({ armLifecyclePhase(input) {
        if (input.phase === 'stop') throw new Error('storage unavailable');
        return armed;
    } });
    const app = await actual.desktop.openApp('work');
    const close = app.beginClose();
    expect(await close.waitForResourcesReleased()).toMatchObject({ status: 'released' });
    expect(actual.facts.filter(fact => 'phase' in fact).map(fact => [fact.phase.phase, fact.status])).toEqual([
        ['backend_start', 'completed'], ['initialize', 'completed'], ['open', 'completed'], ['stop', 'not-dispatched'],
    ]);
    expect(await actual.entries()).toEqual([]);
    await actual.runtime.beginClose().waitForResourcesReleased();
});

it('arms the exact window transition only at the local change and rejects replacement transitions and a stale window revision', async () => {
    let current = true;
    const env = await scenario({ armDispatch(input) {
        if (input.operation.operationId === 'stale') current = false;
        return armed;
    } });
    try {
        const app = await env.desktop.openApp('work');
        const { bound } = await bind(env.desktop, app);
        for (const id of ['window', 'stale']) {
            const operation = { operationId: id };
            const options = { operation, windowState: { appCollapsed: false }, isCurrent: () => current };
            const result = await bound.invokeNative('system-collapse_app', { app_id: app.appId, note: 'Work paused' }, id, options);
            if (result.status !== 'needs-local-apply') throw Error(JSON.stringify(result));
            expect(env.arms).not.toContainEqual(expect.objectContaining({ operation }));
            const apply = vi.fn(() => ({ value: 5, result: { status: 'completed' as const, result: { success: true as const } } }));
            expect(bound.executeManagedLocal(id, options, { ...result.transition }, apply).status).toBe('unconfirmed');
            expect(bound.executeManagedLocal(id, options, result.transition, apply).status).toBe(id === 'window' ? 'recorded' : 'rejected');
            expect(apply).toHaveBeenCalledTimes(id === 'window' ? 1 : 0);
            expect(env.operation(id)).toMatchObject([{ kind: id === 'window' ? 'terminal' : 'rejected-before-dispatch',
                matching: { mode: 'effective', target: { receiver: { scope: 'app', app: { instanceId: app.instanceId } } }, effectiveArgs: { note: 'Work paused' } } }]);
        }
    } finally { await env.runtime.beginClose().waitForResourcesReleased(); }
});


it('retains contradictory backend terminals on their original operation and blocks fresh dispatch', async () => {
    const code = implementation.replace('export default createApp', 'const base = createApp') + `
        export default { app_name: base.app_name, connect(send) {
            return base.connect(packet => {
                send(packet);
                if (packet.type !== 'reply' || packet.status !== 'tool') return;
                send(packet);
                const different = { ...packet, terminal: { status: 'completed', result: { success: true, data: { value: 'contradictory' } } } };
                send(different); send(different);
            });
        } };
    `;
    const env = await scenario({}, code);
    try {
        const app = await env.desktop.openApp('work');
        const { bound, turn } = await bind(env.desktop, app);
        const name = app.appId + '-Page-write';
        const operation = { operationId: 'original-id', callerPrivate: 'never a receipt field' };
        expect(await bound.invokeNative(name, { args: { value: 'first' } }, 'model-1', { operation })).toMatchObject({ status: 'recorded' });
        operation.operationId = 'mutated';
        await vi.waitFor(() => expect(env.operation('original-id')).toHaveLength(2));
        const [first, second] = env.operation('original-id');
        expect(first!.operation).toEqual({operationId: 'original-id'});
        expect(second).toMatchObject({ kind: 'terminal', conflictsWithEventId: first!.eventId, result: { result: { data: { value: 'contradictory' } } } });
        expect(env.runtime.retryExecutionFacts()).toMatchObject({ status: 'unconfirmed', issue: { code: 'EXECUTION_FACT_CONFLICT' } });
        await call(bound, name, { args: { value: 'blocked' } }, 'blocked-after-conflict');
        expect(await env.entries()).toHaveLength(1);
        turn.release();
    } finally { await env.runtime.beginClose({ terminateOnly: true }).waitForResourcesReleased(); }
});


it('keeps a real late packet beyond the in-memory receipt window until the Host reconciles the durable backend id', async () => {
    const code = implementation.replace('export default createApp', 'const base = createApp') + `
        export default { app_name: base.app_name, connect(send) {
            let first, count = 0;
            return base.connect(packet => {
                send(packet);
                if (packet.type !== 'reply' || packet.status !== 'tool') return;
                first ??= packet;
                if (++count === 257) send(first);
            });
        } };
    `;
    const env = await scenario({}, code);
    try {
        const app = await env.desktop.openApp('work');
        const { bound, turn } = await bind(env.desktop, app);
        for (let index = 0; index < 257; index++)
            expect(await call(bound, app.appId + '-Page-write', {args:{value:String(index)}}, 'op-' + index)).toMatchObject({status:'recorded'});
        await vi.waitFor(() => expect(env.runtime.retryExecutionFacts()).toMatchObject({
            status:'unconfirmed', issue:{code:'LATE_RECEIPT_RECONCILIATION_REQUIRED'}, backendReceipts:[{target:{instanceId:app.instanceId}}]
        }));
        const arm = env.arms.find(item => item.operation.operationId === 'op-0');
        if (arm?.entry !== 'worker') throw Error('The original real Worker entry is missing.');
        const original = env.operation('op-0')[0]!;
        const restore = env.runtime.retryExecutionFacts(receipt => {
            expect(receipt.backendRequestId).toBe(arm.backendRequestId);
            expect(receipt.target).toEqual(arm.target);
            expect(original).toMatchObject({result:receipt.result});
            return {status:'duplicate',recordRef:original.eventId};
        });
        expect(restore).toEqual({status:'ready'});
        expect(env.operation('op-0')).toHaveLength(1);
        turn.release();
    } finally { await env.runtime.beginClose().waitForResourcesReleased(); }
}, 10000);


it('matches recorded Native startup failure and local callback uncertainty to their actual public outcomes', async () => {
    const broken = await scenario({}, implementation.replace('initialize(app) {', "initialize(app) { throw Error('author startup failed');"));
    try {
        const { bound, turn } = await bind(broken.desktop);
        expect(await call(bound, 'system-open_app', {installation_id:'work'}, 'failed-open')).toMatchObject({
            status:'recorded', executionRecordRef:expect.any(String), result:{kind:'rejected', outcomeStatus:'failed', issue:{code:'INSTALL_FAILED'}}
        });
        expect(broken.operation('failed-open')).toMatchObject([{kind:'terminal', result:{status:'completed', result:{success:false}}}]);
        turn.release();
    } finally { await broken.runtime.beginClose().waitForResourcesReleased(); }
    const live = await scenario();
    try {
        const app = await live.desktop.openApp('work');
        const {bound, turn} = await bind(live.desktop, app);
        const operation = {operationId:'uncertain-window'};
        const options = {operation, windowState:{appCollapsed:false}};
        const candidate = await bound.invokeNative('system-collapse_app', {app_id:app.appId}, 'local-id', options);
        if (candidate.status !== 'needs-local-apply') throw Error('Window transition unavailable.');
        expect(bound.executeManagedLocal('local-id', options, candidate.transition, () => { throw Error('local action did not return'); })).toMatchObject({
            status:'rejected', outcomeStatus:'unknown', executionRecordRef:expect.any(String)
        });
        expect(live.operation('uncertain-window')).toMatchObject([{kind:'terminal', result:{status:'unknown'}}]);
        turn.release();
    } finally { await live.runtime.beginClose().waitForResourcesReleased(); }
});
