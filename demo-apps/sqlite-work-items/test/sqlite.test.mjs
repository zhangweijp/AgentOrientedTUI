import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import * as producer from '@aotui/core/producer';
import { bindAuthor } from '../../../sdk/tests/fixtures/static-tool-cases.mjs';
import app from '../dist/index.js';
import { openSqlite } from '../dist/sqlite.js';

const execute = promisify(execFile);

test('an already stopped App cannot start SQLite', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'aotui-sqlite-stopped-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const signal = AbortSignal.abort();
    const sqlite = openSqlite(join(dir, 'unused.sqlite'), join(dir, 'missing-sqlite'), signal);
    assert.deepEqual(await sqlite.query('ro', 'SELECT 1;'), {
        started: false, issue: { code: 'SQLITE_CANCELLED', message: 'The App is closing.' },
    });
});

test('cancels through the App signal and waits until the SQLite child closes', { timeout: 8_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'aotui-sqlite-signal-'));
    const executable = join(dir, 'sqlite-fixture.cjs');
    const started = join(dir, 'started');
    const stopped = join(dir, 'stopped');
    const release = join(dir, 'release');
    const app = new AbortController();
    const sqlite = openSqlite(join(dir, 'unused.sqlite'), executable, app.signal);
    t.after(async () => {
        await writeFile(release, '');
        await sqlite.close();
        await rm(dir, { recursive: true, force: true });
    });

    await writeFile(executable, `#!/usr/bin/env node
const { existsSync, writeFileSync } = require('node:fs');
process.on('SIGTERM', () => writeFileSync(${JSON.stringify(stopped)}, ''));
writeFileSync(${JSON.stringify(started)}, '');
setInterval(() => {
    if (existsSync(${JSON.stringify(release)})) process.exit(0);
}, 10);
`, { mode: 0o700 });

    async function waitFor(path) {
        const deadline = Date.now() + 2_000;
        while (!existsSync(path) && Date.now() < deadline) await delay(10);
        assert.equal(existsSync(path), true, 'Missing barrier ' + path);
    }

    const query = sqlite.query('ro', 'SELECT 1;');
    await waitFor(started);
    app.abort();
    await waitFor(stopped);
    let closed = false;
    const close = sqlite.close().then(() => { closed = true; });
    await delay(10);
    assert.equal(closed, false);
    await writeFile(release, '');

    assert.deepEqual(await query, {
        started: true, issue: { code: 'SQLITE_CANCELLED', message: 'The SQLite command was cancelled.' },
    });
    await close;
    assert.equal(closed, true);
});

test('binds updates and close to the opened work item and checks SQLite revisions', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'aotui-work-item-'));
    const databasePath = join(dir, 'work items.sqlite');
    const sqliteExecutable = process.env.AOTUI_TEST_SQLITE;
    const run = bindAuthor(producer, { appId: app.app_name, launchConfig: {
        databasePath, ...(sqliteExecutable ? { sqliteExecutable } : {}),
    } });
    const retained = [];
    t.after(async () => {
        for (const table of retained) table.release();
        await run.close();
        await rm(dir, { recursive: true, force: true });
    });

    async function sql(statement) {
        const { stdout } = await execute(sqliteExecutable ?? 'sqlite3', ['-batch', '-bail', '-json', '-init', devNull, databasePath, statement]);
        return stdout ? JSON.parse(stdout) : [];
    }

    await sql(await readFile(new URL('../work-items.sql', import.meta.url), 'utf8'));
    await app.initialize(run.context);
    function capture() {
        const publication = run.projection.nextPublication();
        assert.ok('draft' in publication, JSON.stringify(publication));
        const { views, tools, refs } = publication.draft;
        const table = run.registry.retainExecution();
        retained.push(table);
        const view = id => views.find(view => view.id === id);
        const ref = id => Object.values(refs).find(ref => ref.id === id);
        return {
            view, ref,
            call(viewId, name, input) {
                const tool = Object.values(tools).find(tool => tool.name === name);
                return table.invokeTypeTool(tool, { viewId, viewInstanceId: view(viewId).viewInstanceId }, input);
            },
            close: viewId => table.closeView(viewId, view(viewId).viewInstanceId),
        };
    }

    function expectSuccess(receipt) {
        assert.equal(receipt.status, 'completed');
        assert.deepEqual({ ...receipt.result }, { success: true });
    }

    const list = capture();
    const items = list.ref('items');
    assert.equal(items.itemType, 'WorkItem');
    assert.equal(Object.hasOwn(items, 'refType'), false);
    const [first, second] = items.target.payload;
    expectSuccess(await list.call('items', 'open_item', { item: first }));
    const former = capture();
    assert.equal(former.view('detail').canClose, true);
    expectSuccess(await list.call('items', 'open_item', { item: second }));
    assert.equal((await former.close('detail')).issue.code, 'VIEW_INSTANCE_REVOKED');

    const current = capture();
    assert.equal(current.ref('current').refType, 'WorkItem');
    assert.equal((await current.call('detail', 'set_status', { item: first, status: 'done' })).result.error.code, 'WORK_ITEM_NOT_SELECTED');
    await sql('UPDATE work_items SET revision = revision + 1 WHERE id = 102;');
    assert.equal((await current.call('detail', 'set_status', { item: second, status: 'done' })).result.error.code, 'VERSION_CONFLICT');
    expectSuccess(await current.call('items', 'refresh', {}));
    const refreshed = capture();
    const updated = await refreshed.call('detail', 'set_status', { item: refreshed.ref('current').target.payload, status: 'done' });
    assert.deepEqual(JSON.parse(JSON.stringify(updated.result)), { success: true, data: { written: true, refreshed: true } });
    assert.deepEqual(await sql('SELECT status, revision FROM work_items WHERE id = 102;'), [{ status: 'done', revision: 2 }]);
    expectSuccess(await refreshed.close('detail'));
    assert.equal(capture().view('detail'), undefined);
});
