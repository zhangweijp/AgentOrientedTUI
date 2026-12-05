import assert from 'node:assert/strict';
import { link, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createApp } from '@aotui/sdk';
import { SNAPSHOT_SCHEMA_VERSION, createAppInteraction, createSnapshotCore, createTurnCoordinator } from '@aotui/core/host';
import { bindAuthor } from './static-tool-cases.mjs';
import Files from './unpacked-files/package/dist/author-plain.js';
import FaultFiles from './runtime-files/app.mts';
import Notes from '../readme-out/readme-app.js';
import { defineViewType as defineCopiedViewType } from './sdk-copy/dist/index.js';

async function exercise(factory, launchConfig, run) {
  const appId = factory.app_name;
  const identity = { appId, instanceId: 'installed-app' };
  const local = bindAuthor({ ...identity, launchConfig });
  const core = createSnapshotCore(identity);
  const turns = createTurnCoordinator();
  let first = true;
  const interaction = createAppInteraction(core.store, {
    ...identity,
    execution: { retain() {
      const execution = { resolve: source => ({ execute({ effectiveArgs }, original) {
        return source.kind === 'closeView' ? local.closeView(source.viewType, source.receiver, original)
          : local.invokeTool(source.tool, source.receiver, effectiveArgs, original);
      } }) };
      return { execution, retainExecution: () => () => {}, release() {} };
    } },
  });

  async function capture(turn) {
    const sample = local.sample();
    const delivery = sample.failure
      ? core.committer.reportPrepareFailure(sample.failure)
      : core.committer.accept({ schemaVersion: SNAPSHOT_SCHEMA_VERSION, ...sample.draft }, first ? local.viewTypes() : undefined);
    if (delivery.status !== 'rejected') first = false;
    const result = await turn.observe([interaction]);
    return result.status === 'observed' ? result.apps[0] : result;
  }
  async function observe() {
    const turn = turns.beginTurn();
    try { return await capture(turn); }
    finally { assert.deepEqual(turn.release(), []); }
  }
  async function adopt() {
    const turn = turns.beginTurn();
    try {
      const observed = await capture(turn);
      assert.equal(observed.status, 'observed', JSON.stringify(observed));
      const { observation: snapshot } = observed;
      const adopted = turn.adopt({ apps: [{
        appId: snapshot.appId,
        instanceId: snapshot.instanceId,
        views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })),
        closeViewIds: snapshot.views.filter(view => view.canClose).map(view => view.id),
      }] });
      assert.equal(adopted.status, 'adopted', JSON.stringify(adopted));
      assert.deepEqual(adopted.cleanupIssues, []);
      return {
        snapshot, turn,
        tool(name, invocationId, args, viewId, refSlots) {
          const tool = snapshot.tools.find(candidate => candidate.name === name);
          assert.ok(tool, 'Expected tool ' + name);
          if (viewId === undefined) {
            assert.equal(tool.multiplicity, 'single', 'Choose the receiving page for ' + name);
            const receivers = snapshot.views.filter(view => view.toolIds.includes(tool.id));
            assert.equal(receivers.length, 1);
            viewId = receivers[0].id;
          }
          return turn.invoke({ kind: 'tool', appId, invocationId, toolId: tool.id, viewId, args,
            ...(refSlots === undefined ? {} : { refSlots }) });
        },
        close(viewId, invocationId) { return turn.invoke({ kind: 'closeView', appId, invocationId, viewId }); },
        ref(viewId, key) { return appId + '.' + viewId + '.' + key; },
      };
    } finally { if (!turn.isCurrent) assert.deepEqual(turn.release(), []); }
  }

  try {
    await local.open(factory);
    return await run({ adopt, observe, readReceipt: interaction.readReceipt });
  } finally {
    assert.deepEqual(turns.close(), []);
    core.lifecycle.stop();
    interaction.close();
    await interaction.whenClosed();
    local.stop();
    const closed = await local.close();
    assert.equal(closed.status, 'done', JSON.stringify(closed));
    assert.ok(['completed', 'not-required'].includes(closed.cleanup.status), JSON.stringify(closed));
    assert.equal(core.store.inspect().activeHolds, 0);
    core.lifecycle.dispose();
  }
}

function completed(receipt, success = true) {
  assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
  assert.equal(receipt.admitted, true);
  assert.equal(receipt.result.success, success, JSON.stringify(receipt));
  return receipt.result;
}

function named(snapshot, name) {
  const view = snapshot.views.find(view => view.name === name);
  assert.ok(view, 'Expected View ' + name);
  return view;
}

