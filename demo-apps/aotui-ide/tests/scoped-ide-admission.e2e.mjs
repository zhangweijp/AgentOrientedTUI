import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { adopt, apps, capture, close, eventuallyProjected, facts, factsFile, fileView, finish, invoke, observe, runCase, start,
    modules, viewText, working } from './ide-test-harness.mjs';

const KiB = 1024;
const MiB = 1024 * KiB;
const filesIn = observation => observation.views.filter(view => view.type === 'FileDetail');
const fileViewBytes = observation => filesIn(observation).reduce((sum, view) => sum + Buffer.byteLength(view.body), 0);

// Exercise IDE recovery from a local publication failure in the real Worker.
// The file contents, persistence, Core commit and transport remain real.
async function rejectLargePublication(entry) {
    const file = path.join(working, 'local-publication-failure.mjs');
    const errors = pathToFileURL(path.join(modules, '@aotui/core/dist/index.js')).href;
    const sdk = pathToFileURL(path.join(modules, '@aotui/sdk/dist/index.js')).href;
    const initialize = new URL('./tui/ScopedIDEApp.js', entry).href;
    await fs.writeFile(file, `
        import app from ${JSON.stringify(entry)};
        import { createApp } from ${JSON.stringify(sdk)};
        import { initializeIDE } from ${JSON.stringify(initialize)};
        import { SnapshotDataError } from ${JSON.stringify(errors)};
        export default createApp({ app_name: app.app_name, initialize(author) {
            return initializeIDE({ ...author, publish: build => author.publish(() => {
                const frames = build();
                const bytes = frames.filter(view => view.viewType.name === 'FileDetail')
                    .reduce((sum, view) => sum + Buffer.byteLength(view.body), 0);
                if (bytes > ${8 * MiB})
                    throw new SnapshotDataError('SNAPSHOT_CAPACITY', '$.views', 'Fixture exceeded the local byte budget');
                return frames;
            }) });
        } });
    `);
    return pathToFileURL(file).href;
}

async function activeFiles(app, key) {
    const saved = await fs.readFile(path.join(app.data, 'ide-sessions', key, 'session.json'), 'utf8');
    return JSON.parse(saved).activeFiles;
}

async function populate(name, count) {
    const root = path.join(working, name);
    await fs.mkdir(root);
    const files = Array.from({ length: count }, (_, index) => path.join(root, `file-${String(index).padStart(2, '0')}.txt`));
    const text = 'before-write ' + 'x'.repeat(245 * KiB - 13);
    await Promise.all(files.map(file => fs.writeFile(file, text)));
    return { root, files, text };
}

async function reopenAfterLastFileGrows(name, count, lastFileKiB, options = {}) {
    const { root, files, text } = await populate(name, count);
    const last = files.at(-1);
    await fs.writeFile(last, 'p'.repeat(lastFileKiB * KiB));
    const app = await start(root, name, options);
    await invoke(app, 'multi_open_file', { filePaths: files });
    await close(app);
    assert.deepEqual(await activeFiles(app, name), files);

    const grownText = 'y'.repeat(text.length);
    await fs.writeFile(last, grownText);
    const reopened = await start(root, name + '-reopened', { ...options, data: app.data, sessionKey: name });
    return { reopened, files, text, grownText };
}

