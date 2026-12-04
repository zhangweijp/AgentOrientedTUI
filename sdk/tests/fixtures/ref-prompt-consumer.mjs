import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createRuntime, readAppManifest } from '@aotui/runtime';
import { createViewOwnedTools } from '@aotui/core/producer';
import { projectNativeToolSchema } from '@aotui/runtime/adapters';
import { defineViewType, refParam } from '@aotui/sdk';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { runProviderTurn } from './scripted-provider-turn.mjs';

const checkListWords = process.argv.includes('--assert-list-words');
const runtime = createRuntime();
const runs = [];
let diagnostic, source, current, active;
const bytes = text => Buffer.byteLength(text, 'utf8');
const toolName = name => 'refs-Editor-' + name;
const textArgs = { path: 'dir/a.txt', text: 'files.items[0]' };
const expectedActions = ['dir/a.txt', 'review task', 'dir/a.txt,dir/b.txt',
  ...[[['dir/b.txt', 'dir/a.txt', 'dir/b.txt'], textArgs.path, textArgs.text],
    [null, textArgs.path, textArgs.text], [[], textArgs.path, textArgs.text]].map(value => JSON.stringify(value))];
const selections = [
  ['reorder', 'reverse', {}],
  ['wrong-type', 'select_file', { target: '$ref.refs.tasks_2.items' }, 'REF_TYPE_MISMATCH'],
  ['wrong-shape', 'select_all', { target: '$ref.refs.files_1.items[0]' }, 'REF_VALUE_UNSUPPORTED'],
  ['file', 'select_file', { target: '$ref.refs.files_1.items[0]' }],
  ['task', 'select_task', { target: '$ref.refs.tasks_2.items' }],
  ['all', 'select_all', { target: '$ref.refs.files_1.items' }],
  ['many', 'select_many', { ...textArgs, target: ['$ref.refs.files_1.items[1]', '$ref.refs.files_1.items[0]', '$ref.refs.files_1.items[1]'] }],
  ['omitted', 'select_many', textArgs],
  ['empty', 'select_many', { ...textArgs, target: [] }],
];

function checkSchemaCapacity() {
  const limit = 64 * 1024;
  const size = value => bytes(JSON.stringify(value));
  const modelSchemaFor = inputSchema => projectNativeToolSchema({ multiplicity: 'multiple',
    viewType: 'Capacity', inputSchema });
  const declaration = (refType, padding) => defineViewType()({ multiplicity: 'multiple',
    name: 'Capacity',
    tools: { read: {
      description: 'Read the selected value.',
      inputSchema: { type: 'object', properties: { target: refParam(refType, { type: 'object', properties: {}, additionalProperties: false }) }, required: ['target'], description: padding, additionalProperties: false },
      execute: () => ({ success: true }),
    } },
  });
  const registered = (refType, padding) => {
    const viewType = declaration(refType, padding);
    const { inputSchema, description } = viewType.tools.read;
    const registry = createViewOwnedTools('capacity', 'capacity-1');
    try { registry.defineViewTypes([{ name: viewType.name, multiplicity: viewType.multiplicity, contextual: false,
        tools: [{ name: 'read', inputSchema, description, execute: () => ({ success: true }) }] }]); }
    finally { registry.dispose(); }
    return inputSchema;
  };
  const empty = modelSchemaFor(declaration('File', '').tools.read.inputSchema);
  const pad = n => '"'.repeat(Math.floor(n / 2)) + 'x'.repeat(n % 2);
  const near = registered('File', pad(limit - size(empty)));
  const reachable = modelSchemaFor(near);
  assert.equal(size(reachable), limit);
  assert.throws(() => modelSchemaFor(registered('File', pad(limit - size(empty) + 1))),
    { code: 'MODEL_TOOL_SCHEMA_UNSUPPORTED' });

  const longType = '界😀'.repeat(9000);
  const long = registered(longType, pad(limit - size(declaration(longType, '').tools.read.inputSchema)));
  const longWire = modelSchemaFor(long);
  assert.equal(size(long), limit);
  assert.equal(long.properties.target['x-aotui-ref-kind'], longType);
  assert.ok(!longWire.properties.args.properties.target.description.includes(longType));
  assert.match(longWire.properties.args.properties.target.description, /type-matched Ref/);
  return { limit, declarationBytes: size(near), receiverBytes: size(reachable),
    longTypeBytes: bytes(longType), longDeclarationBytes: size(long), longReceiverBytes: size(longWire),
    longHint: longWire.properties.args.properties.target.description, extraReceiverCode: 'MODEL_TOOL_SCHEMA_UNSUPPORTED' };
}

