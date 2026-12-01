import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, rename, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDesktopId, createRuntime, readAppManifest } from '@aotui/runtime';

const execute = promisify(execFile);
const appDir = fileURLToPath(new URL('../', import.meta.url));
const sqlite = process.env.AOTUI_TEST_SQLITE ?? 'sqlite3';
const shellQuote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";

async function fixture(t, timeoutMs = 5_000) {
    const dir = await mkdtemp(join(tmpdir(), 'aotui-sqlite-'));
    const db = join(dir, 'work # items.sqlite');
    const executable = join(dir, 'sqlite-fixture');
    const trace = join(dir, 'commands');
    const gate = join(dir, 'hold-select');
    const started = join(dir, 'started');
    const heldOutput = join(dir, 'held-output.json');
    const runtime = createRuntime({ worker: { maxWorkers: 1, timeoutMs } });
    let lock;
    let lockClosed;
    let ownedPid;

    async function commands() {
        const log = await readFile(trace, 'utf8');
        return log.trim().split('\n').map(line => line.split(' '));
    }

    function unlock() {
        if (lock && !lock.stdin.destroyed && !lock.stdin.writableEnded) lock.stdin.end('ROLLBACK;\n');
        return lockClosed;
    }

    t.after(async () => {
        await unlock();
        if (ownedPid && alive(ownedPid)) {
            try { process.kill(ownedPid, 'SIGKILL'); }
            catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
        await runtime.beginClose().completion;
        await rm(dir, { recursive: true, force: true });
    });

    async function sql(statement) {
        const { stdout } = await execute(sqlite, ['-batch', '-bail', '-json', '-init', devNull, db, statement]);
        return stdout.trim() ? JSON.parse(stdout) : [];
    }
    await sql(await readFile(join(appDir, 'work-items.sql'), 'utf8'));
    // Test-only wrapper records argv class and execs the real CLI in the same PID.
    // An independent SQLite transaction holds the read when the gate is present.
    await writeFile(executable, `#!/bin/sh
for arg do sql=$arg; done
kind=SELECT
case "$sql" in 'UPDATE '*) kind=UPDATE ;; esac
printf '%s %s\n' "$kind" "$$" >> ${shellQuote(trace)}
if [ "$kind" = SELECT ] && [ -f ${shellQuote(gate)} ]; then
    read -r mode < ${shellQuote(gate)}
    if [ "$mode" = hold ]; then trap '' TERM; fi
    exec ${shellQuote(sqlite)} -cmd '.timeout 30000' -cmd ${shellQuote('.once ' + JSON.stringify(started))} -cmd '.print sqlite-started' -cmd ${shellQuote('.output ' + JSON.stringify(heldOutput))} "$@"
fi
exec ${shellQuote(sqlite)} "$@"
`, { mode: 0o700 });

    const desktop = await runtime.createDesktop({ id: createDesktopId('sqlite') });
    const { metadata, modulePath } = await readAppManifest(appDir);
    const installationId = metadata.app_name;
    desktop.registerApp({
        installationId, name: metadata.app_name, modulePath,
        config: { databasePath: db, sqliteExecutable: executable, AOTUI_DATA_DIR: join(dir, 'app-data') },
    });
    const app = await desktop.openApp(installationId);
    assert.equal(app.appId, 'sqlite_work_items');
    const client = { readReceipt: app.readReceipt, invoke: ({ turn, ...request }, timeoutMs) =>
        turn.invoke(request, timeoutMs === undefined ? undefined : { timeoutMs }) };
    let sequence = 0;

    async function observe() {
        const turn = desktop.beginTurn();
        try {
            const batch = await turn.observe([app]);
            assert.equal(batch.status, 'observed', JSON.stringify(batch));
            const sampled = batch.apps[0];
            assert.equal(sampled?.status, 'observed', JSON.stringify(sampled));
            const { appId, instanceId, views, tools, refs } = sampled.observation;
            const adopted = turn.adopt({ apps: [{ appId, instanceId, viewIds: views.map(view => view.id),
                toolIds: tools.map(tool => tool.id), refs: refs.map(({ viewId, refId }) => ({ viewId, refId })),
                closeViewIds: views.filter(view => view.canClose).map(view => view.id) }] });
            assert.equal(adopted.status, 'adopted', JSON.stringify(adopted));
            assert.deepEqual(adopted.cleanupIssues, []);
            return { observation: sampled.observation, turn };
        } catch (error) {
            assert.deepEqual(turn.release(), []);
            throw error;
        }
    }
    function request({ observation, turn }, name, input = {}) {
        const tool = observation.tools.find(tool => tool.name === name);
        assert.ok(tool, `No observed Tool for ${name}`);
        return { turn, kind: 'tool', appId: app.appId, invocationId: `call-${++sequence}`, toolId: tool.id, input };
    }

    async function startHeldRead(frame, ignoreTerminate = true) {
        await writeFile(gate, ignoreTerminate ? 'hold\n' : 'cancel\n');
        lock = spawn(sqlite, ['-batch', '-bail', '-init', devNull, db], { stdio: ['pipe', 'pipe', 'inherit'] });
        lockClosed = new Promise(resolve => lock.once('close', resolve));
        lock.stdin.on('error', () => {});
        await new Promise((resolve, reject) => {
            let output = '';
            lock.once('error', reject);
            lock.once('close', code => reject(new Error(`SQLite lock closed before ready (${code})`)));
            lock.stdout.on('data', data => {
                output += data.toString();
                if (output.includes('locked\n')) resolve();
            });
            lock.stdin.write('BEGIN EXCLUSIVE;\n.print locked\n');
        });
        const pending = client.invoke(request(frame, 'refresh'), 100);
        ownedPid = await waitFor(async () => {
            if (!(await readFile(started, 'utf8').catch(error => {
                if (error.code !== 'ENOENT') throw error;
            }))?.includes('sqlite-started')) return;
            const [kind, pid] = (await commands()).at(-1);
            assert.equal(kind, 'SELECT');
            return Number(pid);
        });
        assert.equal(alive(ownedPid), true);
        return { pending, pid: ownedPid };
    }

    async function heldReadResult() {
        const output = (await readFile(heldOutput, 'utf8')).trim();
        if (output.endsWith(']')) return JSON.parse(output);
    }

    const call = (frame, name, input) => client.invoke(request(frame, name, input));
    const closeDetail = ({ turn }) => turn.invoke({ kind: 'closeView', appId: app.appId, viewId: 'detail', invocationId: `call-${++sequence}` });
    return { client, runtime, observe, request, call, closeDetail, sql, commands, executable, startHeldRead, heldReadResult, unlock };
}

async function waitFor(check) {
    const deadline = Date.now() + 3_000;
    do {
        const result = await check();
        if (result) return result;
        await delay(10);
    } while (Date.now() < deadline);
    assert.fail('Timed out waiting for the SQLite test barrier');
}

function alive(pid) {
    try { return process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

function business(result) {
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(result.admitted, true);
    return result.result;
}
function success(result, data) {
    assert.deepEqual(JSON.parse(JSON.stringify(business(result))), data === undefined ? { success: true } : { success: true, data });
}
function toolError(result, code) {
    const value = business(result);
    assert.equal(value.success, false, JSON.stringify(value));
    assert.equal(value.error.code, code);
    assert.equal(Object.hasOwn(result, 'effects'), false);
    assert.equal(Object.hasOwn(value, 'effects'), false);
    return value.error;
}
const view = ({ observation }, id) => observation.views.find(view => view.id === id);
const body = (frame, id) => view(frame, id)?.body;
const toolNames = ({ observation }) => observation.tools.map(tool => tool.name).sort();
const updates = async fixture => (await fixture.commands()).filter(([kind]) => kind === 'UPDATE').length;
const currentItem = "SELECT status, revision FROM work_items WHERE id = 101;";

test('real Worker opens, conditionally writes, recovers a failed refresh, and closes detail', { timeout: 15_000 }, async t => {
    const f = await fixture(t);
    let frame = await f.observe();
    assert.deepEqual(toolNames(frame), ['open_item', 'refresh']);
    assert.match(body(frame, 'items'), /\[Review SDK guide\]\(items\[0\]\)/);
    assert.doesNotMatch(body(frame, 'items'), /\b101\b/);
    assert.equal(view(frame, 'detail'), undefined);

    success(await f.call(frame, 'open_item', { item: '$ref.sqlite_work_items.items.items[0]' }));
    frame = await f.observe();
    const detailInstance = view(frame, 'detail').viewInstanceId;
    assert.deepEqual(toolNames(frame), ['open_item', 'refresh', 'set_status']);
    assert.match(body(frame, 'detail'), /\[Review SDK guide\]\(current\) · open · revision 0/);
    assert.match(body(frame, 'detail'), /Check the public App and Host examples/);
    assert.equal(frame.turn.inspectRef('$ref.sqlite_work_items.detail.current', 'value').issue.code, 'REF_VALUE_PRIVATE');

    const wrongItem = toolError(await f.call(frame, 'set_status', { item: '$ref.sqlite_work_items.items.items[1]', status: 'done' }), 'WORK_ITEM_NOT_SELECTED');
    assert.match(wrongItem.message, /current detail View/);
    const invalid = await f.call(frame, 'set_status', { item: '$ref.sqlite_work_items.detail.current', status: "done'; SELECT 1; --" });
    assert.equal(invalid.status, 'rejected');
    assert.equal(invalid.admitted, false);
    assert.equal(invalid.issue.code, 'TOOL_INVALID_ARGS');
    assert.equal(await updates(f), 0);

    const old = f.request(frame, 'set_status', { item: '$ref.sqlite_work_items.detail.current', status: 'done' });
    success(await f.client.invoke(old), { written: true, refreshed: true });
    assert.deepEqual(await f.sql(currentItem), [{ status: 'done', revision: 1 }]);
    assert.equal(await updates(f), 1);
    frame = await f.observe();
    assert.equal(view(frame, 'detail').viewInstanceId, detailInstance);
    assert.equal(frame.observation.views.filter(view => view.id === 'detail').length, 1);
    assert.match(body(frame, 'detail'), /done · revision 1/);
    assert.equal((await f.client.invoke({ ...old, invocationId: 'unseen-old-turn' })).issue.code, 'TURN_NOT_ACTIVE');

    await f.sql("UPDATE work_items SET status = 'open', revision = revision + 1 WHERE id = 101;");
    const stale = toolError(await f.call(frame, 'set_status', { item: '$ref.sqlite_work_items.detail.current', status: 'done' }), 'VERSION_CONFLICT');
    assert.match(stale.message, /Refresh/);
    assert.deepEqual(await f.sql(currentItem), [{ status: 'open', revision: 2 }]);
    assert.equal(await updates(f), 2);
    success(await f.call(frame, 'refresh'));
    frame = await f.observe();
    assert.equal(view(frame, 'detail').viewInstanceId, detailInstance);
    assert.match(body(frame, 'detail'), /open · revision 2/);

    await f.sql(`CREATE TRIGGER enlarge_detail AFTER UPDATE OF status ON work_items
        BEGIN UPDATE work_items SET body = printf('%070000d', 1) WHERE id = NEW.id; END;`);
    const write = f.request(frame, 'set_status', { item: '$ref.sqlite_work_items.detail.current', status: 'done' });
    const written = await f.client.invoke(write);
    success(written, { written: true, refreshed: false,
        refreshIssue: { code: 'SQLITE_OUTPUT_LIMIT', message: 'SQLite output exceeded 64 KiB.' } });
    assert.deepEqual(await f.sql(currentItem), [{ status: 'done', revision: 3 }]);
    assert.deepEqual(await f.sql('SELECT length(body) AS length FROM work_items WHERE id = 101;'), [{ length: 70_000 }]);
    frame = await f.observe();
    assert.deepEqual(frame.observation.refs, []);
    assert.deepEqual(toolNames(frame), ['refresh']);
    assert.match(body(frame, 'items'), /SQLITE_OUTPUT_LIMIT.*Use refresh/);
    assert.equal(body(frame, 'detail'), 'Detail unavailable. Use refresh to read it again.');
    assert.deepEqual(await f.client.readReceipt(write.invocationId), written);
    assert.equal(await updates(f), 3);

    await f.sql("DROP TRIGGER enlarge_detail; UPDATE work_items SET body = 'Repaired body' WHERE id = 101;");
    success(await f.call(frame, 'refresh'));
    assert.equal(await updates(f), 3);
    assert.deepEqual(await f.sql(currentItem), [{ status: 'done', revision: 3 }]);
    frame = await f.observe();
    assert.equal(view(frame, 'detail').viewInstanceId, detailInstance);
    assert.match(body(frame, 'detail'), /Repaired body/);
    assert.equal(view(frame, 'detail').canClose, true);
    success(await f.closeDetail(frame));
    const closedAgain = await f.closeDetail(frame);
    assert.equal(closedAgain.status, 'rejected');
    assert.equal(closedAgain.admitted, true);
    assert.equal(closedAgain.issue.code, 'VIEW_INSTANCE_REVOKED');
    frame = await f.observe();
    assert.equal(view(frame, 'detail'), undefined);
    assert.deepEqual(toolNames(frame), ['open_item', 'refresh']);
    assert.equal((await f.runtime.beginClose().completion).ok, true);
});

test('reports the SQLite changes when a real trigger skips the selected update', { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    success(await f.call(await f.observe(), 'open_item', { item: '$ref.sqlite_work_items.items.items[0]' }));
    const frame = await f.observe();
    await f.sql(`CREATE TRIGGER skip_selected BEFORE UPDATE OF status ON work_items WHEN OLD.id = 101
        BEGIN
            UPDATE work_items SET title = 'Changed by trigger', revision = revision + 1 WHERE id = 102;
            SELECT RAISE(IGNORE);
        END;`);

    const write = f.request(frame, 'set_status', { item: '$ref.sqlite_work_items.detail.current', status: 'done' });
    const result = await f.client.invoke(write);
    const rowsSql = 'SELECT id, title, status, revision FROM work_items ORDER BY id;';
    const rows = [
        { id: 101, title: 'Review SDK guide', status: 'open', revision: 0 },
        { id: 102, title: 'Changed by trigger', status: 'open', revision: 1 },
    ];
    assert.deepEqual(await f.sql(rowsSql), rows);
    const partial = toolError(result, 'SQLITE_WRITE_PARTIAL');
    assert.match(partial.message, /recorded row changes.*Use refresh/);
    assert.equal(await updates(f), 1);

    const diagnostic = await f.observe();
    assert.deepEqual(diagnostic.observation.refs, []);
    assert.deepEqual(toolNames(diagnostic), ['refresh']);
    assert.match(body(diagnostic, 'items'), /SQLITE_WRITE_PARTIAL.*Use refresh/);
    assert.doesNotMatch(body(diagnostic, 'items'), /Review SDK guide|Prepare release notes/);
    assert.equal(body(diagnostic, 'detail'), 'Detail unavailable. Use refresh to read it again.');
    assert.deepEqual(await f.client.readReceipt(write.invocationId), result);
    assert.equal(await updates(f), 1);

    success(await f.call(diagnostic, 'refresh'));
    const refreshed = await f.observe();
    assert.equal(view(refreshed, 'detail').viewInstanceId, view(frame, 'detail').viewInstanceId);
    assert.match(body(refreshed, 'detail'), /open · revision 0/);
    assert.match(body(refreshed, 'items'), /Changed by trigger.*open · revision 1/);
    assert.ok(toolNames(refreshed).includes('set_status'));
    assert.equal(await updates(f), 1);
    assert.deepEqual(await f.sql(rowsSql), rows);
});

test('real SQLite start failure leaves the row unchanged and stderr overflow reports an unconfirmed write', { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    success(await f.call(await f.observe(), 'open_item', { item: '$ref.sqlite_work_items.items.items[0]' }));
    const frame = await f.observe();
    await rename(f.executable, f.executable + '.held');
    const input = { item: '$ref.sqlite_work_items.detail.current', status: 'done' };
    toolError(await f.call(frame, 'set_status', input), 'SQLITE_START_FAILED');
    assert.equal(await updates(f), 0);
    assert.deepEqual(await f.sql(currentItem), [{ status: 'open', revision: 0 }]);
    await rename(f.executable + '.held', f.executable);

    // SQLite RAISE(FAIL) keeps the row change even though the CLI exits with an error.
    await f.sql(`CREATE TRIGGER fail_after_write AFTER UPDATE OF status ON work_items
        BEGIN SELECT RAISE(FAIL, '${'x'.repeat(70_000)}'); END;`);
    const uncertain = f.request(frame, 'set_status', input);
    const unconfirmed = await f.client.invoke(uncertain);
    const reported = toolError(unconfirmed, 'SQLITE_OUTPUT_LIMIT');
    assert.match(reported.message, /write effect is unknown.*Use refresh/);
    assert.deepEqual(await f.sql(currentItem), [{ status: 'done', revision: 1 }]);
    const recovery = await f.observe();
    assert.deepEqual(recovery.observation.refs, []);
    assert.deepEqual(toolNames(recovery), ['refresh']);
    assert.equal(body(recovery, 'detail'), 'Detail unavailable. Use refresh to read it again.');
    assert.match(body(recovery, 'items'), /SQLITE_WRITE_UNCONFIRMED/);
    assert.deepEqual(await f.client.readReceipt(uncertain.invocationId), unconfirmed);
    success(await f.call(recovery, 'refresh'));
    assert.equal(await updates(f), 1);
    assert.match(body(await f.observe(), 'detail'), /done · revision 1/);
});

test('normal shutdown cancels a real SQLite command and confirms App cleanup', { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    const { pending, pid } = await f.startHeldRead(await f.observe(), false);
    const report = await f.runtime.beginClose().completion;
    assert.equal(alive(pid), false);
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.deepEqual(report.appCleanup.map(cleanup => cleanup.status), ['completed']);
    assert.equal(report.resourcesReleased, true);
    await pending;
});

for (const force of [false, true]) {
    test(force ? 'forced Worker exit gives no App cleanup evidence' : 'a cancellation request alone does not release an App-owned child',
        { timeout: 10_000 }, async t => {
            const f = await fixture(t, force ? 1_500 : 5_000);
            const { pending, pid } = await f.startHeldRead(await f.observe());
            const timedOut = await pending;
            assert.equal(timedOut.status, 'pending');
            assert.equal(timedOut.admitted, true);
            assert.deepEqual(await f.client.readReceipt(timedOut.invocationId), timedOut);
            const close = f.runtime.beginClose();
            const waiting = await close.wait({ timeoutMs: 100 });
            assert.equal(waiting.status, 'deadline');
            assert.equal(waiting.report.resourcesReleased, false);
            assert.equal(alive(pid), true);
            if (!force) await f.unlock();
            const report = await close.completion;
            if (force) {
                assert.equal(report.state, 'settled');
                assert.equal(report.resourcesReleased, false, JSON.stringify(report));
                assert.equal(report.ok, false);
                assert.deepEqual(report.appCleanup.map(cleanup => cleanup.status), ['pending']);
                assert.ok(report.failures.some(issue => issue.code === 'APP_CLOSE_DEADLINE_EXCEEDED'));
                await waitFor(() => {
                    try { f.runtime.getDesktop(createDesktopId('sqlite')); }
                    catch (error) {
                        assert.equal(error.code, 'DESKTOP_NOT_FOUND');
                        return true;
                    }
                });
                assert.equal(alive(pid), true);
                const released = await f.runtime.beginClose().completion;
                assert.equal(released.resourcesReleased, true, JSON.stringify(released));
                assert.equal(released.ok, false);
                assert.deepEqual(released.appCleanup.map(cleanup => cleanup.status), ['unknown']);
                assert.deepEqual(released.unresolvedInvocations.map(item => item.status), ['unknown']);
                assert.ok(released.failures.some(issue => issue.code === 'APP_CLOSE_DEADLINE_EXCEEDED'));
                assert.strictEqual(close.inspect(), report);
                assert.equal(await f.heldReadResult(), undefined);
                await f.unlock();
                const rows = await waitFor(f.heldReadResult);
                assert.equal(rows[0].title, 'Review SDK guide');
                t.diagnostic('The held SQLite query produced its result after Worker exit.');
            } else {
                assert.equal(report.ok, true, JSON.stringify(report));
                assert.equal(report.resourcesReleased, true);
                assert.deepEqual(report.appCleanup.map(cleanup => cleanup.status), ['completed']);
                assert.equal(alive(pid), false);
            }
        });
}
