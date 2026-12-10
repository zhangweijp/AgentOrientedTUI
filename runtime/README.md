# @aotui/runtime

## Install an App and make a call

```js
import { createRuntime, readAppManifest } from '@aotui/runtime';

const installationId = 'notes';
const { metadata, modulePath } = await readAppManifest(process.argv[2]);
const runtime = createRuntime();
let answer, close;
try {
    const desktop = await runtime.createDesktop();
    desktop.registerApp({ installationId, name: metadata.app_name, modulePath });
    const app = await desktop.openApp(installationId);
    const turn = desktop.beginTurn();
    try {
        const observed = await turn.observe([app]);
        if (observed.status === 'rejected') throw new Error(observed.issue.message);
        const first = observed.apps[0];
        if (first.status === 'rejected') throw new Error(first.issue.message);
        const snapshot = first.observation;
        const view = snapshot.views.find(candidate => candidate.id === 'note');
        const tool = snapshot.tools.find(candidate => candidate.name === 'edit');
        if (!view || !tool) throw new Error('The Notes page and its edit tool must be available.');
        const adopted = turn.adopt({ turn, apps: [{
            appId: app.appId, instanceId: app.instanceId, views: [{ viewId: view.id, toolIds: [tool.id] }], refs: [], closeViewIds: [],
        }] });
        if (adopted.status === 'rejected') throw new Error(adopted.issue.message);
        if (adopted.cleanupIssues.length) throw new Error(adopted.cleanupIssues[0].message);
        const outcome = await turn.invoke({
            kind: 'tool', appId: app.appId, toolId: tool.id, viewId: view.id, invocationId: 'edit-1',
            args: { text: 'Reviewed' },
        });
        if (outcome.status !== 'completed' || !outcome.result.success) throw new Error(JSON.stringify(outcome));
        const updated = await app.preview();
        if (updated.status === 'rejected') throw new Error(updated.issue.message);
        answer = { before: view.body, after: updated.views.find(candidate => candidate.id === view.id)?.body, receipt: outcome };
    } finally { turn.release(); }
} finally {
    close = await runtime.beginClose().completion;
}
if (!close.ok) throw new Error(JSON.stringify(close));
console.log(JSON.stringify({ ...answer, resourcesReleased: close.resourcesReleased }));
```

## Release candidate consumer profile

Use Node.js 24 LTS and a locked, compatible set of AOTUI package versions. Other Node.js major versions are not asserted by this release candidate. For the Agent Driver TypeScript strict consumer setup, see the Driver package's `STRICT_TYPES.md` (including the explicit provider-utils patch).
