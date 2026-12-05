import { createRuntime, readAppManifest, type AppManifest, type JsonObject, type RunningApp } from '@aotui/runtime';
import { adoptPresentation, projectDesktop } from '@aotui/runtime/adapters';

export async function runManagedHost(localPath: string, dataDirectory: string) {
    const runtime = createRuntime({ worker: { timeoutMs: 4000, maxWorkers: 2 } });
    try {
        const desktop = await runtime.createDesktop();
        const manifest: AppManifest = await readAppManifest(localPath);
        if (manifest.metadata.app_name !== 'interaction_example') throw Error('Unexpected manifest');
        const [alpha, beta] = ['interaction_install', 'other_install'] as const;
        for (const installationId of [alpha, beta]) desktop.registerApp({ installationId, name: manifest.metadata.app_name,
            modulePath: manifest.modulePath, config: { AOTUI_DATA_DIR: dataDirectory } });
        const start = desktop.beginTurn();
        const open = 'system-open_app';
        let app: RunningApp;
        try {
            if ((await start.observe([])).status !== 'observed') throw Error('Directory observation failed');
            const catalog = desktop.listApps();
            const present = (installationId: string) => projectDesktop({ turn: start, apps: [], capabilities: [],
                catalog: catalog.filter(entry => entry.installationId === installationId).map(app => ({ app })) });
            const original = present(alpha), alternative = present(beta);
            if (JSON.stringify(original.tools) !== JSON.stringify(alternative.tools)) throw Error('Unexpected directory Tool shapes');
            const chosen = adoptPresentation(desktop, start, original);
            if (chosen.status === 'rejected') throw Error(chosen.issue.code);
            const denied = await chosen.invokeNative(open, { installation_id: beta }, 'call_0');
            if (denied.kind !== 'rejected' || denied.issue.code !== 'INVALID_APP_TARGET') throw Error(JSON.stringify(denied));
            const opened = await chosen.invokeNative(open, { installation_id: alpha }, 'call_0');
            if (opened.kind !== 'openApp') throw Error(JSON.stringify(opened));
            app = opened.result;
        } finally { start.release(); }
        const secondary = await desktop.openApp(beta);
        const turn = desktop.beginTurn();
        const outcomes = [];
        let originalId: string;
        try {
            const observed = await turn.observe([app, secondary]);
            if (observed.status === 'rejected') throw Error(observed.issue.code);
            const first = observed.apps[0]!;
            if (first.status === 'rejected') throw Error(first.issue.code);
            const second = observed.apps[1]!;
            if (second.status === 'rejected') throw Error(second.issue.code);
            const snapshot = first.observation;
            const view = snapshot.views.find(page => page.type === 'Detail');
            const otherView = second.observation.views.find(page => page.type === 'Detail');
            if (!view || !otherView) throw Error('Detail page unavailable');
            const plan = projectDesktop({ turn, entrances: ['native', 'ptc'],
                apps: [{ appId: app.appId, instanceId: app.instanceId },
                    { appId: secondary.appId, instanceId: secondary.instanceId,
                        viewGrants: [{ viewId: otherView.id, toolIds: otherView.toolIds }] }],
                catalog: desktop.listApps().map(entry => ({ app: entry })), capabilities: [] });
            const adopted = adoptPresentation(desktop, turn, plan);
            if (adopted.status === 'rejected') throw Error(adopted.issue.code);
            originalId = adopted.deriveInvocationId('example-0');
            const requests: readonly { name: string; args: JsonObject; refSlots?: readonly string[] }[] = [
                { name: 'ordinary', args: { text: 'change' } },
                { name: 'ref', args: { file: app.appId + '.' + view.id + '.file' }, refSlots: ['file'] },
            ];
            for (const [index, request] of requests.entries()) {
                const tool = snapshot.tools.find(tool => tool.name === request.name);
                if (!tool) throw Error('Tool unavailable');
                const offered = plan.tools.find(candidate => candidate.route?.toolId === tool.id);
                if (!offered) throw Error('Native Tool unavailable');
                const outcome = await adopted.invokeNative(offered.name, { view_id: view.id, args: request.args, ...(request.refSlots ? { refSlots: request.refSlots } : {}) }, `example-${index}`);
                if (outcome.kind !== 'invocation' || outcome.result.status !== 'completed' || !outcome.result.result.success)
                    throw Error(JSON.stringify(outcome));
                outcomes.push(outcome.result);
            }
            const consoleTool = plan.ptcTools.find(tool => tool.appId === secondary.appId && tool.name.endsWith('-ordinary'));
            if (!consoleTool) throw Error('PTC Tool unavailable');
            const called = await adopted.invokePtc(consoleTool.name, { view_id: otherView.id, args: { text: '$ref.literal' } }, undefined, 'example-0', 1);
            if (called.kind !== 'invocation' || called.result.status !== 'completed' || !called.result.result.success)
                throw Error(JSON.stringify(called));
            if (called.result.instanceId !== secondary.instanceId || called.result.invocationId !== adopted.deriveInvocationId('example-0', 1))
                throw Error('Wrong PTC receiver or child invocation ID');
        } finally { turn.release(); }
        const original = outcomes.find(result => result.turnId === turn.id && result.invocationId === originalId);
        if (original?.status !== 'completed' || !original.result.success) throw Error('Original direct result missing');
        const close = await runtime.beginClose().completion;
        if (!close.ok || !close.resourcesReleased) throw Error('Runtime shutdown did not complete successfully');
        return { outcomes, close };
    } finally {
        const close = await runtime.beginClose().completion;
        if (!close.resourcesReleased) throw Error('Runtime resource release is incomplete');
    }
}
