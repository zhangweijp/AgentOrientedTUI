import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mock } from 'node:test';
import { createRuntime, readAppManifest, type CreateDesktopOptions, type InvocationContext, type RunningApp } from '@aotui/runtime';
import { AgentDriverV2, type LLMConfig } from '@aotui/agent-driver-v2';
import { AppCatalog } from '../src/app-distribution/app-catalog.js';
import { DesktopManager } from '../src/core/desktop-manager.js';
import type { GuiUpdateEvent, ModelUsageEvent } from '../src/types/session.js';
import { modelViews } from './fixtures/model-views.js';
import { fixtureProvider, journal, modelCall, watchUntil } from '../../tests/fixtures/batch-two-support.mjs';
import { A_NOTE, OUTPUT, wireCost } from '../../tests/fixtures/batch-four-support.mjs';

const [consumer, evidence] = process.argv.slice(2);
assert.ok(consumer && evidence, 'Pass an independent Runtime installation and a JSON evidence path.');
const appDirectory = resolve(consumer, 'node_modules/@aotui/runtime/examples/files');
const manifest = await readAppManifest(appDirectory);
const appId = manifest.metadata.app_name;
assert.equal(appId, 'turn_files');
assert.equal(manifest.modulePath, resolve(consumer, 'node_modules/@aotui/runtime/dist/examples/files/app.mjs'));
const installationId = 'files_install';
const originalA = 'A-ORIGINAL ' + 'a'.repeat(11_500);
const originalB = 'B-INITIAL';
const editedB = 'B-LATEST ' + 'b'.repeat(8_000);
const editTool = appId + '-File-edit';
const openTool = appId + '-Directory-open_file';
// Each request includes the saved edit arguments as well as whatever page bodies fit.
const hostInput = 39_000;
const topicId = 'budget-topic';
const imId = 'agent:windows:test:direct:budget-peer';

const project = await mkdtemp(join(tmpdir(), 'aotui-b4-host-'));
process.env.DB_PATH = join(project, 'chat.sqlite');
process.env.AOTUI_DATA_DIR = join(project, 'state');
delete process.env.AOTUI_SYSTEM_INSTRUCTION_PATH;
const db = await import('../src/db/index.js');
const { listIMMessages } = await import('../src/im/message-store.js');
const { Config } = await import('../src/config/config.js');
const { MessageService } = await import('../src/core/message-service.js');
const { SessionManagerV3 } = await import('../src/core/session-manager-v3.js');
const { HostManagerV2 } = await import('../src/core/host-manager-v2.js');
const config = mock.method(Config, 'get', async () => ({
    agents: { list: [{ id: 'windows', prompt: 'Use the current file views to continue.', enabledApps: [installationId] }] },
    im: { enabled: true }, experimental: { contextCompaction: { enabled: false } },
}));
const runtime = createRuntime();
const authorizedEdits = new Map<string, InvocationContext[]>();
const createRuntimeDesktop = runtime.createDesktop.bind(runtime);
mock.method(runtime, 'createDesktop', (options?: CreateDesktopOptions) => {
    assert.ok(options?.id);
    const edited: InvocationContext[] = [];
    authorizedEdits.set(options.id, edited);
    return createRuntimeDesktop({ ...options, policyForApp: () => ({
        project: ({ source }) => ({ views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
            refs: Object.values(source.refs).map(ref => ({ viewId: ref.ownerViewId, refId: ref.id })),
            closeViewIds: source.views.filter(view => view.canClose).map(view => view.id) }),
        authorize(context) {
            if (context.source.kind === 'tool' && context.source.tool.name === 'edit') edited.push(context);
            return true;
        },
        canReadReceipt: () => true,
    }) });
});
const provider = await fixtureProvider({ captureRaw: true });
const fixtureUsage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18,
    prompt_tokens_details: { cached_tokens: 4, vendor: { values: [false, 0, null] } },
    completion_tokens_details: { reasoning_tokens: 3, vendor: { values: [null, false, 0] } } };
const llm: LLMConfig = { model: 'windows', provider: { id: 'windows', baseURL: provider.url }, apiKey: 'test-only',
    inputBudget: () => ({ contextWindow: hostInput + OUTPUT, maxOutputTokens: OUTPUT }) };
