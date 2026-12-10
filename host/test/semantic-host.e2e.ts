/** Real Workers + standard Host installation; no model credentials or external services required. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createSourceControlsFromAgent, applySourceControlsToSources } from '../src/core/source-controls.js';
import { appSourceControls } from '../src/shared/source-control-keys.js';
import { readDesktopPreview } from '../src/core/desktop-preview.js';
import { modelViews } from './fixtures/model-views.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const runtimePackage = path.resolve(path.dirname(fileURLToPath(import.meta.resolve('@aotui/runtime'))), '..');
const work = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aotui-semantic-host-')));
const project = path.join(work, 'project');
await fs.mkdir(project);
const documents = path.join(work, 'documents');
await fs.mkdir(documents);
const documentBody = ['Complete document <header> & introduction', '正文 αβγ\n'.repeat(8_192), 'Complete document tail'].join('\n');
await fs.writeFile(path.join(documents, 'whole-document.txt'), documentBody);
await fs.writeFile(path.join(documents, 'short.txt'), 'Current document fixture.');
const file = path.join(project, 'demo.ts');
const otherFile = path.join(project, 'other.ts');
await fs.writeFile(file, 'export const answer = 42;\n');
await fs.writeFile(otherFile, 'export const other = 100;\n');
await fs.mkdir(path.join(project, 'src'));
await fs.writeFile(path.join(project, 'src', 'nested.ts'), 'export const nested = true;\n');
process.env.AOTUI_DATA_DIR = path.join(work, 'data');

const { createRuntime } = await import('@aotui/runtime');
const { AppCatalog } = await import('../src/app-distribution/app-catalog.js');
const { SemanticAOTUIDrivenSource } = await import('@aotui/agent-driver-adapter');
const { DesktopManager } = await import('../src/core/desktop-manager.js');
const filesInstallation = 'files_installation';
const ideTool = (name: string) => 'system_ide-' + (['multi_open_file', 'multi_open_dirs'].includes(name) ? 'Workspace' : 'FileDetail') + '-' + name;
const terminalTool = (name: string) => 'terminal-' + (name === 'new_terminal_and_send_command' ? 'TerminalConsole' : 'Terminal') + '-' + name;
const runtime = createRuntime();
const registry = new AppCatalog({ configPath: path.join(work, 'registry.json') });
const manager = new DesktopManager({ kernel: runtime, appCatalog: registry });
const facts: { passed: boolean; cases: string[]; calls: Array<Record<string, unknown>>; initialProjection?: unknown;
    initialPreview?: unknown; failure?: string; shutdown?: unknown } = { passed: false, cases: [], calls: [] };
let source: InstanceType<typeof SemanticAOTUIDrivenSource> | undefined;
let sequence = 0;
const contexts = new Set<any>();
const adoptedContexts = new WeakSet<object>();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function content(context: any): string {
    return context.messages.map((message: any) => typeof message.content === 'string' ? message.content
        : message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n')).join('\n');
}
function instruction(context: any, appId: string): string {
    const root = modelViews(context.messages as Array<{ role: string; content: unknown; region: string }>)
        .find(view => view.id === 'root' && view.type === 'Root' && view.appId === appId);
    assert.ok(root, `Application Instruction for ${appId}`);
    assert.equal(root.message.region, appId === 'terminal' ? 'static' : 'projection');
    return root.markup;
}
function tool(context: any, name: string): string {
    const apps = context.messages.find((message: any) => typeof message.content === 'string' && message.content.includes('<desktop>'));
    assert.ok(context.tools[name], `Expected ${name}. ${apps?.content ?? ''}`);
    return name;
}
function fileDetail(context: any, filePath: string) {
    const target = modelViews(context.messages).find(page =>
        page.appId === 'system_ide' && page.type === 'FileDetail' && page.markup.includes(filePath));
    assert.ok(target, 'Expected a FileDetail View for ' + filePath);
    return target;
}
async function observe() {
    const context = await source!.getContext();
    assert.equal(typeof context.executeTool, 'function', 'A context captures its own execution bindings');
    contexts.add(context);
    for (const page of modelViews(context.messages)) {
        if (page.type === 'Root') continue;
        assert.ok(!/^## Tools by ViewType\s*$/m.test(page.markup), 'Instance Views do not repeat the static tool catalog');
        assert.ok(!/<tool-ref\b/.test(page.markup), 'Instance Views do not render tool references');
    }
    return context;
}
function release(context: any) { context.release?.(); contexts.delete(context); }
async function switchContext(context: any) {
    await context.adopt();
    adoptedContexts.add(context);
}
async function invoke(context: any, name: string, args: unknown, expected = 'succeeded') {
    if (!adoptedContexts.has(context)) await switchContext(context);
    const result = await context.executeTool(tool(context, name), args, `semantic-e2e-${++sequence}`);
    assert.ok(result, 'Source owns the advertised tool');
    const status = result.outcomeStatus;
    assert.ok(!result.result || !Object.hasOwn(result.result, 'receipt'), 'Core receipts remain internal');
    facts.calls.push({ tool: name, status, error: result.error?.code });
    assert.equal(status, expected, `${name}: ${JSON.stringify(result)}`);
    if (expected === 'rejected' || expected === 'failed') assert.ok(result.error, 'Rejected/failed outcomes are errors');
    return result;
}
async function call(name: string, args: unknown, expected = 'succeeded') {
    const context = await observe();
    try { return await invoke(context, name, args, expected); }
    finally { release(context); }
}
async function eventually(check: (context: any) => boolean, label: string) {
    const deadline = Date.now() + 20_000;
    while (true) {
        const context = await observe();
        if (check(context)) return context;
        release(context);
        assert.ok(Date.now() < deadline, `Timed out: ${label}`);
        await sleep(50);
    }
}
function pass(label: string) { facts.cases.push(label); console.log('PASS', label); }

try {
    await manager.initialize({ appEntries: [
        { name: 'system_ide', source: `local:${path.join(repo, 'demo-apps/aotui-ide')}`, enabled: true, autoStart: true },
        { name: 'terminal', source: `local:${path.join(repo, 'demo-apps/terminal-app')}`, enabled: true, autoStart: true },
        { name: filesInstallation, source: `local:${path.join(runtimePackage, 'examples/files')}`, enabled: true, autoStart: false },
    ] });
    const desktop = await manager.createDesktop('semantic-default-e2e' as any, { projectPath: project, folder: documents });
    assert.deepEqual(desktop.listApps().map(app => app.installationId), ['system_ide', 'terminal', filesInstallation]);
    source = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: true });
    const preview = async () => {
        const { applications, diagnostics } = await readDesktopPreview(desktop);
        assert.deepEqual(diagnostics, []);
        return applications;
    };

    const initial = await eventually(context => !!context.tools[ideTool('multi_open_file')], 'IDE ready');
    assert.ok(!initial.tools[ideTool('edit_file')], 'No file edit tool before a FileDetail exists');
    assert.ok(initial.tools[terminalTool('new_terminal_and_send_command')]);
    assert.ok(!initial.tools[terminalTool('send_command_to_exist_terminal')]);
    for (const name of ['system_ide-Workspace-multi_open_file', 'terminal-TerminalConsole-new_terminal_and_send_command', 'system-open_app', 'system-close_app'])
        assert.ok(initial.tools[name], `Public name: ${name}`);
    assert.ok(!initial.tools[ideTool('multi_open_file')].inputSchema.jsonSchema.properties.view_id);
    const workspace = modelViews(initial.messages).find(page =>
        page.appId === 'system_ide' && page.type === 'Workspace' && page.id === 'workspace')?.markup ?? '';
    assert.ok(workspace.includes('📁') && workspace.includes('project') && workspace.includes('Path: ' + project));
    assert.ok(workspace.includes('├── src/') && workspace.includes('└── other.ts'), 'Directory tree has hierarchy');
    assert.ok(workspace.includes('No files open.'));
    assert.ok(!workspace.includes('batch_edit'), 'Workspace contains current data rather than a tool catalog');
    const ideInstruction = instruction(initial, 'system_ide');
    assert.ok(ideInstruction.includes('### Workspace') && ideInstruction.includes('### FileDetail') && ideInstruction.includes('### SearchResult'));
    assert.ok(!Object.keys(initial.tools).some(name => name.startsWith('system_ide-') && name.endsWith('-batch_edit')));
    assert.ok(!Object.keys(initial.tools).some(name => name.startsWith('system_ide-') && name.endsWith('-close_search_view')));
    const terminalInstruction = instruction(initial, 'terminal');
    assert.match(terminalInstruction, /Select a live Terminal/);
    facts.initialProjection = { messages: initial.messages, tools: Object.keys(initial.tools) };
    const initialPreview = await preview();
    assert.deepEqual(initialPreview.map(app => app.name), ['system_ide', 'terminal', 'turn_files']);
    assert.ok(initialPreview[0].views.some(view => view.id === 'workspace'));
    assert.ok(initialPreview[1].views.some(view => view.id === 'term_console'));
    assert.equal(initialPreview[2].status, 'registered');
    assert.equal(initialPreview[2].installationId, filesInstallation);
    assert.equal(initialPreview[2].views.length, 0);
    facts.initialPreview = initialPreview;
    release(initial);
    pass('normal AppCatalog installation exposes multiple semantic apps without a dev flag');

    // Unknown keys grant no App capabilities.
    const registeredApps = await manager.getAppsConfig();
    const oldAgent = { id: 'old-agent', name: 'Old Agent', prompt: '', modelId: '',
        enabledApps: ['aotui-ide', 'terminal-app', 'turn-files-example'], enabledSkills: {}, enabledMCPs: [] };
    const broken = createSourceControlsFromAgent(oldAgent, Object.keys(registeredApps));
    applySourceControlsToSources(broken, { aotuiSource: source });
    const filtered = await observe();
    assert.equal(modelViews(filtered.messages).length, 0);
    assert.deepEqual(Object.keys(filtered.tools).sort(), ['run_code', 'system-close_app', 'system-open_app']);
    assert.ok(content(filtered).includes('No applications enabled for this context.'));
    assert.equal((await preview()).length, 3, 'Inspection still sees installed apps');
    release(filtered);
    const selectedAgent = { ...oldAgent, enabledApps: ['system_ide', 'terminal', filesInstallation] };
    const fixed = createSourceControlsFromAgent(selectedAgent, Object.keys(registeredApps));
    assert.deepEqual(fixed.apps, appSourceControls(selectedAgent.enabledApps, Object.keys(registeredApps)), 'GUI and backend app controls agree');
    for (const name of Object.keys(registeredApps)) source.setAppEnabled(name, !fixed.apps.disabledItems.includes(name));
    applySourceControlsToSources(fixed, { aotuiSource: source });
    const restored = await observe();
    assert.ok(modelViews(restored.messages).some(page => page.type === 'Workspace' && page.id === 'workspace'));
    assert.ok(restored.tools['system_ide-Workspace-multi_open_file']);
    assert.ok(restored.tools['terminal-TerminalConsole-new_terminal_and_send_command']);
    assert.ok(content(restored).includes('turn_files'), 'Registered Files App remains discoverable');
    release(restored);
    source.setAppEnabled('terminal', false);
    const explicitlyDisabled = await observe();
    assert.ok(explicitlyDisabled.tools['system_ide-Workspace-multi_open_file']);
    assert.ok(!Object.keys(explicitlyDisabled.tools).some(name => name.startsWith('terminal-')));
    assert.ok(!content(explicitlyDisabled).includes('app_name="terminal"'));
    release(explicitlyDisabled);
    source.setAppEnabled('terminal', true);
    pass('canonical App keys enable matching Messages and Tools and preserve explicit Topic disables');


    await call(ideTool('multi_open_dirs'), { args: { dirPaths: [path.join(project, 'src')] } });
    const expanded = await observe();
    assert.ok(content(expanded).includes('│   └── nested.ts'), 'Expanded directories retain tree guides');
    release(expanded);

    await call(ideTool('multi_open_file'), { args: { filePaths: [file] } });
    const opened = await observe();
    assert.ok(content(opened).includes('export const answer = 42;'), 'The next context sees the completed open');
    const firstDetail = fileDetail(opened, file).id;
    tool(opened, ideTool('edit_file'));
    tool(opened, ideTool('read_loaded_diagnostics'));
    assert.equal(instruction(opened, 'system_ide'), ideInstruction);
    assert.equal((await preview())[0].views.filter(view => view.content.includes('export const answer = 42;')).length, 1);
    pass('opening a file publishes its View and enables its local tools before the next observation');

    await switchContext(opened);
    await sleep(31_000);
    await invoke(opened, ideTool('read_loaded_diagnostics'), { view_id: firstDetail, args: {} });
    release(opened);
    pass('an adopted Turn remains callable after 31 seconds and targets the original FileDetail');

    await call(ideTool('edit_file'), { view_id: firstDetail, args: { oldString: 'answer = 42', newString: 'answer = 43' } });
    const edited = await observe();
    assert.equal(await fs.readFile(file, 'utf8'), 'export const answer = 43;\n');
    assert.ok(content(edited).includes('export const answer = 43;'));
    assert.ok(!content(edited).includes('export const answer = 42;'));
    assert.equal(instruction(edited, 'system_ide'), ideInstruction);
    assert.equal(edited.messages.filter((message: any) => JSON.stringify(message.content).includes('export const answer = 43;')).length, 1);
    const editedPreview = (await preview())[0].views;
    assert.equal(editedPreview.filter(view => view.content.includes('export const answer = 43;')).length, 1);
    assert.ok(!editedPreview.some(view => view.content.includes('export const answer = 42;')));
    await invoke(edited, ideTool('read_loaded_diagnostics'), { view_id: firstDetail, args: {} });
    release(edited);
    pass('editing replaces the current file projection with exactly one latest View');

    await call(ideTool('multi_open_file'), { args: { filePaths: [otherFile] } });
    const twoFiles = await observe();
    assert.ok(twoFiles.tools['system_ide-FileDetail-edit_file']);
    assert.equal(instruction(twoFiles, 'system_ide'), ideInstruction);
    assert.equal(Object.keys(twoFiles.tools).filter(name => name.endsWith('-edit_file')).length, 1);
    assert.deepEqual(twoFiles.tools['system_ide-FileDetail-edit_file'].inputSchema.jsonSchema, edited.tools['system_ide-FileDetail-edit_file'].inputSchema.jsonSchema, 'Opening another file does not change the Tool schema');
    const noTarget = await invoke(twoFiles, ideTool('edit_file'), { args: { oldString: 'other = 100', newString: 'bad' } }, 'rejected');
    assert.equal(noTarget.error?.code, 'TOOL_INVALID_ARGS');
    const otherViewId = fileDetail(twoFiles, otherFile).id;
    assert.notEqual(firstDetail, otherViewId);
    await invoke(twoFiles, ideTool('edit_file'), { view_id: otherViewId, args: { oldString: 'other = 100', newString: 'other = 200' } });
    assert.equal(await fs.readFile(file, 'utf8'), 'export const answer = 43;\n', 'First file is untouched');
    assert.equal(await fs.readFile(otherFile, 'utf8'), 'export const other = 200;\n');
    const stale = await invoke(edited, ideTool('read_loaded_diagnostics'), { view_id: firstDetail, args: {} }, 'rejected');
    assert.equal(stale.error?.code, 'SEMANTIC_CONTEXT_RELEASED');
    release(twoFiles);
    const afterOtherEdit = await observe();
    assert.equal(fileDetail(afterOtherEdit, file).markup, fileDetail(twoFiles, file).markup,
        'The unrelated FileDetail XML-decoded Markdown is byte-for-byte unchanged');
    assert.ok(fileDetail(afterOtherEdit, otherFile).markup.includes('export const other = 200;'));
    await invoke(afterOtherEdit, 'system-close_view', { app_id: 'system_ide', view_id: otherViewId, retained_note: 'other.ts updated to 200' });
    const closedFile = await invoke(afterOtherEdit, ideTool('edit_file'),
        { view_id: otherViewId, args: { oldString: 'other = 200', newString: 'other = 300' } }, 'rejected');
    assert.equal(closedFile.error?.code, 'VIEW_INSTANCE_REVOKED');
    assert.equal(await fs.readFile(otherFile, 'utf8'), 'export const other = 200;\n');
    release(afterOtherEdit);
    pass('one readable Tool routes two FileDetails correctly and rejects a closed target without retargeting');

    const lastOpen = await observe();
    await invoke(lastOpen, 'system-close_view', { app_id: 'system_ide', view_id: firstDetail, retained_note: 'main.ts updated to 43' });
    const revokedAfterClose = await invoke(lastOpen, ideTool('read_loaded_diagnostics'), { view_id: firstDetail, args: {} }, 'rejected');
    assert.equal(revokedAfterClose.error?.code, 'VIEW_INSTANCE_REVOKED');
    release(lastOpen);
    const closed = await observe();
    assert.ok(!content(closed).includes('export const answer = 43;'));
    assert.ok(!closed.tools[ideTool('edit_file')]);
    assert.equal(instruction(closed, 'system_ide'), ideInstruction);
    assert.ok(!(await preview())[0].views.some(view => view.content.includes('export const answer = 43;')));
    release(closed);
    await call(ideTool('multi_open_file'), { args: { filePaths: [file] } });
    const staleAfterReopen = await invoke(lastOpen, ideTool('read_loaded_diagnostics'), { view_id: firstDetail, args: {} }, 'rejected');
    assert.equal(staleAfterReopen.error?.code, 'SEMANTIC_CONTEXT_RELEASED');
    pass('closing/reopening a file revokes its old binding without rebinding it to the new View');

    const createdTerminal = await call(terminalTool('new_terminal_and_send_command'), { args: { command: "printf 'SEMANTIC_TERMINAL_OK\\n'" } });
    const terminal = await eventually(context => content(context).includes('SEMANTIC_TERMINAL_OK') &&
        !!context.tools[terminalTool('send_command_to_exist_terminal')], 'terminal completion');
    const terminalId = (createdTerminal.result as any).view_id;
    assert.equal(instruction(terminal, 'terminal'), terminalInstruction);
    assert.equal(typeof terminalId, 'string');
    const currentTerminal = modelViews(terminal.messages).find(page => page.appId === 'terminal' && page.type === 'Terminal' && page.id === terminalId);
    assert.ok(currentTerminal?.markup.includes(project), 'Terminal starts in the selected project');
    const createdSecond = await invoke(terminal, terminalTool('new_terminal_and_send_command'), { args: { command: "printf 'SECOND_TERMINAL_OK\\n'" } });
    const secondId = (createdSecond.result as any).view_id;
    release(terminal);
    const twoTerminals = await eventually(context => content(context).includes('SECOND_TERMINAL_OK') &&
        !!context.tools[terminalTool('send_command_to_exist_terminal')], 'second terminal completion');
    assert.equal(instruction(twoTerminals, 'terminal'), terminalInstruction);
    const loadMore = terminalTool('load_more_output');
    assert.deepEqual(twoTerminals.tools[loadMore].inputSchema.jsonSchema, terminal.tools[loadMore].inputSchema.jsonSchema);
    assert.ok(modelViews(twoTerminals.messages).some(page => page.appId === 'terminal' && page.type === 'Terminal' && page.id === secondId));
    await invoke(twoTerminals, loadMore, { view_id: secondId, args: { tail_lines: 10 } });
    await invoke(twoTerminals, 'system-close_view', { app_id: 'terminal', view_id: secondId, retained_note: 'SECOND_TERMINAL_OK observed' });
    const closedTerminal = await invoke(twoTerminals, loadMore, { view_id: secondId, args: { tail_lines: 10 } }, 'rejected');
    assert.equal(closedTerminal.error?.code, 'VIEW_INSTANCE_REVOKED');
    release(twoTerminals);
    const remainingTerminal = await eventually(context =>
        !modelViews(context.messages).some(page => page.appId === 'terminal' && page.type === 'Terminal' && page.id === secondId),
        'second Terminal View removed');
    await invoke(remainingTerminal, loadMore, { view_id: terminalId, args: { tail_lines: 10 } });
    await invoke(remainingTerminal, 'system-close_view', { app_id: 'terminal', view_id: terminalId, retained_note: 'SEMANTIC_TERMINAL_OK observed' });
    release(remainingTerminal);
    const terminalsClosed = await eventually(context => !context.tools[loadMore], 'last Terminal closed');
    assert.equal(instruction(terminalsClosed, 'terminal'), terminalInstruction);
    assert.ok(!modelViews(terminalsClosed.messages).some(page => page.appId === 'terminal' && page.type === 'Terminal'));
    release(terminalsClosed);
    pass('Terminal runs through View-local tools and rejects a closed terminal binding');

    const installedFiles = () => desktop.listApps().find(app => app.installationId === filesInstallation);
    assert.equal(installedFiles()?.status, 'registered');
    assert.equal(installedFiles()?.appId, undefined);
    const launched = await call('system-open_app', { installation_id: filesInstallation });
    const filesId = (launched.result as { app_id: string }).app_id;
    assert.equal(filesId, installedFiles()?.appId);
    assert.equal(filesId, 'turn_files');
    const openFile = filesId + '-Directory-open_file';
    const pages = (context: Awaited<ReturnType<typeof observe>>) => modelViews(context.messages)
        .filter(view => view.appId === filesId && view.type === 'File');
    const filesReady = await eventually(context => !!context.tools[openFile], 'lazy Files App ready');
    assert.deepEqual(pages(filesReady), []);
    release(filesReady);

    await call(openFile, { args: { name: 'short.txt' } });
    const page = await observe();
    const [pageView] = pages(page);
    assert.ok(pageView?.markup.includes('Current document fixture.'));
    const filesPreview = (await preview()).find(app => app.installationId === filesInstallation);
    assert.equal(filesPreview?.status, 'running');
    assert.ok(filesPreview?.views.some(view => view.content.includes('Current document fixture.')));
    const shortRoute = { app_id: filesId, view_id: pageView.id, retained_note: 'Inspected short.txt fixture' };
    await invoke(page, 'system-close_view', shortRoute);
    const stalePage = await invoke(page, 'system-close_view', shortRoute, 'rejected');
    assert.equal(stalePage.error?.code, 'VIEW_INSTANCE_REVOKED');
    release(page);
    const pageClosed = await eventually(context => pages(context).length === 0, 'File View closed');
    release(pageClosed);

    const missing = await call(openFile, { args: { name: 'missing.txt' } }, 'failed');
    assert.equal(missing.error?.code, 'FILE_UNAVAILABLE');
    await call(openFile, { args: { name: 'whole-document.txt' } });
    const recovered = await observe();
    const [longPage] = pages(recovered);
    const escapedDocument = documentBody.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    assert.ok(longPage?.markup.includes(escapedDocument));
    assert.notEqual(longPage.id, shortRoute.view_id);
    const longRoute = { app_id: filesId, view_id: longPage.id };
    const rawBody = async () => (await preview()).find(app => app.installationId === filesInstallation)?.views
        .find(view => view.id === longRoute.view_id)?.content;
    assert.ok((await rawBody())?.includes(documentBody));
    await invoke(recovered, 'system-collapse_view', { ...longRoute, note: 'Read <document> next' });
    release(recovered);
    const folded = await observe();
    assert.match(pages(folded)[0]!.markup, /Read &lt;document&gt; next/);
    assert.doesNotMatch(pages(folded)[0]!.markup, /Complete document tail/);
    assert.ok((await rawBody())?.includes(documentBody));
    await invoke(folded, 'system-expand_view', longRoute);
    release(folded);
    const expandedPage = await observe();
    assert.ok(pages(expandedPage)[0]!.markup.includes(escapedDocument));
    assert.doesNotMatch(pages(expandedPage)[0]!.markup, /Read &lt;document&gt; next/);
    release(expandedPage);
    pass('Files App reports a failed read, recovers, and preserves the entire original body through layout changes');

    const filesClosed = await call('system-close_app', { app_id: filesId });
    assert.deepEqual(filesClosed.result, { success: true, app_id: filesId });
    assert.equal(installedFiles()?.status, 'registered');
    assert.equal(installedFiles()?.appId, undefined);
    assert.equal((await preview()).find(app => app.installationId === filesInstallation)?.status, 'registered');
    pass('a lazy Files App uses the same installation, discovery, invocation and View lifecycle');
    pass('workflow instructions remain available while View data and callable tools change');

    facts.passed = true;
} catch (error) {
    facts.failure = error instanceof Error ? error.stack : String(error);
    throw error;
} finally {
    for (const context of contexts) release(context);
    await source?.dispose();
    const shutdown = await runtime.beginClose().completion;
    facts.shutdown = shutdown;
    const factsFile = process.argv[2];
    if (factsFile) await fs.writeFile(factsFile, JSON.stringify(facts, null, 2));
    console.log(JSON.stringify({ passed: facts.passed, cases: facts.cases.length, calls: facts.calls.length }));
    await fs.rm(work, { recursive: true, force: true });
    assert.equal(shutdown.ok, true, JSON.stringify(shutdown));
    assert.equal(shutdown.resourcesReleased, true);
}
