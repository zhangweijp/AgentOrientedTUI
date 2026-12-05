import { describe, expect, it } from 'vitest';
import { fitWindowPresentation, type WindowPresentation, type WindowRequestCost } from './window-budget.js';

type Trial = WindowPresentation & { measurement: WindowRequestCost };

describe('fitWindowPresentation', () => {
    it('restores any body that fits after first finding a hinted layout', async () => {
        const full: Trial = { hints: new Set(), managementOnly: false, measurement: { estimated: 19, inputLimit: 13 } };
        const measure = async (layout: WindowPresentation) => ({ ...layout, measurement: {
            estimated: layout.managementOnly ? 3 : 19 - 7 * layout.hints.size, inputLimit: 13,
        } });
        const plan = await fitWindowPresentation(full, ['earlier', 'target'], measure);
        expect(plan.hints).toEqual(new Set(['target']));
        expect(plan.measurement.estimated).toBe(12);
    });

    it('uses management controls when the hinted request exceeds the available budget', async () => {
        const full: Trial = { hints: new Set(), managementOnly: false, measurement: { estimated: 20, inputLimit: 10 } };
        const measure = async (layout: WindowPresentation) => ({ ...layout, measurement: {
            estimated: layout.managementOnly ? 3 : 16, inputLimit: 10,
        } });
        expect(await fitWindowPresentation(full, ['earlier', 'target'], measure))
            .toMatchObject({ managementOnly: true, hints: new Set(), measurement: { estimated: 3 } });
    });
});
