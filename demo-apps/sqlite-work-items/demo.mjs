import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopId, createRuntime, readAppManifest } from '@aotui/runtime';

const [databasePath, sqliteExecutable] = process.argv.slice(2);
if (!databasePath) throw new Error('Usage: node demo.mjs <database-file> [absolute-sqlite3-executable]');

const dataDir = await mkdtemp(join(tmpdir(), 'aotui-sqlite-demo-'));
const runtime = createRuntime();
let turn;
try {
    const desktop = await runtime.createDesktop({ id: createDesktopId('sqlite-demo') });
    const { metadata, modulePath } = await readAppManifest(fileURLToPath(new URL('./', import.meta.url)));
    const installationId = metadata.app_name;
    desktop.registerApp({
        installationId, name: metadata.app_name, modulePath,
        config: { databasePath: resolve(databasePath), AOTUI_DATA_DIR: dataDir, ...(sqliteExecutable && { sqliteExecutable }) },
    });
    const app = await desktop.openApp(installationId);

    async function show() {
        const candidate = desktop.beginTurn();
        try {
            const batch = await candidate.observe([app]);
            const sampled = batch.status === 'observed' ? batch.apps[0] : batch;
            if (sampled?.status !== 'observed') throw new Error(JSON.stringify(sampled));
            const { observation } = sampled;
            const { appId, instanceId, views, tools, refs } = observation;
            const adopted = candidate.adopt({ apps: [{ appId, instanceId, viewIds: views.map(view => view.id),
                toolIds: tools.map(tool => tool.id), refs: refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [] }] });
            if (adopted.status !== 'adopted') throw new Error(JSON.stringify(adopted.issue));
            turn = candidate;
            if (adopted.cleanupIssues.length) throw new Error(JSON.stringify(adopted.cleanupIssues));
            for (const view of views) console.log(`\n${view.name ?? view.id}\n${view.body}`);
            return observation;
        } catch (error) {
            const issues = candidate.release();
            if (issues.length) throw new Error(JSON.stringify(issues));
            throw error;
        }
    }

    async function invoke(observation, name, localRef, input = {}) {
        const tool = observation.tools.find(tool => tool.name === name);
        if (!tool) throw new Error(`Missing ${name}. Check that the example database is seeded and readable.`);
        const view = observation.views.find(view => view.type === tool.viewType);
        if (!view) throw new Error(`Missing View for ${name}.`);
        const item = `$ref.${observation.appId}.${view.id}.${localRef}`;
        const result = await turn.invoke({ kind: 'tool', appId: app.appId, invocationId: name,
            toolId: tool.id, input: { ...input, item } });
        console.log(JSON.stringify(result));
        if (result.status !== 'completed' || !result.result.success) process.exitCode = 1;
    }

    await invoke(await show(), 'open_item', 'items[0]');
    if (!process.exitCode) await invoke(await show(), 'set_status', 'current', { status: 'done' });
    await show();
} finally {
    const issues = turn?.release() ?? [];
    const report = await runtime.beginClose().completion;
    if (report.resourcesReleased) await rm(dataDir, { recursive: true, force: true });
    if (issues.length || !report.ok || !report.resourcesReleased) {
        console.error({ issues, report });
        process.exitCode = 1;
    }
}