const files = new Map<string, { folder: string; app: RunningApp }>();
const catalog = new AppCatalog({ configPath: join(project, 'apps.json') });
const desktops = new DesktopManager({ kernel: runtime, appCatalog: catalog });
const createDesktop = desktops.createDesktop.bind(desktops);
mock.method(desktops, 'createDesktop', async (...[id, config]: Parameters<typeof createDesktop>) => {
    const folder = join(project, 'files-' + files.size);
    await mkdir(folder);
    await Promise.all([writeFile(join(folder, 'a.txt'), originalA), writeFile(join(folder, 'b.txt'), originalB)]);
    const desktop = await createDesktop(id, { ...config, folder, traceProjection: true });
    const entry = desktop.listApps().find(app => app.installationId === installationId);
    assert.equal(entry?.status, 'running');
    const access = desktop.getRunningApp(entry.appId, entry.instanceId);
    assert.equal(access.status, 'ready');
    files.set(desktop.id, { folder, app: access.app });
    return desktop;
});
const messages = new MessageService();
const host = new HostManagerV2({} as ConstructorParameters<typeof HostManagerV2>[0]);
const models = host.getLLMConfigService();
mock.method(models, 'resolveLLMConfig', async () => llm);
mock.method(models, 'withModelInputBudget', (settings: LLMConfig) => settings);
const topic = new SessionManagerV3(desktops, models, messages);
const reportedUsage: ModelUsageEvent[] = [];
topic.on('model-usage', (event: ModelUsageEvent) => reportedUsage.push(event));
let syncObserverCalls = 0;
let asyncObserverCalls = 0;
const unsubscribeSyncFailure = host.onModelUsage(() => {
    syncObserverCalls++;
    throw new Error('fixture sync observer failed');
});
const unsubscribeAsyncFailure = host.onModelUsage(async () => {
    asyncObserverCalls++;
    throw new Error('fixture async observer failed');
});
const firstUsage: ModelUsageEvent[] = [];
const unsubscribeFirstUsage = host.onModelUsage(event => firstUsage.push(event));
const unsubscribeUsage = host.onModelUsage(event => reportedUsage.push(event));

type SavedMessage = NonNullable<GuiUpdateEvent['message']>;
type ModelCall = ReturnType<typeof modelCall>;
type Request = (typeof provider.requests)[number];
type RunTurn = (label: string, calls?: readonly ModelCall[]) => Promise<{ request: Request; saved?: SavedMessage }>;
const facts: Record<string, unknown> = { modulePath: manifest.modulePath, hostInput, requests: provider.requests,
    fixtureUsage, reportedUsage, passed: false };

function output(message: SavedMessage | undefined, id: string) {
    assert.ok(message?.role === 'tool' && Array.isArray(message.content));
    const part = message.content.find(part => part.type === 'tool-result' && part.toolCallId === id);
    assert.ok(part?.type === 'tool-result' && (part.output.type === 'json' || part.output.type === 'error-json'));
    const { value } = part.output;
    assert.ok(value && typeof value === 'object' && !Array.isArray(value));
    return value;
}

