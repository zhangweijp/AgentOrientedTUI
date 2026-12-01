import { afterAll, beforeAll, expect, it } from 'vitest';
import { adopt, authorSdk, hostedNodeFixture, inspectObservation, invoke, observeOne, selection } from './__tests__/hosted-node-fixture.js';

let fixture: Awaited<ReturnType<typeof hostedNodeFixture>>;
beforeAll(async () => { fixture = await hostedNodeFixture(); });
afterAll(async () => { await fixture?.remove(); });

it('isolates real Worker samples and keeps original Ref and Context through a same-ID View reopening', async () => {
    const { modulePath } = await fixture.app(`
        import { createApp, createView, defineViewType } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'identity', initialize(author) {
            let target = 'A';
            const prefix = author.launchConfig.prefix;
            const read = { description: 'Read the frozen target',
                enabled: context => context.enabled,
                execute: ({ context }) => ({ success: true, data: { target: context.target } }),
            };
            const detail = defineViewType()({ name: 'Detail', id: 'detail', multiplicity: 'single', tools: { read },
                onClose: { enabled: context => context.enabled, execute({ context }) {
                    page = undefined;
                    return { success: publish().ok, data: { closed: context.target } };
                } },
            });
            const panel = defineViewType({ name: 'Panel', id: 'panel', multiplicity: 'single', tools: {
                update: { description: 'Change the active target', execute() {
                    target = 'B';
                    return { success: publish().ok };
                } },
                reopen: { description: 'Open a new Detail page', execute() {
                    target = 'A';
                    page = createView(detail);
                    return { success: publish().ok };
                } },
                receive: { description: 'Receive text from the original frame',
                    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
                    execute: ({ input }) => ({ success: true, data: { text: input.text } }),
                },
            } });
            const root = createView(panel);
            let page = createView(detail);
            function publish() {
                const text = prefix + target;
                const enabled = target === 'A';
                return author.publish(() => [root.frame({ body: 'Panel' }), ...(page ? [page.frame(({ ref }) => {
                    ref('value', text, { scope: enabled ? 'public' : 'private', schema: { type: 'string' } });
                    return { body: text, context: { target: text, enabled } };
                })] : [])]);
            }
            author.defineViewTypes([detail, panel]);
            publish();
        } });
    `);
    const runtime = fixture.createRuntime({ worker: { timeoutMs: 2500 } });
    try {
        const left = await runtime.createDesktop();
        const right = await runtime.createDesktop();
        left.registerApp({ installationId: 'identity', name: 'identity', modulePath, config: { prefix: 'one-' } });
        right.registerApp({ installationId: 'identity', name: 'identity', modulePath, config: { prefix: 'two-' } });
        const [first, second] = await Promise.all([left.openApp('identity'), right.openApp('identity')]);
        expect(first.appId).toBe(second.appId);
        expect(first.instanceId).not.toBe(second.instanceId);

        const leftCandidate = left.beginTurn(), rightTurn = right.beginTurn();
        try {
            expect(await leftCandidate.observe([second])).toMatchObject({ status: 'rejected', issue: { code: 'TURN_OBSERVE_INVALID' } });
            expect(await leftCandidate.observe([first])).toMatchObject({ status: 'observed' });
            const result = await observeOne(rightTurn, second);
            if (result.status !== 'observed') throw new Error(result.issue.message);
            const foreign = result.observation;
            const plan = { turn: rightTurn, apps: [selection(foreign)] };
            expect(leftCandidate.adopt(plan)).toMatchObject({ status: 'rejected' });
            expect(rightTurn.adopt(plan)).toMatchObject({ status: 'adopted' });
            expect(await invoke(rightTurn, foreign, 'read', 'read-isolated')).toMatchObject({
                status: 'completed', admitted: true, result: { success: true, data: { target: 'two-A' } },
            });
        } finally {
            expect(leftCandidate.release()).toEqual([]);
            expect(rightTurn.release()).toEqual([]);
        }

        const { turn, snapshot } = await adopt(left, first);
        const original = snapshot.views.find(view => view.id === 'detail')!;
        expect(original).toMatchObject({ id: 'detail', body: 'one-A', canClose: true });
        const address = '$ref.' + first.appId + '.detail.value';
        expect(await invoke(turn, snapshot, 'update', 'change')).toMatchObject({
            status: 'completed', admitted: true, result: { success: true },
        });
        const update = await inspectObservation(left, first);
        if (update.status !== 'observed') throw new Error(update.issue.message);
        {
            const updated = update.observation;
            expect(updated.views.find(view => view.id === 'detail')).toMatchObject({
                body: 'one-B', viewInstanceId: original.viewInstanceId, canClose: false,
            });
            expect(updated.tools.map(tool => tool.name)).not.toContain('read');
            expect(updated.refs).toMatchObject([{ refId: 'value', viewId: 'detail', scope: 'private' }]);
        }

        expect(await invoke(turn, snapshot, 'read', 'before-close')).toMatchObject({
            status: 'completed', admitted: true, result: { success: true, data: { target: 'one-A' } },
        });
        const closeView = (invocationId: string) => turn.invoke({ kind: 'closeView', appId: first.appId,
            viewId: 'detail', invocationId });
        expect(await closeView('close-original')).toMatchObject({
            status: 'completed', admitted: true, result: { success: true, data: { closed: 'one-A' } },
        });
        expect(await first.preview()).toMatchObject({ status: 'previewed', views: [{ id: 'panel' }] });
        expect(await invoke(turn, snapshot, 'receive', 'copy-after-source-closed', { text: address })).toMatchObject({
            status: 'completed', admitted: true, result: { success: true, data: { text: 'one-A' } },
        });
        expect(await invoke(turn, snapshot, 'reopen', 'reopen-A')).toMatchObject({
            status: 'completed', admitted: true, result: { success: true },
        });
        const reopened = await inspectObservation(left, first);
        if (reopened.status !== 'observed') throw new Error(reopened.issue.message);
        {
            const replacement = reopened.observation.views.find(view => view.id === 'detail');
            expect(replacement).toMatchObject({ id: 'detail', body: 'one-A', canClose: true });
            expect(replacement?.viewInstanceId).not.toBe(original.viewInstanceId);
            expect(reopened.observation).not.toHaveProperty('id');
            expect(reopened.observation).not.toHaveProperty('release');
        }

        const rejected = { status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } };
        expect(await invoke(turn, snapshot, 'read', 'old-tool')).toMatchObject(rejected);
        expect(await closeView('old-close')).toMatchObject(rejected);
        expect(turn.inspectRef(address, 'value')).toEqual({ status: 'ready', value: 'one-A' });
        expect(await second.preview()).toMatchObject({ status: 'previewed',
            views: [{ id: 'panel' }, { id: 'detail', body: 'two-A' }],
        });
        expect(turn.release()).toEqual([]);
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
    }
});
