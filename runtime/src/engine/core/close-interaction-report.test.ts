import { expect, it } from 'vitest';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import { mergeCloseReports, snapshotClose } from './close-handle.js';

it('folds each App into a parent once and retains all actual unresolved invocations and failures', () => {
    const desktopId = createDesktopId('desktop');
    const reports = Array.from({ length: 21 }, (_, index) => {
        const appId = createAppId('app_' + index), instanceId = 'run-' + index;
        return snapshotClose({
            scope: 'app', desktopId, appId, instanceId, state: 'settled', resourcesReleased: index > 0,
            appCleanup: [{ desktopId, appId, instanceId, status: index === 0 ? 'pending' : 'failed' }],
            failures: [{ code: 'APP_CLEANUP_FAILED', message: 'The original App cleanup failed.', desktopId, appId, instanceId }],
            unresolvedInvocations: [{ desktopId, appId, instanceId, invocationId: 'same-identifier',
                status: index === 0 ? 'pending' : 'unknown' }],
        });
    });
    const desktop = mergeCloseReports({ scope: 'desktop', desktopId }, 'settled', false, reports, []);
    const runtime = mergeCloseReports({ scope: 'runtime' }, 'settled', false, [desktop], []);
    expect(runtime.resourcesReleased).toBe(false);
    expect(runtime.appCleanup).toHaveLength(21);
    expect(runtime.failures).toHaveLength(21);
    expect(runtime.unresolvedInvocations).toHaveLength(21);
    expect(runtime.unresolvedInvocations.map(item => item.instanceId)).toEqual(reports.map(report => report.appCleanup[0]?.instanceId));
    expect(runtime.unresolvedInvocations[0]).toMatchObject({ status: 'pending', appId: 'app_0', desktopId });
    expect(runtime.ok).toBe(false);
    expect(Object.isFrozen(runtime.failures[16])).toBe(true);
});

it('reports physical release independently of App cleanup failure', () => {
    const desktopId = createDesktopId('desktop');
    const appId = createAppId('app'), instanceId = 'run';
    const report = snapshotClose({ scope: 'app', desktopId, appId, instanceId, state: 'settled',
        resourcesReleased: true, appCleanup: [{ desktopId, appId, instanceId, status: 'failed' }],
        unresolvedInvocations: [], failures: [] });
    const parent = mergeCloseReports({ scope: 'runtime' }, 'settled', true, [report], []);
    expect(parent).toMatchObject({ resourcesReleased: true, ok: false });
});
