import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const execute = promisify(execFile);
const [consumerDirectory, evidence, profile = 'full'] = process.argv.slice(2);
assert.ok(consumerDirectory && evidence, 'Consumer directory and evidence path are required');
assert.ok(['full', 'author-plain', 'core'].includes(profile), 'Select a package profile');

const consumer = path.resolve(consumerDirectory);
const host = profile === 'full';
const output = path.join(consumer, 'package-checks');
const coreExample = path.join(consumer, 'node_modules/@aotui/core/examples/public-core.ts');
const sdkRoot = path.join(consumer, 'node_modules/@aotui/sdk');
const runtimeRoot = path.join(consumer, 'node_modules/@aotui/runtime');
const sdkFixtures = new URL('../fixtures/', import.meta.url);
const runtimeFixtures = new URL('../../../runtime/tests/fixtures/', import.meta.url);
const facts = { consumer, profile, passed: false, commands: [] };

await fs.mkdir(output, { recursive: true });
await fs.writeFile(path.join(output, 'package.json'), JSON.stringify({ type: 'module' }));
for (const root of host ? [sdkRoot, runtimeRoot] : profile === 'core' ? [path.join(consumer, 'node_modules/@aotui/core')] : [sdkRoot]) {
  await fs.access(path.join(root, 'README.md'));
  await assert.rejects(fs.access(path.join(root, 'docs')), { code: 'ENOENT' });
}
const corePackageAnchor = await fs.realpath(path.join(profile === 'core' ? path.join(consumer, 'node_modules/@aotui/core') : sdkRoot, 'package.json'));
assert.throws(() => createRequire(corePackageAnchor).resolve('@aotui/core/internal'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
facts.internalBlocked = true;
{
  const resolve = createRequire(path.join(consumer, 'package.json')).resolve;
  for (const name of ['preact', 'linkedom', 'better-sqlite3', ...(!host ? ['typebox', 'zod'] : [])]) {
    assert.throws(() => resolve(name), { code: 'MODULE_NOT_FOUND' });
  }
  if (profile !== 'core') {
    assert.throws(() => resolve('@aotui/sdk/app'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    if (!host) assert.throws(() => resolve('@aotui/runtime'), { code: 'MODULE_NOT_FOUND' });
  }
}

async function checked(kind, args, executable = process.execPath) {
  const command = [executable, ...args];
  try {
    const result = await execute(executable, args, { cwd: consumer, maxBuffer: 8 * 1024 * 1024 });
    facts.commands.push({ kind, command, exitCode: 0, ...result });
    return result.stdout;
  } catch (error) {
    facts.commands.push({ kind, command, exitCode: error.code, stdout: error.stdout, stderr: error.stderr });
    throw error;
  } finally {
    await fs.writeFile(evidence, JSON.stringify(facts, null, 2) + '\n');
  }
}

async function stageFixtures(from, names) {
  for (const name of names) await fs.copyFile(new URL(name, from), path.join(output, name));
}

async function stageReadmeExample(root, language, name, block = 1) {
  const text = await fs.readFile(path.join(root, 'README.md'), 'utf8');
  const source = text.split('```' + language + '\n')[block]?.split('\n```')[0];
  assert.ok(source, 'Missing ' + name + ' in ' + root + '/README.md');
  const target = root === sdkRoot ? path.join('readme-src', name) : name;
  if (root === sdkRoot) {
    await fs.mkdir(path.join(output, 'readme-src'), { recursive: true });
  }
  await fs.writeFile(path.join(output, target), source + '\n');
  return target;
}

const version = JSON.parse(await fs.readFile(path.join(consumer, 'node_modules/typescript/package.json'), 'utf8')).version;
assert.equal(version, '7.0.2');
facts.typescript = version;
const compiler = path.join(consumer, 'node_modules/typescript/bin/tsc');
const strict = { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext',
  strict: true, exactOptionalPropertyTypes: true, skipLibCheck: false };
const lastJson = stdout => JSON.parse(stdout.trim().split('\n').at(-1));

async function compile(kind, options, files) {
  const config = path.join(output, `tsconfig-${kind}.json`);
  await fs.writeFile(config, JSON.stringify({ compilerOptions: { ...strict, ...options }, files }, null, 2));
  await checked(kind + '-compile', [compiler, '-p', config, '--pretty', 'false']);
}

if (!host) {
  if (profile === 'core') {
    await fs.copyFile(coreExample, path.join(output, 'public-core.ts'));
    await fs.copyFile(new URL('core-types.ts', runtimeFixtures), path.join(output, 'core-types.ts'));
    await compile('portable-core', { lib: ['ES2022'], types: [], outDir: './core-out' }, ['public-core.ts', 'core-types.ts']);
  }
  // Check both the actual load and its transitive imports with no ambient renderer.
  const guardedLoad = `
    import assert from 'node:assert/strict';
    import { registerHooks, builtinModules } from 'node:module';
    const loaded = [], loadedFiles = [];
    const native = new Set(builtinModules);
    registerHooks({ resolve(specifier, context, next) {
      loaded.push(specifier);
      if ((specifier === 'typebox' || specifier.startsWith('typebox/')) && !context.parentURL?.includes('/@aotui/core/dist/'))
        throw new Error('Optional schema dependency outside Core: ' + specifier);
      if (specifier.startsWith('@aotui/runtime') || /^(?:preact|linkedom|zod)(?:\\/|$)/.test(specifier) ||
          specifier.startsWith('node:') || native.has(specifier)) throw new Error('Unexpected import: ' + specifier);
      const resolved = next(specifier, context);
      if (resolved?.url) loadedFiles.push(resolved.url);
      return resolved;
    } });
    assert.equal(typeof globalThis.document, 'undefined');
    const actual = await import(process.argv[1]);
    assert.equal(typeof globalThis.document, 'undefined');
    let definedViewType = false, builtApp = false;
    if (${profile !== 'core'}) {
      const WorkItem = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
      const Board = actual.defineViewType({
        name: 'Board',
        multiplicity: 'single',
        tools: {
          pick: {
            description: 'Select one item.',
            inputSchema: { type: 'object', properties: { item: WorkItem }, required: ['item'] },
            execute: () => ({ success: true }),
          },
        },
      });
      definedViewType = Board.tools.pick.inputSchema.properties.item.type === 'object' &&
        !Object.hasOwn(Board.tools.pick.inputSchema.properties.item, 'x-aotui-ref-kind');
      const rejectedFrame = { code: 'SNAPSHOT_INVALID', path: '$.frame' };
      assert.throws(() => Board.frame({ body: 'Record', refs: [] }), rejectedFrame);
      assert.throws(() => Board.frame(() => ({ body: 'Record', refs: [] })), rejectedFrame);
      const factory = actual.createApp({ app_name: 'consumer_check', initialize(app) { app.defineViewTypes([Board]); } });
      assert.deepEqual(Object.keys(factory).sort(), ['app_name', 'connect']);
      builtApp = factory.app_name === 'consumer_check' && typeof factory.connect === 'function';
    }
    console.log(JSON.stringify({ loaded, loadedFiles, definedViewType, builtApp, core: actual.coreFixtureFacts,
      exports: Object.keys(actual).sort() }));`;
  const specifier = profile === 'core' ? pathToFileURL(path.join(output, 'core-out/public-core.js')).href
    : '@aotui/sdk';
  facts.load = lastJson(await checked(`${profile}-load`, ['--input-type=module', '--eval', guardedLoad, specifier]));
  if (profile !== 'core') {
    const forbiddenUrls = facts.load.loadedFiles.filter(url =>
      /\/@aotui\/core\/dist\/host\b|\/@aotui\/core\/dist\/(?:invocation\/(?:app-interaction|snapshot-sampling)|snapshot\/store)|\/node_modules\/acorn\//.test(url) ||
      /\/node_modules\/(?:preact|linkedom|zod)\//.test(url));
    assert.deepEqual(forbiddenUrls, [], `Forbidden transitive files loaded for ${profile}: ${JSON.stringify(forbiddenUrls)}`);
  }
  if (profile === 'core') {
    const { changes, activeInvocations, leases } = facts.load.core;
    assert.deepEqual(changes, ['first.md: Guide v1', 'second.md: Guide v2']);
    assert.deepEqual([activeInvocations, leases], [0, 0]);
  } else {
    assert.equal(facts.load.definedViewType, true);
    assert.equal(facts.load.builtApp, true);
    assert.deepEqual(facts.load.exports, ['createApp', 'defineViewType']);
    await fs.copyFile(new URL('../../type-tests/canonical-declarations.ts', import.meta.url), path.join(output, 'canonical-declarations.ts'));
    await compile(`${profile}-canonical-declarations`, {
      lib: ['ES2022', 'DOM'], types: [], declaration: true, emitDeclarationOnly: true, outDir: './canonical-out',
    }, ['canonical-declarations.ts']);
    const readme = await stageReadmeExample(sdkRoot, 'ts', 'readme-app.ts');
    const viewTypes = await stageReadmeExample(sdkRoot, 'ts', 'readme-view-types.ts', 2);
    const refs = await stageReadmeExample(sdkRoot, 'ts', 'readme-refs.ts', 3);
    await compile(`${profile}-readme`, {
      lib: ['ES2022', 'DOM'], types: [], declaration: true, rootDir: './readme-src', outDir: './readme-out',
    }, [readme, viewTypes, refs]);
    const app = path.join(output, 'app');
    await fs.mkdir(app, { recursive: true });
    const names = ['author-plain.ts', 'files.ts', 'file-io.mjs', 'file-io.d.mts'];
    for (const name of names) await fs.copyFile(path.join(sdkRoot, 'examples', 'files', name), path.join(app, name));
    const sdk = JSON.parse(await fs.readFile(path.join(sdkRoot, 'package.json'), 'utf8'));
    const metadata = { name: 'aotui-delivered-files', version: '0.1.0', type: 'module',
      main: './dist/author-plain.js', types: './dist/author-plain.d.ts',
      files: ['dist', 'aoapp.json'], aotui: { app_name: 'delivered_files' }, dependencies: { [sdk.name]: sdk.version } };
    await fs.writeFile(path.join(app, 'package.json'), JSON.stringify(metadata, null, 2));
    const config = path.join(app, 'tsconfig.json');
    await fs.writeFile(config, JSON.stringify({ compilerOptions: { ...strict, lib: ['ES2022', 'DOM'],
      types: [], outDir: './dist', rootDir: '.', declaration: true, allowJs: true }, files: names }));
    await checked(`${profile}-compile`, [compiler, '-p', config, '--pretty', 'false']);
    await checked(`${profile}-manifest`, [app], path.join(consumer, 'node_modules/.bin/generate-aoapp'));
    facts.manifest = JSON.parse(await fs.readFile(path.join(app, 'aoapp.json'), 'utf8'));
    assert.equal(facts.manifest.app_name, 'delivered_files');
    assert.equal(facts.manifest.entry.main, metadata.main);
    assert.equal(Object.hasOwn(facts.manifest, 'toolAuthoringProtocol'), false);
    assert.equal(Object.hasOwn(facts.manifest, 'appLifecycleSupport'), false);
    const [archive] = JSON.parse(await checked(`${profile}-pack`, ['pack', '--json', '--ignore-scripts', '--pack-destination', output, app], 'npm'));
    const file = path.join(output, archive.filename);
    facts.artifact = { file, sha256: createHash('sha256').update(await fs.readFile(file)).digest('hex'), dependencies: metadata.dependencies };
    const behavior = await fs.mkdtemp(path.join(output, 'author-behavior-'));
    // The test host needs Core. Resolve the installed SDK's dependency without requiring hoisting in the author project.
    const sdkEntry = pathToFileURL(await fs.realpath(path.join(sdkRoot, 'dist/index.js'))).href;
    const coreEntry = lastJson(await checked(`${profile}-resolve-test-host`, ['--experimental-import-meta-resolve', '--input-type=module',
      '--eval', "console.log(JSON.stringify(import.meta.resolve('@aotui/core/host', process.argv[1])))", sdkEntry]));
    const hostDependencies = path.join(behavior, 'node_modules/@aotui');
    await fs.mkdir(hostDependencies, { recursive: true });
    await fs.symlink(fileURLToPath(new URL('..', coreEntry)), path.join(hostDependencies, 'core'), 'dir');
    const unpacked = path.join(behavior, 'unpacked-files');
    await fs.mkdir(unpacked);
    await checked(`${profile}-extract`, ['-xf', file, '-C', unpacked], 'tar');
    await fs.cp(sdkRoot, path.join(behavior, 'sdk-copy'), { recursive: true });
    await fs.copyFile(new URL('static-tool-cases.mjs', sdkFixtures), path.join(behavior, 'static-tool-cases.mjs'));
    const runtimeExample = path.join(behavior, 'runtime-files');
    await fs.mkdir(runtimeExample);
    for (const name of ['app.mts', 'package.json']) {
      await fs.copyFile(new URL(`../../../runtime/examples/files/${name}`, import.meta.url), path.join(runtimeExample, name));
    }
    const exercise = path.join(behavior, 'verify-author-files.mjs');
    await fs.copyFile(new URL('verify-author-files.mjs', import.meta.url), exercise);
    facts.authorBehavior = lastJson(await checked(`${profile}-behavior`, [exercise]));
  }
  facts.passed = true;
  await fs.writeFile(evidence, JSON.stringify(facts, null, 2) + '\n');
  process.exit(0);
}

await stageFixtures(sdkFixtures, ['work-items.ts', 'work-items-plain.ts', 'worker-app-contracts.mjs']);
await fs.copyFile(coreExample, path.join(output, 'public-core.ts'));
await compile('core', { lib: ['ES2022'], types: ['node'], outDir: './core-out' },
  ['public-core.ts', 'work-items-plain.ts']);

await fs.writeFile(path.join(output, 'host-turn-contract.ts'), `
import type { AppObservation, IDesktop, IKernel, RunningApp, Turn } from '@aotui/runtime';
import { createAppInteraction, createHostedAppInteraction, createSnapshotCore } from '@aotui/core/host';
// @ts-expect-error The per-sample owner is retired from Runtime.
import type { AppSnapshot as RuntimeSnapshot } from '@aotui/runtime';
// @ts-expect-error The per-sample owner is also retired from Core.
import type { AppSnapshot as CoreSnapshot } from '@aotui/core';
// @ts-expect-error Trusted Hosts select individual operations at adoption.
import type { AppInteractionPolicy as RetiredPolicy } from '@aotui/core/host';

export async function configure(kernel: IKernel) {
  // @ts-expect-error Even an undefined policy factory is rejected at the Desktop boundary.
  await kernel.createDesktop({ policyForApp: undefined });
  const desktop = await kernel.createDesktop();
  // @ts-expect-error Open options only carry the original registration.
  await desktop.openApp('files', { policy: undefined });
  const identity = { appId: 'files', instanceId: 'run' };
  const { store } = createSnapshotCore(identity);
  const config = { ...identity, canExposeTools: () => false,
    execution: { retain: () => ({ execution: { resolve: () => null }, retainExecution: () => () => undefined, release() {} }) },
  };
  const interaction = createAppInteraction(store, config);
  // @ts-expect-error A bound Core receipt lookup needs an original Turn.
  await interaction.readReceipt('caller-local-id');
  createHostedAppInteraction(store, config);
  // @ts-expect-error Older settings cannot silently bypass checks at either Core boundary.
  createAppInteraction(store, { ...config, policy: undefined });
  // @ts-expect-error Hosted sampling has the same configuration boundary.
  createHostedAppInteraction(store, { ...config, policy: undefined });
}

export async function useTurn(desktop: IDesktop, app: RunningApp) {
  const turn: Turn<RunningApp> = desktop.beginTurn();
  try {
    const locator = { turnId: turn.id, invocationId: 'caller-local-id' };
    await app.readReceipt(locator);
    await desktop.readReceipt({ appId: app.appId, instanceId: app.instanceId, ...locator });
    desktop.ownsTurn(turn);
    // @ts-expect-error A previous three-field locator omits the original Turn.
    await desktop.readReceipt({ appId: app.appId, instanceId: app.instanceId, invocationId: locator.invocationId });
    // @ts-expect-error An ID string cannot identify a bound Runtime receipt.
    await app.readReceipt(locator.invocationId);
    // @ts-expect-error Runtime extends ownership through the original object.
    desktop.getTurnScope(turn);
    // @ts-expect-error RunningApp provides previews, and only a Preparing Turn observes.
    await app.observe();
    const observed = await turn.observe([app]);
    if (observed.status !== 'observed') return;
    const [result] = observed.apps;
    if (!result || result.status !== 'observed') return;
    const observation: AppObservation = result.observation;
    // @ts-expect-error The observation has no public sample ID.
    observation.id;
    // @ts-expect-error The observation has no independently releasable owner.
    observation.release();
    const selection = { apps: [{ appId: observation.appId, instanceId: observation.instanceId,
      views: observation.views.map(({ id }) => ({ viewId: id, toolIds: [] })), refs: [], closeViewIds: [] }] };
    // @ts-expect-error Adoption belongs to the original Preparing Turn.
    desktop.adoptTurn(selection);
    const adopted = turn.adopt(selection);
    if (adopted.status === 'adopted') {
      // @ts-expect-error Adoption returns cleanup issues and keeps the same Turn.
      adopted.turn;
      return turn.isCurrent;
    }
  } finally { turn.release(); }
}
`);
await compile('host-turn-contract', { lib: ['ES2022'], types: ['node'], noEmit: true }, ['host-turn-contract.ts']);

// Install a second physical copy of the delivered SDK and Core for the descriptor and diagnostic checks.
const sdkCopy = path.join(consumer, 'node_modules/@aotui/sdk-copy');
const realSdk = await fs.realpath(sdkRoot);
await fs.cp(realSdk, sdkCopy, { recursive: true });
const realCore = await fs.realpath(path.join(consumer, 'node_modules/@aotui/core'));
await fs.mkdir(path.join(sdkCopy, 'node_modules/@aotui'), { recursive: true });
await fs.cp(realCore, path.join(sdkCopy, 'node_modules/@aotui/core'), { recursive: true });
await stageFixtures(sdkFixtures, ['file-app.ts', 'file-tools.ts', 'ref-app.ts', 'source-host.mjs', 'assembly-consumer.mjs',
  'sdk-copies.ts', 'ref-prompt-app.ts', 'ref-prompt-consumer.mjs', 'scripted-provider-turn.mjs']);
await stageFixtures(runtimeFixtures, ['managed-host.ts', 'managed-host-app.mjs']);
await stageReadmeExample(runtimeRoot, 'js', 'readme-host.mjs');
await compile('full', { lib: ['ES2022'], types: ['node'], outDir: './full-out' },
  ['file-app.ts', 'ref-app.ts', 'ref-prompt-app.ts', 'sdk-copies.ts', 'managed-host.ts']);
const readmeSource = await stageReadmeExample(sdkRoot, 'ts', 'app.ts');
await compile('readme-notes', { lib: ['ES2022', 'DOM'], types: [], rootDir: './readme-src', outDir: './readme-notes/dist' }, [readmeSource]);
const readmeApp = path.join(output, 'readme-notes');
await fs.writeFile(path.join(readmeApp, 'package.json'), JSON.stringify({ name: 'aotui-readme-notes',
  version: '0.1.0', type: 'module', main: './dist/app.js', aotui: { app_name: 'notes' } }));
await checked('readme-manifest', [readmeApp], path.join(consumer, 'node_modules/.bin/generate-aoapp'));
const readme = await checked('readme-execution', [path.join(output, 'readme-host.mjs'), readmeApp]);
const note = lastJson(readme);
assert.deepEqual([note.before, note.after], ['Draft', 'Reviewed']);
assert.equal(note.receipt.invocationId, 'edit-1');
assert.equal(note.receipt.status, 'completed');
assert.equal(note.receipt.result.success, true);
assert.equal(note.resourcesReleased, true);
facts.readmeNote = note;

facts.workerApps = lastJson(await checked('worker-execution', ['--experimental-import-meta-resolve', path.join(output, 'worker-app-contracts.mjs')]));
const app = path.join(output, 'source-host-app');
await fs.mkdir(app, { recursive: true });
await fs.writeFile(path.join(app, 'index.mjs'), "import { workItemsApp } from '../core-out/work-items-plain.js';\nexport default workItemsApp('work_items');\n");
await fs.writeFile(path.join(app, 'aoapp.json'), JSON.stringify({
  app_name: 'work_items', version: '0.1.0', entry: { main: './index.mjs' },
}));
const { receipt, workspace } = lastJson(await checked('source-host-execution', [path.join(output, 'source-host.mjs'), app]));
assert.equal(receipt.outcomeStatus, 'succeeded');
assert.match(workspace, /Inspections: 1\b/);
assert.match(workspace, /"selected":null/);
assert.doesNotMatch(JSON.stringify(receipt), /Inspections:/);
facts.sourceHost = { receipt, workspace, resourcesReleased: true };

const assemblyApp = path.join(output, 'assembly-host-app');
await fs.mkdir(assemblyApp, { recursive: true });
await fs.writeFile(path.join(assemblyApp, 'index.mjs'), "import { workItemsApp } from '../core-out/work-items-plain.js';\nexport default workItemsApp('work_items');\n");
await fs.writeFile(path.join(assemblyApp, 'aoapp.json'), JSON.stringify({
  app_name: 'work_items', version: '0.1.0', entry: { main: './index.mjs' },
}));
const assembly = await checked('assembly-provider-execution', [
  '--experimental-import-meta-resolve', path.join(output, 'assembly-consumer.mjs'), assemblyApp,
]);
facts.assembly = lastJson(assembly);

const refPrompt = await checked('ref-prompt-provider-execution', [
  path.join(output, 'ref-prompt-consumer.mjs'), '--assert-list-words',
]);
facts.refPrompt = lastJson(refPrompt);

facts.passed = true;
await fs.writeFile(evidence, JSON.stringify(facts, null, 2) + '\n');
console.log(`Installed packages (${profile}): strict TypeScript ${version}, pure Core and real Worker scenarios passed.`);
