import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createAppInteraction, createSnapshotCore, createTurnCoordinator } from '@aotui/core/host';
import { APP_LIFECYCLE_PROTOCOL, commitAppFrame, createViewOwnedTools, hasViewTypeToolAuthoringProtocol, isTUIAppFactory,
    SemanticProjectionCoordinator } from '@aotui/core/producer';
import { DEFAULT_AOTUI_SYSTEM_INSTRUCTION } from '@aotui/runtime/adapters';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { AgentDriverV2 } from '@aotui/agent-driver-v2';
import { otherViewId, selectedViewId } from './core-out/work-items.js';

const select = snapshot => ({ snapshot, viewIds: snapshot.views.map(view => view.id),
    toolIds: snapshot.tools.map(tool => tool.id), refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [] });

// One known serial App, using only package exports. Keep the wiring visible so it can be measured.
async function openLocalWorkItems(factory, desktopId, appId) {
    const identity = { appId, instanceId: appId + '-work-items-1' };
    const core = createSnapshotCore(identity);
    const registry = createViewOwnedTools(identity.appId, identity.instanceId);
    const projection = new SemanticProjectionCoordinator({ identity: () => identity });
    const controller = new AbortController();
    let cleanup, pendingViewTypes;
    const context = {
        appId: identity.appId, desktopId, signal: controller.signal,
        appLifecycle: { protocol: APP_LIFECYCLE_PROTOCOL, register(owner) {
            assert.equal(cleanup, undefined);
            cleanup = owner;
        } },
        defineViewTypes(definitions) {
            projection.assertWritable();
            registry.defineViewTypes(definitions);
            pendingViewTypes = registry.viewTypes();
        },
        readViewId: owner => projection.readViewId(owner, registry),
        requestAttention() {},
        publishFrame(build) {
            const result = commitAppFrame(projection, registry, build);
            const publication = projection.publishTo(core.committer, pendingViewTypes);
            if (publication.status !== 'rejected') pendingViewTypes = undefined;
            if (result.ok) assert.ok(['published', 'unchanged'].includes(publication.status));
            return result;
        },
    };
    assert.equal(await factory.initialize(context), undefined);
    const authority = createAppInteraction(core.store, { ...identity,
        policy: { project: ({ source }) => ({
            refs: Object.values(source.refs).map(ref => ({ viewId: ref.ownerViewId, refId: ref.id })),
            toolIds: Object.keys(source.tools),
            closeViewIds: [],
        }), authorize: () => true, canReadReceipt: () => true },
        execution: {
            retain({ sourceEpoch }) {
                assert.ok(projection.healthy && projection.token().epoch === sourceEpoch);
                const held = registry.retainExecution();
                return { execution: { resolve: source => ({ execute({ effectiveInput }) {
                    return source.kind === 'closeView' ? held.closeView(source.receiver.viewId, source.receiver.viewInstanceId)
                        : held.invokeTypeTool(source.tool, source.receiver, effectiveInput);
                } }) }, retainExecution: held.retainExecution, release: held.release };
            },
        },
    });
    return {
        app: { installationId: appId + '_installation', ...identity, name: appId, status: 'running' },
        readReceipt: authority.readReceipt,
        observe(turns) {
            return turns.observe(authority, () => !controller.signal.aborted);
        },
        async close() {
            controller.abort();
            core.lifecycle.stop();
            authority.close();
            try { await authority.whenClosed(); await cleanup?.close?.(); }
            finally { projection.close(); registry.dispose(); core.lifecycle.dispose(); }
            const { activeInvocations, activeReads, activeProjects, activeAuthorizations } = authority.inspect();
            const released = { activeInvocations, activeReads, activeProjects, activeAuthorizations,
                activeHolds: core.store.inspect().activeHolds, bindings: registry.inspect().bindings };
            assert.deepEqual(released, { activeInvocations: 0, activeReads: 0, activeProjects: 0, activeAuthorizations: 0,
                activeHolds: 0, bindings: 0 });
            return released;
        },
    };
}

