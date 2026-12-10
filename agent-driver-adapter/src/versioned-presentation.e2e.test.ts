import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createRuntime, type ManagedRuntimeExecution } from '@aotui/runtime';
import type { AcceptedToolIntent } from '@aotui/agent-driver';
import { SemanticAOTUIDrivenSource } from './semantic-aotui-driven-source.js';

it('samples exactly the two authorized kinds of Static from a collapsed SDK Worker after prefix reset', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-p01-preview-'));
    const file = join(folder, 'app.mjs');
    const armed = () => ({ status: 'armed' as const, authorizationRef: 'authorization' });
    const hooks: ManagedRuntimeExecution = { armDispatch: armed, armLifecyclePhase: armed,
        recordExecutionFact: fact => ({ status: 'committed', recordRef: fact.eventId }) };
    const runtime = createRuntime({ managedExecution: hooks });
    let source: SemanticAOTUIDrivenSource | undefined;
    try {
        const sdk = new URL('../../sdk/dist/index.js', import.meta.url).href;
        await writeFile(file, `
            import { createApp, defineViewType } from ${JSON.stringify(sdk)};
            export default createApp({ app_name: 'example', capabilities: ['versioned-static-view'], initialize(app) {
                const guide = defineViewType({ name: 'Guide', id: 'guide', staticText: 'legacy <guide>' });
                const page = defineViewType()({ name: 'Page', id: 'page', multiplicity: 'single',
                    tools: { edit: { description: 'Edit the page.', inputSchema: { type: 'object', properties: {} }, execute: () => ({ success: true }) } } });
                app.defineViewTypes([guide, page]);
                const result = app.publish(() => ({ views: [guide.frame(), page.frame(() => ({ context: {}, body: 'dynamic private body' }))],
                    vstatic: { snapshotRevision: 1, entries: [{key: 'guide', version: 1, content: 'versioned <guide>'}] } }));
                if (!result.ok) throw Error(result.issue.message);
            } });
        `);
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ name: 'example', installationId: 'example', modulePath: file, requires: ['versioned-static-view'] });
        const app = await desktop.openApp('example');
        const authorizationProof = Object.freeze({});
        source = new SemanticAOTUIDrivenSource(desktop, { toolEntrances: ['native'], includeInstruction: false,
            managed: { resolveSourceBinding: () => ({ sourceRef: 'example-source', authorizationProof }), localExecution: hooks } });
        const visible = await source.getContext();
        expect(visible.messages.filter(m => m.region === 'static')).toHaveLength(2);
        expect(visible.messages.find(m => m.region === 'projection')?.content).toContain('<updated_views>');
        expect(Object.keys(visible.tools)).toContain(app.appId + '-Page-edit');
        await visible.adopt!();
        const intent: AcceptedToolIntent = { ordinal: 0, operationId: 'collapse-operation', toolCallId: 'collapse', publicToolName: 'system-collapse_app', batchRef: 'batch',
            attempt: { run: { runId: 'run', permitId: 'permit' }, purpose: 'business', mode: 'normal', requestCorrelation: 'request', attemptOrdinal: 1, inputDigest: 'digest' } };
        expect(await visible.executeManagedTool!(intent, { app_id: app.appId }, new AbortController().signal)).toMatchObject({
            status: 'recorded', result: { outcomeStatus: 'succeeded' },
        });
        await visible.release?.();
        source.resetStaticPresentation();
        const collapsed = await source.getContext();
        try {
            const staticText = collapsed.messages.filter(m => m.region === 'static').map(m => m.content).join('\n');
            const projection = collapsed.messages.find(m => m.region === 'projection')?.content;
            expect(staticText).toContain('legacy &lt;guide&gt;');
            expect(staticText).toContain('versioned &lt;guide&gt;');
            expect(staticText).not.toContain('dynamic private body');
            expect(projection).not.toContain('dynamic private body');
            expect(projection).not.toContain('<updated_views>');
            expect(Object.keys(collapsed.tools)).not.toContain(app.appId + '-Page-edit');
        } finally { await collapsed.release?.(); }
    } finally {
        await source?.dispose();
        await runtime.beginClose().waitForResourcesReleased();
        await rm(folder, { recursive: true, force: true });
    }
});