try {
    await runCase('all 17 saved pages restore when a file grows beyond the previous four MiB frame limit', async () => {
        const key = 'restore-seventeen';
        const { reopened, files, text, grownText } = await reopenAfterLastFileGrows(key, 17, 115);
        await eventuallyProjected(reopened, () => files.every(file => fileView(reopened, file)), 'all 17 pages restore');
        const { turn, observation } = await capture(reopened);
        try {
            assert.equal(filesIn(observation).length, files.length);
            assert.ok(fileViewBytes(observation) > 4 * MiB);
            assert.ok(files.slice(0, -1).every(file => fileView(reopened, file)?.body.includes(text)));
            assert.ok(fileView(reopened, files.at(-1))?.body.includes(grownText));
            assert.doesNotMatch(viewText(reopened, 'root'), /RESTORED_FILE_CAPACITY|Initialization failed/);
        } finally { assert.deepEqual(turn.release(), []); }
        await close(reopened);
        assert.deepEqual(await activeFiles(reopened, key), files);
    });

    await runCase('all 34 saved pages restore above the former eight MiB logical limit', async () => {
        const key = 'restore-above-eight';
        const { reopened, files } = await reopenAfterLastFileGrows(key, 34, 20);
        await eventuallyProjected(reopened, () => files.every(file => fileView(reopened, file)), 'all 34 pages restore');
        const { turn, observation } = await capture(reopened);
        try {
            assert.equal(filesIn(observation).length, files.length);
            assert.ok(fileViewBytes(observation) > 8 * MiB);
            assert.doesNotMatch(viewText(reopened, 'root'), /RESTORED_FILE_CAPACITY|Initialization failed/);
        } finally { assert.deepEqual(turn.release(), []); }
        await close(reopened);
        assert.deepEqual(await activeFiles(reopened, key), files);
    });

    await runCase('startup restores prior pages after a controlled local publication failure', async () => {
        const key = 'restore-near-limit';
        const { reopened, files, text, grownText } = await reopenAfterLastFileGrows(key, 34, 20, { wrapEntry: rejectLargePublication });
        const accepted = files.slice(0, -1);
        await eventuallyProjected(
            reopened,
            async () => viewText(reopened, 'root').includes('RESTORED_FILE_CAPACITY') &&
                JSON.stringify(await activeFiles(reopened, key)) === JSON.stringify(accepted),
            'partial restore publishes its warning and saves the open pages',
        );

        const { turn, observation } = await capture(reopened);
        try {
            assert.equal(filesIn(observation).length, accepted.length);
            assert.ok(accepted.every(file => fileView(reopened, file)?.body.includes(text)));
            assert.equal(fileView(reopened, files.at(-1)), undefined);
            assert.ok(observation.tools.some(tool => tool.name === 'multi_open_file'));
            assert.doesNotMatch(viewText(reopened, 'root'), /Initialization failed/);
        } finally { assert.deepEqual(turn.release(), []); }
        await close(reopened);
        assert.deepEqual(await activeFiles(reopened, key), accepted);
        for (const file of accepted) assert.equal(await fs.readFile(file, 'utf8'), text);
        assert.equal(await fs.readFile(files.at(-1), 'utf8'), grownText);
    });

    await runCase('a complete multi-megabyte snapshot, its retained original pages, and rejected over-budget open', async () => {
        const { root, files, text } = await populate('admission', 34);
        const historyPath = path.join(working, 'admission-history.json');
        const app = await start(root, 'admission', { historyPath, wrapEntry: rejectLargePublication });
        const accepted = files.slice(0, -1), extra = files.at(-1);
        await invoke(app, 'multi_open_file', { filePaths: accepted });
        const { turn, observation } = await capture(app);
        const originalViews = filesIn(observation);
        assert.equal(originalViews.length, accepted.length);
        assert.ok(originalViews.every(view => view.body.includes(text)));
        assert.ok(fileViewBytes(observation) > 7 * MiB);
        const first = fileView(app, accepted[0]), last = fileView(app, accepted.at(-1));
        assert.ok(first?.canClose && last?.canClose);
        try {
            adopt(turn, observation);
            const attempt = await invoke(app, 'multi_open_file', { filePaths: [extra] }, { status: 'failed', turn, observation });
            assert.equal(attempt.admitted, true);
            assert.equal(attempt.result.error.code, 'SNAPSHOT_CAPACITY');
            assert.equal(attempt.result.data.projectionIssue.code, 'SNAPSHOT_CAPACITY');
            assert.match(attempt.result.data.projectionIssue.message, /byte limit|byte budget/);
            const candidate = await observe(app);
            assert.deepEqual(candidate.turn.release(), []);
            for (const result of [await app.app.preview(), candidate.result]) {
                assert.equal(result.status, 'rejected');
                assert.equal(result.issue.code, attempt.result.error.code);
            }
            assert.ok(!(await fs.readFile(historyPath, 'utf8')).includes(extra));
            await invoke(app, 'closeView', {}, { view: last.id, turn, observation });
        } finally { assert.deepEqual(turn.release(), []); }

        const recovered = await capture(app);
        try {
            assert.equal(recovered.observation.instanceId, observation.instanceId);
            assert.deepEqual(filesIn(recovered.observation).map(view => [view.id, view.viewInstanceId]),
                originalViews.slice(0, -1).map(view => [view.id, view.viewInstanceId]));
        } finally { assert.deepEqual(recovered.turn.release(), []); }
        assert.equal(fileView(app, accepted[0]).viewInstanceId, first.viewInstanceId);
        await invoke(app, 'multi_open_file', { filePaths: [extra] });
        const next = fileView(app, extra);
        assert.equal(Number(next.id.split('_').at(-1)), Number(last.id.split('_').at(-1)) + 1);
        const edited = await invoke(app, 'edit_file', { oldString: 'before-write', newString: 'after-write' }, { view: next.id });
        assert.equal(edited.result.data.view_id, next.id);
        assert.match(await fs.readFile(extra, 'utf8'), /^after-write /);
        assert.equal(await fs.readFile(accepted[0], 'utf8'), text);
        await close(app);
        assert.deepEqual(await activeFiles(app, 'admission'), [...accepted.slice(0, -1), extra]);
        const reopened = await start(root, 'admission-reopened', { data: app.data, sessionKey: 'admission', historyPath });
        await eventuallyProjected(reopened, () => fileView(reopened, extra), 'restored edited file after closing');
        assert.ok(fileView(reopened, accepted[0]));
        assert.ok(fileView(reopened, extra));
        assert.ok(!fileView(reopened, accepted.at(-1)));
        await close(reopened);
    });

    await runCase('the actual search limit preserves accepted results and an old close never targets a fixed-ID replacement', async () => {
        const { root, files } = await populate('search-boundary', 2);
        for (let offset = 0; offset < 501; offset += 32) {
            await Promise.all(Array.from({ length: Math.min(32, 501 - offset) }, (_, index) =>
                fs.writeFile(path.join(root, `match-${offset + index}.txt`), '')));
        }
        const app = await start(root, 'search-boundary');
        await invoke(app, 'search_files_by_pattern', { pattern: path.basename(files[0]) });
        const { turn, observation } = await capture(app);
        const search = observation.views.find(view => view.type === 'SearchResult');
        assert.equal(search.canClose, true);
        try {
            adopt(turn, observation);
            const failed = await invoke(app, 'search_files_by_pattern', { pattern: '**/match-*.txt' }, { status: 'failed', turn, observation });
            assert.equal(failed.result.error.code, 'SEARCH_RESULT_CAPACITY');
            assert.deepEqual((await app.app.preview()).views.find(view => view.id === search.id), {
                id: search.id, type: search.type, name: search.name, viewInstanceId: search.viewInstanceId, body: search.body,
            });
            await invoke(app, 'search_files_by_pattern', { pattern: path.basename(files[1]) }, { turn, observation });
            const replacement = (await app.app.preview()).views.find(view => view.type === 'SearchResult');
            assert.equal(replacement.id, search.id);
            assert.notEqual(replacement.viewInstanceId, search.viewInstanceId);
            assert.ok(replacement.body.includes(files[1]));
            const stale = await invoke(app, 'closeView', {}, { view: search.id, status: 'rejected', turn, observation });
            assert.equal(stale.admitted, true);
            assert.equal(stale.issue.code, 'VIEW_INSTANCE_REVOKED');
            assert.deepEqual(await app.app.readReceipt(stale.invocationId), stale);
        } finally { assert.deepEqual(turn.release(), []); }
        await invoke(app, 'closeView', {}, { view: search.id });
        assert.ok(!(await app.app.preview()).views.some(view => view.type === 'SearchResult'));
        await close(app);
    });

    await runCase('a real disk write succeeds once when the resulting complete projection exceeds the data limit', async () => {
        const { root, files } = await populate('disk-boundary', 33);
        const app = await start(root, 'disk-boundary', { wrapEntry: rejectLargePublication });
        await invoke(app, 'multi_open_file', { filePaths: files });
        const { turn, observation } = await capture(app);
        const filePath = path.join(root, 'created.txt'), content = 'created\n' + 'z'.repeat(110 * KiB);
        const toolId = observation.tools.find(tool => tool.name === 'create_file').id;
        const viewId = observation.views.find(view => view.toolIds.includes(toolId)).id;
        const request = { kind: 'tool', appId: observation.appId, invocationId: 'actually-written', toolId, viewId, args: { filePath, content } };
        try {
            adopt(turn, observation);
            assert.ok(fileViewBytes(observation) + Buffer.byteLength(content) > 8 * MiB);
            const creation = await turn.invoke(request);
            assert.equal(creation.status, 'completed', JSON.stringify(creation));
            assert.equal(creation.admitted, true);
            assert.equal(creation.result.success, true);
            assert.equal(creation.result.data.diskCommitted, true);
            assert.equal(creation.result.data.viewOpened, false);
            assert.match(creation.result.data.warnings.join(' '), /view synchronization did not complete/);
            assert.equal(await fs.readFile(filePath, 'utf8'), content);
            const candidate = await observe(app);
            assert.deepEqual(candidate.turn.release(), []);
            assert.equal(candidate.result.status, 'rejected');
            assert.equal(candidate.result.issue.code, 'SNAPSHOT_CAPACITY');
            assert.deepEqual(await app.app.readReceipt('actually-written'), creation);
            assert.deepEqual(await turn.invoke(request), creation);
            await invoke(app, 'closeView', {}, { view: fileView(app, files[0]).id, turn, observation });
        } finally { assert.deepEqual(turn.release(), []); }
        await invoke(app, 'multi_open_file', { filePaths: [filePath] });
        assert.ok(fileView(app, filePath)?.body.includes('created'));
        await close(app);
    });
    facts.passed = true;
} catch (error) {
    facts.failure = { message: String(error), stack: error.stack };
    console.error(error);
    process.exitCode = 1;
} finally {
    for (const app of apps) if (!app.closed) await finish(app);
    facts.finishedAt = new Date().toISOString();
    if (factsFile) await fs.writeFile(factsFile, JSON.stringify(facts, null, 2));
}
