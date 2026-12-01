import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '@aotui/runtime';
import { projectDesktop } from '@aotui/runtime/adapters';

const { folder, plan } = JSON.parse(readFileSync(0, 'utf8'));
const [installationId] = plan.catalog;
const [layout] = plan.apps;
assert.equal(plan.catalog.length, 1);
assert.equal(plan.apps.length, 1);

const runtime = createRuntime();
try {
    const desktop = await runtime.createDesktop();
    const modulePath = fileURLToPath(new URL('./app.mjs', import.meta.url));
    desktop.registerApp({ installationId, name: 'stdio_files', modulePath, config: { folder } });
    const app = await desktop.openApp(installationId);
    assert.equal(app.appId, layout.appId);
    const turn = desktop.beginTurn();
    try {
        const observed = await turn.observe([app]);
        assert.equal(observed.status, 'observed');
        assert.equal(observed.apps[0].status, 'observed');
        const apps = [{ appId: app.appId, instanceId: app.instanceId,
            layout: new Map(layout.views.map(({ viewInstanceId, ...presentation }) => [viewInstanceId, presentation])) }];
        const catalog = [{ app: desktop.listApps()[0], ...(layout.collapsed === undefined ? {} : { expanded: !layout.collapsed }),
            ...(layout.note === undefined ? {} : { note: layout.note }) }];
        const projected = projectDesktop({ turn, apps, catalog, capabilities: plan.capabilities, compact: plan.compact === true });
        assert.equal(projected.status, 'ready');
        assert.equal(projected.selection.turn, turn);
        assert.deepEqual(turn.adopt(projected.selection), { status: 'adopted', cleanupIssues: [] });

        process.stdout.write(JSON.stringify({ instanceId: app.instanceId, presentation: {
            status: projected.status, views: projected.views, desktop: projected.desktop, instruction: projected.instruction,
            closeRoutes: projected.closeRoutes,
            tools: projected.tools.map(({ name, description, inputSchema: schema, route }) => ({
                name, description, schema, ...(route ? { appId: route.appId, toolId: route.toolId, multiplicity: route.multiplicity } : {}),
            })),
            selection: { apps: projected.selection.apps }, issues: projected.issues, systemIssues: projected.systemIssues,
        } }));
    } finally {
        assert.deepEqual(turn.release(), []);
    }
} finally {
    const report = await runtime.beginClose().completion;
    assert.equal(report.ok, true);
    assert.equal(report.resourcesReleased, true);
}
