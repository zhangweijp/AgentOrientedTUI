import { describe, expect, it, vi } from 'vitest';
import { commitAppFrame, SemanticProjectionCoordinator } from '../projection/coordinator.js';
import { createSnapshotCore } from '../snapshot/store.js';
import { isAppId, type JsonObject, type StoredSnapshot } from '../snapshot/types.js';
import { createViewOwnedTools } from '../tool/view-owned-tools.js';
import { createAppInteraction } from './app-interaction.js';
import type { AppInteractionPolicy, AppObservation, InstanceInteraction, InvocationContext, RetainedExecution, Turn, TurnSelection } from './app-interaction-types.js';
import { allSnapshotGrants } from '../../tests/fixtures/all-snapshot-grants.js';
import { createTurnCoordinator } from './request-sources.js';

const definition = { name: 'read', description: 'Read the selected value',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } } };
type Choice = TurnSelection['apps'][number];
const completed = { status: 'completed', admitted: true };
const refused = (code: string) => ({ status: 'rejected', admitted: false, issue: { code } });
const rejected = (code: string) => ({ status: 'rejected', issue: { code } });

function gate() {
    let open!: () => void;
    const ready = new Promise<void>(resolve => { open = resolve; });
    return { open, ready };
}

function fixture(appId: string, options: { multiple?: boolean; sharedTools?: boolean; instanceId?: string; copyRead?: boolean } = {}) {
    if (!isAppId(appId)) throw Error('fixture identity');
    const instanceId = options.instanceId ?? appId + '-run';
    const identity = { appId, instanceId };
    const core = createSnapshotCore(identity);
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    const registry = createViewOwnedTools(appId, instanceId);
    let requested = Array.from({ length: options.multiple ? 2 : 1 }, (_, index) => String(index));
    let acquisitions = 0;
    let physicalSampleReleases = 0;
    const tool = vi.fn((input: JsonObject, context: JsonObject) => ({
        success: true as const, data: { target: context.target, text: input.text ?? null },
    }));
    const onClose = vi.fn((context: JsonObject) => ({ success: true as const, data: { target: context.target } }));
    registry.defineViewTypes([{ name: 'File', multiplicity: options.multiple ? 'multiple' : 'single', contextual: true,
        tools: [{ ...definition, execute: (input, context) => tool(input, context!),
            enabled: context => context?.enabled === true },
        ...(options.sharedTools ? [{ ...definition, name: 'hover',
            execute: (input: JsonObject, context?: JsonObject) => tool(input, context!) }] : [])],
        onClose: { execute: context => onClose(context!) },
    }]);
    const control: {
        project: AppInteractionPolicy['project'];
        authorize: AppInteractionPolicy['authorize'];
        readIdentity?: () => void;
        readHold?: () => void;
        execute?: (context: InvocationContext) => Promise<void>;
        release?: () => void;
        exposeTools: boolean;
    } = { project: allSnapshotGrants, authorize: () => true, exposeTools: true };
    const store = {
        ...core.store,
        readAppIdentity(id: string) { control.readIdentity?.(); return core.store.readAppIdentity(id); },
        readLatest(id: string) {
            const read = core.store.readLatest(id);
            if (read.status === 'ready' && options.copyRead) return { status: 'ready' as const, snapshot: { ...read.snapshot } };
            return read;
        },
        acquire(id: string) {
            acquisitions++;
            const result = core.store.acquire(id);
            if (result.status === 'rejected') return result;
            return { status: 'acquired' as const, hold: {
                get snapshot() { control.readHold?.(); return result.hold.snapshot; },
                release: () => result.hold.release(),
            } };
        },
    };
    const instance = createAppInteraction(store, { ...identity, policy: {
        project: context => control.project(context),
        authorize: context => control.authorize(context),
        canReadReceipt: () => true,
    }, execution: {
        retain({ snapshot, sourceEpoch }: { snapshot: StoredSnapshot; sourceEpoch: number }): RetainedExecution {
            if (projection.token().epoch !== sourceEpoch) throw Error('Unexpected Producer epoch');
            return {
                retainExecution: () => () => {},
                release() {
                    physicalSampleReleases++;
                    control.release?.();
                },
                execution: { resolve(source) {
                    if (source.appId !== snapshot.appId || source.instanceId !== snapshot.instanceId) return null;
                    return { async execute(context, original) {
                        await control.execute?.(context);
                        return source.kind === 'tool'
                            ? registry.invokeTypeTool(source.tool, source.receiver, context.effectiveArgs, original)
                            : registry.closeView(source.viewType, source.receiver, original);
                    } };
                } },
            };
        },
    }, canExposeTools: () => control.exposeTools });
    function publish(body: string, target = body, count = requested.length, enabled = true) {
        const result = commitAppFrame(projection, registry, () => ({ views: requested.slice(0, count).map((key, index) => ({
            key, type: 'File', body,
            context: { target: target + (options.multiple ? ':' + index : ''), enabled: enabled && (options.sharedTools === true || index === 0) },
            refs: (['public', 'protected', 'private'] as const).map(scope => ({
                id: scope, value: body, valueSchema: { type: 'string' },
            })),
        })) }));
        if (!result.ok) throw Error(result.issue.message);
        const accepted = projection.publishTo(core.committer, core.store.inspect().currentSnapshots ? undefined : registry.viewTypes());
        if (accepted.status === 'rejected') throw Error(accepted.issue.message);
        return accepted.snapshot;
    }
    const initialSnapshot = publish(appId);
    function invoke(snapshot: AppObservation, invocationId: string, text = 'literal', viewId = snapshot.views[0]!.id) {
        return { appId: snapshot.appId, kind: 'tool' as const, invocationId, toolId: snapshot.tools[0]!.id, viewId, args: { text } };
    }
    return {
        identity, core, instance, control, tool, onClose, registry, publish, initialSnapshot,
        reportFailure(message: string) {
            return core.committer.reportPrepareFailure({ ...identity, sourceEpoch: projection.token().epoch,
                issue: { code: 'SNAPSHOT_INVALID', message } });
        },
        acquisitions: () => acquisitions,
        physicalSampleReleases: () => physicalSampleReleases,
        replace() { requested = requested.map(key => key + ':reopened'); },
        holds: () => core.store.inspect().activeHolds,
        invoke,
        invokeRef(snapshot: AppObservation, invocationId: string, address: string) {
            return { ...invoke(snapshot, invocationId, address), refSlots: ['text'] };
        },
        async dispose() {
            instance.close();
            await instance.whenClosed();
            expect(core.store.inspect().activeHolds).toBe(0);
            projection.close();
            registry.dispose();
            core.lifecycle.dispose();
        },
    };
}

