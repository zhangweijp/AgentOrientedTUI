import { describe, expect, it, vi } from 'vitest';
import { commitAppFrame, SemanticProjectionCoordinator } from '../projection/coordinator.js';
import { createSnapshotCore } from '../snapshot/store.js';
import { isAppId, type JsonObject, type StoredSnapshot } from '../snapshot/types.js';
import { createViewOwnedTools } from '../tool/view-owned-tools.js';
import { createAppInteraction } from './app-interaction.js';
import type { AppInteractionPolicy, AppSnapshot, InvocationContext, RetainedExecution, TurnSelection } from './app-interaction-types.js';
import { projectCompleteViews } from './snapshot-selection.js';
import { createTurnCoordinator } from './request-sources.js';

const definition = { name: 'read', description: 'Read the selected value',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } } };
type Coordinator = ReturnType<typeof createTurnCoordinator>;
type Choice = TurnSelection['apps'][number];
const completed = { status: 'completed', admitted: true };
const refused = (code: string) => ({ status: 'rejected', admitted: false, issue: { code } });
const rejected = (code: string) => ({ status: 'rejected', issue: { code } });

function gate() {
    let open!: () => void;
    const ready = new Promise<void>(resolve => { open = resolve; });
    return { open, ready };
}

function fixture(turns: Coordinator, appId: string, options: { multiple?: boolean; instanceId?: string; copyRead?: boolean } = {}) {
    if (!isAppId(appId)) throw Error('fixture identity');
    const instanceId = options.instanceId ?? appId + '-run';
    const identity = { appId, instanceId };
    const core = createSnapshotCore(identity);
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    const registry = createViewOwnedTools(appId, instanceId);
    let requested: object[] = Array.from({ length: options.multiple ? 2 : 1 }, () => ({}));
    let acquisitions = 0;
    let physicalSampleReleases = 0;
    const tool = vi.fn((input: JsonObject, context: JsonObject) => ({
        success: true as const, data: { target: context.target, text: input.text ?? null },
    }));
    const onClose = vi.fn((context: JsonObject) => ({ success: true as const, data: { target: context.target } }));
    registry.defineViewTypes([{ name: 'File', multiplicity: options.multiple ? 'multiple' : 'single', contextual: true,
        tools: [{ ...definition, execute: (input, context) => tool(input, context!),
            enabled: context => context?.enabled === true }],
        onClose: { execute: context => onClose(context!) },
    }]);
    const control: {
        project: AppInteractionPolicy['project'];
        authorize: AppInteractionPolicy['authorize'];
        readIdentity?: () => void;
        execute?: (context: InvocationContext) => Promise<void>;
        release?: () => void;
        exposeTools: boolean;
    } = { project: projectCompleteViews, authorize: () => true, exposeTools: true };
    const store = {
        ...core.store,
        readAppIdentity(id: string) { control.readIdentity?.(); return core.store.readAppIdentity(id); },
        readLatest(id: string) {
            const read = core.store.readLatest(id);
            if (read.status === 'ready' && options.copyRead) return { status: 'ready' as const, snapshot: { ...read.snapshot } };
            return read;
        },
        acquire(id: string) { acquisitions++; return core.store.acquire(id); },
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
                            ? registry.invokeTypeTool(source.tool, source.receiver, context.effectiveInput, original)
                            : registry.closeView(source.viewType, source.receiver, original);
                    } };
                } },
            };
        },
    }, canExposeTools: () => control.exposeTools });
    function publish(body: string, target = body, count = requested.length, enabled = true) {
        const result = commitAppFrame(projection, registry, () => ({ views: requested.slice(0, count).map((owner, index) => ({
            owner, type: 'File', body, context: { target: target + (options.multiple ? ':' + index : ''), enabled: enabled && index === 0 },
            refs: (['public', 'protected', 'private'] as const).map(scope => ({
                id: scope, scope, value: body, valueSchema: { type: 'string' },
            })),
        })) }));
        if (!result.ok) throw Error(result.issue.message);
        const accepted = projection.publishTo(core.committer, core.store.inspect().currentSnapshots ? undefined : registry.viewTypes());
        if (accepted.status === 'rejected') throw Error(accepted.issue.message);
        return accepted.snapshot;
    }
    publish(appId);
    return {
        identity, core, instance, control, tool, onClose, registry, publish,
        acquisitions: () => acquisitions,
        physicalSampleReleases: () => physicalSampleReleases,
        replace() { requested = requested.map(() => ({})); },
        holds: () => core.store.inspect().activeHolds,
        async sample(isLive?: () => boolean) {
            const result = await turns.observe(instance, isLive);
            if (result.status !== 'observed') throw Error(result.issue.code);
            return result.snapshot;
        },
        invoke(snapshot: AppSnapshot, invocationId: string, text = 'literal', viewId?: string) {
            return { appId: snapshot.appId, kind: 'tool' as const, invocationId, toolId: snapshot.tools[0]!.id, input: { text },
                ...(viewId === undefined ? {} : { viewId }) };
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

function full(snapshot: AppSnapshot): Choice {
    return { snapshot, viewIds: snapshot.views.map(view => view.id), toolIds: snapshot.tools.map(tool => tool.id),
        refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })),
        closeViewIds: snapshot.views.filter(view => view.canClose).map(view => view.id) };
}
function adopt(turns: Coordinator, ...apps: Choice[]) {
    const result = turns.adoptTurn({ apps });
    if (result.status !== 'adopted') throw Error(result.issue.code);
    return result;
}

