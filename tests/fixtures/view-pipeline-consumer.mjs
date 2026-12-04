import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';
import { createRuntime } from '@aotui/runtime';
import { projectDesktop } from '@aotui/runtime/adapters';
import { createAppInteraction, createSnapshotCore, createTurnCoordinator } from '@aotui/core/host';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator } from '@aotui/core/producer';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';

const fileSchema = {
    type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } },
    required: ['id', 'text'], additionalProperties: false,
};
const raw = '    first line  \r\n```\r\n<view id="literal">&lt;original&gt;</view>\r\n</application>\r\nlast line  \r\n';
const expectedBody = '\n````text\n' + raw + '````\n';

async function lowLevelProjection(viewName) {
    const identity = { appId: 'pipeline', instanceId: 'plain-run' };
    const core = createSnapshotCore(identity);
    const registry = createViewOwnedTools(identity.appId, identity.instanceId);
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    registry.defineViewTypes([
        { name: 'Guide', id: 'guide', staticText: '\nRead the current file.\n' },
        { name: 'Note', id: 'note', staticText: 'Other static guidance.' },
        { name: 'Status', id: 'status', multiplicity: 'single', contextual: false, tools: [] },
        { name: 'FileDetail', multiplicity: 'multiple', idPrefix: 'file_a', contextual: false,
            tools: ['update', 'inspect'].map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} }, execute() { return { success: true }; } })) },
    ]);
    const interaction = createAppInteraction(core.store, {
        ...identity, policy: {
            project: ({ source }) => ({ views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), refs: [{ viewId: 'file_a_4', refId: 'current' }], closeViewIds: [] }),
            authorize: () => true, canReadReceipt: () => true,
        },
        execution: { retain: () => ({ execution: { resolve: () => null }, retainExecution: () => () => {}, release() {} }) },
    });
    const desktop = createTurnCoordinator();
    try {
        const prepared = commitAppFrame(projection, registry, () => ({ views: [
            { type: 'Guide' }, { type: 'Note' },
            { type: 'Status', body: 'Open', refs: [] },
            { type: 'FileDetail', key: 'file', name: viewName, body: expectedBody, refs: [{
                id: 'current', scope: 'protected', refType: 'File', valueSchema: fileSchema, value: { id: 'internal-file', text: raw },
            }] },
        ] }));
        assert.equal(prepared.ok, true);
        const published = projection.publishTo(core.committer, registry.viewTypes());
        assert.equal(published.status, 'published');
        const turn = desktop.beginTurn();
        try {
            const observed = await turn.observe([interaction]);
            assert.equal(observed.status, 'observed', JSON.stringify(observed));
            assert.equal(observed.apps[0].status, 'observed', JSON.stringify(observed));
            const presented = projectDesktop({ turn, apps: [identity],
                catalog: [{ app: { ...identity, installationId: 'pipeline', name: 'pipeline', status: 'running' } }], capabilities: [] });
            assert.equal(presented.status, 'ready');
            const adopted = turn.adopt({ turn, apps: [{ ...identity, views: observed.apps[0].observation.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), refs: [{ viewId: 'file_a_4', refId: 'current' }], closeViewIds: [] }] });
            assert.equal(adopted.status, 'adopted');
            assert.equal(turn.inspectRef('pipeline.file_a_4.current', 'schema').status, 'ready');
            return presented.views;
        } finally { assert.deepEqual(turn.release(), []); }
    } finally {
        await desktop.close(); interaction.close(); await interaction.whenClosed();
        assert.equal(core.store.inspect().activeHolds, 0);
        projection.close(); registry.dispose(); core.lifecycle.dispose();
    }
}

