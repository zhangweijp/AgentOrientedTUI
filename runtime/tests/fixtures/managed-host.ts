import { createRuntime, readAppManifest, type AppManifest, type Invocation } from '@aotui/runtime';

export async function runManagedHost(localPath: string, dataDirectory: string) {
    const runtime = createRuntime({ worker: { timeoutMs: 4000, maxWorkers: 2 } });
    try {
        const desktop = await runtime.createDesktop();
        const manifest: AppManifest = await readAppManifest(localPath);
        if (manifest.metadata.app_name !== 'interaction_example') throw Error('Unexpected manifest');
        const installationId = 'interaction_install';
        desktop.registerApp({ installationId, name: manifest.metadata.app_name, modulePath: manifest.modulePath,
            config: { AOTUI_DATA_DIR: dataDirectory } });
        const app = await desktop.openApp(installationId);
        const turn = desktop.beginTurn();
        const outcomes = [];
        try {
            const observed = await turn.observe([app]);
            if (observed.status === 'rejected') throw Error(observed.issue.code);
            const first = observed.apps[0]!;
            if (first.status === 'rejected') throw Error(first.issue.code);
            const snapshot = first.observation;
            const adopted = turn.adopt({ apps: [{ appId: snapshot.appId, instanceId: snapshot.instanceId,
                viewIds: snapshot.views.map(view => view.id), toolIds: snapshot.tools.map(tool => tool.id),
                refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [] }] });
            if (adopted.status === 'rejected') throw Error(adopted.issue.code);
            const requests: readonly { name: string; input: Extract<Invocation, { kind: 'tool' }>['input'] }[] = [
                { name: 'ordinary', input: { text: 'change' } },
                { name: 'ref', input: { file: '$ref.' + app.appId + '.detail_2.file' } },
            ];
            for (const [index, request] of requests.entries()) {
                const tool = snapshot.tools.find(tool => tool.name === request.name);
                if (!tool) throw Error('Tool unavailable');
                const result = await turn.invoke({ kind: 'tool', appId: app.appId, invocationId: `example-${index}`,
                    toolId: tool.id, viewId: 'detail_2', input: request.input });
                if (result.status !== 'completed' || !result.result.success) throw Error(JSON.stringify(result));
                outcomes.push(result);
            }
        } finally { turn.release(); }
        const original = await app.readReceipt('example-0');
        if (original.status !== 'completed' || !original.result.success) throw Error('Original receipt unavailable');
        const close = await runtime.beginClose().completion;
        if (!close.ok || !close.resourcesReleased) throw Error('Runtime shutdown did not complete successfully');
        return { outcomes, close };
    } finally {
        const close = await runtime.beginClose().completion;
        if (!close.resourcesReleased) throw Error('Runtime resource release is incomplete');
    }
}
