import { expect, expectTypeOf, it } from 'vitest';
import * as core from './index.js';
import * as producer from './producer.js';
import * as host from './host.js';

it('exposes shared validation, producer operations and trusted Host operations on their declared entries', () => {
    expect(Object.keys(core).sort()).toEqual([
        'AOTUIError', 'SnapshotDataError', 'ViewMultiplicity', 'canonicalJson', 'captureAppMetadata',
        'checkJsonLimits', 'checkWireJson', 'compileToolParameters', 'compileValueSchema', 'copyJson', 'copyWireJson',
        'isInstanceName', 'isRefId', 'isToolName', 'isToolResultData', 'isViewTypeName', 'utf8Size',
    ].sort());
    expect(Object.keys(producer).sort()).toEqual([
        'APP_PROTOCOL', 'APP_PROTOCOL_MAJOR', 'SemanticProjectionCoordinator',
        'ViewToolContractError', 'captureSnapshotDraftEnvelope', 'captureSnapshotPrepareIssue', 'captureViewTypes', 'commitAppFrame',
        'createViewOwnedTools', 'readAppFactory', 'validatePreparedSnapshot',
    ].sort());
    expect(Object.keys(host).sort()).toEqual([
        'INVOCATION_INPUT_LIMITS', 'SNAPSHOT_SCHEMA_VERSION', 'captureSnapshotDraftEnvelope', 'captureSnapshotPrepareIssue', 'createAppInteraction',
        'createHostedAppInteraction', 'createSnapshotCore', 'createTurnCoordinator', 'formatRefPath', 'getTurnObservations', 'parseRefAddress',
        'prepareViewTypeParameters', 'refConsumerAllowed', 'refPath', 'scopeAllows',
    ].sort());
});

it('distinguishes stored metadata, terminal receipts, admission and waiting in the public declarations', () => {
    expectTypeOf<keyof host.ExecutionBinding>().toEqualTypeOf<'execute'>();
    expectTypeOf<core.Receipt['status']>().toEqualTypeOf<'completed' | 'rejected' | 'unknown'>();
    expectTypeOf<core.Turn['inspectRef']>().returns.toEqualTypeOf<core.InspectRefResult>();
    expectTypeOf<core.Turn['readPublicRefs']>().returns.toEqualTypeOf<core.ReadPublicRefsResult>();
    expectTypeOf<core.AppObservation['refs'][number]>().toEqualTypeOf<core.RefDescriptor>();
    expectTypeOf<keyof core.AppObservation>().toEqualTypeOf<'appId' | 'instanceId' | 'views' | 'tools' | 'refs'>();
    expectTypeOf<keyof core.TurnSelection['apps'][number]>().toEqualTypeOf<
        'appId' | 'instanceId' | keyof core.AppSelection>();
    expectTypeOf<core.AppSelection['views'][number]>().toEqualTypeOf<core.ViewGrant>();
    expectTypeOf<keyof Extract<core.Invocation, { kind: 'tool' }>>().toEqualTypeOf<
        'invocationId' | 'appId' | 'kind' | 'toolId' | 'viewId' | 'args' | 'refSlots'>();
});

it('dispatches the original committed binding only through its adopted turn, then reads the flat receipt', async () => {
    const identity = { appId: 'app', instanceId: 'instance' };
    const registry = producer.createViewOwnedTools(identity.appId, identity.instanceId);
    const projection = new producer.SemanticProjectionCoordinator({ identity: () => identity });
    const snapshots = host.createSnapshotCore(identity);
    let calls = 0;
    registry.defineViewTypes([{ name: 'Detail', multiplicity: 'multiple', idPrefix: 'doc', contextual: true, tools: [
        { name: 'read', description: 'Read', inputSchema: { type: 'object', properties: {} },
            execute(_args, context) { calls++; return { success: true, data: context }; } },
    ] }]);
    const commit = producer.commitAppFrame(projection, registry, () => ({ views: [{
        type: 'Detail', key: 'document', body: 'Read document', context: { version: 19 },
        refs: [{ id: 'secret', valueSchema: { type: 'string' }, scope: 'private', value: 'private content' }],
    }] }));
    expect(commit.ok).toBe(true);
    expect(projection.publishTo(snapshots.committer, registry.viewTypes()).status).toBe('published');
    const interaction = host.createAppInteraction(snapshots.store, {
        ...identity, policy: {
            project: ({ source }) => ({ views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
                refs: [{ viewId: 'doc_1', refId: 'secret' }], closeViewIds: [] }),
            authorize: () => true, canReadReceipt: () => true,
        }, execution: { retain({ sourceEpoch }) {
            expect(projection.token().epoch).toBe(sourceEpoch);
            return { retainExecution: () => () => {}, release() {}, execution: { resolve(source) { return {
                async execute({ effectiveArgs }, original) {
                    if (source.kind !== 'tool') throw Error('Expected Tool');
                    return registry.invokeTypeTool(source.tool, source.receiver, effectiveArgs, original);
                },
            }; } } };
        } },
    });
    const desktop = host.createTurnCoordinator();
    try {
        const turn = desktop.beginTurn();
        const observed = await turn.observe([interaction]);
        if (observed.status !== 'observed') throw Error(observed.issue.message);
        const app = observed.apps[0]!;
        if (app.status !== 'observed') throw Error(app.issue.message);
        const snapshot = app.observation;
        expect(JSON.stringify(snapshot)).not.toContain('private content');
        expect(snapshot.refs[0]).not.toHaveProperty('value');
        const { id } = snapshot.views[0];
        const adopted = turn.adopt({ apps: [{
            appId: snapshot.appId, instanceId: snapshot.instanceId, views: [{ viewId: id, toolIds: [snapshot.tools[0].id] }],
            refs: [{ viewId: id, refId: 'secret' }], closeViewIds: [],
        }] });
        if (adopted.status !== 'adopted') throw Error(adopted.issue.message);
        expect(snapshot).not.toHaveProperty('release');
        expect(desktop).not.toHaveProperty('adoptTurn');
        expect(desktop).not.toHaveProperty('observe');
        expect(turn.inspectRef('app.doc_1.secret', 'schema')).toMatchObject({ status: 'ready' });
        expect(turn.inspectRef('app.doc_1.secret', 'value')).toMatchObject({ status: 'rejected' });
        const request: core.Invocation = { appId: snapshot.appId, kind: 'tool', toolId: snapshot.tools[0].id, viewId: id, invocationId: 'call', args: {} };
        const result = await turn.invoke(request);
        expect(result).toEqual({ appId: 'app', instanceId: 'instance', invocationId: 'call', admitted: true,
            status: 'completed', result: { success: true, data: { version: 19 } } });
        expect(await turn.invoke(request)).toEqual(result);
        expect(calls).toBe(1);
        expect(turn.release()).toEqual([]);
        expect(await interaction.readReceipt('call')).toEqual(result);
        expect(interaction).not.toHaveProperty('invoke');
        expect(interaction).not.toHaveProperty('adoptObservation');
        expect(snapshots.store).not.toHaveProperty('resolveRef');
        expect(snapshots.store.inspect().activeHolds).toBe(0);
    } finally {
        desktop.close();
        interaction.close();
        await interaction.whenClosed();
        projection.close(); registry.dispose(); snapshots.lifecycle.dispose();
    }
});
