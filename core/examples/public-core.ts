// Run from an installed @aotui/core package in an ES2022 ESM project.
import type { AppObservation, Invocation, RefGrant, ToolResult, Turn } from '@aotui/core';
import { createAppInteraction, createSnapshotCore, createTurnCoordinator, type ExecutionResolver } from '@aotui/core/host';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator,
    type AppProjectionFrame, type AppViewTypeDefinition } from '@aotui/core/producer';

function check(value: unknown, message: string): asserts value {
    if (!value) throw new Error(message);
}

function localApp(appId: string, instanceId: string, types: readonly AppViewTypeDefinition[]) {
    const identity = { appId, instanceId };
    const core = createSnapshotCore(identity);
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    const pages = createViewOwnedTools(appId, instanceId);
    pages.defineViewTypes(types);
    let firstFrame = true;
    const interaction = createAppInteraction(core.store, {
        ...identity,
        policy: {
            project: ({ source }) => ({
                views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
                refs: Object.values(source.refs).map(ref => ({ viewId: ref.ownerViewId, refId: ref.id })),
                closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
            }),
            authorize: () => true,
            canReadReceipt: () => true,
        },
        execution: { retain({ sourceEpoch }) {
            check(projection.healthy && projection.token().epoch === sourceEpoch,
                'The sample must belong to the current committed source');
            const execution: ExecutionResolver = {
                resolve: source => ({ execute({ effectiveArgs }, original) {
                    return source.kind === 'closeView'
                        ? pages.closeView(source.viewType, source.receiver, original)
                        : pages.invokeTypeTool(source.tool, source.receiver, effectiveArgs, original);
                } }),
            };
            return { execution, retainExecution: () => () => {}, release() {} };
        } },
    });
    return {
        interaction, core, pages,
        publish(build: () => AppProjectionFrame) {
            const commit = commitAppFrame(projection, pages, build);
            if (!commit.ok) throw new Error(commit.issue.message);
            const received = projection.publishTo(core.committer, firstFrame ? pages.viewTypes() : undefined);
            if (received.status === 'rejected') throw new Error(received.issue.message);
            firstFrame = false;
            return commit;
        },
        async close() {
            core.lifecycle.stop();
            interaction.close();
            await interaction.whenClosed();
            projection.close();
            pages.dispose();
            core.lifecycle.dispose();
        },
    };
}

const documentSchema = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] };
const changes: string[] = [];
const source = localApp('library', 'library-run', [{ name: 'List', multiplicity: 'single', contextual: false, tools: [] }]);
const editor = localApp('editor', 'editor-run', [{ name: 'Detail', multiplicity: 'single', contextual: true, tools: [{
    name: 'insert', description: 'Insert the selected document title into this draft.',
    inputSchema: { type: 'object', properties: { document: {
        'x-aotui-ref-kind': 'Document', 'x-aotui-ref-value': documentSchema,
    } }, required: ['document'] },
    enabled: context => context?.enabled === true,
    execute({ document }, context): ToolResult {
        check(document && typeof document === 'object' && 'title' in document && typeof document.title === 'string',
            'A document argument must satisfy the business schema');
        check(typeof context?.file === 'string', 'Expected the original target file');
        changes.push(context.file + ': ' + document.title);
        return { success: true };
    },
}] }]);
const desktop = createTurnCoordinator();
function showEditor(key: string, file: string, enabled: boolean) {
    editor.publish(() => ({ views: [{
        type: 'Detail', key, body: file, context: { file, enabled }, refs: [],
    }] }));
}
function select(snapshot: AppObservation) {
    const refs: RefGrant[] = snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId }));
    return { appId: snapshot.appId, instanceId: snapshot.instanceId,
        views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs, closeViewIds: [] };
}

function showLibrary(title: string) {
    source.publish(() => ({ views: [{ type: 'List', body: '[' + title + '](doc)', refs: [{
        id: 'doc', refType: 'Document', scope: 'public', valueSchema: documentSchema, value: { title },
    }] }] }));
}

