import { describe, expect, it, vi } from 'vitest';
import { AppProducer } from '../projection/coordinator.js';
import { SnapshotDataError } from '../snapshot/json.js';
import { createSnapshotCore } from '../snapshot/store.js';
import { isAppId, type JsonObject, type StoredSnapshot } from '../snapshot/types.js';
import { createAppInteraction, createHostedAppInteraction } from './app-interaction.js';
import type { AppObservation, CancellationSignal, InstanceInteraction, InvocationContext, RetainedExecution, Turn, TurnSelection } from './app-interaction-types.js';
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

function fixture(appId: string, options: { multiple?: boolean; sharedTools?: boolean; instanceId?: string; copyRead?: boolean; hosted?: boolean; canExposeTools?: () => boolean } = {}) {
    if (!isAppId(appId)) throw Error('fixture identity');
    const instanceId = options.instanceId ?? appId + '-run';
    const identity = { appId, instanceId };
    const core = createSnapshotCore(identity);
    const projection = new AppProducer(identity.appId, identity.instanceId);

    let requested = Array.from({ length: options.multiple ? 2 : 1 }, (_, index) => String(index));
    let acquisitions = 0;
    let physicalSampleReleases = 0;
    const tool = vi.fn((input: JsonObject, context: JsonObject) => ({
        success: true as const, data: { target: context.target, text: input.text ?? null },
    }));
    const onClose = vi.fn((context: JsonObject) => ({ success: true as const, data: { target: context.target } }));
    projection.defineViewTypes([{ name: 'File', multiplicity: options.multiple ? 'multiple' : 'single', contextual: true,
        tools: [{ ...definition, execute: (input, context) => tool(input, context!),
            enabled: context => context?.enabled === true },
        ...(options.sharedTools ? [{ ...definition, name: 'hover',
            execute: (input: JsonObject, context?: JsonObject) => tool(input, context!) }] : [])],
        onClose: { execute: context => onClose(context!) },
    }]);
    const control: {
        sample?: (snapshot: StoredSnapshot, signal: CancellationSignal) => Promise<void>;
        dispatch?: () => void;
        readIdentity?: () => void;
        readHold?: () => void;
        execute?: (context: InvocationContext) => Promise<void>;
        release?: () => void;
    } = {};
    const store = {
        ...core.store,
        readAppIdentity(id: string) { control.readIdentity?.(); return core.store.readAppIdentity(id); },
        readLatest(id: string) {
            const read = core.store.readLatest(id);
            if (read.status === 'ready' && options.copyRead) return { ...read, snapshot: { ...read.snapshot } };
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
    const execution: RetainedExecution['execution'] = {
        resolve(source) {
            if (source.appId !== appId || source.instanceId !== instanceId) return null;
            return { async execute(context, original) {
                await control.execute?.(context);
                return source.kind === 'tool'
                    ? projection.invokeTypeTool(source.tool, source.receiver, context.effectiveArgs, original)
                    : projection.closeView(source.viewType, source.receiver, original);
            } };
        },
    };
    const releaseSample = () => { physicalSampleReleases++; control.release?.(); };
    const config = { ...identity, canExposeTools: options.canExposeTools, checkDispatch: () => control.dispatch?.() };
    const instance = options.hosted ? createHostedAppInteraction(store, {
        ...config, async sampleProjection(signal) {
            const latest = store.readLatest(appId);
            if (latest.status === 'degraded') return { status: 'rejected', issue: latest.issue };
            if (latest.status !== 'ready') throw Error('Expected a live fixture');
            const acquired = store.acquire(latest.snapshot.id);
            if (acquired.status === 'rejected') return acquired;
            function release() { acquired.hold.release(); releaseSample(); }
            try { await control.sample?.(acquired.hold.snapshot, signal); }
            catch (error) { release(); throw error; }
            return { status: 'sampled', hold: { snapshot: acquired.hold.snapshot, release }, execution };
        },
    }).interaction : createAppInteraction(store, { ...config, execution: {
        retain({ sourceEpoch }): RetainedExecution {
            if (projection.token().epoch !== sourceEpoch) throw Error('Unexpected Producer epoch');
            return { retainExecution: () => () => {}, release: releaseSample, execution };
        },
    } });
    function publish(body: string, target = body, count = requested.length, enabled = true) {
        const result = projection.commit(() => ({ views: requested.slice(0, count).map((key, index) => ({
            key, type: 'File', body,
            context: { target: target + (options.multiple ? ':' + index : ''), enabled: enabled && (options.sharedTools === true || index === 0) },
            refs: (['public', 'protected', 'private'] as const).map(scope => ({
                id: scope, value: body, valueSchema: { type: 'string' },
            })),
        })) }));
        if (!result.ok) throw Error(result.issue.message);
        const accepted = projection.publishTo(core.committer, { includeViewTypes: core.store.inspect().currentSnapshots === 0 });
        if (accepted.status === 'rejected') throw Error(accepted.issue.message);
        return accepted.snapshot;
    }
    const initialSnapshot = publish(appId);
    function invoke(snapshot: AppObservation, invocationId: string, text = 'literal', viewId = snapshot.views[0]!.id) {
        return { appId: snapshot.appId, kind: 'tool' as const, invocationId, toolId: snapshot.tools[0]!.id, viewId, args: { text } };
    }
    return {
        identity, core, instance, control, tool, onClose, projection, publish, initialSnapshot,
        reportFailure(message: string) {
            projection.commit(() => { throw new SnapshotDataError('SNAPSHOT_INVALID', '$', message); });
            return projection.publishTo(core.committer);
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
    const result = turn.adopt({ turn, apps });
    if (result.status !== 'adopted') throw Error(result.issue.code);
    return { ...result, turn };
}

describe('Original Turn ownership', () => {
    it('frees the preparing slot before a non-cooperative hosted sample returns', async () => {
        const turns = createTurnCoordinator(), app = fixture('a', { hosted: true });
        const entered = gate(), resume = gate();
        let sampleSignal: CancellationSignal | undefined;
        app.control.sample = async (_snapshot, signal) => {
            sampleSignal = signal;
            entered.open();
            await resume.ready;
        };
        try {
            const old = turns.beginTurn();
            const pending = old.observe([app.instance]);
            await entered.ready;
            expect(() => turns.beginTurn()).toThrow(expect.objectContaining({ code: 'TURN_PREPARING_EXISTS' }));
            expect(old.adopt({ turn: old, apps: [] })).toMatchObject(rejected('TURN_OBSERVE_INCOMPLETE'));
            expect(old.release()).toEqual([]);
            expect(sampleSignal?.aborted).toBe(true);
            expect(app.holds()).toBe(1);
            expect(app.physicalSampleReleases()).toBe(0);
            const next = turns.beginTurn();
            expect(await next.observe([])).toEqual({ status: 'observed', apps: [] });
            expect(next.adopt({ apps: [] } as unknown as TurnSelection)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(next.adopt({ turn: old, apps: [] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(next.adopt({ turn: next, apps: [] })).toEqual({ status: 'adopted', cleanupIssues: [] });
            expect(old.release()).toEqual([]);
            resume.open();
            expect(await pending).toMatchObject(rejected('TURN_NOT_ACTIVE'));
            expect(app.holds()).toBe(0);
            expect(app.physicalSampleReleases()).toBe(1);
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
            expect(turn.adopt({ turn, apps: [full(snapshot)] })).toMatchObject(rejected('TURN_NOT_ACTIVE'));
            expect(turn.readObservations()).toBeUndefined();
            const result = await turn.invoke(app.invokeRef(snapshot, 'read', 'a.File.public'));
            expect(result).toMatchObject({ ...completed, result: { data: { text: 'a' } } });
            expect(turn.release()).toEqual([]);
            expect(app.holds()).toBe(0);
        } finally { turns.close(); await app.dispose(); }
    });

    it('holds the Active slot until release and corrects a rejected selection in the same Preparing Turn', async () => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b'), c = fixture('c');
        try {
            const old = turns.beginTurn();
            const [firstA, firstB, firstC] = await observe(old, a.instance, b.instance, c.instance);
            adopt(old, full(firstA), full(firstB), full(firstC));
            expect(() => turns.beginTurn()).toThrow(expect.objectContaining({ code: 'TURN_ACTIVE_EXISTS' }));
            expect(old.isCurrent).toBe(true);
            expect(old.inspectRef('c.File.public', 'value')).toEqual({ status: 'ready', value: 'c' });
            expect(await old.invoke(c.invoke(firstC, 'still-live'))).toMatchObject(completed);
            expect(old.release()).toEqual([]);
            const next = turns.beginTurn();
            const [nextA, nextB] = await observe(next, a.instance, b.instance);
            const before = [a.acquisitions(), b.acquisitions(), c.acquisitions()];
            expect(next.adopt({ turn: next, apps: [full(nextA), { ...full(nextB), views: [{ viewId: 'File', toolIds: ['unknown'] }] }] }))
                .toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(next.adopt({ turn: next, apps: [full(nextA), full(nextA)] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect([a.acquisitions(), b.acquisitions(), c.acquisitions()]).toEqual(before);
            expect(() => turns.beginTurn()).toThrow(expect.objectContaining({ code: 'TURN_PREPARING_EXISTS' }));

            adopt(next, { appId: nextA.appId, instanceId: nextA.instanceId, views: [], refs: [], closeViewIds: [] }, full(nextB));
            expect(old.isCurrent).toBe(false);
            expect(old.release()).toEqual([]);
            expect(await old.invoke(c.invoke(firstC, 'retired'))).toMatchObject(refused('TURN_NOT_ACTIVE'));
            expect(next.inspectRef('a.File.public', 'value')).toMatchObject(rejected('REF_NOT_VISIBLE'));
            expect(await next.invoke(a.invoke(nextA, 'not-selected'))).toMatchObject(refused('TOOL_UNAVAILABLE'));
            expect([a.holds(), b.holds(), c.holds()]).toEqual([1, 1, 0]);
            expect(next.release()).toEqual([]);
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
            expect(second.adopt({ apps: [full(foreign)] } as unknown as TurnSelection)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(second.adopt({ turn: second, apps: [{ ...full(foreign), snapshot: foreign }] } as unknown as TurnSelection)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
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
        const turns = createTurnCoordinator(), other = createTurnCoordinator(), a = fixture('a', { hosted: true }), b = fixture('b');
        const entered = gate(), resume = gate();
        const sample = vi.fn(async () => { entered.open(); await resume.ready; });
        try {
            const active = other.beginTurn();
            const [original] = await observe(active, b.instance);
            adopt(active, full(original));
            b.reportFailure('real projection failure');
            a.control.sample = sample;
            const candidate = turns.beginTurn();
            const requested = [b.instance, a.instance];
            const pending = candidate.observe(requested);
            requested.splice(0, 2);
            await entered.ready;
            expect(await candidate.observe([])).toMatchObject(rejected('TURN_ALREADY_OBSERVED'));
            expect(candidate.adopt({ turn: candidate, apps: [] })).toMatchObject(rejected('TURN_OBSERVE_INCOMPLETE'));
            expect(candidate.readObservations()).toBeUndefined();
            resume.open();
            const result = await pending;
            expect(result).toMatchObject({ status: 'observed', apps: [
                { status: 'rejected', ...b.identity, issue: { code: 'SNAPSHOT_INVALID', message: 'real projection failure' } },
                { status: 'observed', observation: { ...a.identity, views: [{ body: 'a' }] } },
            ] });
            if (result.status !== 'observed') throw Error('Expected both App outcomes');
            expect(candidate.readObservations()).toBe(result.apps);
            expect(sample).toHaveBeenCalledOnce();
            expect(active.isCurrent).toBe(true);
            expect(active.inspectRef('b.File.public', 'value')).toEqual({ status: 'ready', value: 'b' });
            const [failure, success] = result.apps;
            expect(failure?.status).toBe('rejected');
            if (success?.status !== 'observed') throw Error('Expected a healthy App');
            expect(candidate.adopt({ turn: candidate, apps: [full(original)] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            adopt(candidate, full(success.observation));
            expect(candidate.isCurrent).toBe(true);
            expect(candidate.release()).toEqual([]);
            const empty = turns.beginTurn();
            expect(await empty.observe([b.instance])).toMatchObject({ status: 'observed', apps: [{ status: 'rejected', ...b.identity }] });
            expect(active.isCurrent).toBe(true);
            expect(active.release()).toEqual([]);
            adopt(empty);
            expect(candidate.isCurrent).toBe(false);
            expect([a.holds(), b.holds()]).toEqual([0, 0]);
        } finally { resume.open(); turns.close(); other.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('keeps abandoned hosted samples charged until actual work settles', async () => {
        const turns = createTurnCoordinator(), a = fixture('a', { hosted: true });
        const resume = gate();
        const pending: ReturnType<Turn['observe']>[] = [];
        const waits = vi.fn(() => resume.ready);
        try {
            a.control.sample = waits;
            for (let index = 0; index < 128; index++) {
                const abandoned = turns.beginTurn();
                pending.push(abandoned.observe([a.instance]));
                expect(abandoned.release()).toEqual([]);
            }
            expect(a.holds()).toBe(128);
            expect(a.physicalSampleReleases()).toBe(0);
            const refused = turns.beginTurn();
            expect(await refused.observe([a.instance])).toMatchObject({ status: 'observed', apps: [
                { status: 'rejected', ...a.identity, issue: { code: 'INVOCATION_CAPACITY' } },
            ] });
            expect(waits).toHaveBeenCalledTimes(128);
            refused.release();
            resume.open();
            expect((await Promise.all(pending)).every(result => result.status === 'rejected' && result.issue.code === 'TURN_NOT_ACTIVE')).toBe(true);
            expect(a.physicalSampleReleases()).toBe(128);
            expect(a.holds()).toBe(0);
            a.control.sample = undefined;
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
                    expect(turn.adopt({ turn, apps: [malformed as Choice] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            }
            const noElement = Object.defineProperty([choice], '0', { get: accessor, enumerable: true });
            for (const malformed of [{}, { apps: [] }, { apps: [choice] }, { turn, apps: [], extra: true },
                { turn, apps: [choice], get field() { return accessor(); } },
                { turn, apps: new Array(1) }, { turn, apps: noElement },
                { turn, apps: [{ ...choice, closeViewIds: ['forged'] }] },
                { turn, apps: [{ ...choice, views: [{ viewId: 'forged', toolIds: [] }] }] },
                { turn, apps: [{ ...choice, viewIds: ['File'], toolIds: [] }] },
                { turn, apps: [{ ...choice, views: [{ ...choice.views[0], toolIds: [...choice.views[0]!.toolIds, ...choice.views[0]!.toolIds] }] }] },
                { turn, apps: [{ ...choice, refs: [{ viewId: 'File', refId: 'absent' }] }] }]) {
                expect(turn.adopt(malformed as TurnSelection)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            }
            expect(accessor).not.toHaveBeenCalled();
            adopt(turn, choice);
            expect(turn.isCurrent).toBe(true);
            expect(a.holds()).toBe(1);
        } finally { turns.close(); await a.dispose(); }
    });

    it.each(['release', 'stop', 'nested adopt'] as const)('rechecks the original owner when validation reenters to %s', async action => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        try {
            const next = turns.beginTurn();
            const [nextA, nextB] = await observe(next, a.instance, b.instance);
            b.control.readIdentity = () => {
                b.control.readIdentity = undefined;
                if (action === 'release') next.release();
                if (action === 'stop') a.core.lifecycle.stop();
                if (action === 'nested adopt') expect(adopt(next).turn.isCurrent).toBe(true);
            };
            expect(next.adopt({ turn: next, apps: [full(nextA), full(nextB)] }).status).toBe('rejected');
            expect(next.isCurrent).toBe(action === 'nested adopt');
            expect(b.holds()).toBe(action === 'stop' ? 1 : 0);
            next.release();
            expect(b.holds()).toBe(0);
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('revokes the original slot before cleanup can begin its successor and report a failure', async () => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        try {
            const old = turns.beginTurn();
            const [aa, bb] = await observe(old, a.instance, b.instance);
            adopt(old, full(aa), full(bb));
            let next: typeof old | undefined;
            a.control.release = () => {
                expect(old.isCurrent).toBe(false);
                next = turns.beginTurn();
                expect(old.release()).toEqual([]);
                throw Error('cleanup details stay private');
            };
            const cleanup = old.release();
            expect(cleanup).toMatchObject([{ code: 'SNAPSHOT_RELEASE_FAILED' }]);
            expect(JSON.stringify(cleanup)).not.toContain('cleanup details');
            expect([a.holds(), b.holds()]).toEqual([0, 0]);
            expect(next).toBeDefined();
            const [nextA, nextB] = await observe(next!, a.instance, b.instance);
            adopt(next!, full(nextA), full(nextB));
            a.control.release = undefined;
            expect(next!.release()).toEqual([]);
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
                expect(turn.adopt({ turn, apps: [{ ...choice, views: [{ viewId: 'File', toolIds: [] }] }] }))
                    .toMatchObject({ status: 'adopted', cleanupIssues: [] });
            };
            expect(turn.adopt({ turn, apps: [choice] })).toMatchObject(rejected('TURN_NOT_ACTIVE'));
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
            expect(previous.release()).toMatchObject([{ code: 'SNAPSHOT_RELEASE_FAILED' }]);
            expect(previous.isCurrent).toBe(false);
            const empty = turns.beginTurn();
            await observe(empty);
            expect(adopt(empty).turn.isCurrent).toBe(true);
            expect([a.holds(), b.holds()]).toEqual([0, 0]);
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('detaches the Active slot before cleanup and prevents reopening a closed coordinator', async () => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        try {
            const active = turns.beginTurn();
            const [left, right] = await observe(active, a.instance, b.instance);
            adopt(active, full(left), full(right));
            a.control.release = () => { throw Error('private Active cleanup details'); };
            b.control.release = () => { a.instance.close(); };
            const cleanup = turns.close();
            expect(cleanup).toMatchObject([{ code: 'SNAPSHOT_RELEASE_FAILED' }]);
            expect(JSON.stringify(cleanup)).not.toContain('private Active cleanup details');
            expect(active.isCurrent).toBe(false);
            expect(() => turns.beginTurn()).toThrow(expect.objectContaining({ code: 'TURN_NOT_ACTIVE' }));
            expect([a.holds(), b.holds()]).toEqual([0, 0]);
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('settles parallel samples arriving after Desktop close and reports late cleanup failures', async () => {
        const turns = createTurnCoordinator(), a = fixture('a', { hosted: true }), b = fixture('b', { hosted: true });
        const gateA = gate(), gateB = gate();
        try {
            a.control.sample = () => gateA.ready;
            b.control.sample = () => gateB.ready;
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

    it.each(['resolve', 'throw'] as const)('keeps a real sample charged while an App closes and its backend waits to %s', async outcome => {
        const turns = createTurnCoordinator(), a = fixture('a', { hosted: true });
        const finish = gate(), entered = gate();
        const settled = vi.fn();
        try {
            a.control.sample = async (snapshot, signal) => {
                entered.open();
                await finish.ready;
                expect(signal.aborted).toBe(true);
                expect(snapshot.views[0]?.body).toBe('a');
                if (outcome === 'throw') throw Error('Backend failed late');
            };
            const turn = turns.beginTurn();
            const observed = turn.observe([a.instance]);
            await entered.ready;
            a.core.lifecycle.stop();
            a.instance.close();
            void a.instance.whenClosed().then(settled);
            await Promise.resolve();
            expect(settled).not.toHaveBeenCalled();
            expect(a.physicalSampleReleases()).toBe(0);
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
    it('checks the selected Tool and View pair before dispatching an otherwise enabled Tool', async () => {
        const turns = createTurnCoordinator(), a = fixture('a', { multiple: true, sharedTools: true });
        const dispatch = vi.fn();
        a.control.dispatch = dispatch;
        try {
            const turn = turns.beginTurn();
            const [observation] = await observe(turn, a.instance);
            const readId = observation.tools.find(tool => tool.name === 'read')!.id;
            const hoverId = observation.tools.find(tool => tool.name === 'hover')!.id;
            const [first, second] = observation.views;
            expect(first!.toolIds).toEqual([readId, hoverId]);
            expect(second!.toolIds).toEqual([readId, hoverId]);
            adopt(turn, { ...full(observation), views: [
                { viewId: first!.id, toolIds: [readId] },
                { viewId: second!.id, toolIds: [hoverId] },
            ] });
            const invoke = (toolId: string, viewId: string, id: string) =>
                turn.invoke({ ...a.invoke(observation, id, 'literal', viewId), toolId });
            expect(await invoke(readId, second!.id, 'read-denied')).toMatchObject(refused('TOOL_UNAVAILABLE'));
            expect(await invoke(hoverId, first!.id, 'hover-denied')).toMatchObject(refused('TOOL_UNAVAILABLE'));
            expect(dispatch).not.toHaveBeenCalled();
            expect(a.tool).not.toHaveBeenCalled();
            expect(await invoke(readId, first!.id, 'read')).toMatchObject({ ...completed, result: { data: { target: 'a:0' } } });
            expect(await invoke(hoverId, second!.id, 'hover')).toMatchObject({ ...completed, result: { data: { target: 'a:1' } } });
            expect(dispatch).toHaveBeenCalledTimes(2);
            expect(a.tool).toHaveBeenCalledTimes(2);
        } finally { turns.close(); await a.dispose(); }
    });

    it('applies selected body to each Tool receiver and Ref while granting close independently', async () => {
        const turns = createTurnCoordinator(), a = fixture('a', { multiple: true });
        try {
            const turn = turns.beginTurn();
            const [snapshot] = await observe(turn, a.instance);
            const first = snapshot.views[0]!.id, second = snapshot.views[1]!.id;
            expect(turn.adopt({ turn, apps: [{ ...full(snapshot), views: [{ viewId: second, toolIds: [snapshot.tools[0]!.id] }], refs: [] }] }))
                .toMatchObject(rejected('TURN_SELECTION_INVALID'));
            const views = [full(snapshot).views[0]!];
            expect(turn.adopt({ turn, apps: [{ ...full(snapshot), views }] }))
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

    it.each([false, true])('uses the original visibility callback once per valid sample, hosted=%s', async hosted => {
        const turns = createTurnCoordinator();
        let behavior: () => boolean = () => true;
        const canExposeTools = vi.fn(() => behavior());
        const app = fixture('a', { hosted, canExposeTools });
        try {
            const first = turns.beginTurn();
            const [enabled] = await observe(first, app.instance);
            adopt(first, full(enabled));
            expect(canExposeTools).toHaveBeenCalledOnce();

            behavior = () => false;
            expect(await first.invoke(app.invoke(enabled, 'original'))).toMatchObject(completed);
            expect(first.release()).toEqual([]);
            const second = turns.beginTurn();
            const [readOnly] = await observe(second, app.instance);
            expect(readOnly.views).toMatchObject([{ body: 'a', canClose: false, toolIds: [] }]);
            expect(readOnly.refs).toEqual(enabled.refs);
            expect(readOnly.tools).toEqual([]);
            expect(second.release()).toEqual([]);

            for (const [action, code] of [
                [() => 'false' as unknown as boolean, 'SNAPSHOT_PROJECT_INVALID'],
                [() => { throw Error('private callback failure'); }, 'SNAPSHOT_SAMPLE_FAILED'],
            ] as const) {
                behavior = action;
                const invalid = turns.beginTurn();
                expect(await invalid.observe([app.instance])).toMatchObject({ status: 'observed', apps: [rejected(code)] });
                expect(app.holds()).toBe(0);
                invalid.release();
            }

            const revoked = turns.beginTurn();
            behavior = () => { revoked.release(); return true; };
            expect(await revoked.observe([app.instance])).toMatchObject(rejected('TURN_NOT_ACTIVE'));
            expect(app.holds()).toBe(0);

            const stopped = turns.beginTurn();
            behavior = () => { app.instance.close(); return true; };
            expect(await stopped.observe([app.instance])).toMatchObject({ status: 'observed', apps: [rejected('APP_STOPPED')] });
            await app.instance.whenClosed();
            expect(app.holds()).toBe(0);
            expect(canExposeTools).toHaveBeenCalledTimes(6);
            expect(app.physicalSampleReleases()).toBe(6);
            expect(app.tool).toHaveBeenCalledOnce();
        } finally { turns.close(); await app.dispose(); }
    });

    it('keeps a read-only installation visible and enforces selected Ref and tool access', async () => {
        const turns = createTurnCoordinator(), a = fixture('a', { canExposeTools: () => false });
        try {
            const turn = turns.beginTurn();
            const [snapshot] = await observe(turn, a.instance);
            const toolId = JSON.stringify(['a', 'File', 'read']);
            expect(snapshot.tools).toEqual([]);
            expect(snapshot.views[0]).toMatchObject({ body: 'a', canClose: false, toolIds: [] });
            expect(snapshot.refs.map(ref => ref.refId)).toEqual(['public', 'protected', 'private']);
            for (const patch of [{ views: [{ viewId: 'File', toolIds: [toolId] }] }, { closeViewIds: ['File'] }]) {
                expect(turn.adopt({ turn, apps: [{ ...full(snapshot), ...patch }] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            }
            adopt(turn, { ...full(snapshot), refs: [{ viewId: 'File', refId: 'public' }] });
            expect(turn.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            expect(turn.inspectRef('a.File.private', 'value')).toMatchObject(rejected('REF_NOT_VISIBLE'));
            expect(await turn.invoke({ kind: 'closeView', appId: 'a', invocationId: 'read-only', viewId: 'File' }))
                .toMatchObject(refused('VIEW_CLOSE_NOT_GRANTED'));
        } finally { turns.close(); await a.dispose(); }
    });

    it('applies an explicit Ref consumer list with exact opening identity', async () => {
        const turns = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        try {
            const { id: viewId, viewInstanceId } = b.initialSnapshot.views[0]!;
            const upper = { ...b.identity, viewId, viewInstanceId };
            const turn = turns.beginTurn();
            const [first, bs] = await observe(turn, a.instance, b.instance);
            const allowed = { viewId: 'File', refId: 'public', consumers: [upper] };
            adopt(turn, { ...full(first), refs: [allowed] }, full(bs));
            expect(await turn.invoke(b.invokeRef(bs, 'from-a', 'a.File.public')))
                .toMatchObject({ ...completed, result: { data: { text: 'a' } } });

            b.replace();
            b.publish('b');
            expect(turn.release()).toEqual([]);
            const next = turns.beginTurn();
            const [sameSource, freshB] = await observe(next, a.instance, b.instance);
            adopt(next, { ...full(sameSource), refs: [allowed] }, full(freshB));
            expect(await next.invoke(b.invokeRef(freshB, 'old-opening-only', 'a.File.public')))
                .toMatchObject(refused('REF_NOT_VISIBLE'));
            expect(next.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });

            expect(next.release()).toEqual([]);
            const none = turns.beginTurn();
            const [third, thirdB] = await observe(none, a.instance, b.instance);
            adopt(none, { ...full(third), refs: [{ ...allowed, consumers: [] }] }, full(thirdB));
            expect(none.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            expect(await none.invoke(b.invokeRef(thirdB, 'empty-consumer-list', 'a.File.public')))
                .toMatchObject(refused('REF_NOT_VISIBLE'));
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('preserves original Ref schema and public data after real source stop and Store disposal', async () => {
        const turns = createTurnCoordinator(), other = createTurnCoordinator(), a = fixture('a'), b = fixture('b');
        try {
            const turn = turns.beginTurn();
            const [aa, bb] = await observe(turn, a.instance, b.instance);
            adopt(turn, full(aa), full(bb));
            const pending = other.beginTurn();
            const [pendingObservation] = await observe(pending, a.instance);
            a.publish('a later');
            expect(turn.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            a.publish('closed', 'closed', 0);
            expect(turn.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            a.core.lifecycle.stop();
            a.instance.close();
            a.core.lifecycle.dispose();
            a.projection.close();
            await a.instance.whenClosed();
            expect(a.holds()).toBe(0);
            expect(a.physicalSampleReleases()).toBe(2);
            expect(pending.adopt({ turn: pending, apps: [full(pendingObservation)] })).toMatchObject(rejected('SNAPSHOT_UNAVAILABLE'));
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
                const fresh = other.beginTurn();
                await observe(fresh, replacement.instance);
                expect(turn.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
                expect(await turn.invoke(a.invoke(aa, 'cannot-rebind'))).toMatchObject({ status: 'rejected', admitted: false });
                expect(replacement.tool).not.toHaveBeenCalled();
                fresh.release();
            } finally { await replacement.dispose(); }
        } finally { turns.close(); other.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('freezes different Contexts for content-identical samples and honors the actual receiving opening', async () => {
        const turns = createTurnCoordinator(), other = createTurnCoordinator(), a = fixture('a');
        try {
            const dataBefore = a.core.store.readLatest('a');
            if (dataBefore.status !== 'ready') throw Error('Expected original data');
            const dispatched: string[] = [];
            a.control.execute = async context => { dispatched.push(context.source.snapshotId); };
            const first = turns.beginTurn();
            const [old] = await observe(first, a.instance);
            adopt(first, full(old));
            const dataAfter = a.publish('a', 'other Context');
            const second = other.beginTurn();
            const [next] = await observe(second, a.instance);
            expect(dataBefore.snapshot.id).not.toBe(dataAfter.id);
            expect(dataBefore.snapshot.views).toEqual(dataAfter.views);
            expect(dataBefore.snapshot.refs).toEqual(dataAfter.refs);
            expect(dataBefore.snapshot.tools).toEqual(dataAfter.tools);
            expect(old).toEqual(next);
            expect(old.views).toBe(dataBefore.snapshot.views);
            expect(next.views).toBe(dataAfter.views);
            expect(JSON.stringify(next)).not.toContain('other Context');
            expect(Object.isFrozen(next)).toBe(true);
            a.reportFailure('ordinary render error');
            expect(await a.instance.preview()).toMatchObject(rejected('SNAPSHOT_INVALID'));
            expect(await first.invoke(a.invoke(old, 'captured-1'))).toMatchObject({ ...completed, result: { data: { target: 'a' } } });
            adopt(second, full(next));
            expect(await second.invoke(a.invoke(next, 'captured-2'))).toMatchObject({ ...completed, result: { data: { target: 'other Context' } } });
            expect(dispatched).toHaveLength(2);
            expect(dispatched[0]).not.toBe(dispatched[1]);
            a.replace();
            a.publish('a', 'future');
            const refusedByProducer = await second.invoke(a.invoke(next, 'old-opening'));
            expect(refusedByProducer).toMatchObject({ status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect(a.tool).toHaveBeenCalledTimes(2);
        } finally { turns.close(); other.close(); await a.dispose(); }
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
            expect(turn.release()).toEqual([]);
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

    it('discards Ref reads and dispatch if a supplied callback retires the original turn', async () => {
        const turns = createTurnCoordinator(), a = fixture('a');
        try {
            const turn = turns.beginTurn();
            const [snapshot] = await observe(turn, a.instance);
            adopt(turn, full(snapshot));
            const addresses = new Proxy(['a.File.public'], { getOwnPropertyDescriptor(target, key) {
                if (key === '0') turn.release();
                return Reflect.getOwnPropertyDescriptor(target, key);
            } });
            const dispatch = vi.fn(() => expect(turn.readRefs(addresses)).toMatchObject(rejected('TURN_NOT_ACTIVE')));
            a.control.dispatch = dispatch;
            expect(await turn.invoke(a.invoke(snapshot, 'dispatch-retired-turn'))).toMatchObject(refused('TURN_NOT_ACTIVE'));
            expect(dispatch).toHaveBeenCalledOnce();
            expect(a.tool).not.toHaveBeenCalled();
            expect(a.holds()).toBe(0);
        } finally { turns.close(); await a.dispose(); }
    });

    it('enforces originating Turn binding across fixed single reopen and same-opening updates while allowing same-Turn retry', async () => {
        const turns = createTurnCoordinator(), a = fixture('a');
        try {
            // Turn 1 observes fixed single File (m:1) with value 'A'
            const t1 = turns.beginTurn();
            const [obs1] = await observe(t1, a.instance);
            const plan1: TurnSelection = { turn: t1, apps: [full(obs1)] };
            expect(t1.release()).toEqual([]);

            // Reopen fixed single File (m:2) with value 'B'
            a.replace();
            a.publish('B', 'context-B');
            const t2 = turns.beginTurn();
            const [obs2] = await observe(t2, a.instance);
            expect(obs1.views[0]!.id).toBe('File');
            expect(obs2.views[0]!.id).toBe('File');
            expect(obs1.views[0]!.viewInstanceId).not.toBe(obs2.views[0]!.viewInstanceId);

            // Old Turn 1 plan and bare selection (missing turn) must both fail with TURN_SELECTION_INVALID
            expect(t2.adopt(plan1)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(t2.adopt({ apps: [full(obs1)] } as unknown as TurnSelection)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(t2.adopt({ apps: [] } as unknown as TurnSelection)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            // Retrying the same Preparing Turn with Turn 2's selection succeeds and reads 'B'
            expect(t2.adopt({ turn: t2, apps: [full(obs2)] })).toEqual({ status: 'adopted', cleanupIssues: [] });
            expect(t2.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'B' });
            expect(t2.release()).toEqual([]);

            // Same opening (m:2), updated body/Ref/Context -> 'C'
            a.publish('C', 'context-C');
            const t3 = turns.beginTurn();
            const [obs3] = await observe(t3, a.instance);
            expect(obs3.views[0]!.viewInstanceId).toBe(obs2.views[0]!.viewInstanceId);
            expect(t3.adopt({ turn: t2, apps: [full(obs2)] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(t3.adopt({ apps: [full(obs3)] } as unknown as TurnSelection)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(t3.adopt({ turn: t3, apps: [full(obs3)] })).toEqual({ status: 'adopted', cleanupIssues: [] });
            expect(t3.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'C' });
            expect(await t3.invoke(a.invoke(obs3, 'read-c'))).toMatchObject({ ...completed, result: { data: { target: 'context-C' } } });
            expect(t3.release()).toEqual([]);
        } finally { turns.close(); await a.dispose(); }
    });

    it('immediately revokes dispatch on custom wrapper remap while preserving frozen Ref reads until Turn release', async () => {
        const a = fixture('a', { instanceId: 'run-1' });
        const b = fixture('a', { instanceId: 'run-2' });
        const mapping = new WeakMap<object, InstanceInteraction>();
        const wrapper = { id: 'wrapped-a' };
        mapping.set(wrapper, a.instance);
        const turns = createTurnCoordinator<typeof wrapper>(handle => mapping.get(handle));
        try {
            const turn = turns.beginTurn();
            const observed = await turn.observe([wrapper]);
            if (observed.status !== 'observed' || observed.apps[0]?.status !== 'observed') throw Error('observe failed');
            const snap = observed.apps[0].observation;
            expect(turn.adopt({ turn, apps: [full(snap)] })).toEqual({ status: 'adopted', cleanupIssues: [] });
            expect(await turn.invoke(a.invoke(snap, 'before-remap'))).toMatchObject(completed);

            // Remapping the outer handle to another InstanceInteraction immediately blocks new dispatch
            mapping.set(wrapper, b.instance);
            expect(await turn.invoke(a.invoke(snap, 'after-remap'))).toMatchObject(refused('APP_INTERACTION_UNAVAILABLE'));
            expect(b.tool).not.toHaveBeenCalled();
            // Frozen Ref remains readable on the active Turn until release
            expect(turn.inspectRef('a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            expect(turn.readRefs(['a.File.public'])).toMatchObject({ status: 'ready', refs: [{ value: 'a' }] });
            expect(turn.release()).toEqual([]);
            expect(turn.inspectRef('a.File.public', 'value')).toMatchObject(rejected('TURN_NOT_ACTIVE'));
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });
});
