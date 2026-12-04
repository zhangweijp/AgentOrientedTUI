import { expect, it, vi } from 'vitest';
import { createTurnCoordinator, type AppInteractionPolicy } from '@aotui/core/host';
import { createAppId } from '../../spi/core/id-factory.js';
import { SemanticSnapshotReceiver } from './receiver.js';

const appId = createAppId('app');
const instanceId = 'instance';
const policy: AppInteractionPolicy = {
    project: ({ source }) => ({ views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), closeViewIds: [], refs: [] }),
    authorize: () => true,
    canReadReceipt: () => true,
};

it('keeps Runtime receipt time monotonic when the wall clock moves backwards', async () => {
    const receiver = new SemanticSnapshotReceiver(appId, instanceId);
    const declarations = [{ name: 'Page', id: 'page', multiplicity: 'single', contextual: false, hasClose: false, tools: [
        { name: 'read', description: 'Read', inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false } },
    ] }];
    const published = receiver.accept({ sourceEpoch: 1,
        views: [{ id: 'page', type: 'Page', viewInstanceId: 'm:1', name: 'Page', body: '', tools: ['read'], canClose: false }],
        refs: [],
    }, declarations);
    if (published.status === 'rejected') throw Error(published.issue.message);
    const release = vi.fn();
    const execution = { resolve: () => ({ execute: () => ({ status: 'completed' as const, result: { success: true as const } }) }) };
    const sample = async () => {
        const held = receiver.hold(published.snapshot.id);
        return held.status === 'acquired'
            ? { status: 'sampled' as const, hold: { ...held.hold, release() { held.hold.release(); release(); } }, execution }
            : held;
    };
    const { interaction } = receiver.interaction(policy, sample, true, () => {});
    expect(() => receiver.interaction(policy, sample, true, () => {})).toThrow('already owns an interaction source');
    const coordinator = createTurnCoordinator();
    try {
        const turn = coordinator.beginTurn();
        const observed = await turn.observe([interaction]);
        if (observed.status === 'rejected') throw Error(observed.issue.message);
        const first = observed.apps[0]!;
        if (first.status === 'rejected') throw Error(first.issue.message);
        const snapshot = first.observation;
        const adopted = turn.adopt({ apps: [{ appId: snapshot.appId, instanceId: snapshot.instanceId, views: [{ viewId: 'page', toolIds: [snapshot.tools[0].id] }], closeViewIds: [], refs: [] }] });
        if (adopted.status === 'rejected') throw Error(adopted.issue.message);
        const request = { kind: 'tool' as const, appId, toolId: snapshot.tools[0].id, viewId: 'page', args: {} };
        expect(await turn.invoke({ ...request, invocationId: 'first' })).toMatchObject({ status: 'completed' });
        const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
        try {
            expect(await turn.invoke({ ...request, invocationId: 'second' }, { timeoutMs: 200 })).toMatchObject({ status: 'completed' });
            clock.mockReturnValue(1_000_000);
            expect(await interaction.readReceipt('first')).toMatchObject({ status: 'completed' });
        } finally { clock.mockRestore(); }
        receiver.stop();
        const probe = coordinator.beginTurn();
        expect(await probe.observe([interaction])).toMatchObject({ status: 'observed', apps: [{ status: 'rejected' }] });
        expect(probe.release()).toEqual([]);
        expect(await turn.invoke({ ...request, invocationId: 'after-stop' })).toMatchObject({ status: 'rejected' });
    } finally {
        coordinator.close();
        interaction.close();
        await interaction.whenClosed();
        receiver.dispose();
    }
    expect(release).toHaveBeenCalledTimes(1);
});