async function observePair(): Promise<{ turn: Turn; draft: AppObservation }> {
    const turn = desktop.beginTurn();
    try {
        const results = await turn.observe([source.interaction, editor.interaction]);
        check(results.status === 'observed', 'The observation must settle');
        const obtained = results.apps.map(result => {
            check(result.status === 'observed', 'Both sources must be available');
            return result.observation;
        });
        const adopted = turn.adopt({ apps: obtained.map(select) });
        check(adopted.status === 'adopted', 'Expected the original sources and grants to be available');
        if (adopted.cleanupIssues.length) {
            turn.release();
            throw new Error(adopted.cleanupIssues[0].message);
        }
        return { turn, draft: obtained[1] };
    } finally {
        if (!turn.isCurrent) check(turn.release().length === 0, 'Preparing Turn cleanup failed');
    }
}

const address = 'library.List.doc';
function insert(draft: AppObservation, invocationId: string): Invocation {
    return { kind: 'tool', appId: draft.appId, toolId: draft.tools[0].id, viewId: draft.views[0].id, invocationId,
        args: { document: address }, refSlots: [{ param: 'document' }] };
}
try {
    showLibrary('Guide v1');
    showEditor('draft', 'first.md', true);
    const first = await observePair();
    showLibrary('Guide v2');
    showEditor('draft', 'second.md', true);
    const firstReceipt = await first.turn.invoke(insert(first.draft, 'first-insert'));
    check(firstReceipt.status === 'completed' && firstReceipt.result.success, 'Expected a completed first edit');
    const current = await observePair();
    check(!first.turn.isCurrent && first.turn !== current.turn, 'New adoption must retire the original turn');
    check(first.turn.release().length === 0, 'Retired handle cleanup failed');
    await source.close();
    const schema = current.turn.inspectRef(address + '.title', 'schema');
    check(schema.status === 'ready' && 'schema' in schema && JSON.stringify(schema.schema) === JSON.stringify(documentSchema) &&
        JSON.stringify(schema.path) === '["title"]',
        'Schema inspection must return the original root schema and segmented path');
    const read = current.turn.inspectRef(address, 'value');
    check(read.status === 'ready' && 'value' in read && JSON.stringify(read.value) === '{"title":"Guide v2"}',
        'Original public data must remain readable after the source App exits');

    showEditor('draft', 'third.md', false);
    const request = insert(current.draft, 'second-insert');
    const receipt = await current.turn.invoke(request);
    check(receipt.status === 'completed' && receipt.result.success, 'Expected a completed second edit');
    check(changes.length === 2 && changes[0] === 'first.md: Guide v1' && changes[1] === 'second.md: Guide v2',
        'Each edit must use the context and Ref from its own sample');

    showEditor('reopened', 'reopened.md', true);
    const rejected = await current.turn.invoke({ ...request, invocationId: 'new-insert' });
    check(rejected.status === 'rejected' && rejected.admitted, 'Producer must reject entry to the replaced page');
    const duplicate = await current.turn.invoke(request);
    check(duplicate.status === 'completed' && changes.length === 2, 'Replaying an admitted call must read its original receipt');
    check(current.turn.release().length === 0, 'Releasing the turn failed');
    check((await editor.interaction.readReceipt(request.invocationId)).status === 'completed',
        'An authorized receipt read must survive turn release');
} finally {
    const issues = desktop.close();
    await Promise.all([source.close(), editor.close()]);
    check(issues.length === 0, 'Desktop cleanup failed');
}
export const coreFixtureFacts = {
    changes, leases: editor.core.store.inspect().activeHolds + source.core.store.inspect().activeHolds,
    activeInvocations: editor.interaction.inspect().activeInvocations,
};
check(coreFixtureFacts.leases === 0 && coreFixtureFacts.activeInvocations === 0,
    'Execution and data holds must be released');
