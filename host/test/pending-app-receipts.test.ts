import { expect, it, vi } from 'vitest';
import { AppProducer } from '@aotui/core/producer';
import { createAppInteraction, createSnapshotCore, createTurnCoordinator } from '@aotui/core/host';
import type { ToolResult } from '@aotui/agent-driver-v2';
import type { PendingAppReceipt } from '@aotui/agent-driver-adapter';
import type { IDesktop, RunningApp, ReceiptAccess } from '@aotui/runtime';
import { PendingAppReceipts } from '../src/core/pending-app-receipts.js';

function fixture() {
    const desktopId = 'topic' as IDesktop['id'];
    const appId = 'mail' as PendingAppReceipt['appId'];
    const instanceId = 'instance';
    const readReceipt = vi.fn<IDesktop['readReceipt']>(async locator => ({ ...locator, status: 'pending', admitted: true }));
    const app = { readReceipt } as unknown as RunningApp;
    const access = vi.fn(() => ({ status: 'ready', app }));
    const isAppEnabled = vi.fn(() => true);
    const session = {
        desktop: { id: desktopId, getRunningApp: access, readReceipt,
            listApps: () => [{ appId, instanceId, installationId: 'mail_install', status: 'running' }] } as unknown as IDesktop,
        isCurrent: () => true,
        isAppEnabled,
    };
    const pending = new PendingAppReceipts();
    const remember = (toolCallId: string, invocationId = toolCallId, turnId = 'first-turn'): ToolResult => {
        const result: ToolResult = { toolName: 'mail-set_recipients', toolCallId, outcomeStatus: 'unknown' };
        const locator: PendingAppReceipt = { desktopId, appId, instanceId, turnId, invocationId };
        pending.remember(locator, result);
        return result;
    };
    return { pending, remember, readReceipt, access, appId, instanceId, isAppEnabled, read: (messageId: string, toolCallId: string) =>
        pending.read({ messageId, toolCallId }, session, 50) };
}

const missing = { status: 'unavailable', issue: { code: 'RECEIPT_LOCATOR_UNAVAILABLE' } };

it('associates multiple results independently and distinguishes two saved messages reusing a call ID', async () => {
    const f = fixture();
    const original = f.remember('reused', 'contacts-1');
    const sibling = f.remember('sibling', 'contacts-2');
    f.pending.associate('first-message', [original, sibling]);
    const later = f.remember('reused', 'contacts-1', 'later-turn');
    expect(await f.read('later-message', 'reused')).toMatchObject(missing);
    f.pending.associate('later-message', [later]);
    expect(await f.read('later-message', 'sibling')).toMatchObject(missing);
    await f.read('later-message', 'reused');
    await f.read('first-message', 'sibling');
    await f.read('first-message', 'reused');
    const identity = { appId: 'mail', instanceId: 'instance' };
    expect(f.readReceipt.mock.calls).toEqual([
        [{ ...identity, turnId: 'later-turn', invocationId: 'contacts-1' }, { timeoutMs: 50 }],
        [{ ...identity, turnId: 'first-turn', invocationId: 'contacts-2' }, { timeoutMs: 50 }],
        [{ ...identity, turnId: 'first-turn', invocationId: 'contacts-1' }, { timeoutMs: 50 }],
    ]);
});

it('discards unsaved results and refuses an ambiguous call ID within one saved message', async () => {
    const f = fixture();
    const unsaved = f.remember('reused', 'discarded');
    f.pending.associate('different-result', [{ ...unsaved }]);
    expect(await f.read('different-result', 'reused')).toMatchObject(missing);
    f.pending.associate(undefined, [unsaved]);
    f.pending.associate('next-message', [unsaved]);
    expect(await f.read('next-message', 'reused')).toMatchObject(missing);

    const first = f.remember('same-in-message', 'first');
    const second = f.remember('same-in-message', 'second');
    f.pending.associate('ambiguous', [first, second]);
    expect(await f.read('ambiguous', 'same-in-message')).toMatchObject(missing);
    expect(f.access).not.toHaveBeenCalled();
});

it('keeps one capacity across results awaiting save and associated message locators', async () => {
    const f = fixture();
    const result = f.remember('first', 'first-run');
    f.pending.associate('old-message', [result]);
    const outstanding = Array.from({ length: 128 }, (_, index) => f.remember('pending-' + index));
    expect(await f.read('old-message', 'first')).toMatchObject(missing);
    f.pending.associate('latest-message', outstanding);
    expect(await f.read('latest-message', 'pending-0')).toMatchObject({ status: 'pending', invocationId: 'pending-0' });
    f.pending.clear();
    expect(await f.read('latest-message', 'pending-127')).toMatchObject(missing);
});

it('checks permissions again after a delayed read and consumes a terminal receipt only when surfaced', async () => {
    const f = fixture(), pending = f.remember('call');
    f.pending.associate('message', [pending]);
    await expect(f.read('message', 'call')).resolves.toMatchObject({ status: 'pending', admitted: true });
    const terminal = { appId: f.appId, instanceId: f.instanceId, turnId: 'first-turn', invocationId: 'call', status: 'completed', admitted: true,
        result: { success: true } } as const satisfies ReceiptAccess;
    let release!: (receipt: ReceiptAccess) => void;
    f.readReceipt.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const reading = f.read('message', 'call');
    f.isAppEnabled.mockReturnValue(false);
    release(terminal);
    await expect(reading).resolves.toMatchObject({ status: 'unavailable', issue: { code: 'APP_DISABLED' } });
    f.isAppEnabled.mockReturnValue(true);
    f.readReceipt.mockResolvedValueOnce(terminal);
    expect(await f.read('message', 'call')).toBe(terminal);
    await expect(f.read('message', 'call')).resolves.toMatchObject(missing);
});

