import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '@aotui/runtime';
import { coreFixtureFacts } from './core-out/public-core.js';
import { selectedViewId, otherViewId } from './core-out/work-items.js';

const facts = { core: coreFixtureFacts, calls: [], reports: [] };

async function openModule(desktop, installationId, name, entry, config) {
    desktop.registerApp({ installationId, name, modulePath: fileURLToPath(entry), ...(config ? { config } : {}) });
    return desktop.openApp(installationId);
}
async function sample(turn, apps) {
    const result = await turn.observe(apps);
    assert.equal(result.status, 'observed', JSON.stringify(result));
    return result.apps.map(entry => {
        assert.equal(entry.status, 'observed', JSON.stringify(entry));
        assert.ok(Object.isFrozen(entry.observation));
        assert.equal('id' in entry.observation, false);
        assert.equal('release' in entry.observation, false);
        return entry.observation;
    });
}
function selection(observation) {
    return { appId: observation.appId, instanceId: observation.instanceId,
        views: observation.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: observation.refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [] };
}


assert.deepEqual(coreFixtureFacts.changes, ['first.md: Guide v1', 'second.md: Guide v2']);
for (const field of ['activeInvocations', 'leases']) {
  assert.equal(coreFixtureFacts[field], 0, field);
}

const workRuntime = createRuntime({ worker: { timeoutMs: 45000, maxWorkers: 1 } });
facts.workItemsExamples = [];
try {
 const desktop = await workRuntime.createDesktop();
 const appId = 'work_plain';
 const entry = new URL('./work-plain.mjs', import.meta.url);
 await fs.writeFile(entry, 'import { workItemsApp } from "./core-out/work-items-plain.js";\n' +
   'export default workItemsApp(' + JSON.stringify(appId) + ');\n');
 const app = await openModule(desktop, appId, appId, entry);
 let observation, turn;
 async function observe() {
  const candidate = desktop.beginTurn();
  try {
   const [next] = await sample(candidate, [app]);
   const adopted = candidate.adopt({ turn: candidate, apps: [selection(next)] });
   assert.equal(adopted.status, 'adopted', JSON.stringify(adopted));
   assert.deepEqual(adopted.cleanupIssues, []);
   observation = next;
   turn = candidate;
   return next;
  } finally { if (!candidate.isCurrent) assert.deepEqual(candidate.release(), []); }
 }
 try {
  const first = await observe();
  const selectedView = first.views.find(view => view.id === selectedViewId);
  for (const marker of ['(selected:unknown)', '(items:unknown[])', '(items[0]:unknown)']) {
   assert.ok(selectedView.body.includes(marker), marker);
  }
  assert.deepEqual(first.refs.filter(ref => ref.refId === 'items').map(ref => ref.valueSchema.type), ['array']);
  const selections = [
   [otherViewId, appId + '.' + otherViewId + '.selected', false],
   [selectedViewId, appId + '.' + selectedViewId + '.selected', null],
   [otherViewId, appId + '.' + selectedViewId + '.items[0]', 0],
   [otherViewId, appId + '.' + selectedViewId + '.items', [0, false, '', null, { nested: [1, [false]] }]],
  ];
  for (const [index, [id, selected, expected]] of selections.entries()) {
   const current = observation;
   assert.deepEqual(current.views.filter(view => view.type === 'Item').map(view => view.id), [otherViewId, selectedViewId]);
   const tools = current.tools.filter(tool => tool.name === 'inspect');
   assert.equal(tools.length, 1);
   const result = await turn.invoke({ kind: 'tool', appId, toolId: tools[0].id,
    invocationId: 'work-' + index, viewId: id, args: { selected }, refSlots: ['selected'] });
   assert.equal(result.status, 'completed', JSON.stringify(result));
   assert.equal(result.result.success, true);
   const turnId = turn.id;
   assert.deepEqual(turn.release(), []);
   const updated = await observe();
   assert.equal(result.turnId, turnId);
   assert.equal(result.invocationId, 'work-' + index);
   const workspace = updated.views.find(view => view.id === 'workspace_1').body;
   assert.deepEqual(JSON.parse(workspace.trim().split('\n').at(-1)).selected, expected);
  }
  facts.workItemsExamples.push({ author: 'plain', views: [otherViewId, selectedViewId],
   selectedValues: selections.map(([, , value]) => value) });
 } finally {
  if (turn) assert.deepEqual(turn.release(), []);
  assert.equal((await app.beginClose().completion).ok, true);
 }
} finally {
 const report = await workRuntime.beginClose().completion;
 facts.reports.push(report); assert.equal(report.ok, true); assert.equal(report.resourcesReleased, true);
}

