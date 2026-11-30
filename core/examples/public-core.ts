// Run from an installed @aotui/core package in an ES2022 ESM project.
import type { AppSnapshot, Invocation, RefGrant, ToolResult, Turn } from '@aotui/core';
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
                toolIds: Object.keys(source.tools),
                refs: Object.values(source.refs).map(ref => ({ viewId: ref.ownerViewId, refId: ref.id })),
                closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
            }),
            authorize: () => true,
            canReadReceipt: () => true,
        },
        execution: { retain({ sourceEpoch }) {
            check(projection.healthy && projection.token().epoch === sourceEpoch,
                'The sampled data and its execution table must belong to the same publication');
            const table = pages.retainExecution();
            const execution: ExecutionResolver = {
                resolve: source => ({ execute({ effectiveInput }) {
                    return source.kind === 'closeView'
                        ? table.closeView(source.receiver.viewId, source.receiver.viewInstanceId)
                        : table.invokeTypeTool(source.tool, source.receiver, effectiveInput);
                } }),
            };
            return { execution, retainExecution: table.retainExecution, release: table.release };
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
const source = localApp('library', 'library-run', [{ name: 'List', multiplicity: 'single', tools: [] }]);
const editor = localApp('editor', 'editor-run', [{ name: 'Detail', multiplicity: 'single', tools: [{
    name: 'insert', description: 'Insert the selected document title into this draft.',
    inputSchema: { type: 'object', properties: { document: {
        'x-aotui-ref-kind': 'Document', 'x-aotui-ref-value': documentSchema,
    } }, required: ['document'] },
}] }]);
const desktop = createTurnCoordinator();
const sourceOwner = {}, draftOwner = {};
const changes: string[] = [];
function showEditor(owner: object, file: string, enabled: boolean) {
    editor.publish(() => ({ views: [{
        type: 'Detail', owner, body: file, context: { file }, refs: [],
        bindings: [{
            name: 'insert', enabled: () => enabled,
            execute({ document }, context): ToolResult {
                check(document && typeof document === 'object' && 'title' in document && typeof document.title === 'string',
                    'A document argument must satisfy the business schema');
                check(typeof context?.file === 'string', 'Expected the original target file');
                changes.push(context.file + ': ' + document.title);
                return { success: true };
            },
        }],
    }] }));
}
function select(snapshot: AppSnapshot) {
    const refs: RefGrant[] = snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId }));
    return { snapshot, viewIds: snapshot.views.map(view => view.id), toolIds: snapshot.tools.map(tool => tool.id),
        refs, closeViewIds: [] };
}

function showLibrary(title: string) {
    source.publish(() => ({ views: [{ type: 'List', owner: sourceOwner, body: '[' + title + '](doc)', bindings: [], refs: [{
        id: 'doc', refType: 'Document', scope: 'public', valueSchema: documentSchema, value: { title },
    }] }] }));
}

async function observePair(): Promise<{ turn: Turn; draft: AppSnapshot }> {
    const results = await Promise.allSettled([desktop.observe(source.interaction), desktop.observe(editor.interaction)]);
    const obtained = results.flatMap(sample => sample.status === 'fulfilled' && sample.value.status === 'observed'
        ? [sample.value.snapshot] : []);
    try {
        check(obtained.length === 2, 'Both sources must be available');
        const adopted = desktop.adoptTurn({ apps: obtained.map(select) });
        check(adopted.status === 'adopted', 'Expected the original sources and grants to be available');
        if (adopted.cleanupIssues.length) {
            adopted.turn.release();
            throw new Error(adopted.cleanupIssues[0].message);
        }
        return { turn: adopted.turn, draft: obtained[1] };
    } finally {
        const issues = obtained.flatMap(snapshot => snapshot.release());
        check(issues.length === 0, 'Sample cleanup failed');
    }
}

const address = '$ref.library.List.doc';
function insert(draft: AppSnapshot, invocationId: string): Invocation {
    return { kind: 'tool', appId: draft.appId, toolId: draft.tools[0].id, invocationId, input: { document: address } };
}
try {
    showLibrary('Guide v1');
    showEditor(draftOwner, 'first.md', true);
    const first = await observePair();
    showLibrary('Guide v2');
    showEditor(draftOwner, 'second.md', true);
    const firstReceipt = await first.turn.invoke(insert(first.draft, 'first-insert'));
    check(firstReceipt.status === 'completed' && firstReceipt.result.success, 'Expected a completed first edit');
    const current = await observePair();
    check(!first.turn.isCurrent && first.draft.id !== current.draft.id, 'New adoption must retire the original turn');
    check(first.turn.release().length === 0, 'Retired handle cleanup failed');
    await source.close();
    const read = current.turn.inspectRef(address, 'value');
    check(read.status === 'ready' && 'value' in read && JSON.stringify(read.value) === '{"title":"Guide v2"}',
        'Original public data must remain readable after the source App exits');

    showEditor(draftOwner, 'third.md', false);
    const request = insert(current.draft, 'second-insert');
    const receipt = await current.turn.invoke(request);
    check(receipt.status === 'completed' && receipt.result.success, 'Expected a completed second edit');
    check(changes.length === 2 && changes[0] === 'first.md: Guide v1' && changes[1] === 'second.md: Guide v2',
        'Each edit must use the context and Ref from its own sample');

    showEditor({}, 'reopened.md', true);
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
    bindings: editor.pages.inspect().bindings + source.pages.inspect().bindings,
    activeInvocations: editor.interaction.inspect().activeInvocations,
};
check(coreFixtureFacts.leases === 0 && coreFixtureFacts.bindings === 0 && coreFixtureFacts.activeInvocations === 0,
    'Execution and data holds must be released');