describe('Atomic Snapshot adoption', () => {
    it.each([false, true])('binds a real sample and keeps preview and low-level interaction separate, copied reads=%s', async copyRead => {
        const turns = createTurnCoordinator(), app = fixture(turns, 'a', { copyRead });
        try {
            const preview = await app.instance.preview();
            expect(preview).toMatchObject({ status: 'previewed', appId: 'a', views: [{ id: 'File', body: 'a' }] });
            expect(app.acquisitions()).toBe(0);
            for (const escaped of ['adoptObservation', 'observe', 'invoke', 'releaseObservation'])
                expect(app.instance).not.toHaveProperty(escaped);
            const snapshot = await app.sample();
            const before = app.acquisitions();
            expect(await Reflect.apply(turns.observe, turns, [app.instance, () => true, {}])).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            const { turn } = adopt(turns, full(snapshot));
            expect(app.acquisitions()).toBe(before);
            expect(snapshot.release()).toEqual([]);
            expect(app.holds()).toBe(1);
            expect(turns.adoptTurn({ apps: [full(snapshot)] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            const result = await turn.invoke(app.invoke(snapshot, 'read', '$ref.a.File.public'));
            expect(result).toMatchObject({ ...completed, result: { data: { text: 'a' } } });
            expect(turn.release()).toEqual([]);
            expect(await app.instance.readReceipt('read')).toEqual(result);
            expect(app.holds()).toBe(0);
        } finally { turns.close(); await app.dispose(); }
    });

    it('keeps the old turn until all choices pass and accepts empty management-only or empty App selections', async () => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a'), b = fixture(turns, 'b'), c = fixture(turns, 'c');
        try {
            const [firstA, firstB, firstC] = await Promise.all([a.sample(), b.sample(), c.sample()]);
            const { turn: old } = adopt(turns, full(firstA), full(firstB), full(firstC));
            const [nextA, nextB] = await Promise.all([a.sample(), b.sample()]);
            const before = [a.acquisitions(), b.acquisitions(), c.acquisitions()];
            expect(turns.adoptTurn({ apps: [full(nextA), { ...full(nextB), toolIds: ['unknown'] }] }))
                .toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(turns.adoptTurn({ apps: [full(nextA), full(nextA)] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(old.isCurrent).toBe(true);
            expect(old.inspectRef('$ref.c.File.public', 'value')).toEqual({ status: 'ready', value: 'c' });
            expect([a.acquisitions(), b.acquisitions(), c.acquisitions()]).toEqual(before);
            expect(await old.invoke(c.invoke(firstC, 'still-live'))).toMatchObject(completed);

            const { turn: next } = adopt(turns, { snapshot: nextA, viewIds: [], toolIds: [], refs: [], closeViewIds: [] }, full(nextB));
            expect(old.isCurrent).toBe(false);
            expect(old.release()).toEqual([]);
            expect(await old.invoke(c.invoke(firstC, 'retired'))).toMatchObject(refused('TURN_NOT_ACTIVE'));
            expect(next.inspectRef('$ref.a.File.public', 'value')).toMatchObject(rejected('REF_NOT_VISIBLE'));
            expect(await next.invoke(a.invoke(nextA, 'not-selected'))).toMatchObject(refused('TOOL_UNAVAILABLE'));
            expect([a.holds(), b.holds(), c.holds()]).toEqual([1, 1, 0]);
            const managementOnly = adopt(turns).turn;
            expect(next.isCurrent).toBe(false);
            expect([a.holds(), b.holds(), c.holds()]).toEqual([0, 0, 0]);
            expect(managementOnly.readPublicRefs()).toEqual({ status: 'ready', refs: [] });
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose(), c.dispose()]); }
    });

    it('rejects fabricated handles, cross-Desktop samples and opaque identities copied out of metadata', async () => {
        const turns = createTurnCoordinator(), other = createTurnCoordinator();
        const a = fixture(turns, 'a'), b = fixture(other, 'b');
        try {
            const snapshot = await a.sample(), foreign = await b.sample();
            for (const choice of [full(foreign), full({ ...snapshot }), { ...full(snapshot), snapshot: snapshot.id }]) {
                expect(turns.adoptTurn({ apps: [choice] } as TurnSelection)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            }
            snapshot.release();
            expect(turns.adoptTurn({ apps: [full(snapshot)] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(a.holds()).toBe(0);
            expect(b.holds()).toBe(1);
            expect(adopt(other, full(foreign)).turn.isCurrent).toBe(true);
        } finally { turns.close(); other.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('requires four dense explicit lists and rejects unknown, duplicate, null, missing and accessor entries', async () => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a');
        const accessor = vi.fn(() => { throw Error('secret'); });
        try {
            const snapshot = await a.sample();
            const choice = full(snapshot);
            for (const field of ['viewIds', 'toolIds', 'refs', 'closeViewIds'] as const) {
                const { [field]: entries, ...omitted } = choice;
                const invalid = [omitted, { ...choice, [field]: undefined }, { ...choice, [field]: null },
                    { ...choice, [field]: [...entries, ...entries] }, { ...choice, [field]: Array(1) },
                    Object.defineProperty({ ...choice }, field, { get: accessor, enumerable: true })];
                for (const malformed of invalid)
                    expect(turns.adoptTurn({ apps: [malformed as Choice] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            }
            const noElement = Object.defineProperty([choice], '0', { get: accessor, enumerable: true });
            for (const malformed of [{}, { apps: [] , extra: true }, { apps: [choice], get field() { return accessor(); } },
                { apps: new Array(1) }, { apps: noElement },
                { apps: [{ ...choice, closeViewIds: ['forged'] }] }, { apps: [{ ...choice, viewIds: ['forged'] }] },
                { apps: [{ ...choice, refs: [{ viewId: 'File', refId: 'absent' }] }] }]) {
                expect(turns.adoptTurn(malformed as TurnSelection)).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            }
            expect(accessor).not.toHaveBeenCalled();
            const { turn } = adopt(turns, choice);
            expect(turn.isCurrent).toBe(true);
            expect(snapshot.release()).toEqual([]);
        } finally { turns.close(); await a.dispose(); }
    });

    it.each(['release', 'stop', 'nested adopt'] as const)('rechecks every sample when verification of B can %s A', async action => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a'), b = fixture(turns, 'b');
        try {
            const [firstA, firstB] = await Promise.all([a.sample(), b.sample()]);
            const previous = adopt(turns, full(firstA), full(firstB)).turn;
            const [nextA, nextB] = await Promise.all([a.sample(), b.sample()]);
            b.control.readIdentity = () => {
                b.control.readIdentity = undefined;
                if (action === 'release') nextA.release();
                if (action === 'stop') a.core.lifecycle.stop();
                if (action === 'nested adopt') expect(adopt(turns).turn.isCurrent).toBe(true);
            };
            expect(turns.adoptTurn({ apps: [full(nextA), full(nextB)] }).status).toBe('rejected');
            expect(previous.isCurrent).toBe(action !== 'nested adopt');
            if (previous.isCurrent) {
                expect(await previous.invoke(b.invoke(firstB, 'old-b'))).toMatchObject(completed);
                expect(previous.inspectRef('$ref.a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            }
            expect(b.holds()).toBe(action === 'nested adopt' ? 1 : 2);
            nextA.release();
            nextB.release();
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('installs the new turn before cleanup callbacks and reports each obsolete-source cleanup failure', async () => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a'), b = fixture(turns, 'b');
        try {
            const [aa, bb] = await Promise.all([a.sample(), b.sample()]);
            const old = adopt(turns, full(aa), full(bb)).turn;
            const [nextA, nextB] = await Promise.all([a.sample(), b.sample()]);
            a.control.release = () => {
                expect(old.isCurrent).toBe(false);
                expect(old.release()).toEqual([]);
                throw Error('cleanup details stay private');
            };
            const next = adopt(turns, full(nextA), full(nextB));
            expect(next.cleanupIssues).toMatchObject([{ code: 'SNAPSHOT_RELEASE_FAILED' }]);
            expect(JSON.stringify(next.cleanupIssues)).not.toContain('cleanup details');
            expect([a.holds(), b.holds()]).toEqual([1, 1]);
            expect(next.turn.isCurrent).toBe(true);
            a.control.release = undefined;
            expect(next.turn.release()).toEqual([]);
            expect([a.holds(), b.holds()]).toEqual([0, 0]);
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('keeps cleanup ownership when one retired source closes a second source reentrantly', async () => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a'), b = fixture(turns, 'b');
        try {
            const [aa, bb] = await Promise.all([a.sample(), b.sample()]);
            const previous = adopt(turns, full(aa), full(bb)).turn;
            a.control.release = () => { b.instance.close(); };
            b.control.release = () => { throw Error('B physical release failed'); };
            const next = adopt(turns);
            expect(next.turn.isCurrent).toBe(true);
            expect(previous.isCurrent).toBe(false);
            expect(next.cleanupIssues).toMatchObject([{ code: 'SNAPSHOT_RELEASE_FAILED' }]);
            expect([a.holds(), b.holds()]).toEqual([0, 0]);
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('settles parallel samples arriving after Desktop close and reports late cleanup failures', async () => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a'), b = fixture(turns, 'b');
        const gateA = gate(), gateB = gate();
        try {
            a.control.project = async context => { await gateA.ready; return projectCompleteViews(context); };
            b.control.project = async context => { await gateB.ready; return projectCompleteViews(context); };
            a.control.release = () => { throw Error('late release'); };
            const pending = [turns.observe(a.instance), turns.observe(b.instance)];
            expect([a.holds(), b.holds()]).toEqual([1, 1]);
            turns.close();
            gateB.open();
            expect(await pending[1]).toMatchObject(rejected('SNAPSHOT_UNAVAILABLE'));
            expect([a.holds(), b.holds()]).toEqual([1, 0]);
            gateA.open();
            const results = await Promise.allSettled(pending);
            expect(results[0]).toMatchObject({ status: 'fulfilled',
                value: { ...rejected('SNAPSHOT_UNAVAILABLE'), issue: { code: 'SNAPSHOT_UNAVAILABLE', message: expect.stringContaining('Releasing the late sample') } } });
            expect([a.physicalSampleReleases(), b.physicalSampleReleases()]).toEqual([1, 1]);
            expect([a.holds(), b.holds()]).toEqual([0, 0]);
        } finally { gateA.open(); gateB.open(); turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it.each(['resolve', 'throw'] as const)('keeps the original JSON accounted while a closing App project waits to %s', async outcome => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a');
        const finish = gate(), entered = gate();
        const settled = vi.fn();
        try {
            a.control.project = async context => {
                entered.open();
                await finish.ready;
                expect(context.signal.aborted).toBe(true);
                expect(context.source.views[0]?.body).toBe('a');
                if (outcome === 'throw') throw Error('Grant failed late');
                return projectCompleteViews(context);
            };
            const observed = turns.observe(a.instance);
            await entered.ready;
            a.core.lifecycle.stop();
            a.instance.close();
            void a.instance.whenClosed().then(settled);
            await Promise.resolve();
            expect(settled).not.toHaveBeenCalled();
            expect(a.physicalSampleReleases()).toBe(1);
            expect(a.core.store.inspect()).toMatchObject({ activeHolds: 1, heldSnapshots: 1 });
            finish.open();
            expect(await observed).toMatchObject({ status: 'rejected' });
            await a.instance.whenClosed();
            expect(settled).toHaveBeenCalledOnce();
            expect(a.physicalSampleReleases()).toBe(1);
            expect(a.core.store.inspect()).toMatchObject({ activeHolds: 0, heldSnapshots: 0 });
        } finally { finish.open(); turns.close(); await a.dispose(); }
    });
});

describe('Frozen routes and retained data', () => {
    it('applies selected body to each Tool receiver and Ref while granting close independently', async () => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a', { multiple: true });
        try {
            const snapshot = await a.sample();
            const first = snapshot.views[0]!.id, second = snapshot.views[1]!.id;
            expect(turns.adoptTurn({ apps: [{ ...full(snapshot), viewIds: [second], refs: [] }] }))
                .toMatchObject(rejected('TURN_SELECTION_INVALID'));
            expect(turns.adoptTurn({ apps: [{ ...full(snapshot), viewIds: [first] }] }))
                .toMatchObject(rejected('TURN_SELECTION_INVALID'));
            const choice = { ...full(snapshot), viewIds: [first], refs: [{ viewId: first, refId: 'public' }], closeViewIds: [second] };
            const { turn } = adopt(turns, choice);
            expect(await turn.invoke(a.invoke(snapshot, 'missing-view'))).toMatchObject(refused('TOOL_INVALID_ARGS'));
            expect(await turn.invoke(a.invoke(snapshot, 'disabled-view', 'literal', second))).toMatchObject(refused('TOOL_UNAVAILABLE'));
            expect(await turn.invoke(a.invoke(snapshot, 'allowed', 'literal', first))).toMatchObject(completed);
            expect(turn.inspectRef('$ref.a.' + second + '.public', 'value')).toMatchObject(rejected('REF_NOT_VISIBLE'));
            const close = { appId: snapshot.appId, kind: 'closeView' as const, invocationId: 'close', viewId: second };
            expect(await turn.invoke({ ...close, viewId: first })).toMatchObject(refused('VIEW_CLOSE_NOT_GRANTED'));
            expect(await turn.invoke({ ...close, viewInstanceId: 'm:2' } as never)).toMatchObject(refused('INVOCATION_INVALID'));
            expect(await turn.invoke(close)).toMatchObject({ ...completed, result: { data: { target: 'a:1' } } });
            expect(a.onClose).toHaveBeenCalledOnce();
        } finally { turns.close(); await a.dispose(); }
    });

    it('keeps system grant ceilings, including read-only execution, when selecting the actual turn', async () => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a');
        try {
            a.control.exposeTools = false;
            a.control.project = context => ({ ...projectCompleteViews(context), refs: [{ viewId: 'File', refId: 'public' }] });
            const snapshot = await a.sample();
            const toolId = JSON.stringify(['a', 'File', 'read']);
            expect(snapshot.tools).toEqual([]);
            expect(snapshot.views[0]).toMatchObject({ canClose: false, toolIds: [] });
            for (const patch of [{ toolIds: [toolId] }, { refs: [{ viewId: 'File', refId: 'private' }] }, { closeViewIds: ['File'] }]) {
                expect(turns.adoptTurn({ apps: [{ ...full(snapshot), ...patch }] })).toMatchObject(rejected('TURN_SELECTION_INVALID'));
            }
            const { turn } = adopt(turns, full(snapshot));
            expect(turn.inspectRef('$ref.a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
        } finally { turns.close(); await a.dispose(); }
    });

    it('applies restricted Ref consumer upper bounds with exact opening identity', async () => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a'), b = fixture(turns, 'b');
        try {
            const bs = await b.sample();
            const upper = { ...b.identity, viewId: 'File', viewInstanceId: bs.views[0]!.viewInstanceId };
            a.control.project = context => ({ ...projectCompleteViews(context),
                refs: [{ viewId: 'File', refId: 'public', consumers: [upper] }] });
            const first = await a.sample();
            const allowed = { viewId: 'File', refId: 'public' };
            const forgery = { ...allowed, consumers: [{ ...upper, viewInstanceId: 'm:2' }] };
            expect(turns.adoptTurn({ apps: [{ ...full(first), refs: [forgery] }, full(bs)] }))
                .toMatchObject(rejected('TURN_SELECTION_INVALID'));
            const { turn } = adopt(turns, { ...full(first), refs: [allowed] }, full(bs));
            expect(await turn.invoke(b.invoke(bs, 'from-a', '$ref.a.File.public')))
                .toMatchObject({ ...completed, result: { data: { text: 'a' } } });

            b.replace();
            b.publish('b');
            const freshB = await b.sample(), sameSource = await a.sample();
            const next = adopt(turns, full(sameSource), full(freshB)).turn;
            expect(await next.invoke(b.invoke(freshB, 'old-opening-only', '$ref.a.File.public')))
                .toMatchObject(refused('REF_NOT_VISIBLE'));
            expect(next.inspectRef('$ref.a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });

            const third = await a.sample(), thirdB = await b.sample();
            const none = adopt(turns, { ...full(third), refs: [{ ...allowed, consumers: [] }] }, full(thirdB)).turn;
            expect(none.inspectRef('$ref.a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            expect(await none.invoke(b.invoke(thirdB, 'empty-consumer-list', '$ref.a.File.public')))
                .toMatchObject(refused('REF_NOT_VISIBLE'));
        } finally { turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('preserves original Ref schema and public data after real source stop and Store disposal', async () => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a'), b = fixture(turns, 'b');
        const pending = await a.sample();
        try {
            const [aa, bb] = await Promise.all([a.sample(), b.sample()]);
            const { turn } = adopt(turns, full(aa), full(bb));
            a.publish('a later');
            expect(turn.inspectRef('$ref.a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            a.publish('closed', 'closed', 0);
            expect(turn.inspectRef('$ref.a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
            a.core.lifecycle.stop();
            a.instance.close();
            a.core.lifecycle.dispose();
            a.registry.dispose();
            await a.instance.whenClosed();
            expect(a.holds()).toBe(0);
            expect(a.physicalSampleReleases()).toBe(2);
            expect(turns.adoptTurn({ apps: [full(pending)] }).status).toBe('rejected');
            expect(turn.isCurrent).toBe(true);
            for (const scope of ['protected', 'private']) {
                expect(turn.inspectRef('$ref.a.File.' + scope, 'schema')).toEqual({ status: 'ready', schema: { type: 'string' } });
                expect(turn.inspectRef('$ref.a.File.' + scope, 'value')).toMatchObject(rejected('REF_VALUE_PRIVATE'));
            }
            expect(turn.readPublicRefs()).toMatchObject({ status: 'ready', refs: [
                { appId: 'a', viewId: 'File', refId: 'public', value: 'a' },
                { appId: 'b', viewId: 'File', refId: 'public', value: 'b' },
            ] });
            expect(await turn.invoke(b.invoke(bb, 'stopped-source', '$ref.a.File.public')))
                .toMatchObject({ ...completed, result: { data: { text: 'a' } } });
            expect(await turn.invoke(a.invoke(aa, 'stopped-target'))).toMatchObject({ status: 'rejected', admitted: false });
            const replacement = fixture(turns, 'a', { instanceId: 'successor' });
            try {
                replacement.publish('new-run');
                const fresh = await replacement.sample();
                expect(turn.inspectRef('$ref.a.File.public', 'value')).toEqual({ status: 'ready', value: 'a' });
                expect(await turn.invoke(a.invoke(aa, 'cannot-rebind'))).toMatchObject({ status: 'rejected', admitted: false });
                expect(replacement.tool).not.toHaveBeenCalled();
                fresh.release();
            } finally { await replacement.dispose(); }
        } finally { pending.release(); turns.close(); await Promise.all([a.dispose(), b.dispose()]); }
    });

    it('freezes different Contexts for content-identical samples and honors the actual receiving opening', async () => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a');
        try {
            const dataBefore = a.core.store.readLatest('a');
            if (dataBefore.status !== 'ready') throw Error('Expected original data');
            const projected: Parameters<AppInteractionPolicy['project']>[0]['source'][] = [];
            const authorized: string[] = [];
            a.control.project = context => { projected.push(context.source); return projectCompleteViews(context); };
            a.control.authorize = context => { authorized.push(context.source.snapshotId); return true; };
            const old = await a.sample();
            const dataAfter = a.publish('a', 'other Context');
            const next = await a.sample();
            expect(dataBefore.snapshot.id).not.toBe(dataAfter.id);
            expect(dataBefore.snapshot.views).toEqual(dataAfter.views);
            expect(dataBefore.snapshot.refs).toEqual(dataAfter.refs);
            expect(dataBefore.snapshot.tools).toEqual(dataAfter.tools);
            expect(old.views).toEqual(next.views);
            expect(old.id).not.toBe(next.id);
            expect(projected.map(source => source.id)).toEqual([old.id, next.id]);
            for (const [index, source] of projected.entries()) {
                expect(Object.keys(source).sort()).toEqual(['appId', 'id', 'instanceId', 'refs', 'tools', 'views']);
                const original = index === 0 ? dataBefore.snapshot : dataAfter;
                expect(source.refs).toBe(original.refs);
                expect(source.views).toBe(original.views);
                expect(source.tools).toBe(original.tools);
                expect(JSON.stringify(source)).not.toContain('other Context');
                expect(Object.isFrozen(source)).toBe(true);
            }
            const first = adopt(turns, full(old)).turn;
            a.core.lifecycle.invalidatePublication({ code: 'SNAPSHOT_INVALID', message: 'ordinary render error' });
            expect(await turns.observe(a.instance)).toMatchObject(rejected('SNAPSHOT_INVALID'));
            expect(await first.invoke(a.invoke(old, 'captured-1'))).toMatchObject({ ...completed, result: { data: { target: 'a' } } });
            const second = adopt(turns, full(next)).turn;
            expect(await second.invoke(a.invoke(next, 'captured-2'))).toMatchObject({ ...completed, result: { data: { target: 'other Context' } } });
            expect(authorized).toEqual([old.id, next.id]);
            a.replace();
            a.publish('a', 'future');
            const refusedByProducer = await second.invoke(a.invoke(next, 'old-opening'));
            expect(refusedByProducer).toMatchObject({ status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect(a.tool).toHaveBeenCalledTimes(2);
        } finally { turns.close(); await a.dispose(); }
    });

    it('releases the retired turn but protects a dispatched task that has not entered its original handler', async () => {
        const turns = createTurnCoordinator(), a = fixture(turns, 'a');
        const enteredTransport = gate(), receiverReady = gate();
        let running: ReturnType<ReturnType<typeof adopt>['turn']['invoke']> | undefined;
        try {
            const snapshot = await a.sample();
            const { turn } = adopt(turns, full(snapshot));
            a.control.execute = async () => { enteredTransport.open(); await receiverReady.ready; };
            running = turn.invoke(a.invoke(snapshot, 'dispatched'));
            await enteredTransport.ready;
            expect(a.tool).not.toHaveBeenCalled();
            expect(a.holds()).toBe(2);
            expect(adopt(turns).turn.isCurrent).toBe(true);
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
        const turns = createTurnCoordinator(), a = fixture(turns, 'a');
        const authorized = gate(), proceed = gate();
        try {
            const snapshot = await a.sample(), { turn } = adopt(turns, full(snapshot));
            a.control.authorize = async () => { authorized.open(); await proceed.ready; return true; };
            const original = turn.invoke(a.invoke(snapshot, 'awaiting-authorization'));
            await authorized.ready;
            const addresses = new Proxy(['$ref.a.File.public'], { getOwnPropertyDescriptor(target, key) {
                if (key === '0') turn.release();
                return Reflect.getOwnPropertyDescriptor(target, key);
            } });
            expect(turn.readPublicRefs(addresses)).toMatchObject(rejected('TURN_NOT_ACTIVE'));
            proceed.open();
            expect(await original).toMatchObject(refused('TURN_NOT_ACTIVE'));
            expect(a.tool).not.toHaveBeenCalled();
            expect(a.holds()).toBe(0);
        } finally { proceed.open(); turns.close(); await a.dispose(); }
    });
});
