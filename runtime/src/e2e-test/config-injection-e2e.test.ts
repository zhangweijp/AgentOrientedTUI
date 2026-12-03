import { afterAll, beforeAll, expect, it } from 'vitest';
import { adopt, authorSdk, hostedNodeFixture, invoke } from './__tests__/hosted-node-fixture.js';

let fixture: Awaited<ReturnType<typeof hostedNodeFixture>>;
beforeAll(async () => { fixture = await hostedNodeFixture(); });
afterAll(async () => { await fixture?.remove(); });

it.each(['missing', 'empty', 'configured'] as const)(
    'captures %s configuration at registration and freezes it in the actual Worker', async kind => {
        const runtime = fixture.createRuntime({ worker: { timeoutMs: 2500 } });
        try {
            const { modulePath } = await fixture.app(`
                import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
                let initializations = 0;
                export default createApp({ app_name: 'configuration', initialize(author) {
                    initializations++;
                    const { launchConfig } = author;
                    const missing = launchConfig === undefined;
                    const argumentsAtRegistration = missing ? 'missing' : JSON.stringify(launchConfig);
                    const entries = launchConfig?.paths?.entries;
                    const viewType = defineViewType()({
                        name: missing ? 'Missing' : 'Provided',
                        multiplicity: 'single',
                        tools: { read: { description: 'Read captured configuration', execute: ({ context }) => ({
                            success: true, data: { ...context, initializations },
                        }) } },
                    });
                    author.defineViewTypes([viewType]);
                    author.publish(() => [viewType.frame({ body: argumentsAtRegistration, context: {
                        argumentsAtRegistration,
                        ownConfig: Object.hasOwn(author, 'launchConfig'),
                        frozen: missing || Object.isFrozen(launchConfig),
                        nestedFrozen: entries === undefined || (Object.isFrozen(launchConfig.paths) &&
                            Object.isFrozen(entries) && Object.isFrozen(entries[0])),
                    } })]);
                } });
            `);
            const desktop = await runtime.createDesktop();
            const configured = { AOTUI_APP_NAME: 'business_value', paths: { entries: [{ label: 'confirmed' }] } };
            const empty = {};
            const config = kind === 'missing' ? undefined : kind === 'empty' ? empty : configured;
            const expected = config === undefined ? 'missing' : JSON.stringify(config);
            desktop.registerApp({ installationId: 'configuration', name: 'configuration', modulePath,
                ...(config === undefined ? {} : { config }),
            });
            Object.assign(empty, { unexpected: true });
            configured.paths.entries[0]!.label = 'late change';
            configured.paths.entries.push({ label: 'late append' });
            const app = await desktop.openApp('configuration');
            expect(app.appId).toBe('configuration');
            expect(await app.preview()).toMatchObject({ status: 'previewed',
                views: [{ id: kind === 'missing' ? 'Missing' : 'Provided', body: expected }],
            });
            const { turn, snapshot } = await adopt(desktop, app);
            expect(await invoke(turn, snapshot, 'read', 'read-config')).toMatchObject({
                status: 'completed', admitted: true, result: { success: true, data: {
                    argumentsAtRegistration: expected, ownConfig: kind !== 'missing',
                    frozen: true, nestedFrozen: true, initializations: 1,
                } },
            });
            expect(turn.release()).toEqual([]);
            expect(await app.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        } finally { await runtime.beginClose().completion; }
    },
);