async function observe<const Sources extends readonly InstanceInteraction[]>(turn: Turn, ...instances: Sources):
Promise<{ [Index in keyof Sources]: AppObservation }> {
    const result = await turn.observe(instances);
    if (result.status !== 'observed') throw Error(result.issue.code);
    return result.apps.map(app => {
        if (app.status !== 'observed') throw Error(app.issue.code);
        return app.observation;
    }) as { [Index in keyof Sources]: AppObservation };
}
function full(snapshot: AppObservation): Choice {
    return { appId: snapshot.appId, instanceId: snapshot.instanceId, views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })),
        closeViewIds: snapshot.views.filter(view => view.canClose).map(view => view.id) };
}
function adopt(turn: Turn, ...apps: Choice[]) {
    const result = turn.adopt({ apps });
    if (result.status !== 'adopted') throw Error(result.issue.code);
    return { ...result, turn };
}

describe('Original Turn ownership', () => {
    it('frees the preparing slot before a non-cooperative project returns', async () => {
        const turns = createTurnCoordinator(), app = fixture('a');
        const entered = gate(), resume = gate();
        let projectSignal: Parameters<AppInteractionPolicy['project']>[0]['signal'] | undefined;
        app.control.project = async context => {
            projectSignal = context.signal;
            entered.open();
            await resume.ready;
            return allSnapshotGrants(context);
        };
        try {
            const old = turns.beginTurn();
            const pending = old.observe([app.instance]);
            await entered.ready;
            expect(() => turns.beginTurn()).toThrow(expect.objectContaining({ code: 'TURN_PREPARING_EXISTS' }));
            expect(old.adopt({ apps: [] })).toMatchObject(rejected('TURN_OBSERVE_INCOMPLETE'));
            expect(old.release()).toEqual([]);
            expect(projectSignal?.aborted).toBe(true);
            expect(app.instance.inspect().activeProjects).toBe(1);
            const next = turns.beginTurn();
            expect(await next.observe([])).toEqual({ status: 'observed', apps: [] });
            expect(next.adopt({ apps: [] })).toEqual({ status: 'adopted', cleanupIssues: [] });
            expect(old.release()).toEqual([]);
            resume.open();
            expect(await pending).toMatchObject(rejected('TURN_NOT_ACTIVE'));
            expect(app.holds()).toBe(0);
            expect(app.instance.inspect().activeProjects).toBe(0);
            expect(next.isCurrent).toBe(true);
        } finally { resume.open(); turns.close(); await app.dispose(); }
    });

    it.each([false, true])('binds a real sample and keeps preview and low-level interaction separate, copied reads=%s', async copyRead => {
        const turns = createTurnCoordinator(), app = fixture('a', { copyRead });
        try {
            const preview = await app.instance.preview();
            expect(preview).toMatchObject({ status: 'previewed', appId: 'a', views: [{ id: 'File', body: 'a' }] });
            expect(app.acquisitions()).toBe(0);
            for (const escaped of ['adoptObservation', 'observe', 'invoke', 'releaseObservation'])
                expect(app.instance).not.toHaveProperty(escaped);
            const turn = turns.beginTurn();
            const [snapshot] = await observe(turn, app.instance);
            const before = app.acquisitions();
            expect(await turn.observe([app.instance])).toMatchObject(rejected('TURN_ALREADY_OBSERVED'));
            expect(await turn.invoke(app.invoke(snapshot, 'premature'))).toMatchObject(refused('TURN_NOT_ACTIVE'));
            expect(turn.inspectRef('a.File.public', 'value')).toMatchObject(rejected('TURN_NOT_ACTIVE'));
            expect(turn.readObservations()?.[0]).toMatchObject({ observation: snapshot });
            adopt(turn, full(snapshot));
            expect(app.acquisitions()).toBe(before);
            expect(snapshot).not.toHaveProperty('release');
            expect(snapshot).not.toHaveProperty('id');
            expect(app.holds()).toBe(1);
            expect(turn.adopt({ apps: [full(snapshot)] })).toMatchObject(rejected('TURN_NOT_ACTIVE'));
            expect(turn.readObservations()).toBeUndefined();
            const result = await turn.invoke(app.invokeRef(snapshot, 'read', 'a.File.public'));
            expect(result).toMatchObject({ ...completed, result: { data: { text: 'a' } } });
            expect(turn.release()).toEqual([]);
            expect(await app.instance.readReceipt('read')).toEqual(result);
            expect(app.holds()).toBe(0);
        } finally { turns.close(); await app.dispose(); }
    });

    it('keeps the old turn until all choices pass and accepts empty management-only or empty App selections', async () => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b'), c = fixture('c');
        try {
            const old = turns.beginTurn();
            const [firstA, firstB, firstC] = await observe(old, a.instance, b.instance, c.instance);
            adopt(old, full(firstA), full(firstB), full(firstC));
            const next = turns.beginTurn();
            const [nextA, nextB] = await observe(next, a.instance, b.instance);
            const before = [a.acquisitions(), b.acquisitions(), c.acquisitions()];
            expect(next.adopt({ apps: [full(nextA), { ...full(nextB), views: [{ viewId: 'File', toolIds: ['unknown'] }] }] }))
                .toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(next.adopt({ apps: [full(nextA), full(nextA)] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(old.isCurrent).toBe(true);
            expect(old.inspectRef('c.File.public', 'value')).toEqual({ status: 'ready', value: 'c' });
            expect([a.acquisitions(), b.acquisitions(), c.acquisitions()]).toEqual(before);
            expect(await old.invoke(c.invoke(firstC, 'still-live'))).toMatchObject(completed);

            adopt(next, { appId: nextA.appId, instanceId: nextA.instanceId, views: [], refs: [], closeViewIds: [] }, full(nextB));
            expect(old.isCurrent).toBe(false);
            expect(old.release()).toEqual([]);
            expect(await old.invoke(c.invoke(firstC, 'retired'))).toMatchObject(refused('TURN_NOT_ACTIVE'));
            expect(next.inspectRef('a.File.public', 'value')).toMatchObject(rejected('REF_NOT_VISIBLE'));
            expect(await next.invoke(a.invoke(nextA, 'not-selected'))).toMatchObject(refused('TOOL_UNAVAILABLE'));
            expect([a.holds(), b.holds(), c.holds()]).toEqual([1, 1, 0]);
            const managementOnly = turns.beginTurn();
            await observe(managementOnly);
            adopt(managementOnly);
            expect(next.isCurrent).toBe(false);
            expect([a.holds(), b.holds(), c.holds()]).toEqual([0, 0, 0]);
            expect(managementOnly.readRefs()).toEqual({ status: 'ready', refs: [] });
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose(), c.dispose()]); }
    });

    it('rejects fabricated App handles and plans stamped for another Turn with identical identities', async () => {
        const a = fixture('a'), b = fixture('a');
        const turns = createTurnCoordinator<InstanceInteraction>(handle => handle === a.instance ? handle : undefined);
        const other = createTurnCoordinator<InstanceInteraction>(handle => handle === b.instance ? handle : undefined);
        try {
            const first = turns.beginTurn(), second = other.beginTurn();
            for (const invalid of [[b.instance], [a.instance, a.instance], [{ ...a.instance }], [a.instance, b.instance]]) {
                expect(await first.observe(invalid)).toMatchObject(rejected('TURN_OBSERVE_INVALID'));
            }
            expect(a.acquisitions()).toBe(0);
            const [original] = await observe(first, a.instance);
            b.publish('b actual value', 'b actual Context');
            const [foreign] = await observe(second, b.instance);
            expect(full(original)).toEqual(full(foreign));
            const plan = { turn: first, apps: [full(original)] };
            expect(({ ...first }).readObservations()).toBeUndefined();
            expect(second.adopt(plan)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(second.adopt({ apps: [{ ...full(foreign), snapshot: foreign }] } as TurnSelection)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(first.adopt(plan)).toEqual({ status: 'adopted', cleanupIssues: [] });
            expect(adopt(second, full(foreign)).turn.isCurrent).toBe(true);
            expect(first.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            expect(second.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'b actual value' });
            expect(await second.invoke(b.invoke(foreign, 'authentic-second'))).toMatchObject({
                ...completed, result: { data: { target: 'b actual Context' } },
            });
        } finally { turns.close(); other.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('settles one original batch, preserving healthy and failed App observations in request order', async () => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        const entered = gate(), resume = gate();
        const project = vi.fn(async (context: Parameters<AppInteractionPolicy['project']>[0]) => {
            entered.open();
            await resume.ready;
            return allSnapshotGrants(context);
        });
        try {
            const active = turns.beginTurn();
            const [original] = await observe(active, b.instance);
            adopt(active, full(original));
            b.reportFailure('real projection failure');
            a.control.project = project;
            const candidate = turns.beginTurn();
            const requested = [b.instance, a.instance];
            const pending = candidate.observe(requested);
            requested.splice(0, 2);
            await entered.ready;
            expect(await candidate.observe([])).toMatchObject(rejected('TURN_ALREADY_OBSERVED'));
            expect(candidate.adopt({ apps: [] })).toMatchObject(rejected('TURN_OBSERVE_INCOMPLETE'));
            expect(candidate.readObservations()).toBeUndefined();
            resume.open();
            const result = await pending;
            expect(result).toMatchObject({ status: 'observed', apps: [
                { status: 'rejected', ...b.identity, issue: { code: 'SNAPSHOT_INVALID', message: 'real projection failure' } },
                { status: 'observed', observation: { ...a.identity, views: [{ body: 'a' }] } },
            ] });
            if (result.status !== 'observed') throw Error('Expected both App outcomes');
            expect(candidate.readObservations()).toBe(result.apps);
            expect(project).toHaveBeenCalledOnce();
            expect(active.isCurrent).toBe(true);
            expect(active.inspectRef('b.File.public', 'value')).toEqual({ status: 'ready', value: 'b' });
            const [failure, success] = result.apps;
            expect(failure?.status).toBe('rejected');
            if (success?.status !== 'observed') throw Error('Expected a healthy App');
            expect(candidate.adopt({ apps: [full(original)] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            adopt(candidate, full(success.observation));
            const empty = turns.beginTurn();
            expect(await empty.observe([b.instance])).toMatchObject({ status: 'observed', apps: [{ status: 'rejected', ...b.identity }] });
            expect(candidate.isCurrent).toBe(true);
            adopt(empty);
            expect(candidate.isCurrent).toBe(false);
            expect([a.holds(), b.holds()]).toEqual([0, 0]);
        } finally { resume.open(); turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('keeps the existing admission limit on abandoned projects until actual work settles', async () => {
        const turns = createTurnCoordinator(), a = fixture('a');
        const resume = gate();
        const pending: ReturnType<Turn['observe']>[] = [];
        const waits = vi.fn(async (context: Parameters<AppInteractionPolicy['project']>[0]) => {
            await resume.ready;
            return allSnapshotGrants(context);
        });
        try {
            a.control.project = waits;
            for (let index = 0; index < 128; index++) {
                const abandoned = turns.beginTurn();
                pending.push(abandoned.observe([a.instance]));
                expect(abandoned.release()).toEqual([]);
            }
            expect(a.instance.inspect().activeProjects).toBe(128);
            expect(a.holds()).toBe(128);
            expect(a.physicalSampleReleases()).toBe(128);
            const refused = turns.beginTurn();
            expect(await refused.observe([a.instance])).toMatchObject({ status: 'observed', apps: [
                { status: 'rejected', ...a.identity, issue: { code: 'INVOCATION_CAPACITY' } },
            ] });
            expect(waits).toHaveBeenCalledTimes(128);
            refused.release();
            resume.open();
            expect((await Promise.all(pending)).every(result => result.status === 'rejected' && result.issue.code === 'TURN_NOT_ACTIVE')).toBe(true);
            expect(a.instance.inspect().activeProjects).toBe(0);
            expect(a.holds()).toBe(0);
            a.control.project = allSnapshotGrants;
            const recovered = turns.beginTurn();
            const [observation] = await observe(recovered, a.instance);
            adopt(recovered, full(observation));
            expect(await recovered.invoke(a.invoke(observation, 'recovered'))).toMatchObject(completed);
        } finally { resume.open(); turns.close(); await Promise.all(pending); await a.dispose(); }
    });

    it('requires dense explicit selection lists and rejects unknown, duplicate, null, missing and accessor entries', async () => {
        const turns = createTurnCoordinator(), a = fixture('a');
        const accessor = vi.fn(() => { throw Error('secret'); });
        try {
            const turn = turns.beginTurn();
            const [snapshot] = await observe(turn, a.instance);
            const choice = full(snapshot);
            for (const field of ['views', 'refs', 'closeViewIds'] as const) {
                const { [field]: entries, ...omitted } = choice;
                const invalid = [omitted, { ...choice, [field]: undefined }, { ...choice, [field]: null },
                    { ...choice, [field]: [...entries, ...entries] }, { ...choice, [field]: Array(1) },
                    Object.defineProperty({ ...choice }, field, { get: accessor, enumerable: true })];
                for (const malformed of invalid)
                    expect(turn.adopt({ apps: [malformed as Choice] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            }
            const noElement = Object.defineProperty([choice], '0', { get: accessor, enumerable: true });
            for (const malformed of [{}, { apps: [] , extra: true }, { apps: [choice], get field() { return accessor(); } },
                { apps: new Array(1) }, { apps: noElement },
                { apps: [{ ...choice, closeViewIds: ['forged'] }] },
                { apps: [{ ...choice, views: [{ viewId: 'forged', toolIds: [] }] }] },
                { apps: [{ ...choice, viewIds: ['File'], toolIds: [] }] },
                { apps: [{ ...choice, views: [{ ...choice.views[0], toolIds: [...choice.views[0]!.toolIds, ...choice.views[0]!.toolIds] }] }] },
                { apps: [{ ...choice, refs: [{ viewId: 'File', refId: 'absent' }] }] }]) {
                expect(turn.adopt(malformed as TurnSelection)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            }
            expect(accessor).not.toHaveBeenCalled();
            adopt(turn, choice);
            expect(turn.isCurrent).toBe(true);
            expect(a.holds()).toBe(1);
        } finally { turns.close(); await a.dispose(); }
    });

    it.each(['release', 'stop', 'nested adopt'] as const)('rechecks every sample when verification of B can %s A', async action => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        try {
            const previous = turns.beginTurn();
            const [firstA, firstB] = await observe(previous, a.instance, b.instance);
            adopt(previous, full(firstA), full(firstB));
            const next = turns.beginTurn();
            const [nextA, nextB] = await observe(next, a.instance, b.instance);
            b.control.readIdentity = () => {
                b.control.readIdentity = undefined;
                if (action === 'release') next.release();
                if (action === 'stop') a.core.lifecycle.stop();
                if (action === 'nested adopt') expect(adopt(next).turn.isCurrent).toBe(true);
            };
            expect(next.adopt({ apps: [full(nextA), full(nextB)] }).status).toBe('rejected');
            expect(previous.isCurrent).toBe(action !== 'nested adopt');
            if (previous.isCurrent) {
                expect(await previous.invoke(b.invoke(firstB, 'old-b'))).toMatchObject(completed);
                expect(previous.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            }
            expect(b.holds()).toBe(action === 'nested adopt' ? 0 : action === 'release' ? 1 : 2);
            next.release();
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('installs the new turn before cleanup callbacks and reports each obsolete-source cleanup failure', async () => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        try {
            const old = turns.beginTurn();
            const [aa, bb] = await observe(old, a.instance, b.instance);
            adopt(old, full(aa), full(bb));
            const preparing = turns.beginTurn();
            const [nextA, nextB] = await observe(preparing, a.instance, b.instance);
            a.control.release = () => {
                expect(old.isCurrent).toBe(false);
                expect(preparing.isCurrent).toBe(true);
                expect(old.release()).toEqual([]);
                throw Error('cleanup details stay private');
            };
            const next = adopt(preparing, full(nextA), full(nextB));
            expect(next.cleanupIssues).toMatchObject([{ code: 'SNAPSHOT_RELEASE_FAILED' }]);
            expect(JSON.stringify(next.cleanupIssues)).not.toContain('cleanup details');
            expect([a.holds(), b.holds()]).toEqual([1, 1]);
            expect(next.turn.isCurrent).toBe(true);
            a.control.release = undefined;
            expect(next.turn.release()).toEqual([]);
            expect([a.holds(), b.holds()]).toEqual([0, 0]);
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('cannot overwrite a selection installed reentrantly during the final original-hold check', async () => {
        const turns = createTurnCoordinator(), a = fixture('a');
        try {
            const turn = turns.beginTurn();
            const [observation] = await observe(turn, a.instance);
            const choice = full(observation);
            let reads = 0;
            a.control.readHold = () => {
                if (++reads !== 4) return;
                a.control.readHold = undefined;
                expect(turn.adopt({ apps: [{ ...choice, views: [{ viewId: 'File', toolIds: [] }] }] }))
                    .toMatchObject({ status: 'adopted', cleanupIssues: [] });
            };
            expect(turn.adopt({ apps: [choice] })).toMatchObject(rejected('TURN_NOT_ACTIVE'));
            expect(turn.isCurrent).toBe(true);
            expect(a.holds()).toBe(1);
            expect(await turn.invoke(a.invoke(observation, 'unselected'))).toMatchObject(refused('TOOL_UNAVAILABLE'));
            expect(a.tool).not.toHaveBeenCalled();
        } finally { turns.close(); await a.dispose(); }
    });

    it('keeps cleanup ownership when one retired source closes a second source reentrantly', async () => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        try {
            const previous = turns.beginTurn();
            const [aa, bb] = await observe(previous, a.instance, b.instance);
            adopt(previous, full(aa), full(bb));
            a.control.release = () => { b.instance.close(); };
            b.control.release = () => { throw Error('B physical release failed'); };
            const empty = turns.beginTurn();
            await observe(empty);
            const next = adopt(empty);
            expect(next.turn.isCurrent).toBe(true);
            expect(previous.isCurrent).toBe(false);
            expect(next.cleanupIssues).toMatchObject([{ code: 'SNAPSHOT_RELEASE_FAILED' }]);
            expect([a.holds(), b.holds()]).toEqual([0, 0]);
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('detaches both slots before Preparing cleanup can close an Active source', async () => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        try {
            const active = turns.beginTurn();
            const [original] = await observe(active, a.instance);
            adopt(active, full(original));
            const preparing = turns.beginTurn();
            await observe(preparing, b.instance);
            a.control.release = () => { throw Error('private Active cleanup details'); };
            b.control.release = () => { a.instance.close(); };
            const cleanup = turns.close();
            expect(cleanup).toMatchObject([{ code: 'SNAPSHOT_RELEASE_FAILED' }]);
            expect(JSON.stringify(cleanup)).not.toContain('private Active cleanup details');
            expect(active.isCurrent).toBe(false);
            expect(preparing.readObservations()).toBeUndefined();
            expect([a.holds(), b.holds()]).toEqual([0, 0]);
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('settles parallel samples arriving after Desktop close and reports late cleanup failures', async () => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        const gateA = gate(), gateB = gate();
        try {
            a.control.project = async context => { await gateA.ready; return allSnapshotGrants(context); };
            b.control.project = async context => { await gateB.ready; return allSnapshotGrants(context); };
            a.control.release = () => { throw Error('late release'); };
            const obsolete = turns.beginTurn();
            const pending = obsolete.observe([a.instance, b.instance]);
            expect([a.holds(), b.holds()]).toEqual([1, 1]);
            turns.close();
            gateB.open();
            await expect.poll(b.holds).toBe(0);
            expect([a.holds(), b.holds()]).toEqual([1, 0]);
            gateA.open();
            expect(await pending).toMatchObject({ ...rejected('TURN_NOT_ACTIVE'), cleanupIssues: [{ code: 'SNAPSHOT_RELEASE_FAILED' }] });
            expect([a.physicalSampleReleases(), b.physicalSampleReleases()]).toEqual([1, 1]);
            expect([a.holds(), b.holds()]).toEqual([0, 0]);
        } finally { gateA.open(); gateB.open(); turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it.each(['resolve', 'throw'] as const)('keeps the original JSON accounted while a closing App project waits to %s', async outcome => {
        const turns = createTurnCoordinator(), a = fixture('a');
        const finish = gate(), entered = gate();
        const settled = vi.fn();
        try {
            a.control.project = async context => {
                entered.open();
                await finish.ready;
                expect(context.signal.aborted).toBe(true);
                expect(context.source.views[0]?.body).toBe('a');
                if (outcome === 'throw') throw Error('Grant failed late');
                return allSnapshotGrants(context);
            };
            const turn = turns.beginTurn();
            const observed = turn.observe([a.instance]);
            await entered.ready;
            a.core.lifecycle.stop();
            a.instance.close();
            void a.instance.whenClosed().then(settled);
            await Promise.resolve();
            expect(settled).not.toHaveBeenCalled();
            expect(a.physicalSampleReleases()).toBe(1);
            expect(a.core.store.inspect()).toMatchObject({ activeHolds: 1, heldSnapshots: 1 });
            finish.open();
            expect(await observed).toMatchObject({ status: 'observed', apps: [{ status: 'rejected', ...a.identity }] });
            await a.instance.whenClosed();
            expect(settled).toHaveBeenCalledOnce();
            expect(a.physicalSampleReleases()).toBe(1);
            expect(a.core.store.inspect()).toMatchObject({ activeHolds: 0, heldSnapshots: 0 });
        } finally { finish.open(); turns.close(); await a.dispose(); }
    });
});

describe('Frozen routes and retained data', () => {
    it('checks the actual Tool and View pair before authorizing or entering an otherwise enabled Tool', async () => {
        const turns = createTurnCoordinator(), a = fixture('a', { multiple: true, sharedTools: true });
        const authorize = vi.fn(() => true);
        a.control.authorize = authorize;
        try {
            const previous = turns.beginTurn();
            const [original] = await observe(previous, a.instance);
            adopt(previous, full(original));
            const readId = original.tools.find(tool => tool.name === 'read')!.id;
            const hoverId = original.tools.find(tool => tool.name === 'hover')!.id;
            const [first, second] = original.views;
            expect(first!.toolIds).toEqual([readId, hoverId]);
            expect(second!.toolIds).toEqual([readId, hoverId]);
            a.control.project = context => ({ ...allSnapshotGrants(context), views: [
                { viewId: second!.id, toolIds: [hoverId] },
                { viewId: first!.id, toolIds: [readId, hoverId] },
            ] });

            const candidate = turns.beginTurn();
            const [observation] = await observe(candidate, a.instance);
            const choice = full(observation);
            expect(choice.views).toEqual([{ viewId: first!.id, toolIds: [readId, hoverId] }, { viewId: second!.id, toolIds: [hoverId] }]);
            expect(observation.tools.map(tool => tool.id)).toEqual(original.tools.map(tool => tool.id));
            expect(candidate.adopt({ apps: [full(original)] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(previous.isCurrent).toBe(true);
            expect(candidate.isCurrent).toBe(false);

            adopt(candidate, { ...choice, views: [{ viewId: first!.id, toolIds: [readId] }, choice.views[1]!] });
            const invoke = (toolId: string, viewId: string, id: string) =>
                candidate.invoke({ ...a.invoke(observation, id, 'literal', viewId), toolId });
            expect(await invoke(readId, second!.id, 'project-denied')).toMatchObject(refused('TOOL_UNAVAILABLE'));
            expect(await invoke(hoverId, first!.id, 'adopt-denied')).toMatchObject(refused('TOOL_UNAVAILABLE'));
            expect(authorize).not.toHaveBeenCalled();
            expect(a.tool).not.toHaveBeenCalled();
            expect(await invoke(readId, first!.id, 'read')).toMatchObject({ ...completed, result: { data: { target: 'a:0' } } });
            expect(await invoke(hoverId, second!.id, 'hover')).toMatchObject({ ...completed, result: { data: { target: 'a:1' } } });
            expect(authorize).toHaveBeenCalledTimes(2);
            expect(a.tool).toHaveBeenCalledTimes(2);
        } finally { turns.close(); await a.dispose(); }
    });

    it('applies selected body to each Tool receiver and Ref while granting close independently', async () => {
        const turns = createTurnCoordinator(), a = fixture('a', { multiple: true });
        try {
            const turn = turns.beginTurn();
            const [snapshot] = await observe(turn, a.instance);
            const first = snapshot.views[0]!.id, second = snapshot.views[1]!.id;
            expect(turn.adopt({ apps: [{ ...full(snapshot), views: [{ viewId: second, toolIds: [snapshot.tools[0]!.id] }], refs: [] }] }))
                .toMatchObject(rejected('TURN_SELECTION_INVALID'));
            const views = [full(snapshot).views[0]!];
            expect(turn.adopt({ apps: [{ ...full(snapshot), views }] }))
                .toMatchObject(rejected('TURN_SELECTION_INVALID'));
            const choice = { ...full(snapshot), views, refs: [{ viewId: first, refId: 'public' }], closeViewIds: [second] };
            adopt(turn, choice);
            const { viewId: _omitted, ...missingView } = a.invoke(snapshot, 'missing-view');
            expect(await turn.invoke(missingView as never)).toMatchObject(refused('INVOCATION_INVALID'));
            expect(await turn.invoke(a.invoke(snapshot, 'invalid-view', 'literal', '123'))).toMatchObject(refused('TOOL_INVALID_ARGS'));
            expect(await turn.invoke(a.invoke(snapshot, 'disabled-view', 'literal', second))).toMatchObject(refused('TOOL_UNAVAILABLE'));
            expect(await turn.invoke(a.invoke(snapshot, 'allowed', 'literal', first))).toMatchObject(completed);
            expect(turn.inspectRef('a.' + second + '.public', 'value')).toMatchObject(rejected('REF_NOT_VISIBLE'));
            const close = { appId: snapshot.appId, kind: 'closeView' as const, invocationId: 'close', viewId: second };
            expect(await turn.invoke({ ...close, viewId: first })).toMatchObject(refused('VIEW_CLOSE_NOT_GRANTED'));
            expect(await turn.invoke({ ...close, viewInstanceId: 'm:2' } as never)).toMatchObject(refused('INVOCATION_INVALID'));
            expect(await turn.invoke(close)).toMatchObject({ ...completed, result: { data: { target: 'a:1' } } });
            expect(a.onClose).toHaveBeenCalledOnce();
        } finally { turns.close(); await a.dispose(); }
    });

    it('keeps system grant ceilings, including read-only execution, when selecting the actual turn', async () => {
        const turns = createTurnCoordinator(), a = fixture('a');
        try {
            a.control.exposeTools = false;
            a.control.project = context => ({ ...allSnapshotGrants(context), refs: [{ viewId: 'File', refId: 'public' }] });
            const turn = turns.beginTurn();
            const [snapshot] = await observe(turn, a.instance);
            const toolId = JSON.stringify(['a', 'File', 'read']);
            expect(snapshot.tools).toEqual([]);
            expect(snapshot.views[0]).toMatchObject({ canClose: false, toolIds: [] });
            for (const patch of [{ views: [{ viewId: 'File', toolIds: [toolId] }] },
                { refs: [{ viewId: 'File', refId: 'private' }] }, { closeViewIds: ['File'] }]) {
                expect(turn.adopt({ apps: [{ ...full(snapshot), ...patch }] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            }
            adopt(turn, full(snapshot));
            expect(turn.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
        } finally { turns.close(); await a.dispose(); }
    });

    it('applies restricted Ref consumer upper bounds with exact opening identity', async () => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        try {
            const { id: viewId, viewInstanceId } = b.initialSnapshot.views[0]!;
            const upper = { ...b.identity, viewId, viewInstanceId };
            a.control.project = context => ({ ...allSnapshotGrants(context),
                refs: [{ viewId: 'File', refId: 'public', consumers: [upper] }] });
            const turn = turns.beginTurn();
            const [first, bs] = await observe(turn, a.instance, b.instance);
            const allowed = { viewId: 'File', refId: 'public' };
            const forgery = { ...allowed, consumers: [{ ...upper, viewInstanceId: 'm:2' }] };
            expect(turn.adopt({ apps: [{ ...full(first), refs: [forgery] }, full(bs)] }))
                .toMatchObject(rejected('TURN_SELECTION_INVALID'));
            adopt(turn, { ...full(first), refs: [allowed] }, full(bs));
            expect(await turn.invoke(b.invokeRef(bs, 'from-a', 'a.File.public')))
                .toMatchObject({ ...completed, result: { data: { text: 'a' } } });

            b.replace();
            b.publish('b');
            const next = turns.beginTurn();
            const [sameSource, freshB] = await observe(next, a.instance, b.instance);
            adopt(next, full(sameSource), full(freshB));
            expect(await next.invoke(b.invokeRef(freshB, 'old-opening-only', 'a.File.public')))
                .toMatchObject(refused('REF_NOT_VISIBLE'));
            expect(next.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });

            const none = turns.beginTurn();
            const [third, thirdB] = await observe(none, a.instance, b.instance);
            adopt(none, { ...full(third), refs: [{ ...allowed, consumers: [] }] }, full(thirdB));
            expect(none.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            expect(await none.invoke(b.invokeRef(thirdB, 'empty-consumer-list', 'a.File.public')))
                .toMatchObject(refused('REF_NOT_VISIBLE'));
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('preserves original Ref schema and public data after real source stop and Store disposal', async () => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        try {
            const turn = turns.beginTurn();
            const [aa, bb] = await observe(turn, a.instance, b.instance);
            adopt(turn, full(aa), full(bb));
            const pending = turns.beginTurn();
            const [pendingObservation] = await observe(pending, a.instance);
            a.publish('a later');
            expect(turn.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            a.publish('closed', 'closed', 0);
            expect(turn.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            a.core.lifecycle.stop();
            a.instance.close();
            a.core.lifecycle.dispose();
            a.registry.dispose();
            await a.instance.whenClosed();
            expect(a.holds()).toBe(0);
            expect(a.physicalSampleReleases()).toBe(2);
            expect(pending.adopt({ apps: [full(pendingObservation)] })).toMatchObject(rejected('SNAPSHOT_UNAVAILABLE'));
            pending.release();
            expect(turn.isCurrent).toBe(true);
            for (const scope of ['protected', 'private']) {
                expect(turn.inspectRef('a.File.' + scope, 'schema')).toEqual({ status: 'ready', schema: { type: 'string' }, path: [] });
                expect(turn.inspectRef('a.File.' + scope, 'value')).toEqual({ status: 'ready', value: 'a' });
            }
            expect(turn.readRefs()).toMatchObject({ status: 'ready', refs: [
                ...['public', 'protected', 'private'].map(refId => ({ appId: 'a', viewId: 'File', refId, value: 'a' })),
                ...['public', 'protected', 'private'].map(refId => ({ appId: 'b', viewId: 'File', refId, value: 'b' })),
            ] });
            expect(await turn.invoke(b.invokeRef(bb, 'stopped-source', 'a.File.public')))
                .toMatchObject({ ...completed, result: { data: { text: 'a' } } });
            expect(await turn.invoke(a.invoke(aa, 'stopped-target'))).toMatchObject({ status: 'rejected', admitted: false });
            const replacement = fixture('a', { instanceId: 'successor' });
            try {
                replacement.publish('new-run');
                const fresh = turns.beginTurn();
                await observe(fresh, replacement.instance);
                expect(turn.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
                expect(await turn.invoke(a.invoke(aa, 'cannot-rebind'))).toMatchObject({ status: 'rejected', admitted: false });
                expect(replacement.tool).not.toHaveBeenCalled();
                fresh.release();
            } finally { await replacement.dispose(); }
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('freezes different Contexts for content-identical samples and honors the actual receiving opening', async () => {
        const turns = createTurnCoordinator(), a = fixture('a');
        try {
            const dataBefore = a.core.store.readLatest('a');
            if (dataBefore.status !== 'ready') throw Error('Expected original data');
            const projected: Parameters<AppInteractionPolicy['project']>[0]['source'][] = [];
            const authorized: string[] = [];
            a.control.project = context => { projected.push(context.source); return allSnapshotGrants(context); };
            a.control.authorize = context => { authorized.push(context.source.snapshotId); return true; };
            const first = turns.beginTurn();
            const [old] = await observe(first, a.instance);
            adopt(first, full(old));
            const dataAfter = a.publish('a', 'other Context');
            const second = turns.beginTurn();
            const [next] = await observe(second, a.instance);
            expect(dataBefore.snapshot.id).not.toBe(dataAfter.id);
            expect(dataBefore.snapshot.views).toEqual(dataAfter.views);
            expect(dataBefore.snapshot.refs).toEqual(dataAfter.refs);
            expect(dataBefore.snapshot.tools).toEqual(dataAfter.tools);
            expect(old).toEqual(next);
            expect(projected[0]?.id).not.toBe(projected[1]?.id);
            for (const [index, source] of projected.entries()) {
                expect(Object.keys(source).sort()).toEqual(['appId', 'id', 'instanceId', 'refs', 'tools', 'views']);
                const original = index === 0 ? dataBefore.snapshot : dataAfter;
                expect(source.refs).toBe(original.refs);
                expect(source.views).toBe(original.views);
                expect(source.tools).toBe(original.tools);
                expect(JSON.stringify(source)).not.toContain('other Context');
                expect(Object.isFrozen(source)).toBe(true);
            }
            a.reportFailure('ordinary render error');
            expect(await a.instance.preview()).toMatchObject(rejected('SNAPSHOT_INVALID'));
            expect(await first.invoke(a.invoke(old, 'captured-1'))).toMatchObject({ ...completed, result: { data: { target: 'a' } } });
            adopt(second, full(next));
            expect(await second.invoke(a.invoke(next, 'captured-2'))).toMatchObject({ ...completed, result: { data: { target: 'other Context' } } });
            expect(authorized).toEqual(projected.map(source => source.id));
            a.replace();
            a.publish('a', 'future');
            const refusedByProducer = await second.invoke(a.invoke(next, 'old-opening'));
            expect(refusedByProducer).toMatchObject({ status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect(a.tool).toHaveBeenCalledTimes(2);
        } finally { turns.close(); await a.dispose(); }
    });

    it('releases the retired turn but protects a dispatched task that has not entered its original handler', async () => {
        const turns = createTurnCoordinator(), a = fixture('a');
        const enteredTransport = gate(), receiverReady = gate();
        let running: ReturnType<ReturnType<typeof adopt>['turn']['invoke']> | undefined;
        try {
            const turn = turns.beginTurn();
            const [snapshot] = await observe(turn, a.instance);
            adopt(turn, full(snapshot));
            a.control.execute = async () => { enteredTransport.open(); await receiverReady.ready; };
            running = turn.invoke(a.invoke(snapshot, 'dispatched'));
            await enteredTransport.ready;
            expect(a.tool).not.toHaveBeenCalled();
            expect(a.holds()).toBe(2);
            const next = turns.beginTurn();
            await observe(next);
            expect(adopt(next).turn.isCurrent).toBe(true);
            expect(turn.isCurrent).toBe(false);
            expect(a.holds()).toBe(1);
            expect(a.physicalSampleReleases()).toBe(1);
            receiverReady.open();
            expect(await running).toMatchObject(completed);
            expect(a.tool).toHaveBeenCalledOnce();
            expect(a.holds()).toBe(0);
            expect(a.physicalSampleReleases()).toBe(1);
        } finally { receiverReady.open(); await running; turns.close(); await a.dispose(); }
    });

    it('discards Ref reads or authorizations if a supplied callback retires the original turn', async () => {
        const turns = createTurnCoordinator(), a = fixture('a');
        const authorized = gate(), proceed = gate();
        try {
            const turn = turns.beginTurn();
            const [snapshot] = await observe(turn, a.instance);
            adopt(turn, full(snapshot));
            a.control.authorize = async () => { authorized.open(); await proceed.ready; return true; };
            const original = turn.invoke(a.invoke(snapshot, 'awaiting-authorization'));
            await authorized.ready;
            const addresses = new Proxy(['a.File.public'], { getOwnPropertyDescriptor(target, key) {
                if (key === '0') turn.release();
                return Reflect.getOwnPropertyDescriptor(target, key);
            } });
            expect(turn.readRefs(addresses)).toMatchObject(rejected('TURN_NOT_ACTIVE'));
            proceed.open();
            expect(await original).toMatchObject(refused('TURN_NOT_ACTIVE'));
            expect(a.tool).not.toHaveBeenCalled();
            expect(a.holds()).toBe(0);
        } finally { proceed.open(); turns.close(); await a.dispose(); }
    });
});
