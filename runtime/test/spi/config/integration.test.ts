import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { createRuntime, defineRuntimeConfig } from '../../../src/index.js';

const modulePath = fileURLToPath(new URL('../../fixtures/pending-app/entry.mjs', import.meta.url));

describe('Runtime Config Integration', () => {
    it('applies the log bound to each Desktop independently', async () => {
        const config = defineRuntimeConfig({ logger: { maxSystemLogs: 10 } });
        const runtime = createRuntime(config);
        const desktop = await runtime.createDesktop();
        const second = await runtime.createDesktop();
        for (let index = 0; index < 11; index++) {
            desktop.registerApp({ installationId: 'item_' + index, name: 'pending', modulePath });
        }
        const logs = desktop.getSystemLogs?.();
        expect(logs).toHaveLength(10);
        expect(logs?.some(entry => entry.message.includes('installation: item_10'))).toBe(true);
        expect(second.getSystemLogs?.()).toHaveLength(1);
        expect(await runtime.beginClose().completion).toMatchObject({
            scope: 'runtime', ok: true, resourcesReleased: true, appCleanup: [], failures: [],
        });
        expect(() => runtime.getDesktop(desktop.id)).toThrow(expect.objectContaining({ code: 'DESKTOP_NOT_FOUND' }));
        expect(() => runtime.getDesktop(second.id)).toThrow(expect.objectContaining({ code: 'DESKTOP_NOT_FOUND' }));
    });

    it('defaults to no Worker count ceiling', () => {
        expect(defineRuntimeConfig().worker.maxWorkers).toBe(Number.POSITIVE_INFINITY);
    });
});
