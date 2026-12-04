import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { DrivenSourceContext, LLMConfig, Tool } from '@aotui/agent-driver-v2';
import { readDesktopPreview } from '../src/core/desktop-preview.js';
import { modelViews } from './fixtures/model-views.js';
import { fixtureProvider, modelCall } from '../../tests/fixtures/batch-two-support.mjs';

const [reportPath] = process.argv.slice(2);
const repo = fileURLToPath(new URL('../../', import.meta.url));
const fixture = await realpath(await mkdtemp(join(os.tmpdir(), 'aotui-semantic-app-acceptance-')));
const home = join(fixture, 'home');
const project = join(fixture, 'project');
const planning = join(fixture, 'planning');
const planningPackage = resolve(repo, process.env.AOTUI_ACCEPTANCE_PLANNING_PACKAGE ?? 'demo-apps/planning-app');
const idePackage = resolve(repo, process.env.AOTUI_ACCEPTANCE_IDE_PACKAGE ?? 'demo-apps/aotui-ide');
const terminalPackage = join(repo, 'demo-apps/terminal-app');
const file = join(project, 'a.ts');
const greet = 'export function greet(name: string): string {\n  return `A-v2 你好 <A> & ${name}`;\n}\n';
type Schema = { type?: string; required?: string[]; items?: Schema; properties?: Record<string, Schema>; anyOf?: Schema[];
    description?: string; additionalProperties?: boolean };
type WireMessage = { role: string; content: string | null; tool_call_id?: string;
    tool_calls?: { id: string; function: { name: string; arguments: string } }[] };
type Request = { model: string; messages: WireMessage[]; tools?: { function: { name: string; description: string; parameters: Schema } }[] };
const fixtureReply = 'Captured test request.';
const errors: string[] = [];
const cases: Record<string, unknown> = {};
const facts: Record<string, unknown> = { cases, errors, passed: false };

await mkdir(home);
await mkdir(project);
await mkdir(planning);
for (const name of ['dist', 'aoapp.json', 'package.json']) {
    await cp(join(planningPackage, name), join(planning, name), { recursive: true });
}
// Planning stores SQLite alongside its module, so even its dist must be a copy.
await symlink(join(planningPackage, 'node_modules'), join(planning, 'node_modules'), 'dir');
await writeFile(file, greet);
await writeFile(join(project, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}');
const homedir = mock.method(os, 'homedir', () => home);
process.env.DB_PATH = join(fixture, 'chat.sqlite');
process.env.AOTUI_DATA_DIR = join(fixture, 'runtime-data');
delete process.env.AOTUI_SYSTEM_INSTRUCTION_PATH;

const { createRuntime } = await import('@aotui/runtime');
const { AppCatalog } = await import('../src/app-distribution/app-catalog.js');
const { DEFAULT_AOTUI_SYSTEM_INSTRUCTION } = await import('@aotui/runtime/adapters');
const { DesktopManager, desktopManager } = await import('../src/core/desktop-manager.js');
const { SessionManagerV3 } = await import('../src/core/session-manager-v3.js');
const { LLMConfigService } = await import('../src/core/llm-config-service.js');
const { MessageService } = await import('../src/core/message-service.js');
const { projectService } = await import('../src/core/project-service.js');
const { ModelRegistry } = await import('../src/services/model-registry.js');
const db = await import('../src/db/index.js');
const runtime = createRuntime();
const provider = await fixtureProvider();
const installation = new DesktopManager({ kernel: runtime, appCatalog: new AppCatalog({ configPath: join(fixture, 'apps.json') }) });
const llm: LLMConfig = { model: 'fixture', apiKey: 'test-only',
    provider: { id: 'acceptance', baseURL: provider.url }, modelCapabilities: { toolCall: true } };
class FixtureLLMConfig extends LLMConfigService {
    override async resolveLLMConfig() { return llm; }
    override withModelInputBudget(config: LLMConfig) { return config; }
}
const history = new MessageService();
const manager = new SessionManagerV3(installation, new FixtureLLMConfig(new ModelRegistry()), history);
const topicId = 'semantic-app-acceptance';
manager.on('message', ({ type, message }) => {
    if (type === 'assistant' && typeof message?.content === 'string' && message.content !== fixtureReply) {
        errors.push(message.content);
    }
});
const open = 'system-open_app', close = 'system-close_app';
const ideName = 'system_ide', planningName = 'planning_app';
const ideInstallation = 'ide_installation', planInstallation = 'planning_installation', terminalInstallation = 'terminal_installation';
const workspace = ideName + '-Workspace-multi_open_file';
const addWorkspace = ideName + '-Workspace-add_folder_to_workspace';
const hover = ideName + '-FileDetail-lsp_hover';
const create = planningName + '-PlanList-create_plan';
const addPhase = planningName + '-PlanDetail-add_phase';
let callId = 0;

function schema(tools: Record<string, Tool>, name: string) {
    const result = (tools[name]?.inputSchema as { jsonSchema?: Schema } | undefined)?.jsonSchema;
    assert.ok(result, `${name} exposes a JSON Schema`);
    return JSON.parse(JSON.stringify(result)) as Schema;
}
function literal(schema: Schema | undefined, type: string): Schema {
    const branch = schema?.type === type ? schema : schema?.anyOf?.find(branch => branch.type === type);
    assert.ok(branch, 'Expected the ' + type + ' business branch');
    return branch;
}
function controls(tools: Record<string, Tool>) {
    return [[open, 'installation_id'], [close, 'app_id']].map(([name, field]) => {
        const parameters = schema(tools, name);
        assert.deepEqual(parameters, { type: 'object', properties: { [field]: { type: 'string' } },
            required: [field], additionalProperties: false });
        return { name, description: tools[name]?.description, parameters };
    });
}
const views = (context: DrivenSourceContext, appId: string) => modelViews(context.messages).filter(view => view.appId === appId);
const view = (context: DrivenSourceContext, appId: string, type: string, id: string) => views(context, appId)
    .find(page => page.type === type && page.id === id)?.markup ?? '';
const database = async () => readFile(join(planning, 'data/planning.sqlite'));

async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean, label: string): Promise<T> {
    const end = Date.now() + 5_000;
    do {
        const value = await read();
        if (ready(value)) return value;
        await delay(20);
    } while (Date.now() < end);
    throw new Error('Timed out waiting for ' + label);
}

