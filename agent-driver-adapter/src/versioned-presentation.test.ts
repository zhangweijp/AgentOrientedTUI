import { describe, expect, it } from 'vitest';
import type { AppID, AppObservation } from '@aotui/core';
import { VersionedPresentation, type DynamicViewBlock } from './versioned-presentation.js';

const auth = Object.freeze({});
const appId = 'app' as AppID;
const ordinary = { id: 'dynamic', name: 'Dynamic', type: 'Page', viewInstanceId: 'dynamic-opening', body: 'business', toolIds: [], canClose: false };
const legacy = { ...ordinary, id: 'note', type: 'Static', viewInstanceId: 'legacy-opening', static: true as const, body: '<host_notes>private & sealed</host_notes>' };
const entry = (version: number, content: string) => ({ key: 'note', version, content });
const revision = (snapshotRevision: number, ...entries: ReturnType<typeof entry>[]) => ({ snapshotRevision, entries });
function source(epoch: number, vstatic?: AppObservation['vstatic'], views: AppObservation['views'] = [], instanceId = 'opening', installationId = 'desk/a') {
    const app = { installationId, registrationId: 'registration', status: 'running' as const, name: 'app', appId, instanceId };
    return { app, sourceRef: 'ref<&"' + installationId, authorizationProof: auth, observation: {
        appId, instanceId, sample: { snapshotId: 'accepted-' + epoch, sourceEpoch: epoch }, vstatic, views, tools: [], refs: [],
    } };
}
const dynamic = (text: string, instanceId = 'opening', mode: DynamicViewBlock['mode'] = 'body'): DynamicViewBlock =>
    ({ appId, instanceId, mode, viewInstanceId: 'dynamic-opening', content: text, digest: text });
const time = () => 10;
const contents = (blocks: readonly { message: { content: string } }[]) => blocks.map(b => b.message.content);