async function openBoth(adopt) {
  const root = await adopt();
  assert.equal(root.snapshot.views.length, 1);
  assert.equal(root.snapshot.tools.some(tool => tool.name === 'edit'), false);
  const outside = completed(await root.tool('open_file', 'outside-folder', { name: '../A.txt' }), false);
  assert.equal(outside.error.code, 'FILE_UNAVAILABLE');
  const invalid = completed(await root.tool('open_file', 'invalid-utf8', { name: 'invalid.txt' }), false);
  assert.equal(invalid.error.code, 'FILE_UNAVAILABLE');
  for (const name of ['A.txt', 'B.txt']) completed(await root.tool('open_file', 'open-' + name, { name }));
  assert.deepEqual(root.turn.release(), []);
  const opened = await adopt();
  assert.equal(opened.snapshot.tools.filter(tool => tool.name === 'edit').length, 1);
  return opened;
}

const root = await mkdtemp(join(tmpdir(), 'aotui-installed-authors-'));
try {
  const pathA = join(root, 'A.txt');
  const pathB = join(root, 'B.txt');
  await writeFile(pathA, 'Original A');
  await writeFile(pathB, 'Original B');
  await writeFile(join(root, 'invalid.txt'), Buffer.from([0xff]));

  const notes = await exercise(Notes, undefined, async ({ adopt }) => {
    const before = await adopt();
    assert.equal(before.snapshot.views[0].id, 'note');
    completed(await before.tool('edit', 'edit-note', { text: 'Reviewed' }));
    assert.deepEqual(before.turn.release(), []);
    const after = await adopt();
    assert.equal(before.snapshot.views[0].body, 'Draft');
    assert.equal(after.snapshot.views[0].body, 'Reviewed');
    return after.snapshot.views[0].body;
  });
  const copiedType = defineCopiedViewType()({
    name: 'Panel', multiplicity: 'single',
    tools: {
      read: { description: 'Read the original Context.', execute: ({ context }) => ({ success: true, data: context }) },
    },
  });
  const copy = createApp({
    app_name: 'copied_type',
    initialize(app) {
      app.defineViewTypes([copiedType]);
      const data = { text: 'Original' };
      const first = app.publish(() => [copiedType.frame({ body: data.text, context: data })]);
      assert.equal(first.ok, true);
      data.text = 'Modified';
    },
  });
  const sameVersionCopy = await exercise(copy, undefined, async ({ adopt }) => {
    const first = await adopt();
    const result = completed(await first.tool('read', 'read-copy', {}));
    assert.equal(result.data.text, 'Original');
    return true;
  });

  const files = await exercise(Files, { folder: root }, async ({ adopt, readReceipt }) => {
    const opened = await openBoth(adopt);
    const a = named(opened.snapshot, 'A.txt'), b = named(opened.snapshot, 'B.txt');
    assert.notEqual(a.id, b.id);
    const originalA = opened.ref(a.id, 'content');
    const encoding = await opened.tool('edit', 'malformed-text', { text: '\ud800' }, b.id);
    assert.equal(encoding.status, 'rejected');
    assert.equal(encoding.admitted, false);
    assert.equal(encoding.issue.code, 'INVOCATION_INVALID');
    assert.equal(await readFile(pathB, 'utf8'), 'Original B');
    completed(await opened.tool('disable_a', 'disable-a', {}));
    const revoked = completed(await opened.tool('edit', 'read-only', { text: 'Rejected write' }, a.id), false);
    assert.equal(revoked.error.code, 'FILE_READ_ONLY');
    assert.equal(await readFile(pathA, 'utf8'), 'Original A');

    completed(await opened.close(a.id, 'close-a'));
    const reopened = completed(await opened.tool('open_file', 'reopen-a', { name: 'A.txt' }));
    assert.notEqual(reopened.data.view_id, a.id);
    const stale = await opened.tool('edit', 'stale-opening', { text: 'Rejected write' }, a.id);
    assert.equal(stale.status, 'rejected');
    assert.equal(stale.admitted, true);
    assert.equal(stale.issue.code, 'VIEW_INSTANCE_REVOKED');

    const copied = await opened.tool('edit', 'copy-a-to-b', { text: originalA }, b.id, ['text']);
    completed(copied);
    const duplicate = await opened.tool('edit', 'copy-a-to-b', { text: originalA }, b.id, ['text']);
    assert.equal(duplicate.admitted, false);
    assert.equal(duplicate.issue.code, 'INVOCATION_ALREADY_ADMITTED');
    assert.deepEqual(await readReceipt({ turnId: opened.turn.id, invocationId: 'copy-a-to-b' }), copied);
    assert.equal(await readFile(pathB, 'utf8'), 'Original A');
    assert.equal(await readFile(pathA, 'utf8'), 'Original A');
    const outdated = completed(await opened.tool('edit', 'old-version', { text: 'Rejected write' }, b.id), false);
    assert.equal(outdated.error.code, 'FILE_CHANGED');

    assert.deepEqual(opened.turn.release(), []);
    const current = await adopt();
    const external = join(root, 'replacement');
    await writeFile(external, 'Original A');
    await rename(external, pathB);
    const conflict = completed(await current.tool('edit', 'replaced-file', { text: 'Rejected write' }, b.id), false);
    assert.equal(conflict.error.code, 'FILE_CHANGED');
    assert.equal(await readFile(pathB, 'utf8'), 'Original A');

    await rename(pathB, external);
    const missing = completed(await current.tool('edit', 'removed-file', { text: 'Rejected write' }, b.id), false);
    assert.equal(missing.error.code, 'FILE_UNAVAILABLE');
    await assert.rejects(readFile(pathB), { code: 'ENOENT' });
    await symlink(pathA, pathB, 'file');
    const symbolic = completed(await current.tool('edit', 'replaced-with-symlink', { text: 'Rejected write' }, b.id), false);
    assert.equal(symbolic.error.code, 'FILE_UNAVAILABLE');
    assert.equal(await readFile(pathA, 'utf8'), 'Original A');
    await rm(pathB);
    await rename(external, pathB);

    const aliasPath = join(root, 'alias-of-a.txt');
    await link(pathA, aliasPath);
    completed(await current.tool('open_file', 'open-hard-link', { name: 'alias-of-a.txt' }));
    assert.deepEqual(current.turn.release(), []);
    const withAlias = await adopt();
    const alias = named(withAlias.snapshot, 'alias-of-a.txt');
    const shared = completed(await withAlias.tool('edit', 'rejected-hard-link', { text: 'Rejected write' }, alias.id), false);
    assert.equal(shared.error.code, 'FILE_SHARED');
    assert.equal(await readFile(pathA, 'utf8'), 'Original A');
    await rm(aliasPath);
    const writes = (await readFile(join(root, 'writes.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].name, 'B.txt');
    return { refusedBusinessWrite: revoked.error.code, oldOpening: stale.issue.code, conflict: conflict.error.code,
      encoding: encoding.issue.code, shared: shared.error.code, writes: writes.length };
  });

  const failure = await exercise(FaultFiles, { folder: root, traceProjection: true }, async ({ adopt, observe, readReceipt }) => {
    const opened = await openBoth(adopt);
    const b = named(opened.snapshot, 'B.txt');
    const expected = opened.ref(b.id, 'text');
    const expectedSlot = ['expected'];
    const encoding = await opened.tool('edit', 'malformed-text', { text: '\ud800', expected }, b.id, expectedSlot);
    assert.equal(encoding.status, 'rejected');
    assert.equal(encoding.admitted, false);
    assert.equal(encoding.issue.code, 'INVOCATION_INVALID');
    assert.equal(await readFile(pathB, 'utf8'), 'Original A');
    const aliasPath = join(root, 'alias-of-b.txt');
    await link(pathB, aliasPath);
    const shared = completed(await opened.tool('edit', 'rejected-hard-link', { text: 'Rejected write', expected }, b.id, expectedSlot), false);
    assert.equal(shared.error.code, 'FILE_SHARED');
    assert.equal(await readFile(pathB, 'utf8'), 'Original A');
    await rm(aliasPath);
    completed(await opened.tool('open_file', 'refresh-original', { name: 'B.txt' }));
    assert.deepEqual(opened.turn.release(), []);
    const ready = await adopt();
    const marker = join(root, '.fail-file-view');
    await writeFile(marker, '');
    const receipt = await ready.tool('edit', 'write-then-fail', { text: 'Saved despite render error', expected: ready.ref(b.id, 'text') }, b.id, expectedSlot);
    const result = completed(receipt);
    assert.equal(result.data.saved, true);
    assert.equal(result.data.projection, 'SNAPSHOT_INVALID');
    assert.equal(await readFile(pathB, 'utf8'), 'Saved despite render error');
    assert.deepEqual(ready.turn.release(), []);
    const failed = await observe();
    assert.equal(failed.status, 'rejected');
    assert.equal(failed.issue.code, 'SNAPSHOT_INVALID');
    assert.deepEqual(await readReceipt({ turnId: ready.turn.id, invocationId: 'write-then-fail' }), receipt);

    await rm(marker);
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const sampled = await observe();
      if (sampled.status === 'observed') {
        assert.match(named(sampled.observation, 'B.txt').body, /Saved despite render error/);
        const writes = (await readFile(join(root, 'edits.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
        assert.deepEqual(writes, [{ name: 'B.txt', text: 'Saved despite render error' }]);
        return { saved: true, projectionError: result.data.projection, recovered: true };
      }
      await setTimeout(10);
    }
    assert.fail('The App did not republish after the projection fault was repaired');
  });

  console.log(JSON.stringify({ notes, sameVersionCopy, files, failure }));
} finally { await rm(root, { recursive: true, force: true }); }