try {
    await db.initDatabase();
    await installation.initialize({ appEntries: [
        { name: ideInstallation, source: `local:${idePackage}`, enabled: true, autoStart: false },
        { name: planInstallation, source: `local:${planning}`, enabled: true, autoStart: true },
        { name: terminalInstallation, source: `local:${terminalPackage}`, enabled: true, autoStart: false },
    ] });
    const linkedProject = projectService.createProject(project, 'Synthetic acceptance project');
    db.createTopic({ id: topicId, title: 'Synthetic acceptance', projectId: linkedProject.id,
        createdAt: Date.now(), updatedAt: Date.now(), contextCompaction: { enabled: false }, sourceControls: {
            apps: { enabled: true, disabledItems: [terminalInstallation] },
            mcp: { enabled: false, disabledItems: [] }, skill: { enabled: false, disabledItems: [] },
        } });
    const session = await manager.ensureSession(topicId);
    // Keep automatic inference stopped during direct Source/App setup steps and enable it only around explicit model turns.
    session.agentDriver.stop();
    assert.equal(session.sources.aotui.constructor.name, 'SemanticAOTUIDrivenSource');
    const source = session.sources.aotui;
    const installed = (installationId: string) => {
        const app = session.desktop.listApps().find(app => app.installationId === installationId);
        assert.ok(app, `${installationId} is installed`);
        return app;
    };
    const preview = async (installationId: string) => {
        const { applications, diagnostics } = await readDesktopPreview(session.desktop);
        assert.deepEqual(diagnostics, []);
        const app = applications.find(app => app.installationId === installationId);
        assert.ok(app);
        return { status: app.status, views: app.views.map(view => view.id) };
    };
    async function context<T>(check: (context: DrivenSourceContext) => Promise<T> | T, ready?: (value: DrivenSourceContext) => boolean) {
        const current = await waitFor(async () => {
            const captured = await source.getContext();
            if (!ready || ready(captured)) return captured;
            await captured.release?.();
            return undefined;
        }, value => value !== undefined, 'current Source context');
        assert.ok(current);
        try { return await check(current); }
        finally { await current.release?.(); }
    }
    async function invoke(current: DrivenSourceContext, name: string, input: unknown, adopted = true) {
        assert.ok(current.tools[name], name);
        if (adopted) await current.adopt?.();
        const result = await current.executeTool?.(name, input, 'acceptance-' + ++callId);
        assert.ok(result);
        return result;
    }
    function checkIdeStatus(messages: readonly { role: string; content: unknown }[], state: 'registered' | 'running') {
        const { appId } = installed(ideInstallation);
        const directory = messages.find(message => message.role === 'user' && typeof message.content === 'string' && message.content.includes('<desktop>'));
        const instance = state === 'running' ? `    - app_id: ${appId}\n` : '';
        assert.ok(String(directory?.content).includes(`    - installation_id: ${ideInstallation}\n${instance}    - Status: ${state}`));
    }
    async function openIde(current: DrivenSourceContext, adopted = true) {
        const result = await invoke(current, open, { installation_id: ideInstallation }, adopted);
        assert.equal(result.outcomeStatus, 'succeeded', JSON.stringify(result));
        const { appId, instanceId } = installed(ideInstallation);
        assert.ok(appId && instanceId);
        assert.deepEqual(result.result, { success: true, app_id: appId });
        assert.equal(appId, ideName);
        return appId;
    }
    async function capturedWire(label: string, toolNames: { present: string[]; absent: string[] }) {
        const request = await waitFor<Request | undefined>(async () => provider.requests.find(item => item.label === label)?.body,
            value => value !== undefined, label + ' model request');
        assert.ok(request);
        modelViews(request.messages);
        const tools = request.tools?.map(tool => tool.function.name) ?? [];
        for (const name of toolNames.present) assert.ok(tools.includes(name), `${label}: expected ${name}`);
        for (const name of toolNames.absent) assert.ok(!tools.includes(name), `${label}: unexpected ${name}`);
        return { tools, messages: request.messages, definitions: request.tools };
    }
    async function wire(label: string, toolNames: { present: string[]; absent: string[] }) {
        const marker = 'Synthetic capture ' + label;
        provider.replyNext({ label, text: fixtureReply });
        session.agentDriver.start();
        try {
            await manager.sendMessage(topicId, marker);
            const request = await capturedWire(label, toolNames);
            assert.ok(request.messages.some(message => message.role === 'user' && message.content === marker));
            await waitFor(async () => session.agentDriver.getState(), state => state === 'idle', 'model fixture completion');
            return request;
        } finally {
            session.agentDriver.stop();
        }
    }

    const lifecycle: Record<string, unknown> = cases.lifecycle = {};
    const definitions = await context(current => controls(current.tools));
    function checkControls(current: DrivenSourceContext) {
        assert.deepEqual(controls(current.tools), definitions);
    }
    function checkWireControls(request: Awaited<ReturnType<typeof wire>>) {
        const actual = [open, close].map(name => request.definitions?.find(tool => tool.function.name === name)?.function);
        assert.deepEqual(actual, definitions);
    }
    async function checkRegistered(label: 'before-open' | 'after-close') {
        assert.equal(installed(ideInstallation).status, 'registered');
        assert.equal(installed(ideInstallation).appId, undefined);
        assert.deepEqual(await preview(ideInstallation), { status: 'registered', views: [] });
        // The IDE publishes its current status inside an ordinary Root View.
        const expected: string[] = [];
        const projected = await context(current => {
            checkControls(current);
            assert.equal(current.tools[workspace], undefined);
            assert.deepEqual(views(current, ideName).map(page => page.type), expected);
            checkIdeStatus(current.messages, 'registered');
            return Object.keys(current.tools);
        });
        const request = await wire(label, { present: [open, close], absent: [workspace] });
        assert.deepEqual(modelViews(request.messages).filter(page => page.appId === ideName).map(page => page.type), expected);
        checkIdeStatus(request.messages, 'registered');
        checkWireControls(request);
        assert.ok(request.messages.some(message => message.role === 'user' && message.content === DEFAULT_AOTUI_SYSTEM_INSTRUCTION));
        lifecycle[label] = { projected, preview: await preview(ideInstallation), request };
    }
    await checkRegistered('before-open');
    const ide = await context(async current => {
        assert.equal((await invoke(current, open, { installation_id: ideInstallation }, false)).error?.code, 'SEMANTIC_CONTEXT_NOT_ADOPTED');
        await current.adopt?.();
        assert.equal((await invoke(current, open, { installation_id: terminalInstallation }, false)).error?.code, 'INVALID_APP_TARGET');
        assert.equal((await invoke(current, close, { app_id: ideInstallation }, false)).error?.code, 'INVALID_APP_TARGET');
        assert.equal(installed(ideInstallation).status, 'registered');
        return openIde(current, false);
    });
    lifecycle.running = await context(current => {
        assert.equal(installed(ideInstallation).status, 'running');
        assert.ok(view(current, ide, 'Workspace', 'workspace'));
        checkControls(current);
        return Object.keys(current.tools);
    }, current => !!current.tools[workspace]);
    const runningRequest = await wire('running', { present: [workspace, open, close], absent: [] });
    checkIdeStatus(runningRequest.messages, 'running');
    assert.ok(modelViews(runningRequest.messages).some(page => page.type === 'Workspace' && page.appId === ide));
    checkWireControls(runningRequest);
    lifecycle.runningRequest = runningRequest;
    await context(async current => {
        const instance = installed(ideInstallation).instanceId;
        assert.equal((await invoke(current, open, { installation_id: ideInstallation })).error?.code, 'INVALID_APP_TARGET');
        assert.equal(installed(ideInstallation).instanceId, instance);
        const result = await invoke(current, close, { app_id: ide });
        assert.equal(result.outcomeStatus, 'succeeded');
        assert.deepEqual(result.result, { success: true, app_id: ide });
    });
    await checkRegistered('after-close');
    await manager.setSourceItemEnabled(topicId, 'apps', ideInstallation, false);
    const disabled = await context(async current => {
        checkControls(current);
        assert.equal(current.tools[workspace], undefined);
        assert.deepEqual(views(current, ideName), []);
        assert.ok(!current.messages.some(message => String(message.content).includes(ideName)));
        assert.equal((await invoke(current, open, { installation_id: ideInstallation })).error?.code, 'INVALID_APP_TARGET');
        assert.equal(installed(ideInstallation).status, 'registered');
        return Object.keys(current.tools);
    });
    assert.deepEqual(await preview(ideInstallation), { status: 'registered', views: [] });
    assert.deepEqual(await preview(terminalInstallation), { status: 'registered', views: [] });
    const disabledRequest = await wire('disabled', { present: [create, open, close], absent: [workspace] });
    checkWireControls(disabledRequest);
    assert.ok(!disabledRequest.messages.some(message => message.content?.includes(`installation_id: ${ideInstallation}`)));
    lifecycle.disabled = { projected: disabled, preview: await preview(ideInstallation), request: disabledRequest };
    await manager.setSourceItemEnabled(topicId, 'apps', planInstallation, false);
    const noTargets = await context(async current => {
        checkControls(current);
        assert.deepEqual(Object.keys(current.tools).sort(), ['run_code', close, open]);
        assert.equal((await invoke(current, close, { app_id: installed(planInstallation).appId })).error?.code, 'INVALID_APP_TARGET');
        assert.equal(installed(planInstallation).status, 'running');
        return Object.keys(current.tools);
    });
    const noTargetsRequest = await wire('all apps filtered', { present: [open, close], absent: [create, workspace] });
    checkWireControls(noTargetsRequest);
    lifecycle.noTargets = { projected: noTargets, request: noTargetsRequest };
    await manager.setSourceEnabled(topicId, 'apps', false);
    await context(current => {
        assert.deepEqual(Object.keys(current.tools), ['run_code']);
        assert.equal(modelViews(current.messages).length, 0);
    });
    lifecycle.sourceDisabled = await wire('apps source disabled', { present: ['run_code'], absent: [open, close, create, workspace] });
    await manager.setSourceItemEnabled(topicId, 'apps', planInstallation, true);
    await manager.setSourceEnabled(topicId, 'apps', true);
    const planAppId = installed(planInstallation).appId;
    assert.equal(planAppId, planningName);
    const planDetail = (current: DrivenSourceContext) => view(current, planAppId, 'PlanDetail', 'plan_detail');
    const planAddress = (current: DrivenSourceContext, name: string) => {
        const detail = views(current, planAppId).find(page => page.type === 'PlanDetail');
        assert.ok(detail);
        return `${detail.appId}.${detail.id}.${name}.id`;
    };
    const planningFacts: Record<string, unknown> = cases.planning = {};
    const unchanged = await waitFor(async () => database().catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
    }), value => value !== undefined, 'initial synthetic planning database');
    await context(async current => {
        assert.match(view(current, planAppId, 'PlanList', 'plan_list'), /No unfinished plans/);
        const createSchema = schema(current.tools, create);
        assert.deepEqual(createSchema.required, ['args', 'refSlots']);
        const phases = createSchema.properties?.args?.properties?.phases;
        const phase = literal(literal(phases, 'array').items, 'object');
        planningFacts.createSchema = phases;
        assert.deepEqual(phase.required, ['title']);
        assert.equal(phase.properties?.description?.type, 'string');
        const tasks = phase.properties?.tasks;
        assert.equal(literal(tasks, 'array').type, 'array');
        assert.deepEqual(literal(tasks, 'array').items?.required, ['title']);
        assert.equal(literal(tasks, 'array').items?.properties?.description?.type, 'string');
        assert.equal(phase.additionalProperties, false);
        assert.equal(phase.properties?.todos, undefined);
        assert.deepEqual(disabledRequest.definitions?.find(tool => tool.function.name === create)?.function.parameters.properties?.args?.properties?.phases,
            phases);
        for (const [label, phase, path] of [
            ['malformedTasks', { title: 'Design', tasks: ['bad task'] }, '$.phases[0].tasks[0]'],
            ['retiredTodos', { title: 'Design', todos: [{ title: 'Retired' }] }, '$.phases[0]'],
            ['mixedTasksAndTodos', { title: 'Design', tasks: [{ title: 'Valid task' }], todos: [{ title: 'Retired' }] }, '$.phases[0]'],
        ] as const) {
            const reply = await invoke(current, create, { args: { title: label, phases: [phase] } });
            planningFacts[label] = reply;
            assert.equal(reply.outcomeStatus, 'rejected');
            assert.equal(reply.error?.code, 'TOOL_INVALID_ARGS');
            assert.ok(reply.error?.message.includes(path));
            assert.deepEqual(await database(), unchanged);
        }
    }, current => !!current.tools[create]);
    await context(async current => {
        const phase = { title: 'Design tasks', tasks: [{ title: 'Accepted tasks', description: 'Concrete task' }] };
        const reply = await invoke(current, create, { args: { title: 'Plan tasks', phases: [phase] } });
        assert.equal(reply.outcomeStatus, 'succeeded');
        planningFacts.created = reply;
    });
    planningFacts.createdView = await context(current => {
        const detail = planDetail(current);
        assert.ok(detail.includes('[Plan tasks](plan_detail_current)'));
        assert.ok(detail.includes('[Design tasks](current_phase)'));
        assert.ok(detail.includes('[Accepted tasks](pending_tasks[0])'));
        return detail;
    }, current => planDetail(current).includes('Plan tasks'));
    const beforeAdd = await database();
    await context(async current => {
        const tasks = schema(current.tools, addPhase).properties?.args?.properties?.tasks;
        const item = literal(literal(tasks, 'array').items, 'object');
        planningFacts.addPhaseSchema = tasks;
        assert.deepEqual(item.required, ['title']);
        assert.equal(item.properties?.description?.type, 'string');
        const plan = planAddress(current, 'plan_detail_current');
        const reply = await invoke(current, addPhase, { refSlots: ['plan_id'], args: { plan_id: plan, title: 'Malformed phase', tasks: ['bad'] } });
        planningFacts.malformedAddPhase = reply;
        assert.equal(reply.outcomeStatus, 'rejected');
        assert.equal(reply.error?.code, 'TOOL_INVALID_ARGS');
        assert.ok(reply.error?.message.includes('$.tasks[0]'));
        assert.deepEqual(await database(), beforeAdd);
        const missingTitle = await invoke(current, addPhase, { refSlots: ['plan_id'], args: { plan_id: plan, title: 'Missing title phase', tasks: [{ description: 'bad' }] } });
        planningFacts.missingTaskTitle = missingTitle;
        assert.equal(missingTitle.outcomeStatus, 'rejected');
        assert.equal(missingTitle.error?.code, 'TOOL_INVALID_ARGS');
        assert.ok(missingTitle.error?.message.includes('$.tasks[0].title'));
        assert.deepEqual(await database(), beforeAdd);
        assert.equal((await invoke(current, addPhase, { refSlots: ['plan_id'], args: { plan_id: plan, title: 'Added phase', tasks: [{ title: 'Added task' }] } })).outcomeStatus, 'succeeded');
    });
    await context(async current => {
        const reply = await invoke(current, planAppId + '-PlanDetail-complete_phase', { refSlots: ['phase_id'], args: { phase_id: planAddress(current, 'current_phase') } });
        assert.equal(reply.outcomeStatus, 'succeeded');
    }, current => planDetail(current).includes('Added phase'));
    await context(async current => {
        assert.match(planDetail(current), /\[Added task\]\(pending_tasks\[0\]\)/);
        const reply = await invoke(current, planAppId + '-PlanDetail-complete_task', { refSlots: ['task_id'], args: { task_id: planAddress(current, 'pending_tasks[0]') } });
        assert.equal(reply.outcomeStatus, 'succeeded');
    }, current => planDetail(current).includes('[Added phase](current_phase)'));
    planningFacts.refCalls = ['Plan', 'Phase', 'Task'];
    planningFacts.final = await context(planDetail, current => planDetail(current).includes('[Added task](completed_tasks[0])'));

    await manager.setSourceItemEnabled(topicId, 'apps', ideInstallation, true);
    const reopenedIde = await context(openIde);
    await context(async current => {
        assert.equal((await invoke(current, addWorkspace, { args: { folderPath: project } })).outcomeStatus, 'succeeded');
    }, current => !!current.tools[addWorkspace]);
    await context(async current => {
        assert.ok(!schema(current.tools, workspace).required?.includes('view_id'));
        assert.equal((await invoke(current, workspace, { args: { filePaths: [file] } })).outcomeStatus, 'succeeded');
    }, current => !!current.tools[workspace]);
    const hoverFacts: Record<string, unknown> = cases.hover = { source: greet, column17: greet[16] };
    assert.equal(greet[16], 'g');
    for (const [label, line, character] of [['symbol', 1, 17], ['empty', 2, 1]] as const) {
        const { id, reply } = await context(async current => {
            const target = views(current, reopenedIde).find(page => page.type === 'FileDetail' && page.markup.includes(file));
            assert.ok(target);
            assert.equal(schema(current.tools, hover).properties?.view_id?.type, 'string');
            assert.ok(schema(current.tools, hover).required?.includes('view_id'));
            return { id: target.id, reply: await invoke(current, hover, { view_id: target.id, args: { line, character } }) };
        }, current => !!current.tools[hover]);
        assert.equal(reply.outcomeStatus, 'succeeded', JSON.stringify(reply));
        const receipt = reply.result as { message: string; view_id: string };
        assert.equal(receipt.view_id, id);
        assert.deepEqual(Object.keys(receipt).sort(), ['message', 'view_id']);
        const detail = await context(current => view(current, reopenedIde, 'FileDetail', receipt.view_id), current => {
            const panel = view(current, reopenedIde, 'FileDetail', receipt.view_id).split('### hover\n')[1] ?? '';
            return label === 'symbol' ? panel.includes('function greet(name: string): string') : panel.includes('"value": null');
        });
        const panel = detail.split('### hover\n')[1];
        hoverFacts[label] = { line, character, reply, panel, detail };
        assert.ok(panel, detail);
        assert.match(receipt.message, /FileDetail.*hover/);
        assert.ok(receipt.message.includes(receipt.view_id));
        if (label === 'symbol') {
            assert.match(receipt.message, /information available/i);
            assert.match(panel, /function greet\(name: string\): string/);
        } else {
            assert.match(receipt.message, /no hover information/i);
            assert.match(panel, /No hover information/i);
            assert.doesNotMatch(panel, /function greet/);
            assert.match(panel, /"value": null/);
        }
    }

    const originalGuideRequest = await wire('planning guide before close', { present: [create, close], absent: [] });
    const guide = modelViews(originalGuideRequest.messages).find(page => page.appId === planAppId && page.type === 'Root');
    assert.ok(guide);
    await context(async current => {
        assert.equal((await invoke(current, close, { app_id: planAppId })).outcomeStatus, 'succeeded');
    });
    const closedGuideRequest = await wire('planning guide after ordinary close', { present: [open, close], absent: [create] });
    assert.deepEqual(modelViews(closedGuideRequest.messages).filter(page => page.appId === planAppId).map(page => page.markup), [guide.markup]);
    await context(async current => {
        const result = await invoke(current, open, { installation_id: planInstallation });
        assert.equal(result.outcomeStatus, 'succeeded');
        assert.deepEqual(result.result, { success: true, app_id: planAppId });
    });
    const reopenedGuideRequest = await wire('planning guide after same identity reopens', { present: [create], absent: [] });
    assert.deepEqual(modelViews(reopenedGuideRequest.messages).filter(page => page.appId === planAppId && page.type === 'Root').map(page => page.markup), [guide.markup]);

    const reopenedInstance = installed(planInstallation).instanceId;
    await context(async current => {
        assert.equal((await invoke(current, close, { app_id: planAppId })).outcomeStatus, 'succeeded');
    });
    assert.equal(installed(planInstallation).status, 'registered');
    const compactionTool = 'context_compact';
    const compactionCallId = 'compact-planning-guide';
    const compactionInput = { force: true, summary: [
        '## Goal', 'Continue validating the Planning application.',
        '## Instructions', 'Open Planning before using its business Tools.',
        '## Discoveries', 'Planning was closed after reading its guide.',
        '## Accomplished', 'Verified Plan Schema and Ref behavior.',
        '## Relevant files / directories', 'Synthetic Planning workspace.',
    ].join('\n') };
    const compactLabel = 'compact planning history', continuedLabel = 'resume from compacted planning history';
    const compactMarker = 'Synthetic capture ' + compactLabel;
    provider.replyNext({ label: compactLabel, calls: [modelCall(compactionCallId, compactionTool, compactionInput)],
        beforeReply: () => provider.replyNext({ label: continuedLabel, text: fixtureReply }) });
    let compactGuideRequest: Awaited<ReturnType<typeof capturedWire>>;
    let compactedGuideRequest: Awaited<ReturnType<typeof capturedWire>>;
    session.agentDriver.start();
    try {
        await manager.sendMessage(topicId, compactMarker);
        compactGuideRequest = await capturedWire(compactLabel, { present: [compactionTool, open], absent: [create] });
        assert.ok(compactGuideRequest.messages.some(message => message.role === 'user' && message.content === compactMarker));
        assert.deepEqual(modelViews(compactGuideRequest.messages).filter(page => page.appId === planAppId).map(page => page.markup), [guide.markup]);

        compactedGuideRequest = await capturedWire(continuedLabel, { present: [compactionTool, open, close], absent: [create] });
        await waitFor(async () => session.agentDriver.getState(), state => state === 'idle', 'compaction continuation completion');
    } finally {
        session.agentDriver.stop();
    }
    assert.deepEqual(modelViews(compactedGuideRequest.messages).filter(page => page.appId === planAppId), []);
    assert.ok(!compactedGuideRequest.messages.some(message => message.content?.includes('Synthetic capture ')));
    const compactedHistory = compactedGuideRequest.messages.filter(message => message.role === 'assistant' || message.role === 'tool');
    assert.deepEqual(compactedHistory.map(message => message.role), ['assistant', 'tool']);
    const [assistant, receipt] = compactedHistory;
    assert.equal(assistant.tool_calls?.length, 1);
    const actualCall = assistant.tool_calls[0];
    assert.equal(actualCall.id, compactionCallId);
    assert.equal(actualCall.function.name, compactionTool);
    assert.deepEqual(JSON.parse(actualCall.function.arguments), compactionInput);
    assert.equal(receipt.tool_call_id, compactionCallId);
    assert.ok(receipt.content);
    const compacted = JSON.parse(receipt.content);
    assert.equal(compacted.success, true);
    assert.equal(compacted.trigger, 'agent');
    assert.equal(compacted.summary, compactionInput.summary);
    assert.ok(compacted.compactedMessageCount > 0);
    const stored = history.getMessages(topicId);
    assert.ok(stored.some(message => message.role === 'user' && message.content === compactMarker));
    const storedReceipt = stored.flatMap(message => message.role === 'tool' ? message.content : [])
        .find(part => part.type === 'tool-result' && part.toolCallId === compactionCallId);
    assert.ok(storedReceipt?.type === 'tool-result' && storedReceipt.output.type === 'json');
    assert.deepEqual(storedReceipt.output.value, compacted);

    await context(async current => {
        const result = await invoke(current, open, { installation_id: planInstallation });
        assert.equal(result.outcomeStatus, 'succeeded');
        assert.deepEqual(result.result, { success: true, app_id: planAppId });
    });
    assert.notEqual(installed(planInstallation).instanceId, reopenedInstance);
    const rebuiltGuideRequest = await wire('planning guide rebuilt after compaction', { present: [create], absent: [] });
    assert.deepEqual(modelViews(rebuiltGuideRequest.messages).filter(page => page.appId === planAppId && page.type === 'Root')
        .map(page => page.markup), [guide.markup]);
    const planningTools = (request: Awaited<ReturnType<typeof wire>>) => request.definitions?.map(tool => tool.function)
        .filter(tool => tool.name.startsWith(planAppId + '-')).sort((a, b) => a.name.localeCompare(b.name));
    assert.ok(planningTools(reopenedGuideRequest)?.some(tool => tool.name === create));
    assert.deepEqual(planningTools(rebuiltGuideRequest), planningTools(reopenedGuideRequest));

    await manager.setSourceItemEnabled(topicId, 'apps', planInstallation, false);
    const revokedGuideRequest = await wire('planning guide after permission change', { present: [close], absent: [create] });
    assert.equal(installed(planInstallation).status, 'running');
    assert.deepEqual(modelViews(revokedGuideRequest.messages).filter(page => page.appId === planAppId), []);
    cases.staticGuide = { originalGuideRequest, closedGuideRequest, reopenedGuideRequest, compactGuideRequest, compactedGuideRequest,
        compacted, rebuiltGuideRequest, revokedGuideRequest };

    const shutdownDesktop = session.desktop.id;
    const beginClose = session.desktop.beginClose.bind(session.desktop);
    const closeHandles: Array<ReturnType<typeof beginClose>> = [];
    session.desktop.beginClose = (...args) => {
        const handle = beginClose(...args);
        closeHandles.push(handle);
        return handle;
    };
    await manager.shutdownSession(topicId);
    assert.equal(closeHandles.length, 1);
    assert.throws(() => runtime.getDesktop(shutdownDesktop));
    const closeReport = await closeHandles[0]!.completion;
    cases.sessionClose = closeReport;
    assert.equal(closeReport.scope, 'desktop');
    assert.equal(closeReport.desktopId, shutdownDesktop);
    assert.equal(closeReport.state, 'settled');
    assert.equal(closeReport.ok, true);
    assert.equal(closeReport.resourcesReleased, true);
    assert.deepEqual(closeReport.failures, []);
    assert.equal(session.state, 'destroyed');
    assert.deepEqual(errors, []);
    assert.deepEqual(provider.failures, []);
    assert.equal(provider.requests.length, 13);
    assert.ok(provider.requests.every(request => typeof request.label === 'string'));
    facts.passed = true;
    console.log('PASS Planning Schema/Ref, Static compaction and Host model requests, native tsgo hover projection');
} catch (error) {
    facts.failure = String(error instanceof Error ? error.stack : error);
    throw error;
} finally {
    manager.stopCleanupTask();
    const shutdown = await runtime.beginClose().completion;
    facts.shutdown = shutdown;
    await manager.shutdownSession(topicId);
    await desktopManager.getKernel().beginClose().completion;
    db.closeDatabase();
    await provider.close();
    facts.requests = provider.requests.map(request => request.body);
    facts.providerRequests = provider.requests.map(({ label, inputBytes }) => ({ label, inputBytes }));
    homedir.mock.restore();
    if (reportPath) await writeFile(resolve(reportPath), JSON.stringify(facts, null, 2) + '\n');
    await rm(fixture, { recursive: true, force: true });
    assert.equal(shutdown.resourcesReleased, true);
    assert.equal(shutdown.ok, true, JSON.stringify(shutdown));
}