function modelReply(calls) {
    const delta = calls.length ? { tool_calls: calls.map(([id, name, args], index) => ({
        id, index, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })) } : { content: 'Done' };
    const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({ id: 'fixture', model: 'fixture', created: 1,
        choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
    return new Response(chunk(delta, null) + chunk({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } });
}

const appDirectory = resolve(process.argv[2]);
const manifest = JSON.parse(await readFile(resolve(appDirectory, 'aoapp.json')));
const entry = pathToFileURL(resolve(appDirectory, manifest.entry.main)).href;
// Resolve ESM from the actual importing module. All shared dependencies must be the installed copies.
const installed = async (name, parent) => realpath(fileURLToPath(import.meta.resolve(name, parent)));
const sdk = import.meta.resolve('@aotui/sdk', entry);
const adapter = import.meta.resolve('@aotui/agent-driver-adapter');
const resolutions = {
    sdk: await installed('@aotui/sdk', entry), runtime: await installed('@aotui/runtime'),
    adapter: fileURLToPath(adapter), driver: await installed('@aotui/agent-driver-v2'),
};
assert.equal(await installed('@aotui/sdk'), resolutions.sdk);
assert.equal(await installed('@aotui/runtime', adapter), resolutions.runtime);
assert.equal(await installed('@aotui/agent-driver-v2', adapter), resolutions.driver);
const modules = await realpath('node_modules');
for (const path of Object.values(resolutions)) assert.ok(path.startsWith(modules + sep), path);
const factory = (await import(entry)).default;
assert.ok(isTUIAppFactory(factory) && hasViewTypeToolAuthoringProtocol(factory));
assert.equal(factory.app_name, manifest.app_name);
const originalFetch = globalThis.fetch;
const requests = [];
const turns = createTurnCoordinator();
const receipts = [];
const release = {};
const owners = [];
let source, driver, turn;
try {
    const desktopId = 'assembly';
    const left = await openLocalWorkItems(factory, desktopId, 'work_items');
    owners.push(left);
    const local = await openLocalWorkItems(factory, desktopId, 'local');
    owners.push(local);
    const managed = left.app;
    const clients = new Map(owners.map(owner => [owner.app.appId, owner]));
    const activeApps = new Set(owners);
    const snapshots = new Map();
    // This portable Host owns both instances and delegates the entire turn to Core.
    delete process.env.AOTUI_SYSTEM_INSTRUCTION_PATH;
    const desktop = {
        id: desktopId, listApps: () => [...activeApps].map(owner => owner.app), getSystemLogs: () => [],
        getRunningApp(appId, instanceId) {
            const owner = clients.get(appId);
            assert.equal(instanceId, owner.app.instanceId);
            return { status: 'ready', app: { async observe() {
                const observed = await owner.observe(turns);
                assert.equal(observed.status, 'observed', JSON.stringify(observed.issue));
                snapshots.set(appId, observed.snapshot);
                turn.snapshotIds[appId] = observed.snapshot.id;
                return observed;
            } } };
        },
        adoptTurn(selection) {
            if (turn.partial) snapshots.get(local.app.appId).release();
            const result = turns.adoptTurn(selection);
            for (const { snapshot } of selection.apps) turn.adoptions.push([snapshot.appId, result.status]);
            if (result.status !== 'adopted') return result;
            const active = result.turn;
            const sources = new Map(selection.apps.map(({ snapshot }) => [snapshot.appId, snapshot]));
            const calls = turn.calls;
            let position = 0;
            return { ...result, turn: { ...active, get isCurrent() { return active.isCurrent; }, async invoke(request, options) {
                const { appId } = request;
                const observed = sources.get(appId);
                const call = calls[position++];
                assert.ok(call, 'Expected one Runtime invocation per scripted model call');
                const [modelCallId, name, args] = call;
                assert.notEqual(request.invocationId, modelCallId);
                const tool = observed.tools.find(tool => appId + '-' + tool.viewType + '-' + tool.name === name);
                assert.equal(request.toolId, tool.id);
                const { view_id, ...input } = args;
                assert.equal(request.viewId, view_id);
                assert.deepEqual({ ...request.input }, input);
                const invoked = await active.invoke(request, options);
                receipts.push({ appId, snapshotId: observed.id, modelCallId, request, result: invoked });
                return invoked;
            } } };
        },
    };
    source = new SemanticAOTUIDrivenSource(desktop);

    // Control each turn explicitly. Production Source, Driver, AI SDK and provider serializer
    // all run. Only the provider's HTTP transport returns a scripted SSE response.
    globalThis.fetch = async (url, init) => {
        assert.equal(String(url), 'https://fixture.invalid/v1/chat/completions');
        assert.deepEqual(turn.adoptions, source.listApps().filter(app => app.status === 'running').map(app => [app.appId, 'adopted']));
        turn.wireBytes = Buffer.byteLength(init.body, 'utf8');
        turn.requests.push(JSON.parse(init.body));
        return modelReply(turn.calls);
    };
    const history = { name: 'history', onUpdate: () => () => {}, getContext: () => ({
        messages: [{ role: 'user', content: 'Compare the two workspaces. Turn ' + turn.label, timestamp: 2 }], tools: {},
    }) };
    driver = new AgentDriverV2({ sources: [history, { name: source.name, onUpdate: () => () => {},
        async getContext() {
            const context = await source.getContext();
            turn.context = context;
            return { ...context, async release() { await context.release(); turn.finished.resolve(); } };
        } }],
        llm: { model: 'fixture', provider: { id: 'assembly', baseURL: 'https://fixture.invalid/v1' }, apiKey: 'fixture',
            inputBudget: () => ({ contextWindow: turn.window, maxOutputTokens: 256 }) },
        onRunError: error => { turn.error = error; },
    });
    async function run(label, calls = [], { window = 100000, partial = false } = {}) {
        turn = { label, calls, window, partial, requests: [], snapshotIds: {}, adoptions: [], finished: Promise.withResolvers() };
        const timer = setTimeout(() => turn.finished.reject(turn.error ?? new Error('Context was not released for ' + label)), 15000);
        try { await Promise.all([driver.trigger(), turn.finished.promise]); }
        finally { clearTimeout(timer); }
        const request = turn.requests[0];
        if (request) {
            assert.equal(turn.requests.length, 1);
            const texts = request.messages.map(message => message.content);
            for (const message of turn.context.messages) assert.ok(texts.includes(message.content), 'Candidate message missing from actual request');
            assert.ok(texts.includes(DEFAULT_AOTUI_SYSTEM_INSTRUCTION));
            assert.match(DEFAULT_AOTUI_SYSTEM_INSTRUCTION, /installation_id/);
            assert.ok(texts.includes('Compare the two workspaces. Turn ' + label));
            assert.deepEqual(request.tools.map(tool => tool.function.name).sort(), Object.keys(turn.context.tools).sort());
            for (const { function: wireTool } of request.tools) {
                assert.deepEqual(wireTool.parameters, JSON.parse(JSON.stringify(turn.context.tools[wireTool.name].inputSchema.jsonSchema)));
            }
            assert.equal(request.max_tokens, 256);
        }
        requests.push({ label, sent: turn.requests.length, snapshotIds: turn.snapshotIds, adoptions: turn.adoptions, error: turn.error?.code,
            budget: turn.error?.details, tools: request?.tools.map(tool => tool.function.name),
            wireBytes: turn.wireBytes, request });
        return turn;
    }
    const previous = new Map();
    for (const [id, client] of clients) {
        const captured = await client.observe(turns);
        assert.equal(captured.status, 'observed');
        previous.set(id, captured.snapshot);
    }
    const prior = turns.adoptTurn({ apps: [...previous.values()].map(select) });
    assert.equal(prior.status, 'adopted');
    for (const snapshot of previous.values()) assert.deepEqual(snapshot.release(), []);
    const denied = await run('budget', [], { window: 1024 });
    assert.equal(denied.error?.code, 'MODEL_INPUT_BUDGET_EXCEEDED');
    assert.equal(denied.error.details.inputLimit, 768);
    assert.deepEqual(denied.adoptions, []);
    assert.equal(denied.requests.length, 0);

    const list = selectedViewId;
    const reopenedList = 'billing_export_2026_11_4';
    for (const [appId, observed] of previous) {
        const result = await prior.turn.invoke({ kind: 'tool', appId, invocationId: 'prior-count',
            toolId: observed.tools.find(tool => tool.name === 'count').id, viewId: otherViewId, input: { selected: '$ref.' + appId + '.' + list + '.items[0]' } });
        assert.equal(result.status, 'completed', 'Budget refusal preserved the previously adopted source');
        assert.equal(result.result.success, true);
    }
    prior.turn.release();
    const scripts = name => [
        [name + '-reverse', name + '-Workspace-update', { operation: 'reverse' }],
        [name + '-remember', name + '-Item-inspect', { view_id: otherViewId, selected: '$ref.' + name + '.' + list + '.items[0]' }],
        [name + '-close', name + '-Workspace-update', { operation: 'close' }],
        [name + '-open', name + '-Workspace-update', { operation: 'open' }],
        [name + '-stale', name + '-Item-inspect', { view_id: list, selected: '$ref.' + name + '.' + otherViewId + '.selected' }],
    ];
    const calls = [...scripts(managed.name), ...scripts(local.app.name)];
    const before = await run('operate', calls);
    assert.ifError(before.error);
    assert.equal(receipts.length, calls.length);
    for (const [i, { modelCallId, request, result }] of receipts.entries()) {
        assert.equal(modelCallId, calls[i][0]);
        assert.equal(result.invocationId, request.invocationId);
        if (modelCallId.endsWith('-stale')) {
            assert.equal(result.status, 'rejected');
            assert.equal(result.admitted, true);
            assert.equal(result.issue.code, 'VIEW_INSTANCE_REVOKED');
        } else {
            assert.equal(result.status, 'completed', JSON.stringify(result));
            assert.equal(result.admitted, true);
            assert.deepEqual(Object.keys(result.result), ['success']);
            assert.equal(result.result.success, true);
        }
    }
    const after = await run('observe', [[managed.name + '-close-list', managed.name + '-Workspace-update', { operation: 'close' }]]);
    assert.ifError(after.error);
    for (const { appId, name } of [managed, local.app]) {
        const view = (step, viewId) => step.requests[0].messages.filter(m => m.role === 'user' &&
            typeof m.content === 'string' && m.content.startsWith('<view view_id="' + viewId + '"') && m.content.includes('app_id="' + appId + '"'));
        assert.equal(view(before, list).length, 1);
        assert.match(view(before, list)[0].content, /items\[4\]/);
        assert.equal(view(after, reopenedList).length, 1);
        assert.doesNotMatch(view(after, reopenedList)[0].content, /items\[4\]/);
        assert.match(view(before, 'workspace_1')[0].content, /Inspections: 0/);
        assert.match(view(after, 'workspace_1')[0].content, /Inspections: 1[\s\S]*"selected":0/);
        const tools = after.requests[0].tools.filter(tool => tool.function.name === name + '-Item-inspect');
        assert.equal(tools.length, 1);
        assert.ok(tools[0].function.parameters.required.includes('view_id'));
    }
    assert.equal(receipts.length, 11);
    assert.equal(receipts.at(-1).result.status, 'completed');
    assert.equal(receipts.at(-1).result.result.success, true);
    const broken = await run('partial', [], { partial: true });
    assert.equal(broken.error?.code, 'SEMANTIC_ADOPTION_FAILED');
    assert.deepEqual(broken.adoptions, [[managed.appId, 'rejected'], [local.app.appId, 'rejected']]);
    assert.equal(broken.requests.length, 0);
    for (const snapshot of snapshots.values()) assert.equal(turns.adoptTurn({ apps: [select(snapshot)] }).status, 'rejected');
    const recovered = await run('recovered');
    assert.ifError(recovered.error);
    assert.equal(recovered.requests.length, 1);
    for (const { appId, snapshotId, modelCallId, request: { invocationId }, result } of receipts) {
        assert.notEqual(snapshotId, snapshots.get(appId).id);
        const read = await clients.get(appId).readReceipt(invocationId);
        assert.deepEqual(read, result);
        assert.equal((await clients.get(appId).readReceipt(modelCallId)).status, 'unavailable');
    }
    const recovery = recovered.requests[0];
    const listMessages = recovery.messages.filter(m => typeof m.content === 'string' && m.content.startsWith('<view view_id="' + reopenedList + '"'));
    assert.equal(listMessages.length, 1);
    assert.ok(listMessages[0].content.includes('app_id="local"'));
    assert.ok(recovery.tools.some(tool => tool.function.name === managed.name + '-Item-inspect'), 'Second Item still receives the shared Tool');
    release[managed.appId] = await left.close();
    activeApps.delete(left);
    owners.splice(owners.indexOf(left), 1);
    const remaining = await run('closed');
    assert.ifError(remaining.error);
    const last = remaining.requests[0];
    assert.ok(last.tools.every(tool => !tool.function.name.startsWith(managed.name + '-')));
    assert.ok(last.tools.some(tool => tool.function.name === 'local-Item-inspect'));
    assert.ok(last.messages.every(m => typeof m.content !== 'string' || !m.content.startsWith('<view ') ||
        !m.content.includes('app_id="' + managed.appId + '"')));
} finally {
    globalThis.fetch = originalFetch;
    driver?.stop();
    driver?.dispose();
    await source?.dispose();
    turns.close();
    for (const owner of owners) release[owner.app.appId] = await owner.close();
}
console.log(JSON.stringify({ turns: requests, resolutions, appEntrySHA256: createHash('sha256').update(await readFile(fileURLToPath(entry))).digest('hex'),
    checkedInvocations: receipts.length,
    checkedReceipts: receipts.filter(({ result }) => result.admitted && result.status !== 'pending' && result.status !== 'unavailable').length,
    receipts: receipts.map(({ snapshotId, modelCallId, request, result }) => ({ snapshotId, modelCallId, request, result })), release }));
