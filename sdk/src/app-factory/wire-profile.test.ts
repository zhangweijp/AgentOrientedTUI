import { expect, it } from 'vitest';
import { createApp, defineViewType, type AppAuthorContext } from '../index.js';
import { bindAuthor } from '../../tests/fixtures/static-tool-cases.mjs';

const mib = 1024 * 1024;
const routeType = 'T'.repeat(512);
const Page = defineViewType<{ dense?: unknown[]; note?: string }>()({
    name: 'Page', multiplicity: 'multiple', idPrefix: 'p', onClose: { execute: () => ({ success: true }) },
});
const Routes = defineViewType({ name: routeType, idPrefix: 'r', multiplicity: 'multiple',
    tools: Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['t' + i, { description: 'Read', execute: () => ({ success: true as const }) }])) });
const Guide = defineViewType({ name: 'Guide', staticText: 's'.repeat(2 * mib - 32 * 1024) });
const tooLargeGuide = defineViewType({ name: 'Oversized', staticText: 's'.repeat(4 * mib) });

it('rejects CE-1a/1b/2/2b/3/7 in the actual SDK transaction, preserving opening/epoch and recovering on the same connection', async () => {
    const run = bindAuthor();
    let app!: AppAuthorContext;
    const good = (key = 'stable') => Page.frame({ key, body: 'ready', context: {} });
    try {
        await run.open(createApp({ app_name: 'wire_profile', initialize(author) {
            app = author;
            expect(() => author.defineViewTypes([tooLargeGuide, Page])).toThrow(expect.objectContaining({
                code: 'SNAPSHOT_CAPACITY', message: expect.stringContaining('2097152 UTF-8 bytes'),
            }));
            author.defineViewTypes([Guide, Page, Routes]);
            expect(author.publish(() => [good()]).ok).toBe(true);
        } }));
        expect(run.viewTypes().map((v: { name: string }) => v.name)).toEqual(['Guide', 'Page', routeType]);
        let epoch = 1, opening = 1;
        const bad = [
            ['CE-1a', () => [good(), Page.frame({ key: 'candidate', body: 'a'.repeat(26_000_000), context: {} })]],
            ['CE-1b', () => [good(), Page.frame({ key: 'candidate', body: '汉'.repeat(5_600_000), context: {} })]],
            ['CE-2', () => [good(), Page.frame({ key: 'candidate', body: '汉'.repeat(8_500_000), context: {} })]],
            ['CE-3', () => [good(), Page.frame({ key: 'candidate', body: '', context: { dense: Array.from({ length: 1_050_000 }, () => []) } })]],
            ['CE-7', () => [good(), ...Array.from({ length: 800 }, (_, i) => Routes.frame({ key: String(i), body: 'b' }))]],
        ] as const;
        for (const [label, build] of bad) {
            const refusal = app.publish(build);
            expect(refusal, label).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY', message: expect.stringContaining('required >=') } });
            expect(run.sample()).toMatchObject({ failure: { sourceEpoch: ++epoch, issue: { code: 'SNAPSHOT_CAPACITY' } } });
            const repaired = app.publish(() => [good(), good('repair-' + opening)]);
            expect(repaired.ok).toBe(true);
            expect(run.sample()).toMatchObject({ draft: { sourceEpoch: ++epoch, views: [
                { id: 'p_1', viewInstanceId: 'm:1' }, { id: 'p_' + (++opening), viewInstanceId: 'm:' + opening },
            ] } });
        }
        const near = [
            () => [Page.frame({ key: 'stable', body: '汉'.repeat(3_490_000), context: {} })],
            () => [Guide.frame(), Page.frame({ key: 'stable', body: '汉'.repeat(2_750_000), context: {} })],
            () => [Page.frame({ key: 'stable', body: '', context: { dense: Array.from({ length: 199_500 }, () => []) } })],
            () => Array.from({ length: 175 }, (_, i) => Routes.frame({ key: String(i), body: 'b' })),
        ];
        for (const build of near) {
            expect(app.publish(build).ok).toBe(true);
            expect(run.sample()).toMatchObject({ draft: { sourceEpoch: ++epoch } });
        }
    } finally { await run.close(); }
}, 30000);