async function exercise(label: string, sessionId: string, run: RunTurn) {
    await run(label + ' open', ['a.txt', 'b.txt'].map(name => modelCall(label + '-open-' + name, openTool, { args: { name } })));
    const owner = files.get(sessionId);
    assert.ok(owner);
    const preview = await owner.app.preview();
    assert.equal(preview.status, 'previewed');
    const a = preview.views.find(view => view.name === 'a.txt');
    const b = preview.views.find(view => view.name === 'b.txt');
    assert.ok(a && b && a.id !== b.id);
    const ref = (viewId: string) => appId + '.' + viewId + '.text';
    const edit = (id: string, viewId: string, text: string) =>
        modelCall(id, editTool, { view_id: viewId, args: { expected: ref(viewId), text }, refSlots: ['expected'] });
    function page(request: Request, viewId: string) {
        const found = modelViews(request.body.messages).filter(view => view.appId === appId && view.id === viewId);
        assert.equal(found.length, 1);
        return found[0].markup;
    }

    const write = label + '-write-b';
    const { request: both, saved } = await run(label + ' write', [edit(write, b.id, editedB)]);
    assert.ok(page(both, a.id).includes(originalA));
    assert.match(page(both, a.id), /view_name="a\.txt"/);
    assert.match(page(both, b.id), /view_name="b\.txt"/);
    assert.match(page(both, b.id), /B-INITIAL[\s\S]*\[Current text\]\(text\)/);
    assert.doesNotMatch(page(both, b.id), /Available references/);
    const written = output(saved, write);
    assert.deepEqual(written.result, { success: true });
    const budget = written.window_budget;
    assert.ok(budget && typeof budget === 'object' && !Array.isArray(budget));
    assert.equal(budget.mode, 'window_hints', JSON.stringify(budget));

    const hiddenEdit = label + '-hidden-edit';
    const hiddenRef = label + '-hidden-ref';
    const { request: hinted, saved: control } = await run(label + ' hide and fold', [
        edit(hiddenEdit, b.id, 'Must never be written'),
        modelCall(hiddenRef, 'system-inspect_ref', { address: ref(b.id), mode: 'schema' }),
        modelCall(label + '-fold-a', 'system-collapse_view', { app_id: appId, view_id: a.id, note: A_NOTE }),
    ]);
    assert.match(page(hinted, a.id), /\[Current text\]\(text\)/);
    const hint = page(hinted, b.id);
    assert.match(hint, /view_name="b\.txt"/);
    assert.match(hint, /body does not fit/);
    assert.doesNotMatch(hint, /B-LATEST|Available references|\[Current text\]\(text\)/);
    assert.ok(!hint.includes(ref(b.id)));
    const tools = hinted.body.tools.map((tool: { function: { name: string; parameters: {
        required: string[]; properties: { args?: { required: string[] } };
    } } }) => tool.function);
    const edits = tools.filter((tool: { name: string }) => tool.name === editTool);
    assert.equal(edits.length, 1);
    assert.deepEqual([...edits[0].parameters.required].sort(), ['args', 'refSlots', 'view_id']);
    assert.deepEqual([...edits[0].parameters.properties.args.required].sort(), ['expected', 'text']);
    assert.ok(tools.some((tool: { name: string }) => tool.name === 'system-read_window_budget'));
    assert.equal(output(control, hiddenEdit).code, 'TOOL_UNAVAILABLE');
    assert.equal(output(control, hiddenRef).code, 'REF_NOT_VISIBLE');
    const inHistory = hinted.body.messages.find((message: { role: string; tool_call_id?: string }) =>
        message.role === 'tool' && message.tool_call_id === write);
    assert.ok(inHistory);
    assert.deepEqual(JSON.parse(inHistory.content), written);

    const { request: restored } = await run(label + ' restored');
    assert.match(page(restored, a.id), /Check A &lt;later&gt; &amp;/);
    assert.match(page(restored, b.id), /B-LATEST[\s\S]*\[Current text\]\(text\)/);
    assert.doesNotMatch(page(restored, b.id), /Available references/);
    const authorized = authorizedEdits.get(sessionId);
    assert.equal(authorized?.length, 1);
    const [editAuthorization] = authorized;
    const { invocationId } = editAuthorization;
    assert.notEqual(invocationId, write);
    assert.equal(editAuthorization.source.appId, appId);
    assert.equal(editAuthorization.source.instanceId, owner.app.instanceId);
    assert.deepEqual({ ...editAuthorization.rawArgs }, { text: editedB, expected: ref(b.id) });
    assert.deepEqual({ ...editAuthorization.effectiveArgs }, { text: editedB, expected: originalB });
    assert.ok(!inHistory.content.includes(invocationId));
    assert.equal((await owner.app.readReceipt(write)).status, 'unavailable');
    const receipt = await owner.app.readReceipt(invocationId);
    assert.equal(receipt.status, 'completed');
    const { result, ...original } = receipt;
    assert.deepEqual(original, { appId, instanceId: owner.app.instanceId, invocationId, admitted: true, status: 'completed' });
    assert.deepEqual({ ...result }, { success: true });
    const editsOnDisk = await journal(owner.folder, 'edits');
    assert.deepEqual(editsOnDisk, [{ name: 'b.txt', text: editedB }]);
    assert.equal(await readFile(join(owner.folder, 'a.txt'), 'utf8'), originalA);
    assert.equal(await readFile(join(owner.folder, 'b.txt'), 'utf8'), editedB);
    return { savedToolMessage: saved, receipt, editsOnDisk, hints: { before: hint, restoredRef: ref(b.id) } };
}

