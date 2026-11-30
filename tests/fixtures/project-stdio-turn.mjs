import { readFileSync } from 'node:fs';
import { projectDesktop } from '@aotui/runtime/adapters';

const { snapshots, plan, directory } = JSON.parse(readFileSync(0, 'utf8'));
const apps = plan.apps.map(({ snapshotId, views }) => ({
    snapshot: snapshots.find(snapshot => snapshot.id === snapshotId),
    layout: new Map(views.map(({ viewInstanceId, ...presentation }) => [viewInstanceId, presentation])),
}));
const catalog = plan.catalog.map(id => {
    const app = directory.find(entry => entry.installationId === id);
    const source = apps.find(({ snapshot }) => snapshot.instanceId === app.instanceId);
    const options = source && plan.apps.find(item => item.snapshotId === source.snapshot.id);
    return { app, ...(options?.collapsed === undefined ? {} : { expanded: !options.collapsed }),
        ...(options?.note === undefined ? {} : { note: options.note }) };
});
const projected = projectDesktop({ apps, catalog, capabilities: plan.capabilities, compact: plan.compact === true });
process.stdout.write(JSON.stringify({
    status: projected.status, views: projected.views, desktop: projected.desktop, instruction: projected.instruction,
    closeRoutes: projected.closeRoutes,
    tools: projected.tools.map(({ name, description, inputSchema: schema, route }) => ({
        name, description, schema, ...(route ? { appId: route.appId, toolId: route.toolId, multiplicity: route.multiplicity } : {}),
    })),
    apps: projected.selection.apps.map(({ snapshot, ...selection }) => ({ snapshotId: snapshot.id, ...selection })),
    issues: projected.issues, systemIssues: projected.systemIssues,
}));