it('retains a valid four-field locator across temporary RESULT_UNAVAILABLE reads until the real call completes', async () => {
    const appId = 'files' as PendingAppReceipt['appId'];
    const instanceId = 'files-run';
    const desktopId = 'topic' as IDesktop['id'];
    const core = createSnapshotCore({ appId, instanceId });
    const producer = new AppProducer(appId, instanceId);
    let entered = 0;
    let releaseWork!: () => void;
    const gate = new Promise<void>(resolve => { releaseWork = resolve; });
    producer.defineViewTypes([{
        name: 'Page', id: 'page', multiplicity: 'single', contextual: false,
        tools: [{
            name: 'write', description: 'Slow write',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            async execute() {
                entered++;
                await gate;
                return { success: true, data: { saved: true } };
            },
        }],
    }]);
    expect(producer.commit(() => ({ views: [{ type: 'Page', body: 'initial', refs: [] }] })).ok).toBe(true);
    expect(producer.publishTo(core.committer, { includeViewTypes: true })).toMatchObject({ status: 'published' });

    const interaction = createAppInteraction(core.store, {
        appId, instanceId,
        execution: {
            retain: () => ({
                retainExecution: () => () => {},
                release() {},
                execution: {
                    resolve: source => ({
                        execute: ({ effectiveArgs }, ctx) => source.kind === 'tool'
                            ? producer.invokeTypeTool(source.tool, source.receiver, effectiveArgs, ctx)
                            : producer.closeView(source.viewType, source.receiver, ctx),
                    }),
                },
            }),
        },
    });
    const turns = createTurnCoordinator();
    try {
        const turn = turns.beginTurn();
        const observed = await turn.observe([interaction]);
        if (observed.status !== 'observed' || observed.apps[0]?.status !== 'observed') throw new Error('expected observation');
        const obs = observed.apps[0].observation;
        expect(turn.adopt({ apps: [{ appId, instanceId, views: [{ viewId: obs.views[0]!.id, toolIds: obs.views[0]!.toolIds }], refs: [], closeViewIds: [] }] }))
            .toMatchObject({ status: 'adopted' });

        const outcome = await turn.invoke({
            kind: 'tool', appId, toolId: obs.tools[0]!.id, viewId: obs.views[0]!.id, invocationId: 'slow-1', args: {},
        }, { timeoutMs: 10 });
        expect(outcome).toMatchObject({ status: 'pending', admitted: true, turnId: turn.id, invocationId: 'slow-1' });
        if (outcome.status !== 'pending') throw new Error('expected pending');

        const pending = new PendingAppReceipts();
        const toolResult: ToolResult = { toolName: 'files-Page-write', toolCallId: 'call-1', outcomeStatus: 'accepted' };
        pending.remember({ desktopId, appId, instanceId, turnId: outcome.turnId, invocationId: outcome.invocationId }, toolResult);
        pending.associate('msg-1', [toolResult]);

        const fakeApp = {} as RunningApp;
        const session = {
            desktop: {
                id: desktopId,
                getRunningApp: () => ({ status: 'ready' as const, app: fakeApp }),
                listApps: () => [{ appId, instanceId, installationId: 'files_install', registrationId: 'reg-1', name: 'files', status: 'running' as const }],
                readReceipt: (locator: { turnId: string; invocationId: string }, options?: { timeoutMs?: number }) =>
                    interaction.readReceipt({ turnId: locator.turnId, invocationId: locator.invocationId }, options),
            } as unknown as IDesktop,
            isCurrent: () => true,
            isAppEnabled: () => true,
        };

        // Zero-wait read returns RESULT_UNAVAILABLE but MUST NOT delete the stored locator.
        expect(await pending.read({ messageId: 'msg-1', toolCallId: 'call-1' }, session, 0))
            .toMatchObject({ status: 'unavailable', issue: { code: 'RESULT_UNAVAILABLE' } });

        releaseWork();
        await vi.waitFor(async () => {
            expect((await interaction.readReceipt({ turnId: turn.id, invocationId: 'slow-1' })).status).toBe('completed');
        });

        expect(await pending.read({ messageId: 'msg-1', toolCallId: 'call-1' }, session, 5_000)).toMatchObject({
            status: 'completed', admitted: true, appId, instanceId, turnId: turn.id, invocationId: 'slow-1',
            result: { success: true, data: { saved: true } },
        });
        expect(entered).toBe(1);
        // Once the terminal receipt is surfaced, the locator is consumed.
        expect(await pending.read({ messageId: 'msg-1', toolCallId: 'call-1' }, session, 5_000)).toMatchObject(missing);
        expect(turn.release()).toEqual([]);
    } finally {
        releaseWork();
        turns.close();
        interaction.close();
        await interaction.whenClosed();
        producer.close();
        core.lifecycle.dispose();
    }
});