describe('confirmed Static and dynamic View presentation', () => {
    it('retains accepted versions and retries an unconfirmed removal against the emitted active collection', () => {
        const book = new VersionedPresentation();
        const first = book.capture('desktop', [source(1, revision(1, entry(1, '<one>')))])([], time);
        expect(contents(first.staticBlocks)[0]).toContain('ref&lt;&amp;&quot;');
        expect(contents(first.staticBlocks)[0]).toContain('&lt;one&gt;');
        expect(first.confirm()).toBe(true);
        const capture = book.capture('desktop', [source(2, revision(2))]);
        const measured = capture([], time);
        expect(contents(measured.staticBlocks)[1]).toContain('invalidatedAtObservedRevision="2"');
        expect(capture([], time, true).confirm()).toBe(false);
        const afterFailure = book.capture('desktop', [source(2, revision(2))])([], time);
        expect(contents(afterFailure.staticBlocks)).toEqual(contents(measured.staticBlocks));
        expect(afterFailure.confirm()).toBe(true);
        expect(measured.confirm()).toBe(false);
        const next = book.capture('desktop', [source(3, revision(3, entry(3, 'back')))])([], time);
        expect(next.staticBlocks.map(b => b.kind)).toEqual(['version', 'invalidation', 'version']);
        expect(next.staticHighWaterBytes).toBeGreaterThan(0);
        expect(next.confirm()).toBe(true);
        book.reset();
        expect(() => book.capture('desktop', [source(4, revision(2))])).toThrow(/conflicts/);
        const rebuilt = book.capture('desktop', [source(5, revision(3, entry(3, 'back')))])([], time);
        expect(rebuilt.staticBlocks).toHaveLength(1);
        expect(rebuilt.staticBlocks[0]?.kind).toBe('version');
        expect(next.confirm()).toBe(false);
    });

    it('keeps namespaces and sources distinct and rebuilds only current legal Static from a sampled collapsed App', () => {
        const book = new VersionedPresentation();
        const one = source(1, revision(1, entry(1, legacy.body)), [ordinary, legacy]);
        const two = source(1, undefined, [legacy], 'two', 'desk/b');
        const initial = book.capture('desktop', [one, two])([], time);
        expect(initial.staticBlocks.map(b => b.namespace)).toEqual(['legacy', 'vstatic', 'legacy']);
        expect(contents(initial.staticBlocks).join('\n')).not.toContain('business');
        initial.confirm();
        const closed = { ...one, app: { status: 'registered' as const, name: one.app.name, registrationId: one.app.registrationId, installationId: one.app.installationId }, observation: undefined };
        expect(book.capture('desktop', [closed, two])([], time).staticBlocks).toHaveLength(3);
        book.reset();
        expect(book.capture('desktop', [closed, two])([], time).staticBlocks.map(b => b.installationId)).toEqual(['desk/b']);
        const expanded = book.capture('desktop', [one, two])([], time);
        expanded.confirm();
        book.purge('desk/b');
        expect(book.capture('desktop', [one])([], time).staticBlocks.map(b => b.installationId)).toEqual(['desk/a', 'desk/a']);
        expect(() => book.capture('desktop', [{ ...one, observation: undefined }])).toThrow(/healthy correlated/);
        expect(() => book.capture('desktop', [source(2)])).toThrow(/previously verified/);
        expect(book.capture('desktop', [closed])([], time).staticBlocks).toHaveLength(0);
        const reopened = source(1, one.observation.vstatic, [legacy], 'reopened');
        expect(() => book.capture('desktop', [reopened])).not.toThrow();
        expect(() => book.capture('desktop', [source(1, one.observation.vstatic, [{ ...legacy, body: 'changed' }], 'reopened')])).toThrow(/same accepted source epoch/);
    });

    it('classifies complete original openings only after a normal acceptance and forgets omissions', () => {
        const book = new VersionedPresentation();
        const capture = () => book.capture('desktop', [source(1)]);
        const view = dynamic('<view>A</view>'), other = { ...dynamic('<view>B</view>'), viewInstanceId: 'another' };
        expect(capture()([view], time).dynamic).toEqual(['<unchanged_views></unchanged_views>', '<updated_views>\n<view>A</view>\n</updated_views>']);
        expect(capture()([view], time, true).confirm()).toBe(false);
        const accepted = capture()([view, other], time);
        expect(accepted.confirm()).toBe(true);
        const next = capture()([view], time);
        expect(next.dynamic).toEqual(['<unchanged_views>\n<view>A</view>\n</unchanged_views>', '<updated_views></updated_views>']);
        expect(next.confirm()).toBe(true);
        const hints = capture()([other, { ...view, mode: 'hint' }], time);
        expect(hints.dynamic[1]).toContain('<view>B</view>\n\n<view>A</view>');
        const reopened = book.capture('desktop', [source(1, undefined, [], 'reopened')])([dynamic(view.content, 'reopened')], time);
        expect(reopened.dynamic[1]).toContain(view.content);
        expect(reopened.confirm()).toBe(true);
        expect(hints.confirm()).toBe(false);
        expect(capture()([], time).dynamic).toEqual([]);
    });

    it('detects a removable 256 KiB high water boundary before confirming another append', () => {
        const book = new VersionedPresentation();
        let over = false;
        for (let i = 1; i <= 12; i++) {
            const item = source(i, revision(i, entry(i, 'v' + i + 'x'.repeat(27_000))));
            const candidate = book.capture('desktop', [item])([], time);
            if (candidate.requiresRebuild) {
                expect(candidate.staticHighWaterBytes).toBeGreaterThan(0);
                expect(candidate.canSend()).toBe(false);
                expect(candidate.confirm()).toBe(false);
                book.reset();
                const rebuilt = book.capture('desktop', [item])([], time);
                expect(rebuilt.canSend()).toBe(true);
                expect(rebuilt.staticBlocks).toHaveLength(1);
                over = true;
                break;
            }
            expect(candidate.confirm()).toBe(true);
        }
        expect(over).toBe(true);
    });
});
