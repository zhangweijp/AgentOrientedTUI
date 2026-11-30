import { it, expect } from 'vitest';
import { Desktop } from './desktop.js';
import { createDesktopId } from '../../spi/core/id-factory.js';

it('does not expose the retired snapshot-fragment or dispatcher entry points', async () => {
    const desktop = new Desktop(createDesktopId('desktop'));
    try {
        expect(desktop).toHaveProperty('getRunningApp');
        for (const name of ['getSnapshotFragments', 'dismountView', 'hideView', 'showView', 'mountViewByLink', 'experimentalCreateAppScope', 'installDynamicWorkerApp', 'registerPendingApp', 'createCandidateScope', 'getAppWindows', 'revokeWindowAccess']) {
            expect(desktop).not.toHaveProperty(name);
        }
    } finally { await desktop.beginClose().completion; }
});