try {
  const capacity = checkSchemaCapacity();
  const desktop = await runtime.createDesktop();
  const broken = new URL('./ref-prompt-broken/', import.meta.url);
  await mkdir(broken, { recursive: true });
  await writeFile(new URL('index.mjs', broken), "export { broken as default } from '../full-out/ref-prompt-app.js';\n");
  await writeFile(new URL('aoapp.json', broken), JSON.stringify({
    app_name: 'refs', version: '0.1.0', entry: { main: './index.mjs' },
  }));
  const brokenId = 'broken_refs';
  const manifest = await readAppManifest(fileURLToPath(broken));
  desktop.registerApp({ installationId: brokenId, name: manifest.metadata.app_name, modulePath: manifest.modulePath });
  const failure = await desktop.openApp(brokenId).then(() => null, error => error);
  assert.equal(failure?.code, 'INSTALL_FAILED');
  let cause = failure;
  while (cause.cause) cause = cause.cause;
  diagnostic = { status: 'failed', issue: { code: cause.code, message: cause.message } };
  const detail = diagnostic.issue.message;
  assert.match(detail, /Ref ID|Ref id|Ref name/);
  assert.doesNotMatch(detail, /dir\/a\.txt/);
  assert.match(cause.path ?? detail, /items\.0/);

  desktop.registerApp({ installationId: 'refs_install', name: 'refs',
    modulePath: fileURLToPath(new URL('./full-out/ref-prompt-app.js', import.meta.url)) });
  const app = await desktop.openApp('refs_install', { policy: {
    project: ({ source }) => ({
      views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
      refs: Object.values(source.refs).map(({ ownerViewId: viewId, id: refId }) => ({ viewId, refId })),
      closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
    }),
    authorize(context) { current?.authorized.push(context); return true; },
    canReadReceipt: () => true,
  } });
  delete process.env.AOTUI_SYSTEM_INSTRUCTION_PATH;
  const beginTurn = desktop.beginTurn.bind(desktop);
  desktop.beginTurn = () => {
    const turn = beginTurn();
    current?.preparations.push(turn);
    return turn;
  };
  source = new SemanticAOTUIDrivenSource(desktop);

  async function run(label, window, calls = []) {
    const turn = { label, window, adoptions: [], receipts: [], toolResults: [] };
    const capture = { preparations: [], authorized: [] };
    current = capture;
    runs.push(turn);
    const replies = calls.map(([id, name, args]) => [id, toolName(name), { view_id: 'editor_3', args }]);
    try {
      await runProviderTurn(source, turn, replies, () => {
        const adopted = capture.preparations.filter(candidate => candidate.isCurrent);
        assert.equal(adopted.length, 1);
        [active] = adopted;
        turn.adoptions.push('adopted');
      });
      for (const { invocationId, source: origin, rawArgs, refSources } of capture.authorized) {
        assert.equal(origin.kind, 'tool');
        assert.equal(origin.appId, app.appId);
        assert.equal(origin.instanceId, app.instanceId);
        const refSlots = refSources.map(({ param, index }) => index === undefined ? { param } : { param, index });
        const request = { kind: origin.kind, appId: origin.appId, toolId: origin.tool.id, invocationId,
          viewId: origin.receiver.viewId, args: rawArgs, ...(refSlots.length ? { refSlots } : {}) };
        turn.receipts.push({ request, tool: origin.tool.name, result: await app.readReceipt(invocationId) });
      }
    }
    finally { current = undefined; }
    return turn;
  }

  const refused = await run('insufficient', 1024);
  assert.equal(refused.error?.code, 'MODEL_INPUT_BUDGET_EXCEEDED');
  const { inputBytes, safety, outputReserved } = refused.error.details;
  const below = await run('one-below-smallest-measured-request', inputBytes + safety + outputReserved - 1);
  assert.equal(below.error?.code, 'MODEL_INPUT_BUDGET_EXCEEDED');
  assert.equal(below.error.details.inputLimit, inputBytes + safety - 1);
  for (const denied of [refused, below]) {
    assert.equal(denied.body, undefined);
    assert.deepEqual(denied.adoptions, []);
  }
  const complete = await run('measure-the-complete-request', 100_000);
  assert.equal(complete.error, undefined);
  const sample = JSON.parse(complete.body);
  const fullBytes = bytes(complete.body);
  const fullMargin = Math.max(256, Math.ceil(fullBytes * 0.05)) + 8 * (sample.messages.length + sample.tools.length);
  const threshold = fullBytes + fullMargin + outputReserved;
  const accepted = await run('at-the-complete-request-threshold', threshold, selections);
  const originalTurn = active;
  assert.equal(accepted.error, undefined);
  assert.equal(accepted.body, complete.body);
  const wire = JSON.parse(accepted.body);
  assert.equal(wire.max_tokens, 256);
  const viewBlocksOf = messages => messages.flatMap(m => m.role === 'user' && typeof m.content === 'string'
    ? [...m.content.matchAll(/<view\b[^>]*>[\s\S]*?<\/view>/g)].map(match => match[0]) : []);
  const filesView = { content: viewBlocksOf(wire.messages).find(block => block.startsWith('<view view_id="files_1"')) };
  assert.match(filesView.content, /\[label\]\(items\[0\]\)/);
  assert.doesNotMatch(filesView.content, /Available references|protected \$ref\.refs\.files_1\.items/);
  assert.ok(filesView.content.includes('\n- password\n'));
  if (checkListWords) {
    for (const line of ['- test.txt — View editor', '- FileDetail: edit, close', '- **Status:** ready',
      '- Open [label](items[0]) &amp; ``  say ` hi  ``', '    1. password',
      '    2. *Choose* [other file](items[1])']) {
      assert.ok(filesView.content.includes(line + '\n'), 'Missing list line ' + line);
    }
    const rows = ['Open file', 'Open file', '**Status:** ready', 'password', 'Nested file', 'State *ready* now',
      '*password*', '[Open](#editor) editor', 'Move ``  say ` hi  `` to [inline ref](items[0])'];
    assert.ok(filesView.content.includes(rows.map(row => '- ' + row + '\n').join('')));
    assert.ok(filesView.content.includes('- Inline boundaries\n' +
      rows.map((row, index) => '    ' + (index + 1) + '. ' + row + '\n').join('')));
  }
  const schemaTurn = desktop.beginTurn();
  let observedSchemas;
  try {
    const latest = await schemaTurn.observe([app]);
    assert.equal(latest.status, 'observed', JSON.stringify(latest));
    const [sampled] = latest.apps;
    assert.equal(sampled.status, 'observed', JSON.stringify(sampled));
    const { observation } = sampled;
    assert.deepEqual(observation.refs.filter(ref => ref.viewId === 'files_1')
      .map(({ refId, scope, refType, itemType }) => ({ refId, scope, refType, itemType })),
    [{ refId: 'items', scope: 'protected', refType: 'File', itemType: 'File' }]);
    observedSchemas = new Map(observation.tools.map(tool => [toolName(tool.name),
      JSON.parse(JSON.stringify(projectNativeToolSchema(tool))),
    ]));
  } finally { assert.deepEqual(schemaTurn.release(), []); }
  const schemas = Object.fromEntries(wire.tools.filter(({ function: tool }) => tool.name.startsWith('refs-Editor-select_'))
    .map(({ function: tool }) => {
      assert.deepEqual(tool.parameters, observedSchemas.get(tool.name));
      return [tool.name.slice('refs-Editor-select_'.length), tool.parameters];
    }));
  const params = Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, schema.properties.args.properties.target]));
  for (const key of ['all', 'file', 'task']) {
    assert.equal(params[key].type, 'string');
    assert.match(params[key].description, /^Choose the source\. /);
    assert.ok(schemas[key].properties.args.required.includes('target'));
  }
  assert.equal(params.many.type, 'array');
  assert.equal(params.many.items.type, 'string');
  assert.equal(params.many.description, 'Choose the source.');
  assert.ok(!schemas.many.properties.args.required.includes('target'));
  assert.equal(schemas.many.properties.args.properties.path.type, 'string');
  assert.equal(schemas.many.properties.args.properties.text.type, 'string');
  assert.match(params.file.description, /File Ref/);
  assert.match(params.task.description, /Task Ref/);
  assert.match(params.all.description, /File Ref/);
  assert.match(params.many.items.description, /File Ref/);
  for (const schema of [params.file, params.task, params.all, params.many.items])
    assert.match(schema.description, /\$ref\.app_id\.view_id\.ref_id/);


  const successfulCalls = selections.filter(([, , , code]) => !code).length;
  assert.equal(accepted.receipts.length, successfulCalls);
  assert.equal(new Set(accepted.receipts.map(({ request }) => request.invocationId)).size, successfulCalls);
  let admitted = 0;
  for (const [i, [id, name, args, code]] of selections.entries()) {
    const modelResult = accepted.toolResults[i];
    assert.equal(modelResult.toolCallId, id);
    assert.equal((await app.readReceipt(id)).status, 'unavailable');
    if (!code) {
      const { request, tool, result } = accepted.receipts[admitted++];
      assert.equal(tool, name);
      assert.notEqual(request.invocationId, id);
      assert.ok(!JSON.stringify(modelResult).includes(request.invocationId));
      assert.equal(request.viewId, 'editor_3');
      const expectedArgs = { ...args };
      const expectedSlots = [];
      if (typeof args.target === 'string') {
        expectedArgs.target = args.target.slice('$ref.'.length);
        expectedSlots.push({ param: 'target' });
      } else if (Array.isArray(args.target)) {
        expectedArgs.target = args.target.map(value => value.slice('$ref.'.length));
        for (const index of args.target.keys()) expectedSlots.push({ param: 'target', index });
      }
      assert.deepEqual({ ...request.args }, expectedArgs);
      assert.deepEqual(request.refSlots ?? [], expectedSlots);
      assert.equal(result.status, 'completed', name + ': ' + JSON.stringify(result));
      assert.equal(result.admitted, true);
      assert.equal(result.result.success, true);
      assert.deepEqual(await app.readReceipt(request.invocationId), result);
    }
    else {
      assert.equal(modelResult.outcomeStatus, 'rejected');
      assert.equal(modelResult.error.code, code);
      assert.match(modelResult.error.message, /File|target/);
    }
  }
  const next = await source.getContext();
  let oldSource;
  try {
    await next.adopt();
    const updated = { content: viewBlocksOf(next.messages).find(block => block.startsWith('<view view_id="editor_3"')) };
    const actions = updated.content.split('\n').find(line => line.startsWith('['));
    assert.deepEqual(JSON.parse(actions), expectedActions);
    const original = accepted.receipts.find(({ tool }) => tool === 'select_file').request;
    oldSource = await originalTurn.invoke({ ...original, invocationId: 'old-source' });
    assert.equal(oldSource.issue.code, 'TURN_NOT_ACTIVE', JSON.stringify(oldSource));
    assert.equal(oldSource.admitted, false);
  } finally { await next.release(); }
  console.log(JSON.stringify({ diagnostic, threshold, runs, oldSource, expectedActions, params, capacity,
    wireBytes: bytes(accepted.body), toolsBytes: bytes(JSON.stringify(wire.tools)) }));
} finally {
  await source?.dispose();
  const report = await runtime.beginClose().completion;
  assert.ok(report.ok && report.resourcesReleased, JSON.stringify(report));
}