let exercised = false;
try {
    await db.initDatabase();
    await desktops.initialize({ appEntries: [{ name: installationId, source: 'local:' + appDirectory, enabled: true, autoStart: true }] });
    const time = Date.now();
    db.createTopic({ id: topicId, agentId: 'windows', title: 'Budget fixture', createdAt: time, updatedAt: time,
        sourceControls: { apps: { enabled: true, disabledItems: [] }, skill: { enabled: false, disabledItems: [] },
            mcp: { enabled: false, disabledItems: [], allowedServers: [] } } });
    const delivered: SavedMessage[] = [];
    topic.on('message', (event: GuiUpdateEvent) => {
        if (event.topicId === topicId && event.message?.role === 'tool') { delivered.push(event.message); topic.pauseSession(topicId); }
    });
    const ready = await topic.ensureSession(topicId);
    topic.pauseSession(topicId);
    facts.topic = await exercise('topic', topicId, async (label, calls = []) => {
        const sequence = delivered.length;
        provider.replyNext({ label, calls, usage: fixtureUsage });
        await topic.sendMessage(topicId, label);
        topic.resumeSession(topicId);
        const request = await watchUntil(() => provider.requests.find(request => request.label === label));
        const saved = calls.length ? await watchUntil(() => delivered[sequence]) : undefined;
        topic.pauseSession(topicId);
        await watchUntil(() => ready.agentDriver.getState() === 'idle');
        if (saved) assert.deepEqual(messages.getMessages(topicId).find(row => row.id === saved.id)?.content, saved.content);
        return { request, saved };
    });

    await host.initAgentDriver(desktops);
    const imDelivered: SavedMessage[] = [];
    const imDriver = () => {
        const driver = host['imSessionManager']?.getSession(imId)?.agentDriver;
        assert.ok(driver instanceof AgentDriverV2);
        return driver;
    };
    const unsubscribe = host.onGuiUpdate(event => {
        if (event.topicId === imId && event.message?.role === 'tool') { imDelivered.push(event.message); imDriver().pause(); }
    });
    try {
        facts.im = await exercise('im', imId, async (label, calls = []) => {
            const sequence = imDelivered.length;
            if (sequence > 0) unsubscribeFirstUsage();
            provider.replyNext({ label, calls, usage: fixtureUsage });
            await host.sendIMMessage({ sessionKey: imId, agentId: 'windows', channel: 'test', chatType: 'direct',
                peerId: 'budget-peer', body: label, messageId: label, senderId: 'budget-peer', chatId: 'test-chat',
                timestamp: Date.now(), triggerAgent: false });
            const driver = imDriver();
            driver.resume();
            await driver.trigger();
            const request = await watchUntil(() => provider.requests.find(request => request.label === label));
            const saved = calls.length ? await watchUntil(() => imDelivered[sequence]) : undefined;
            driver.pause();
            await watchUntil(() => driver.getState() === 'idle');
            if (saved) await watchUntil(() => listIMMessages(imId).some(row => row.role === 'tool' &&
                JSON.stringify(row.content) === JSON.stringify(saved.content)));
            return { request, saved };
        });
    } finally { unsubscribe(); }
    assert.deepEqual(provider.failures, []);
    assert.equal(provider.requests.length, 8);
    assert.deepEqual(reportedUsage.map(({ kind, sessionId }) => [kind, sessionId]), [
        ...Array.from({ length: 4 }, () => ['topic', topicId]),
        ...Array.from({ length: 4 }, () => ['im', imId]),
    ]);
    for (const event of reportedUsage) {
        assert.deepEqual(event.usage.raw, fixtureUsage);
        assert.equal(event.usage.inputTokenDetails.cacheReadTokens, 4);
        assert.equal(event.usage.outputTokenDetails.reasoningTokens, 3);
    }
    assert.equal(syncObserverCalls, 4);
    assert.equal(asyncObserverCalls, 4);
    assert.deepEqual(firstUsage, [reportedUsage[4]]);
    facts.budgets = provider.requests.map(request => {
        const cost = wireCost(request.body, hostInput, request.raw);
        assert.ok(cost.estimated <= hostInput, JSON.stringify({ label: request.label, cost }));
        return { label: request.label, ...cost };
    });
    exercised = true;
} finally {
    unsubscribeUsage();
    unsubscribeFirstUsage();
    unsubscribeAsyncFailure();
    unsubscribeSyncFailure();
    await host.dispose();
    await topic.cleanup();
    const shutdown = await runtime.beginClose().completion;
    facts.shutdown = shutdown;
    facts.passed = exercised && shutdown.ok && shutdown.resourcesReleased;
    await provider.close();
    config.mock.restore();
    db.closeDatabase();
    await writeFile(resolve(evidence), JSON.stringify(facts, null, 2));
    await rm(project, { recursive: true, force: true });
}
assert.equal(facts.passed, true);
console.log('PASS Topic and IM persist the original budgeted File write and send only authorized Ref and Tool selections');