/** Run against the same public exports used by an installed consumer. */
export async function runViewPipeline(appURL, outputFile, resolutions = {}) {
    const data = await mkdtemp(join(tmpdir(), 'aotui-view-pipeline-'));
    const runtime = createRuntime({ worker: { timeoutMs: 15000, maxWorkers: 1 } });
    const window = new Window();
    const held = [];
    let source;
    const facts = { calls: [], resolutions };
    const viewBlocks = text => [...String(text).matchAll(/<view\b[^>]*>[\s\S]*?<\/view>/g)].map(match => match[0]);
    const message = (context, id) => {
        for (const item of context.messages) {
            if (typeof item.content !== 'string') continue;
            if (item.content.startsWith(`<view view_id="${id}" `)) return item;
            if (item.region === 'projection') {
                const block = viewBlocks(item.content).find(entry => entry.startsWith(`<view view_id="${id}" `));
                if (block) return { ...item, content: block };
            }
        }
        return undefined;
    };
    const decode = markup => {
        const document = new window.DOMParser().parseFromString(markup, 'text/xml');
        assert.equal(document.querySelectorAll('view').length, 1);
        const text = document.documentElement.textContent;
        assert.ok(text.startsWith('\n') && text.endsWith('\n'));
        return { node: document.documentElement, body: text.slice(1, -1) };
    };
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'pipeline', name: 'pipeline', modulePath: appURL, config: { AOTUI_DATA_DIR: data } });
        const running = await desktop.openApp('pipeline');
        source = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
        async function observe() {
            const context = await source.getContext();
            held.push(context);
            await context.adopt();
            return context;
        }
        async function call(context, type, tool, input) {
            const name = type === 'system' ? 'system-' + tool : `pipeline-${type}-${tool}`;
            const result = await context.executeTool(name, input, `pipeline-${facts.calls.length}`);
            facts.calls.push({ type, tool, input, result });
            return result;
        }
        const previewFile = async () => {
            const preview = await running.preview();
            assert.equal(preview.status, 'previewed', JSON.stringify(preview));
            return preview.views.find(view => view.type === 'FileDetail');
        };
        const selectFile = view => ({ view_id: view.id, args: { file: `$ref.pipeline.${view.id}.current` } });
        let current = await observe();
        const initial = current, initialOpening = await previewFile();
        const initialFile = message(current, initialOpening.id);
        const guide = message(current, 'guide');
        assert.equal(initialFile.region, 'projection');
        assert.equal(guide.region, 'static');
        assert.equal(message(current, 'note').region, 'static');
        assert.equal(message(current, 'status').region, 'projection');
        const parsed = decode(String(initialFile.content));
        assert.deepEqual(parsed.node.getAttributeNames(), ['view_id', 'view_type', 'view_name', 'app_id', 'app_name', 'tools']);
        assert.equal(parsed.node.getAttribute('view_type'), 'FileDetail');
        assert.equal(parsed.node.getAttribute('view_name'), initialOpening.name);
        assert.equal(parsed.node.getAttribute('app_name'), 'pipeline');
        assert.equal(parsed.body, expectedBody);
        assert.ok(!String(initialFile.content).includes('<view id="literal">'));
        assert.equal((await call(current, 'FileDetail', 'inspect', selectFile(initialOpening))).result.matches, true);

        const plain = await lowLevelProjection(initialOpening.name);
        const plainFile = plain.find(view => view.viewId === initialOpening.id);
        assert.equal(plainFile.content, initialFile.content);
        assert.equal(plain.find(view => view.viewId === 'guide').content, guide.content);
        facts.producerParity = { type: parsed.node.getAttribute('view_type'), body: expectedBody };

        assert.equal((await call(current, 'Status', 'replace', { args: {} })).outcomeStatus, 'succeeded');
        const replacement = await previewFile();
        assert.notEqual(replacement.viewInstanceId, initialOpening.viewInstanceId);
        assert.equal((await call(initial, 'FileDetail', 'inspect', selectFile(initialOpening))).error.code, 'VIEW_INSTANCE_REVOKED');
        current = await observe();
        assert.equal(message(current, initialOpening.id), undefined);
        assert.equal(message(current, 'guide').timestamp, guide.timestamp);
        assert.equal(current.messages.flatMap(item => viewBlocks(item.content)).filter(block => block.includes('view_type="FileDetail"')).length, 1);

        const updatedText = '  UPDATED\r`````\r</view><view id="forged">literal</view> & done  \r';
        assert.equal((await call(current, 'FileDetail', 'update', { view_id: replacement.id, args: { text: updatedText } })).outcomeStatus, 'succeeded');
        const updatedOpening = await previewFile();
        assert.equal(updatedOpening.viewInstanceId, replacement.viewInstanceId);
        current = await observe();
        const updated = decode(String(message(current, replacement.id).content));
        assert.equal(updated.body, '\n``````text\n' + updatedText + '\n``````\n');
        assert.equal(message(current, 'guide').content, guide.content);
        assert.equal((await call(current, 'FileDetail', 'inspect', selectFile(replacement))).result.matches, true);

        assert.equal((await call(current, 'system', 'close_view', { app_id: running.appId, view_id: replacement.id })).outcomeStatus, 'succeeded');
        current = await observe();
        assert.equal(message(current, replacement.id), undefined);
        assert.equal(current.tools['pipeline-FileDetail-inspect'], undefined);
        assert.equal((await call(current, 'Status', 'open', { args: {} })).outcomeStatus, 'succeeded');
        current = await observe();
        const reopened = await previewFile();
        assert.notEqual(reopened.viewInstanceId, replacement.viewInstanceId);
        assert.equal((await call(initial, 'FileDetail', 'inspect', selectFile(initialOpening))).outcomeStatus, 'rejected');
        assert.equal((await call(current, 'FileDetail', 'inspect', selectFile(reopened))).result.matches, true);
        facts.messages = { initial: initialFile, guide, updated: message(current, reopened.id) };
    } finally {
        for (const context of held) await context.release();
        await source?.dispose();
        facts.close = await runtime.beginClose().completion;
        assert.equal(facts.close.ok, true); assert.equal(facts.close.resourcesReleased, true);
        assert.deepEqual(facts.close.unresolvedInvocations, []);
        await window.happyDOM.abort();
        await rm(data, { recursive: true, force: true });
        if (outputFile) await writeFile(outputFile, JSON.stringify(facts, null, 2) + '\n');
    }
    return facts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
    await runViewPipeline(new URL('../../sdk/tests/fixtures/view-pipeline-app.mjs', import.meta.url).href, process.argv[2],
        Object.fromEntries(['@aotui/runtime', '@aotui/sdk', '@aotui/agent-driver-adapter', '@aotui/agent-driver-v2'].map(name => [name, import.meta.resolve(name)])));
