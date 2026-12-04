import { readAppManifest, createRuntime, createDesktopId } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { selectedViewId } from './core-out/work-items.js';

const runtime = createRuntime();
try {
    const appDirectory = process.argv[2];
    if (!appDirectory) throw new Error('Pass the compiled Work Items App directory');
    const { metadata: { app_name: appName }, modulePath } = await readAppManifest(appDirectory);
    const desktop = await runtime.createDesktop({ id: createDesktopId('demo') });
    const installationId = appName;
    desktop.registerApp({ installationId, name: appName, modulePath,
        config: { AOTUI_DATA_DIR: process.env.AOTUI_DATA_DIR },
    });
    const appId = (await desktop.openApp(installationId)).appId;

    const source = new SemanticAOTUIDrivenSource(desktop);
    const inspect = `${appId}-Item-inspect`;
    const workspace = context => {
        const content = context.messages.flatMap(({ content }) =>
            typeof content === 'string' ? [...content.matchAll(/<view\b[^>]*>[\s\S]*?<\/view>/g)].map(match => match[0]) : [])
            .find(block => block.startsWith('<view view_id="workspace_1"') && block.includes(`app_name="${appName}"`));
        return content ? { content } : undefined;
    };
    async function observe(ready) {
        const deadline = Date.now() + 5_000;
        do {
            const context = await source.getContext();
            if (ready(context)) return context;
            await context.release();
            await new Promise(resolve => setTimeout(resolve, 20));
        } while (Date.now() < deadline);
        throw new Error(`Timed out observing ${appName}`);
    }
    try {
        const context = await observe(current => current.tools[inspect] && workspace(current));
        let receipt;
        try {
            await context.adopt();
            receipt = await context.executeTool(inspect, { view_id: selectedViewId, args: { selected: `${appId}.${selectedViewId}.selected` }, refSlots: ['selected'] }, 'inspect-1');
            if (receipt.outcomeStatus !== 'succeeded') throw new Error(`Inspection failed: ${JSON.stringify(receipt)}`);
        } finally {
            await context.release();
        }
        const next = await observe(current => String(workspace(current)?.content).includes('Inspections: 1'));
        try {
            await next.adopt();
            console.log(JSON.stringify({ receipt, workspace: workspace(next).content }));
        } finally {
            await next.release();
        }
    } finally {
        await source.dispose();
    }
} finally {
    const report = await runtime.beginClose().completion;
    if (!report.resourcesReleased || !report.ok) throw new Error(`Runtime shutdown failed: ${JSON.stringify(report)}`);
}
