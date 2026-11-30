import { expect, expectTypeOf, it } from 'vitest';
import * as core from './index.js';
import * as producer from './producer.js';
import * as host from './host.js';

it('exposes shared validation, producer operations and trusted Host operations on their declared entries', () => {
    expect(Object.keys(core).sort()).toEqual([
        'AOTUIError', 'SnapshotDataError', 'ViewMultiplicity', 'canonicalJson', 'captureAppMetadata',
        'checkWireJson', 'compileToolParameters', 'compileValueSchema', 'copyJson', 'copyWireJson',
        'isInstanceName', 'isRefId', 'isToolResultData', 'isViewTypeName', 'utf8Size',
    ].sort());
    expect(Object.keys(producer).sort()).toEqual([
        'APP_LIFECYCLE_PROTOCOL', 'SemanticProjectionCoordinator', 'TOOL_REQUEST_LIMITS', 'VIEW_TYPE_TOOL_PROTOCOL',
        'ViewToolContractError', 'captureSnapshotDraftEnvelope', 'captureSnapshotPrepareIssue', 'captureViewTypes', 'commitAppFrame',
        'createRefCapture', 'createViewOwnedTools', 'hasViewTypeToolAuthoringProtocol', 'isTUIAppFactory', 'readAppFactory', 'validatePreparedSnapshot',
    ].sort());
    expect(Object.keys(host).sort()).toEqual([
        'RAW_TOOL_ARGUMENT_LIMITS', 'REF_ADDRESS_PREFIX', 'captureSnapshotDraftEnvelope', 'captureSnapshotPrepareIssue', 'createAppInteraction',
        'createHostedAppInteraction', 'createSnapshotCore', 'createTurnCoordinator', 'encodeRefLiteral', 'formatRefPath', 'parseRefAddress',
        'prepareViewTypeParameters', 'refConsumerAllowed', 'refPath', 'scopeAllows',
    ].sort());
});

it('distinguishes stored metadata, terminal receipts, admission and waiting in the public declarations', () => {
    expectTypeOf<keyof host.ExecutionBinding>().toEqualTypeOf<'execute'>();
    expectTypeOf<core.Receipt['status']>().toEqualTypeOf<'completed' | 'rejected' | 'unknown'>();
    expectTypeOf<core.Turn['inspectRef']>().returns.toEqualTypeOf<core.InspectRefResult>();
    expectTypeOf<core.Turn['readPublicRefs']>().returns.toEqualTypeOf<core.ReadPublicRefsResult>();
    expectTypeOf<core.AppSnapshot['refs'][number]>().toEqualTypeOf<core.RefDescriptor>();
    expectTypeOf<core.TurnSelection['apps'][number]>().toEqualTypeOf<Readonly<{
        snapshot: core.AppSnapshot; viewIds: readonly string[]; toolIds: readonly string[];
        refs: readonly core.RefGrant[]; closeViewIds: readonly string[];
    }>>();
});

it('dispatches the original committed binding only through its adopted turn, then reads the flat receipt', async () => {
    const identity = { appId: 'app', instanceId: 'instance' };
    const registry = producer.createViewOwnedTools(identity.appId, identity.instanceId);
    const projection = new producer.SemanticProjectionCoordinator({ identity: () => identity });
    const snapshots = host.createSnapshotCore(identity);
    registry.defineViewTypes([{ name: 'Detail', multiplicity: 'multiple', tools: [
        { name: 'read', description: 'Read', inputSchema: { type: 'object', properties: {} } },
    ] }]);
    let calls = 0;
    const commit = producer.commitAppFrame(projection, registry, () => ({ views: [{
        type: 'Detail', idPrefix: 'doc', owner: {}, body: 'Read document', context: { version: 19 },
        refs: [{ id: 'secret', valueSchema: { type: 'string' }, scope: 'private', value: 'private content' }],
        bindings: [{ name: 'read', execute(_args, context) { calls++; return { success: true, data: context }; } }],
    }] }));
    expect(commit.ok).toBe(true);
    expect(projection.publishTo(snapshots.committer, registry.viewTypes()).status).toBe('published');
    const interaction = host.createAppInteraction(snapshots.store, {
        ...identity, policy: {
            project: ({ source }) => ({ refs: [{ viewId: 'doc_1', refId: 'secret' }], toolIds: Object.keys(source.tools), closeViewIds: [] }),
            authorize: () => true, canReadReceipt: () => true,
        }, execution: { retain({ sourceEpoch }) {
            expect(projection.token().epoch).toBe(sourceEpoch);
            const table = registry.retainExecution();
            return { ...table, execution: { resolve(source) { return {
                async execute({ effectiveInput }) {
                    if (source.kind !== 'tool') throw Error('Expected Tool');
                    return table.invokeTypeTool(source.tool, source.receiver, effectiveInput);
                },
            }; } } };
        } },
    });
    const desktop = host.createTurnCoordinator();
    try {
        const observed = await desktop.observe(interaction);
        if (observed.status !== 'observed') throw Error(observed.issue.message);
        const { snapshot } = observed;
        expect(JSON.stringify(snapshot)).not.toContain('private content');
        expect(snapshot.refs[0]).not.toHaveProperty('target');
        const { id } = snapshot.views[0];
        const adopted = desktop.adoptTurn({ apps: [{
            snapshot, viewIds: [id], toolIds: [snapshot.tools[0].id], refs: [{ viewId: id, refId: 'secret' }], closeViewIds: [],
        }] });
        if (adopted.status !== 'adopted') throw Error(adopted.issue.message);
        expect(snapshot.release()).toEqual([]);
        expect(adopted.turn.inspectRef('$ref.app.doc_1.secret', 'schema')).toMatchObject({ status: 'ready' });
        expect(adopted.turn.inspectRef('$ref.app.doc_1.secret', 'value')).toMatchObject({ status: 'rejected' });
        const request: core.Invocation = { appId: snapshot.appId, kind: 'tool', toolId: snapshot.tools[0].id, viewId: id, invocationId: 'call', input: {} };
        const result = await adopted.turn.invoke(request);
        expect(result).toEqual({ appId: 'app', instanceId: 'instance', invocationId: 'call', admitted: true,
            status: 'completed', result: { success: true, data: { version: 19 } } });
        expect(await adopted.turn.invoke(request)).toEqual(result);
        expect(calls).toBe(1);
        expect(adopted.turn.release()).toEqual([]);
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
