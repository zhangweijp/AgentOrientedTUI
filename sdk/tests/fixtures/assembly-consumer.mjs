import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createAppInteraction, createSnapshotCore, createTurnCoordinator, getTurnObservations } from '@aotui/core/host';
import { APP_LIFECYCLE_PROTOCOL, commitAppFrame, createViewOwnedTools, hasViewTypeToolAuthoringProtocol, isTUIAppFactory,
    SemanticProjectionCoordinator } from '@aotui/core/producer';
import { DEFAULT_AOTUI_SYSTEM_INSTRUCTION } from '@aotui/runtime/adapters';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { AgentDriverV2 } from '@aotui/agent-driver-v2';
import { otherViewId, selectedViewId } from './core-out/work-items.js';

const select = observation => ({ appId: observation.appId, instanceId: observation.instanceId,
    viewIds: observation.views.map(view => view.id), toolIds: observation.tools.map(tool => tool.id),
    refs: observation.refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [] });

// One known serial App, using only package exports. Keep the wiring visible so it can be measured.
async function openLocalWorkItems(factory, desktopId, appId, authorize) {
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
        }), authorize, canReadReceipt: () => true },
        execution: {
            retain({ sourceEpoch }) {
                assert.ok(projection.healthy && projection.token().epoch === sourceEpoch);
                return { execution: { resolve: source => ({ execute({ effectiveInput }, original) {
                    return source.kind === 'closeView' ? registry.closeView(source.viewType, source.receiver, original)
                        : registry.invokeTypeTool(source.tool, source.receiver, effectiveInput, original);
                } }) }, retainExecution: () => () => {}, release() {} };
            },
        },
    });
    return {
        app: { installationId: appId + '_installation', ...identity, name: appId, status: 'running' },
        readReceipt: authority.readReceipt,
        interaction: authority,
        async close() {
            controller.abort();
            core.lifecycle.stop();
            authority.close();
            try { await authority.whenClosed(); await cleanup?.close?.(); }
            finally { projection.close(); registry.dispose(); core.lifecycle.dispose(); }
            const { activeInvocations, activeReads, activeProjects, activeAuthorizations } = authority.inspect();
            const released = { activeInvocations, activeReads, activeProjects, activeAuthorizations,
                activeHolds: core.store.inspect().activeHolds, views: registry.inspect().views };
            assert.deepEqual(released, { activeInvocations: 0, activeReads: 0, activeProjects: 0, activeAuthorizations: 0,
                activeHolds: 0, views: 0 });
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
const receipts = [];
const release = {};
const owners = [];
let source, driver, turn, unavailableApp;
const turns = createTurnCoordinator(app => app === unavailableApp ? undefined : owners.find(owner => owner.app === app)?.interaction);
function authorize(context) {
    turn?.authorizations.push(context);
    return true;
}
try {
    const desktopId = 'assembly';
    const left = await openLocalWorkItems(factory, desktopId, 'work_items', authorize);
    owners.push(left);
    const local = await openLocalWorkItems(factory, desktopId, 'local', authorize);
    owners.push(local);
    const managed = left.app;
    const clients = new Map(owners.map(owner => [owner.app.appId, owner]));
    const activeApps = new Set(owners);
    // This portable Host owns both instances and delegates the entire turn to Core.
    delete process.env.AOTUI_SYSTEM_INSTRUCTION_PATH;
    const desktop = {
        id: desktopId, listApps: () => [...activeApps].map(owner => owner.app), getSystemLogs: () => [],
        getRunningApp(appId, instanceId) {
            const owner = clients.get(appId);
            assert.equal(instanceId, owner.app.instanceId);
            return { status: 'ready', app: owner.app };
        },
        beginTurn() {
            const candidate = turns.beginTurn();
            turn?.preparations.push(candidate);
            return candidate;
        },
    };
    source = new SemanticAOTUIDrivenSource(desktop);

    // Control each turn explicitly. Production Source, Driver, AI SDK and provider serializer
    // all run. Only the provider's HTTP transport returns a scripted SSE response.
    globalThis.fetch = async (url, init) => {
        assert.equal(String(url), 'https://fixture.invalid/v1/chat/completions');
        const active = turn.preparations.filter(candidate => candidate.isCurrent);
        assert.deepEqual(active, [turn.preparations[0]]);
        turn.adoptions = [...turn.observations.keys()].map(appId => [appId, 'adopted']);
        assert.deepEqual(turn.adoptions, source.listApps().filter(app => app.status === 'running').map(app => [app.appId, 'adopted']));
        turn.wireBytes = Buffer.byteLength(init.body, 'utf8');
        turn.requests.push(JSON.parse(init.body));
        return modelReply(turn.calls);
    };
    const history = { name: 'history', onUpdate: () => () => {}, getContext: () => ({
        messages: [{ role: 'user', content: 'Compare the two workspaces. Turn ' + turn.label, timestamp: 2 }], tools: {},
    }) };
    driver = new AgentDriverV2({ sources: [history, { name: source.name, onUpdate: () => () => {},
        async getContext(toolSchema, signal) {
            const run = turn;
            const context = await source.getContext(toolSchema, signal);
            if (!run.context) {
                run.context = context;
                const [preparing] = run.preparations;
                run.observations = new Map(getTurnObservations(preparing).map(result => {
                    assert.equal(result.status, 'observed', JSON.stringify(result));
                    return [result.observation.appId, result.observation];
                }));
                if (run.partial) unavailableApp = local.app;
            }
            return { ...context, async release() { await context.release(); run.released++; } };
        } }],
        llm: { model: 'fixture', provider: { id: 'assembly', baseURL: 'https://fixture.invalid/v1' }, apiKey: 'fixture',
            inputBudget: () => ({ contextWindow: turn.window, maxOutputTokens: 256 }) },
        onRunError: error => { turn.error = error; },
        onToolResult: (_message, results) => { turn.toolResults.push(...results); },
        onStateChange: (_previous, next) => { if (next === 'idle') turn?.finished.resolve(); },
    });
    async function run(label, calls = [], { window = 100000, partial = false } = {}) {
        const run = { label, calls, window, partial, requests: [], preparations: [], authorizations: [], adoptions: [], toolResults: [],
            released: 0, finished: Promise.withResolvers() };
        turn = run;
        const timer = setTimeout(() => run.finished.reject(run.error ?? new Error('Context was not released for ' + label)), 15000);
        try { await Promise.all([driver.trigger(), run.finished.promise]); }
        finally { clearTimeout(timer); unavailableApp = undefined; turn = undefined; }
        assert.equal(run.released, run.preparations.length, 'Driver released all actual Preparing/Active Turns');
        const request = run.requests[0];
        if (request) {
            assert.equal(run.requests.length, 1);
            const texts = request.messages.map(message => message.content);
            for (const message of run.context.messages) assert.ok(texts.includes(message.content), 'Candidate message missing from actual request');
            assert.ok(texts.includes(DEFAULT_AOTUI_SYSTEM_INSTRUCTION));
            assert.match(DEFAULT_AOTUI_SYSTEM_INSTRUCTION, /installation_id/);
            assert.ok(texts.includes('Compare the two workspaces. Turn ' + label));
            assert.deepEqual(request.tools.map(tool => tool.function.name).sort(), Object.keys(run.context.tools).sort());
            for (const { function: wireTool } of request.tools) {
                assert.deepEqual(wireTool.parameters, JSON.parse(JSON.stringify(run.context.tools[wireTool.name].inputSchema.jsonSchema)));
            }
            assert.equal(request.max_tokens, 256);
        }
        const observedIds = new Map();
        const pending = [...run.authorizations];
        assert.equal(run.toolResults.length, calls.length);
        for (const [position, [modelCallId, name, args]] of calls.entries()) {
            const index = pending.findIndex(({ source: origin }) => name.startsWith(origin.appId + '-'));
            assert.notEqual(index, -1, 'Expected a real authorization for ' + modelCallId);
            const [{ invocationId, source: origin, rawInput }] = pending.splice(index, 1);
            const { appId, snapshotId, receiver, tool, instanceId } = origin;
            const observed = run.observations.get(appId);
            const originalTool = observed.tools.find(candidate => appId + '-' + candidate.viewType + '-' + candidate.name === name);
            assert.equal(origin.kind, 'tool');
            assert.equal(tool.id, originalTool.id);
            assert.equal(instanceId, observed.instanceId);
            assert.notEqual(invocationId, modelCallId);
            const { view_id, ...input } = args;
            const originalView = observed.views.find(view => view_id === undefined ? view.type === tool.viewType : view.id === view_id);
            assert.deepEqual(receiver, { viewId: originalView.id, viewInstanceId: originalView.viewInstanceId });
            assert.deepEqual({ ...rawInput }, input);
            assert.equal(observedIds.get(appId) ?? snapshotId, snapshotId, 'Every call to one App uses the same original observation');
            observedIds.set(appId, snapshotId);
            const result = await clients.get(appId).readReceipt(invocationId);
            const modelResult = run.toolResults[position];
            assert.equal(modelResult.toolCallId, modelCallId);
            assert.equal(modelResult.toolName, name);
            assert.ok(!JSON.stringify(modelResult).includes(invocationId));
            if (result.status === 'completed') {
                assert.equal(modelResult.outcomeStatus, 'succeeded');
                assert.deepEqual(modelResult.result, { success: true });
            } else {
                assert.equal(modelResult.outcomeStatus, 'rejected');
                assert.equal(modelResult.error.code, result.issue.code);
            }
            receipts.push({ appId, snapshotId, modelCallId,
                request: { kind: 'tool', appId, toolId: tool.id, invocationId, viewId: receiver.viewId, input: rawInput },
                result });
        }
        assert.deepEqual(pending, []);
        requests.push({ label, sent: run.requests.length, adoptions: run.adoptions, error: run.error?.code,
            budget: run.error?.details, tools: request?.tools.map(tool => tool.function.name),
            wireBytes: run.wireBytes, request });
        return run;
    }
    const prior = turns.beginTurn();
    const captured = await prior.observe(owners.map(owner => owner.app));
    assert.equal(captured.status, 'observed');
    const previous = new Map(captured.apps.map(result => {
        assert.equal(result.status, 'observed');
        return [result.observation.appId, result.observation];
    }));
    assert.deepEqual(prior.adopt({ apps: [...previous.values()].map(select) }), { status: 'adopted', cleanupIssues: [] });
    const denied = await run('budget', [], { window: 1024 });
    assert.equal(denied.error?.code, 'MODEL_INPUT_BUDGET_EXCEEDED');
    assert.equal(denied.error.details.inputLimit, 768);
    assert.deepEqual(denied.adoptions, []);
    assert.equal(denied.requests.length, 0);

    const list = selectedViewId;
    const reopenedList = 'billing_export_2026_11_4';
    for (const [appId, observed] of previous) {
        const result = await prior.invoke({ kind: 'tool', appId, invocationId: 'prior-count',
            toolId: observed.tools.find(tool => tool.name === 'count').id, viewId: otherViewId, input: { selected: '$ref.' + appId + '.' + list + '.items[0]' } });
        assert.equal(result.status, 'completed', 'Budget refusal preserved the previously adopted source');
        assert.equal(result.result.success, true);
    }
    assert.deepEqual(prior.release(), []);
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
    assert.equal(broken.error.cause?.code, 'SNAPSHOT_UNAVAILABLE');
    assert.deepEqual(broken.adoptions, []);
    assert.equal(broken.requests.length, 0);
    assert.deepEqual([...broken.observations.keys()], [managed.appId, local.app.appId]);
    const [failedPreparation] = broken.preparations;
    assert.equal(failedPreparation.isCurrent, false);
    assert.equal(failedPreparation.adopt({ apps: [...broken.observations.values()].map(select) }).issue.code, 'TURN_NOT_ACTIVE');
    const recovered = await run('recovered');
    assert.ifError(recovered.error);
    assert.equal(recovered.requests.length, 1);
    assert.notEqual(receipts[0].snapshotId, receipts.at(-1).snapshotId, 'A later Turn uses its own original observation');
    for (const { appId, modelCallId, request: { invocationId }, result } of receipts) {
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
    assert.deepEqual(turns.close(), []);
    for (const owner of owners) release[owner.app.appId] = await owner.close();
}
console.log(JSON.stringify({ turns: requests, resolutions, appEntrySHA256: createHash('sha256').update(await readFile(fileURLToPath(entry))).digest('hex'),
    checkedInvocations: receipts.length,
    checkedReceipts: receipts.filter(({ result }) => result.admitted && result.status !== 'pending' && result.status !== 'unavailable').length,
    receipts: receipts.map(({ snapshotId, modelCallId, request, result }) => ({ snapshotId, modelCallId, request, result })), release }));