const sdk = await import('@aotui/sdk');
  const copy = await import('@aotui/sdk-copy');
  assert.notEqual(await fs.realpath(fileURLToPath(import.meta.resolve('@aotui/sdk'))),
    await fs.realpath(fileURLToPath(import.meta.resolve('@aotui/sdk-copy'))));
  assert.notEqual(sdk.defineViewType, copy.defineViewType);
  const primaryCore = import.meta.resolve('@aotui/core', import.meta.resolve('@aotui/sdk'));
  const primaryProducer = import.meta.resolve('@aotui/core/producer', import.meta.resolve('@aotui/sdk'));
  const secondCore = import.meta.resolve('@aotui/core', import.meta.resolve('@aotui/sdk-copy'));
  assert.notEqual(primaryCore, secondCore);
  assert.deepEqual(await fs.readFile(new URL(primaryCore)), await fs.readFile(new URL(secondCore)));
  facts.coreCopies = [primaryCore, secondCore];
  const { SnapshotDataError } = await import(primaryCore);
  const { AppProducer } = await import(primaryProducer);
  const { SnapshotDataError: CopyDataError } = await import(secondCore);
  const projection = new AppProducer('copy_views', 'diagnostic');
  const issue = { code: 'SNAPSHOT_SERIALIZATION_ERROR', path: '$.refs.example', message: 'Invalid Ref from the other Core' };
  const error = new CopyDataError(issue.code, issue.path, issue.message);
  assert.equal(error instanceof SnapshotDataError, false);

  let rejectedProjection;
  try {
    rejectedProjection = projection.commit(() => { throw error; });
    assert.deepEqual(rejectedProjection.issue, issue);
  } finally {
    projection.close();

  }
  facts.copyDiagnostic = rejectedProjection.issue;
  const copiesRuntime = createRuntime();
  facts.sdkCopies = [];
  try {
   const desktop = await copiesRuntime.createDesktop();
   async function install(mode) {
    const entry = new URL('./copy-' + mode + '.mjs', import.meta.url);
    await fs.writeFile(entry, 'import { copyApp } from "./full-out/sdk-copies.js";\n' +
      'export default copyApp(' + JSON.stringify(mode) + ');\n');
    return openModule(desktop, mode, 'copy_views', entry, { word: mode });
   }
   const pages = [];
   for (const mode of ['local', 'explicit', 'direct']) {
    const app = await install(mode);
    const { appId } = app;
    pages.push({ mode, app, appId });
   }
   assert.deepEqual(pages.map(page => page.appId), ['copy_views', 'copy_views_1', 'copy_views_2']);
   const turn = desktop.beginTurn();
   try {
    const observations = await sample(turn, pages.map(({ app }) => app));
    const adopted = turn.adopt({ turn, apps: observations.map(selection) });
    assert.equal(adopted.status, 'adopted');
    assert.deepEqual(adopted.cleanupIssues, []);
    for (const [index, { mode, app, appId }] of pages.entries()) {
     const current = observations[index];
     assert.equal(current.appId, appId);
     assert.deepEqual(current.views.map(view => [view.id, view.type]), [['detail', 'file']]);
     assert.match(current.views[0].body, /\[Select\]\(value:string\)/);
     assert.match(current.views[0].body, /Selected none/);
     assert.ok(current.views[0].body.includes(appId));
     assert.deepEqual(current.refs.map(ref => [ref.refId, ref.valueSchema.type]), [['value', 'string']]);
     const [tool] = current.tools;
     assert.equal(tool.name, 'choose');
     assert.deepEqual(tool.inputSchema.required, ['value']);
     const request = { kind: 'tool', appId, toolId: tool.id, viewId: 'detail',
       invocationId: 'select-' + mode, args: { value: appId + '.detail.value' }, refSlots: ['value'] };
     const result = await turn.invoke(request);
     assert.equal(result.status, 'completed', JSON.stringify(result));
     assert.equal(result.result.success, true);
     const next = await app.preview();
     assert.equal(next.status, 'previewed', JSON.stringify(next));
     assert.ok(next.views[0].body.includes('Selected ' + mode), 'Only this App receives its page value');
     assert.equal(next.views[0].viewInstanceId, current.views[0].viewInstanceId);
     facts.sdkCopies.push({ mode, appId, view: next.views[0], receipt: result });
    }
   } finally { assert.deepEqual(turn.release(), []); }
   facts.rejectedCopyDeclarations = [];
   for (const mode of ['same-name', 'other-name']) {
    await assert.rejects(install(mode), error => {
     assert.equal(error.code, 'INSTALL_FAILED');
     const open = error.cause;
     assert.equal(open?.code, 'VIEW_TYPE_INVALID');
     assert.match(open.message, /registered by this App instance/);
     assert.equal(error.closeReport.resourcesReleased, true);
     facts.rejectedCopyDeclarations.push({ mode, code: open.code });
     return true;
    });
   }
  } finally {
   const report = await copiesRuntime.beginClose().completion;
   facts.reports.push(report);
   assert.equal(report.ok, true);
   assert.equal(report.resourcesReleased, true);
  }

  const { SemanticAOTUIDrivenSource } = await import('@aotui/agent-driver-adapter');
  const runtime = createRuntime({ worker: { timeoutMs: 45000, maxWorkers: 2 } });
  let source, current;
  try {
   const desktop = await runtime.createDesktop();
   const url = new URL('./full-out/file-app.js', import.meta.url);
   for (const id of ['file_demo', 'file_demo_1']) await openModule(desktop, id, 'file_demo', url);
   source = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
   const messages = c => c.messages.flatMap(m => typeof m.content === 'string' ? [...m.content.matchAll(/<view\b[^>]*>[\s\S]*?<\/view>/g)].map(match => match[0]) : []);
   const views = (c, app, id) => messages(c).filter(m => m.includes('app_id="'+app+'"') && (!id || m.includes('view_id="'+id+'"')));
   const name = (c, app, tool) => { const n = app+'-'+(tool === 'edit_file' ? 'FileDetail' : 'Workspace')+'-'+tool; assert.ok(c.tools[n], 'Tool available: '+n); return n; };
   async function capture(ready) {
    const end = Date.now()+15000;
    for (;;) {
     const c = await source.getContext();
     if (ready(c)) { await c.adopt(); return c; }
     await c.release?.();
     if (Date.now()>end) throw Error('File App did not reach expected projection');
     await new Promise(r=>setTimeout(r,20));
    }
   }
   async function call(c, app, tool, args, viewId = 'workspace_2') {
    const result = await c.executeTool(name(c,app,tool), { view_id: viewId, args }, 'files-'+facts.calls.length);
    facts.calls.push({ app, tool, result }); return result;
   }
   current = await capture(c => ['file_demo','file_demo_1'].every(app=>c.tools[app+'-Workspace-open_file']));
   const catalog = views(current,'file_demo','root_1')[0]; assert.ok(catalog);
   assert.ok(catalog.includes('edit_file'));
   assert.ok(!catalog.includes('Edit an opened demo file and read its updated View.'));
   assert.ok(!catalog.includes('inputSchema') && !catalog.includes('additionalProperties'));
   assert.equal(Object.keys(current.tools).filter(n=>n.endsWith('-edit_file')).length,0);
   for (const [app, file] of [['file_demo','a.txt'],['file_demo','b.txt'],['file_demo_1','a.txt']]) assert.equal((await call(current,app,'open_file',{filePath:file})).outcomeStatus,'succeeded');
   await current.release();
   current = await capture(c=>views(c,'file_demo').length===4 && c.tools['file_demo-FileDetail-edit_file'] && c.tools['file_demo_1-FileDetail-edit_file']);
   const observed = current;
   assert.equal(Object.keys(current.tools).filter(n=>n==='file_demo-FileDetail-edit_file').length,1);
   const edit = await call(current,'file_demo','edit_file',{content:'UPDATED_A'},'file_3');
   assert.equal(edit.outcomeStatus,'succeeded'); assert.ok(!JSON.stringify(edit).includes('UPDATED_A'));
   assert.equal((await call(current,'file_demo','close_file',{filePath:'b.txt'})).outcomeStatus,'succeeded');
   const denied = await call(current,'file_demo','edit_file',{content:'MUST_NOT_APPEAR'},'file_4');
   assert.equal(denied.outcomeStatus,'rejected');assert.equal(denied.error.code,'VIEW_INSTANCE_REVOKED');
   await current.release();
   current = await capture(c=>views(c,'file_demo','file_3')[0]?.includes('UPDATED_A') && views(c,'file_demo','file_4').length===0);
   assert.ok(views(current,'file_demo_1','file_3')[0].includes('Initial A'));
   assert.ok(!views(current,'file_demo_1','file_3')[0].includes('UPDATED_A'));
   assert.equal(views(current,'file_demo','root_1')[0],catalog);
   assert.equal((await call(current,'file_demo','close_file',{filePath:'a.txt'})).outcomeStatus,'succeeded');
   const stale = await call(observed,'file_demo','edit_file',{content:'STALE'},'file_3');assert.equal(stale.outcomeStatus,'rejected');
   await current.release();
   current = await capture(c=>!c.tools['file_demo-FileDetail-edit_file'] && views(c,'file_demo').length===2);
   assert.ok(current.tools['file_demo_1-FileDetail-edit_file'],'Other App still active');
   assert.equal((await call(current,'file_demo','open_file',{filePath:'a.txt'})).outcomeStatus,'succeeded');
   await current.release();
   current = await capture(c=>!!c.tools['file_demo-FileDetail-edit_file']);
   assert.equal((await call(observed,'file_demo','edit_file',{content:'STALE_AGAIN'},'file_3')).outcomeStatus,'rejected');
   assert.equal(views(current,'file_demo','root_1')[0],catalog);
   facts.fileExample = true;
  } finally {
   await current?.release();
   await source?.dispose();
   const report=await runtime.beginClose().completion;facts.reports.push(report);
   assert.equal(report.ok,true);assert.equal(report.resourcesReleased,true);
  }
  const refRuntime = createRuntime({ worker: { timeoutMs: 45000, maxWorkers: 1 } });
  let refSource, context;
  try {
   const desktop = await refRuntime.createDesktop();
   await openModule(desktop, 'notes_example', 'notes_example', new URL('./full-out/ref-app.js', import.meta.url));
   refSource = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
   const text = c => c.messages.map(m => String(m.content)).join('\n');
   async function observe(ready) {
    const end = Date.now() + 15000;
    for (;;) {
     const c = await refSource.getContext();
     if (ready(c)) { await c.adopt(); return c; }
     await c.release?.();
     if (Date.now() > end) throw Error('Ref App projection did not become visible');
     await new Promise(r => setTimeout(r, 20));
    }
   }
   context = await observe(c => c.tools['notes_example-Workspace-open_notes']);
   assert.ok(!context.tools['notes_example-NoteDetail-inspect_note']);
   assert.equal((await context.executeTool('notes_example-Workspace-open_notes', { view_id: 'workspace_2', args: {} }, 'notes-open')).outcomeStatus, 'succeeded');
   await context.release();
   context = await observe(c => c.tools['notes_example-NoteDetail-inspect_note'] && c.tools['notes_example-NoteDetail-inspect_notes']);
   for (const ref of ['(current:Note)', '(notes:Note[])', '(notes[0]:Note)']) assert.ok(text(context).includes(ref), ref);
   assert.doesNotMatch(text(context), /Available references|private current: Note|element type Note/);
   for (const [tool, args, refSlots, expected] of [
    ['inspect_note', { note: 'notes_example.detail_3.current' }, ['note'], 'First note: First line'],
    ['inspect_notes', { notes: 'notes_example.detail_3.notes' }, ['notes'], 'Second note: Another note'],
    ['inspect_note', { note: 'notes_example.detail_3.notes[0]' }, ['note'], 'First note: First line'],
    ['inspect_selection', { selected: ['notes_example.detail_3.notes[1]', 'notes_example.detail_3.notes[0]', 'notes_example.detail_3.notes[1]'], primary: 'notes_example.detail_3.current', whole: 'notes_example.detail_3.notes' }, ['selected[0]', 'selected[1]', 'selected[2]', 'primary', 'whole'], 'Second note: Another note'],
    ['inspect_selection', { selected: [] }, [], 'No notes selected.'],
   ]) {
    const result = await context.executeTool('notes_example-NoteDetail-' + tool, { view_id: 'detail_3', args, refSlots: refSlots ?? [] }, 'ref-' + facts.calls.length);
    facts.calls.push({ app: 'notes', tool, args, result });
    assert.equal(result.outcomeStatus, 'succeeded');
    assert.ok(!JSON.stringify(result).includes('First line'), 'Business content stays in the View');
    const detailView = c => c.messages.flatMap(m => typeof m.content === 'string' ? [...m.content.matchAll(/<view\b[^>]*>[\s\S]*?<\/view>/g)].map(match => match[0]) : []).find(block => block.startsWith('<view view_id="detail_3"'));
    await context.release();
    context = await observe(c => Boolean(detailView(c)?.split('## Inspection')[1]?.includes(expected)));
    if (tool === 'inspect_selection' && args.selected.length) {
     const projection = detailView(context)?.split('## Inspection')[1];
     assert.match(projection, /Second note: Another note[\s\S]*First note: First line[\s\S]*Second note: Another note[\s\S]*First note: First line[\s\S]*First note: First line[\s\S]*Second note: Another note/);
    }
   }
   for (const [tool, args, refSlots] of [
    ['inspect_notes', { notes: 'notes_example.detail_3.current' }, ['notes']],
    ['inspect_note', { note: 'Note:current' }],
    ['inspect_note', { note: 'notes_example.detail_3.current:Note' }, ['note']],
    ['inspect_selection', { selected: [], primary: null }],
    ['inspect_selection', { selected: ['notes_example.detail_3.missing'] }, ['selected[0]']],
   ]) {
    const result = await context.executeTool('notes_example-NoteDetail-' + tool, { view_id: 'detail_3', args, refSlots: refSlots ?? [] }, 'invalid-' + facts.calls.length);
    assert.equal(result.outcomeStatus, 'rejected');
    facts.calls.push({ app: 'notes', tool, args, result });
   }
   const old = context;
   assert.equal((await context.executeTool('notes_example-Workspace-close_notes', { view_id: 'workspace_2', args: {} }, 'notes-close')).outcomeStatus, 'succeeded');
   await context.release();
   context = await observe(c => !c.tools['notes_example-NoteDetail-inspect_note']);
   assert.equal((await old.executeTool('notes_example-NoteDetail-inspect_note', { view_id: 'detail_3', args: { note: 'notes_example.detail_3.current' }, refSlots: ['note'] }, 'closed-note')).outcomeStatus, 'rejected');
   assert.ok(!text(context).includes('(notes[0]:Note)'));
   facts.refExample = true;
  } finally {
   await context?.release();
   await refSource?.dispose();
   const report = await refRuntime.beginClose().completion;
   facts.reports.push(report); assert.equal(report.ok, true); assert.equal(report.resourcesReleased, true);
  }

  const { runManagedHost } = await import('./full-out/managed-host.js');
  const data=await fs.mkdtemp(fileURLToPath(new URL('./managed-host-data-', import.meta.url)));
  try {
   const localPath = new URL('./managed-host-app/', import.meta.url);
   await fs.mkdir(localPath, { recursive: true });
   await fs.copyFile(new URL('./managed-host-app.mjs', import.meta.url), new URL('./index.mjs', localPath));
   await fs.writeFile(new URL('aoapp.json', localPath), JSON.stringify({
    app_name: 'interaction_example', version: '0.1.0', entry: { main: './index.mjs' },
   }));
   const result = await runManagedHost(fileURLToPath(localPath), data);
   assert.equal(result.outcomes.length,2);assert.ok(result.outcomes.every(receipt=>receipt.status==='completed' && receipt.result.success));
   assert.equal(result.close.ok,true);assert.equal(result.close.resourcesReleased,true);
   facts.runtimeExample=true;facts.reports.push(result.close);facts.runtimeOutcomes=result.outcomes;
  } finally { await fs.rm(data,{recursive:true,force:true}); }
console.log(JSON.stringify(facts));
