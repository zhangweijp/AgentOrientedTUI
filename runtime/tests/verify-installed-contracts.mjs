import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execute = promisify(execFile);
const [consumer, factsPath, selection = 'full'] = process.argv.slice(2);
assert.ok(['full', 'ref-only'].includes(selection));
const refOnly = selection === 'ref-only';
assert.ok(process.env.AOTUI_DATA_DIR && path.isAbsolute(process.env.AOTUI_DATA_DIR), 'Explicit synthetic state root is required');
assert.ok(consumer && factsPath);
const facts = { consumer, selection, completeW10Claimed: false, skipped: refOnly ? ['Pure Core scenario (covered by the package consumer)', 'IDE type/factory checks', 'real IDE/LSP run'] : [], startedAt: new Date().toISOString(), cases: [], passed: false };
const folder = path.join(consumer, 'public-checks-' + path.basename(factsPath, '.json')); await fs.mkdir(folder);
async function run(args, name) {
    try { const result = await execute(process.execPath, args, { cwd: consumer, maxBuffer: 8 * 1024 * 1024 });
        facts.cases.push({ name, argv: [process.execPath, ...args], stdout: result.stdout, stderr: result.stderr, passed: true }); console.log('PASS', name); return result; }
    catch (error) { facts.cases.push({ name, passed: false, stdout: error.stdout, stderr: error.stderr }); throw error; }
}
try {
    if (!refOnly) {
        await fs.copyFile(path.join(consumer, 'node_modules/@aotui/core/examples/public-core.ts'), path.join(folder, 'public-core.ts'));
    }
    await fs.copyFile(new URL('./fixtures/core-types.ts', import.meta.url), path.join(folder, 'tool-types.ts'));
    const compiler = { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, exactOptionalPropertyTypes: true, skipLibCheck: false,
        lib: ['ES2022'], types: [], outDir: './core-out' };
    await fs.writeFile(path.join(folder, 'core-tsconfig.json'), JSON.stringify({ compilerOptions: compiler, files: refOnly ? ['./tool-types.ts'] : ['./public-core.ts', './tool-types.ts'] }));
    const tsc = path.join(consumer, 'node_modules/typescript/bin/tsc');
    await run([tsc, '-p', path.join(folder, 'core-tsconfig.json')], 'Core Tool, Snapshot and declaration types compile with ES2022 only');
    if (!refOnly) await run([path.join(folder, 'core-out/public-core.js')], 'public Core fixture executes');
    for (const source of ['hosting-types.mts', 'managed-host.ts'])
        await fs.copyFile(new URL('./fixtures/' + source, import.meta.url), path.join(folder, source));
    await fs.writeFile(path.join(folder, 'hosting-tsconfig.json'), JSON.stringify({
        compilerOptions: { ...compiler, outDir: './hosting-out' }, files: ['./hosting-types.mts', './managed-host.ts'],
    }));
    await run([tsc, '-p', path.join(folder, 'hosting-tsconfig.json')], 'Runtime standard and low-level Host declarations compile with strict ES2022');
    const hostApp = path.join(folder, 'managed-app');
    await fs.mkdir(hostApp);
    await fs.copyFile(new URL('./fixtures/managed-host-app.mjs', import.meta.url), path.join(hostApp, 'app.mjs'));
    await fs.writeFile(path.join(hostApp, 'aoapp.json'), JSON.stringify({
        app_name: 'interaction_example', version: '0.1.0', entry: { main: './app.mjs' },
    }));
    const managedRunner = path.join(folder, 'managed-runner.mjs');
    await fs.writeFile(managedRunner, `import { runManagedHost } from './hosting-out/managed-host.js';
console.log(JSON.stringify(await runManagedHost(process.argv[2], process.env.AOTUI_DATA_DIR)));`);
    const managedOutput = await run([managedRunner, hostApp],
        'independent TypeScript Host adopts the published candidate and executes Native values and Ref slots');
    facts.standardHost = JSON.parse(managedOutput.stdout);
    const wireApp = path.join(folder, 'independent-v8');
    await fs.mkdir(wireApp);
    await fs.copyFile(new URL('./fixtures/raw-app-v8.mjs', import.meta.url), path.join(wireApp, 'app.mjs'));
    const vectors = JSON.parse(await fs.readFile(path.join(consumer, 'node_modules/@aotui/runtime/examples/app-protocol-v8-vectors.json'), 'utf8'));
    await fs.writeFile(path.join(wireApp, 'app-protocol-v8-vectors.json'), JSON.stringify(vectors));
    const wireRunner = path.join(folder, 'wire-runner.mjs');
    await fs.writeFile(wireRunner, `import assert from 'node:assert/strict';
import { createRuntime } from '@aotui/runtime';
import { adoptPresentation, projectDesktop } from '@aotui/runtime/adapters';
const runtime = createRuntime();
try {
 const desktop = await runtime.createDesktop();
 desktop.registerApp({ installationId: 'wire-v7', name: 'protocol_baseline', modulePath: process.argv[2] });
 const app = await desktop.openApp('wire-v7');
 const turn = desktop.beginTurn();
 const observed = await turn.observe([app]);
 assert.equal(observed.apps[0].observation.views[1].body, 'Ready');
 const candidate = projectDesktop({ turn, apps: [{ appId: app.appId, instanceId: app.instanceId }], catalog: desktop.listApps().map(app => ({ app })), capabilities: [] });
 const bound = adoptPresentation(desktop, turn, candidate);
 assert.equal(bound.status, 'adopted');
 const name = 'protocol_baseline-Workspace-touch';
 const result = await bound.invokeNative(name, { args: {} }, 'call_0');
 assert.equal(result.kind, 'invocation');
 assert.equal(result.result.status, 'completed');
 assert.equal(result.result.result.data.entered, 1);
 const repeated = await bound.invokeNative(name, { args: {} }, 'call_0');
 assert.equal(repeated.result.admitted, false);
 assert.equal(repeated.result.issue.code, 'INVOCATION_ALREADY_ADMITTED');
 assert.deepEqual(await app.readReceipt({ turnId: turn.id, invocationId: result.result.invocationId }), result.result);
 assert.deepEqual(turn.release(), []);
 const closing = await app.beginClose().wait();
 assert.equal(closing.report.resourcesReleased, true);
 assert.equal(closing.report.appCleanup[0].status, 'completed');
 console.log(JSON.stringify({ protocol: 'aotui-app', major: 8, handlerEntries: result.result.result.data.entered, resourcesReleased: true }));
} finally { assert.equal((await runtime.beginClose().completion).resourcesReleased, true); }
`);
    const hostImports = path.join(folder, 'host-imports.mjs');
    await fs.writeFile(hostImports, `import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
    if (specifier === '@aotui/core/producer' || specifier === '@aotui/sdk') throw Error('Unexpected App-side dependency: ' + specifier);
    return next(specifier, context);
} });`);
    const wireOutput = await run(['--import', hostImports, wireRunner, path.join(wireApp, 'app.mjs')],
        'packaged Host and Worker run an independent v8 App with SDK and Producer imports disabled');
    facts.v8Wire = JSON.parse(wireOutput.stdout);
    const bridgeFixture = path.join(folder, 'stdio-assembly.mjs');
    await fs.copyFile(new URL('./fixtures/stdio-assembly.mjs', import.meta.url), bridgeFixture);
    facts.stdio = {};
    for (const mode of ['pure', 'standard']) {
        const started = await run([bridgeFixture, mode, folder], 'independent Node ' + mode + ' stdio assembly');
        facts.stdio[mode] = JSON.parse(started.stdout);
    }
    const ideTypeImports = `import ideDefault from '@agentina/aotui-ide';
// @ts-expect-error The IDE package has one default managed factory, not route-specific entries.
import { ideEntryForRoute } from '@agentina/aotui-ide';`;
    const ideTypeAssertions = `const ideFactory: TUIAppFactory = ideDefault;
const ideConnect: TUIAppFactory['connect'] = ideFactory.connect;
void [ideConnect, ideFactory];`;
    await fs.writeFile(path.join(folder, 'sdk-types.ts'), `import { createApp, defineViewType, type ArgsOf, type AppLifecycleCallbacks, type FrameRef } from '@aotui/sdk';
// @ts-expect-error Ref registration is scoped to the Frame callback.
import { ref } from '@aotui/sdk';
// @ts-expect-error One scoped declaration handles object and array Refs.
import { arrayRef } from '@aotui/sdk';
// @ts-expect-error Local links are produced by the scoped Ref handle.
import { formatRef } from '@aotui/sdk';
// @ts-expect-error Ref handles are inferred from their scoped declarations.
import type { PublishedRef } from '@aotui/sdk';
${refOnly ? '' : ideTypeImports}
import type { TUIAppFactory } from '@aotui/core';
const string = { type: 'string' } as const;
const RecordSchema = { type: 'object', properties: { id: string }, required: ['id'], additionalProperties: false } as const;
const Counter = defineViewType({ name: 'Counter', multiplicity: 'multiple', idPrefix: 'counter', tools: {
 increment: {
  description: 'Increment counter', inputSchema: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] },
  execute({ input }) {
   input.amount.toFixed();
   // @ts-expect-error Numeric inference remains precise.
   input.amount.toUpperCase();
   return { success: true, data: { amount: input.amount } };
  },
 },
 inspect_record: {
  description: 'Inspect the displayed record.',
  inputSchema: { type: 'object', properties: { record: RecordSchema }, required: ['record'] },
  execute({ input }) {
   const id: string = input.record.id;
   // @ts-expect-error The resolved value is an object.
   input.record.toUpperCase();
   // @ts-expect-error The Ref value is recursively immutable.
   input.record.id = 'changed';
   // @ts-expect-error The whole handler parameter is immutable.
   input.record = { id: 'changed' };
   // @ts-expect-error The model receiver is outside business input.
   input.view_id;
   return { success: true, data: { id } };
  },
 },
} });
export type CounterRefArgs = ArgsOf<typeof Counter.tools.inspect_record>;
const owner: AppLifecycleCallbacks = { async close() {} };
${refOnly ? '' : ideTypeAssertions}
function recordLink(ref: FrameRef) {
 return ref('current_record', { id: 'record-1' }, { schema: RecordSchema }).link('Current record');
}
function rejectOldFrames(type: typeof Counter) {
 // @ts-expect-error Frame objects accept only page data.
 type.frame({ key: 'record', body: 'Record', refs: [] });
 // @ts-expect-error Frame callbacks return only page data.
 type.frame(() => ({ key: 'record' as const, body: 'Record', refs: [] } satisfies { key: string; body: string }));
}
const factory = createApp({
 app_name: 'package_types',
 initialize(app) {
  app.defineViewTypes([Counter]);
  app.registerLifecycle(owner);
  app.publish(() => [Counter.frame(({ ref }) => ({ key: 'record', body: recordLink(ref) }))]);
 },
});
const connect: TUIAppFactory['connect'] = factory.connect;
// @ts-expect-error The lifecycle exposes one optional close callback.
const oldOwner: AppLifecycleCallbacks = { stop() {} };
void [oldOwner, connect];
export default factory;
`);
    await fs.writeFile(path.join(folder, 'sdk-tsconfig.json'), JSON.stringify({ compilerOptions: { ...compiler, lib: ['ES2022', 'DOM'], types: [], outDir: './sdk-out' }, files: ['./sdk-types.ts'] }));
    await run([tsc, '-p', path.join(folder, 'sdk-tsconfig.json')], refOnly ? 'strict Runtime Host types, SPI and SDK Ref declarations' : 'strict Runtime Host types, SPI and SDK with IDE declarations');
    await fs.writeFile(path.join(folder, 'adapter-types.ts'), `import { SemanticAOTUIDrivenSource, type SemanticAOTUIDrivenSourceOptions } from '@aotui/agent-driver-adapter';
import type { ContextDrivenSource } from '@aotui/agent-driver-v2';
import type { AppID, IDesktop } from '@aotui/runtime';
// @ts-expect-error The split-read Legacy source is no longer a public adapter.
import type { AOTUIDrivenSource } from '@aotui/runtime/adapters';
const options: SemanticAOTUIDrivenSourceOptions = { includeInstruction: false, instruction: 'fixture' };
// @ts-expect-error Adapter options retain their actual public type.
options.includeInstruction = 'yes';
export const source = (desktop: IDesktop): ContextDrivenSource => new SemanticAOTUIDrivenSource(desktop, options);
export async function releaseContext(instance: SemanticAOTUIDrivenSource): Promise<void> {
 const context = await instance.getContext();
 await context.release?.();
 instance.dispose();
}
export const findApp = (desktop: IDesktop, appId: AppID, instanceId: string) => desktop.getRunningApp(appId, instanceId);
`);
    await fs.writeFile(path.join(folder, 'adapter-tsconfig.json'), JSON.stringify({ compilerOptions: { ...compiler, lib: ['ES2022', 'DOM'], types: ['node'], outDir: './adapter-out' }, files: ['./adapter-types.ts'] }));
    try {
      await run([tsc, '-p', path.join(folder, 'adapter-tsconfig.json')], 'Semantic Source, RunningApp and Context release compile with skipLibCheck false');
    } catch {
      // The JS behavior below does not consume this failed TS output. Keep the
      // required type gate red while collecting the independent real call proof.
      facts.adapterTypeGateFailed = true;
    }
    const toolAppPath = path.join(folder, 'type-tool-app.mjs');
    const witnessPath = path.join(folder, 'ref-witness.jsonl');
    await fs.writeFile(witnessPath, '', { flag: 'wx' });
    await fs.writeFile(toolAppPath, `import { appendFileSync } from 'node:fs';
import { createApp, defineViewType } from '@aotui/sdk';
const string = { type: 'string' };
const FileSchema = { type: 'object', properties: { filePath: string, content: string }, required: ['filePath', 'content'] };
const filePath = '/open/a.txt';
// This test-only witness is outside Tool Result and the App projection.
const witnessFile = ${JSON.stringify(witnessPath)};
const witness = data => appendFileSync(witnessFile, JSON.stringify(data) + '\\n');
export default createApp({
 app_name: 'package_type_tool_consumer',
 initialize(app) {
  let content = 'OLD_PACKAGE_VIEW_VALUE';
  const Guide = defineViewType({ name: 'Root', id: 'root', staticText: 'Package consumer tool test.' });
  const File = defineViewType()({ multiplicity: 'multiple', name: 'FileDetail', idPrefix: 'file_a', tools: {
   edit_file: {
    description: 'Replace the contents of an opened file.',
    inputSchema: FileSchema,
    execute({ input, context }) {
     witness({ stage: 'handler-entry', name: 'edit_file' });
     if (input.filePath !== context.filePath) {
      witness({ stage: 'app-guard', name: 'edit_file', stateBefore: content, stateAfter: content });
      return { success: false, error: { code: 'FILE_NOT_OPEN', message: 'The selected file is not open.' } };
     }
     const previous = content;
     content = input.content;
     const result = publish();
     witness({ stage: 'business', name: 'edit_file', previous, requested: input.content });
     return result.ok ? { success: true, data: { message: 'Editor state updated.' } } :
      { success: true, data: { projection: result.issue.code } };
    },
   },
   inspect_snapshot: {
    description: 'Inspect a complete File Ref.',
    inputSchema: { type: 'object', properties: { record: FileSchema }, required: ['record'] },
    execute({ input }) {
     witness({ stage: 'handler-entry', name: 'inspect_snapshot' });
     witness({ stage: 'ref-payload', name: 'inspect_snapshot', payload: input.record, frozen: Object.isFrozen(input.record) });
     return { success: true, data: { message: 'Snapshot inspected.' } };
    },
   },
  } });
  app.defineViewTypes([Guide, File]);
  app.registerLifecycle({ close() {} });
  function publish() {
   return app.publish(() => [Guide.frame(), File.frame(({ ref }) => {
    const current = ref('current_file', { filePath, content }, {
      schema: FileSchema });
    return { key: filePath, body: current.link('Current file') + '\\n\\n' + content, context: { filePath } };
   })]);
  }
  const first = publish();
  if (!first.ok) throw new Error(first.issue.message);
 },
});
`);
    await fs.writeFile(path.join(folder, 'public-tools.mjs'), `import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createDesktopId, createRuntime } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';

const runtime = createRuntime({ worker: { timeoutMs: 45000, maxWorkers: 1 } });
const calls = [];
const readWitness = async () => (await readFile(${JSON.stringify(witnessPath)}, 'utf8')).trim().split('\\n').filter(Boolean).map(line => JSON.parse(line));
let source, context, report;
try {
 const desktop = await runtime.createDesktop({ id: createDesktopId('package-tool-consumer') });
 desktop.registerApp({ modulePath: pathToFileURL(path.join(${JSON.stringify(folder)}, 'type-tool-app.mjs')).href,
  installationId: 'packagetools', name: 'package_type_tool_consumer', config: { AOTUI_DATA_DIR: process.env.AOTUI_DATA_DIR },
 });
 const app = await desktop.openApp('packagetools');
 const { appId } = app;
 const preview = await app.preview();
 assert.equal(preview.status, 'previewed');
 const receiver = preview.views.find(view => view.type === 'FileDetail')?.id;
 assert.ok(receiver);
 const address = appId + '.' + receiver + '.current_file';
 assert.equal(appId, 'package_type_tool_consumer');
 source = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false, instruction: 'Isolated SDK and Runtime Ref consumer verification.' });
 async function captureReady() {
  const deadline = Date.now() + 15000;
  let names = [];
  for (;;) {
   context = await source.getContext();
   assert.equal(typeof context.executeTool, 'function');
   names = Object.keys(context.tools);
   if (names.some(name => name.endsWith('-edit_file')) && names.some(name => name.endsWith('-inspect_snapshot'))) { await context.adopt(); return context; }
   await context.release?.(); if (context) context = undefined;
   if (Date.now() >= deadline) throw new Error('Semantic Context did not expose package ordinary and Ref Tools: ' + names.join(', '));
   await new Promise(resolve => setTimeout(resolve, 20));
  }
 }
 function toolName(current, suffix) {
  const name = Object.keys(current.tools).find(candidate => candidate.endsWith('-' + suffix));
  assert.ok(name, 'Semantic Context includes ' + suffix + ': ' + Object.keys(current.tools).join(', '));
  return name;
 }
 context = await captureReady();
 const editName = toolName(context, 'edit_file'), refName = toolName(context, 'inspect_snapshot');
 const inspected = await context.executeTool(refName, { view_id: receiver, args: { record: address }, refSlots: ['record'] }, 'snapshot-before-edit');
 assert.equal(inspected?.outcomeStatus, 'succeeded', JSON.stringify(inspected));
 assert.equal(inspected.result?.message, 'Snapshot inspected.');
 assert.ok(!JSON.stringify(inspected).includes('OLD_PACKAGE_VIEW_VALUE'));
 const beforeWitness = (await readWitness()).filter(row => row.stage === 'ref-payload');
 assert.equal(beforeWitness.length, 1); assert.equal(beforeWitness[0].payload.filePath, '/open/a.txt');
 assert.equal(beforeWitness[0].payload.content, 'OLD_PACKAGE_VIEW_VALUE'); assert.equal(beforeWitness[0].frozen, true);
 calls.push({ name: 'inspect-before', result: inspected });
 const denied = await context.executeTool(editName, { view_id: receiver, args: { filePath: '/open/b.txt', content: 'MUST_NOT_APPEAR' } }, 'edit-closed-file');
 calls.push({ name: 'edit_file-b', result: denied });
 assert.equal(denied?.outcomeStatus, 'failed', JSON.stringify(denied));
 assert.equal(denied.error?.code, 'FILE_NOT_OPEN', JSON.stringify(denied));
 assert.ok(!JSON.stringify(denied).includes('MUST_NOT_APPEAR'));
 const changed = await context.executeTool(editName, { view_id: receiver, args: { filePath: '/open/a.txt', content: 'NEW_PACKAGE_VIEW_VALUE' } }, 'edit-open-file');
 calls.push({ name: 'edit_file-a', result: changed });
 assert.equal(changed?.outcomeStatus, 'succeeded', JSON.stringify(changed));
 assert.ok(!JSON.stringify(changed).includes('NEW_PACKAGE_VIEW_VALUE'), 'Tool receipt must not duplicate View data');
 await context.release?.(); context = undefined;
 context = await captureReady();
 const latest = context.messages.map(message => String(message.content)).join('\\n');
 assert.ok(latest.includes('NEW_PACKAGE_VIEW_VALUE'), 'A fresh Source context observes the updated FileDetail View');
 assert.ok(!latest.includes('OLD_PACKAGE_VIEW_VALUE'), 'The old FileDetail snapshot is not retained as current');
 const latestRef = await context.executeTool(toolName(context, 'inspect_snapshot'), { view_id: receiver, args: { record: address }, refSlots: ['record'] }, 'snapshot-after-edit');
 assert.equal(latestRef?.outcomeStatus, 'succeeded', JSON.stringify(latestRef));
 assert.equal(latestRef.result?.message, 'Snapshot inspected.');
 assert.ok(!JSON.stringify(latestRef).includes('NEW_PACKAGE_VIEW_VALUE'));
 const witnesses = await readWitness(), payloads = witnesses.filter(row => row.stage === 'ref-payload');
 assert.equal(payloads.length, 2); assert.equal(payloads[1].payload.filePath, '/open/a.txt');
 assert.equal(payloads[1].payload.content, 'NEW_PACKAGE_VIEW_VALUE'); assert.equal(payloads[1].frozen, true);
 assert.equal(witnesses.filter(row => row.stage === 'handler-entry').length, 4);
 assert.equal(witnesses.filter(row => row.stage === 'app-guard').length, 1);
 assert.equal(witnesses.filter(row => row.stage === 'business').length, 1);
 calls.push({ name: 'inspect-after', result: latestRef });
 await context.release?.(); context = undefined; await source.dispose(); source = undefined;
 report = await runtime.beginClose().completion;
 assert.equal(report.ok, true, JSON.stringify(report)); assert.equal(report.resourcesReleased, true);
 assert.equal(report.appCleanup.length, 1); assert.equal(report.appCleanup[0].status, 'completed');
 console.log('PUBLIC_TOOLS', JSON.stringify({ calls, witnesses, report, cleanupKind: 'Runtime graceful shutdown', viewTypeTool: 'edit_file', refTool: 'inspect_snapshot', oldSnapshotReplaced: true }));
} finally { await context?.release?.(); await source?.dispose(); await runtime.beginClose().completion; }
`);
    const toolsResult = await run([path.join(folder, 'public-tools.mjs')], 'packed SDK ordinary typed Ref through Runtime Worker and Semantic Source; short receipts and separate witnesses');
    const toolsLine = toolsResult.stdout.split('\n').find(line => line.startsWith('PUBLIC_TOOLS ')); assert.ok(toolsLine); facts.publicTools = JSON.parse(toolsLine.slice(13));
    if (!refOnly) {
    await fs.writeFile(path.join(folder, 'public-ide.mjs'), `import assert from 'node:assert/strict';
import fs from 'node:fs/promises'; import path from 'node:path'; import {tmpdir} from 'node:os';
import {createDesktopId, createRuntime} from '@aotui/runtime'; import {SemanticAOTUIDrivenSource} from '@aotui/agent-driver-adapter'; import ideFactory from '@agentina/aotui-ide';
const ideModulePath=import.meta.resolve('@agentina/aotui-ide');
assert.equal(typeof Object.getOwnPropertyDescriptor(ideFactory,'connect')?.value,'function');
const base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'aotui-public-package-'))), root=path.join(base,'project'); await fs.mkdir(root);
const file=path.join(root,'example.ts'), unopenedFile=path.join(root,'not-open.ts'); await fs.writeFile(file,'export const answer = 1;\\n'); await fs.writeFile(path.join(root,'tsconfig.json'),'{}');
const runtime=createRuntime({worker:{timeoutMs:45000,maxWorkers: 1}}); const outcomes=[]; let source, context, report;
try {
 const desktop=await runtime.createDesktop({ id: createDesktopId('external') });
 desktop.registerApp({modulePath:ideModulePath,installationId:'publicide',name:'system_ide',
  config:{projectPath:root,ideSessionKey:'publicide',ideHistoryPath:path.join(base,'history.json'),AOTUI_DATA_DIR:path.join(base,'state')}});
 await desktop.openApp('publicide');
 source=new SemanticAOTUIDrivenSource(desktop,{includeInstruction:false,instruction:'Explicit full-mode IDE fixture instruction; full mode is not admitted in the Ref-only proof.'});
 async function capture(){context=await source.getContext();assert.equal(typeof context.executeTool,'function');await context.adopt();return context;}
 async function captureWhenToolIsAvailable(suffix){
  const deadline=Date.now()+15000;let available=[];
  for(;;){
   const current=await capture();
   if(Object.keys(current.tools).some(name=>name.endsWith('-'+suffix)))return current;
   available=Object.keys(current.tools);
   await current.release?.();if(context===current)context=undefined;
   if(Date.now()>=deadline)throw new Error('Semantic context barrier expired waiting for '+suffix+'; available: '+available.join(', '));
   await new Promise(resolve=>setTimeout(resolve,20));
  }
 }
 function viewBlocks(current) {
  return current.messages.flatMap(message =>
   [...String(message.content).matchAll(/<view\\b[^>]*>[\\s\\S]*?<\\/view>/g)].map(match => match[0]));
 }
 async function invoke(current, suffix, input, expectedStatus = 'succeeded') {
  const name = Object.keys(current.tools).find(key => key.endsWith('-' + suffix));
  assert.ok(name, 'Semantic context includes ' + suffix + ': ' + Object.keys(current.tools));
  let request = { args: input };
  if (suffix !== 'multi_open_file') {
   const detail = viewBlocks(current).find(text => text.includes('view_type="FileDetail"'));
   const receiver = detail?.match(/view_id="([^"]+)"/)?.[1];
   assert.ok(receiver);
   request = { view_id: receiver, args: input };
  }
  const result = await current.executeTool(name, request, 'public-' + outcomes.length);
  assert.ok(result);
  outcomes.push(result);
  assert.equal(result.outcomeStatus, expectedStatus, JSON.stringify(result));
  return result;
 }
 context=await captureWhenToolIsAvailable('add_folder_to_workspace');
 const add=Object.keys(context.tools).find(name=>name.endsWith('-add_folder_to_workspace'));
 assert.equal((await context.executeTool(add,{args:{folderPath:root}},'workspace-add'))?.outcomeStatus,'succeeded');
 await context.release?.();context=undefined;
 context=await captureWhenToolIsAvailable('multi_open_file');
 const opened=await invoke(context,'multi_open_file',{filePaths:[file]});assert.equal(opened.result?.message,'multi_open_file completed. Read the current IDE Views for the updated state.');
 await context.release?.();context=undefined;
 context=await capture();assert.ok(context.messages.some(message=>String(message.content).includes('export const answer = 1;')),'New Context observes the opened FileDetail');
 const denied=await invoke(context,'write_file',{filePath:unopenedFile,content:'MUST_NOT_BE_CREATED'},'rejected');
 assert.equal(denied.error?.code,'TOOL_INVALID_ARGS',JSON.stringify(denied));assert.equal(await fs.stat(unopenedFile).catch(error=>error.code),'ENOENT','write_file cannot create an unopened path');
 const written=await invoke(context,'write_file',{content:'export const answer = 2;\\n'});assert.ok(written.result);assert.equal(await fs.readFile(file,'utf8'),'export const answer = 2;\\n');
 await context.release?.();context=undefined;
 context=await capture();const updatedFileView=context.messages.map(message=>String(message.content)).join('\\n');
 assert.ok(updatedFileView.includes('export const answer = 2;'),'New Context observes the completed write');assert.ok(!updatedFileView.includes('export const answer = 1;'),'Only the latest FileDetail snapshot remains current');
 const hover=await invoke(context,'lsp_hover',{line:1,character:15});
 const detailId=hover.result?.view_id;assert.match(detailId,/^fd_/);
 assert.equal(hover.result?.message,'Hover information available at 1:15. See FileDetail '+detailId+', hover section.');
 assert.deepEqual(Object.keys(hover.result).sort(),['message','view_id'],'Hover data stays in FileDetail');
 await context.release?.();context=undefined;context=await capture();
 const currentView=viewBlocks(context).find(block=>block.startsWith('<view view_id="'+detailId+'" view_type="FileDetail"'));
 const currentHover=currentView?.split('### hover')[1];assert.ok(currentHover,'The receipt points to the current FileDetail hover section');
 assert.match(currentHover,/documentVersion[^0-9]*[1-9][0-9]*/,'The current FileDetail View contains an actual versioned LSP hover result');assert.match(currentHover,/answer/);
 await context.release?.();context=undefined;await source.dispose();source=undefined;
 report=await runtime.beginClose().completion; assert.equal(report.ok,true,JSON.stringify(report));assert.equal(report.resourcesReleased,true);
 assert.equal(report.appCleanup.length,1);assert.equal(report.appCleanup[0].status,'completed');
 console.log('PUBLIC_IDE',JSON.stringify({base,outcomes,report,defaultWorkerResolution:true,ordinaryMutation:true,actualLspHover:hover.result}));
} finally {await context?.release?.();await source?.dispose();await runtime.beginClose().completion;await fs.rm(base,{recursive:true,force:true});}
`);
    const publicResult = await run([path.join(folder, 'public-ide.mjs')], 'public default Runtime Worker uses Semantic Context/release for ordinary IDE mutation, actual LSP, and managed shutdown');
    const line = publicResult.stdout.split('\n').find(line => line.startsWith('PUBLIC_IDE ')); assert.ok(line); facts.publicIDE = JSON.parse(line.slice(11));
    }

    facts.passed = facts.cases.every(test => test.passed);
    if (!facts.passed) process.exitCode = 1;
} catch (error) { facts.failure = { message: String(error), stack: error.stack }; console.error(error); process.exitCode = 1; }
finally { facts.finishedAt = new Date().toISOString(); await fs.writeFile(factsPath, JSON.stringify(facts, null, 2)); console.log('PUBLIC_PACKAGE_FACTS', JSON.stringify({ passed: facts.passed, factsPath })); }
