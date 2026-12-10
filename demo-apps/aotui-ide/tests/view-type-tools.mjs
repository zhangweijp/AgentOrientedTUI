import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '@aotui/sdk';
import { SnapshotDataError } from '../../../core/dist/index.js';
import { createRuntime } from '@aotui/runtime';
import { bindAuthor } from '../../../sdk/tests/fixtures/static-tool-cases.mjs';
import ide from '../dist/index.js';
import { IDESession, loadedFileTarget } from '../dist/core/ide-session.js';
import { ScopedLSP } from '../dist/core/scoped-lsp.js';
import { initializeIDE } from '../dist/tui/ScopedIDEApp.js';
import { defineIDEToolViews } from '../dist/tui/ide-tool-contracts.js';

async function fixture(t, factory, launchConfig = {}) {
    const working = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aotui-ide-author-')));
    const projectPath = path.join(working, 'project');
    await fs.mkdir(projectPath);
    const config = { AOTUI_DATA_DIR: path.join(working, 'data'), projectPath, enableWorkspaceCreate: true, ...launchConfig };
    const run = bindAuthor({ appId: 'ide_author_test', launchConfig: config });
    const registrations = [];
    const result = {
        projectPath, config, stop: run.stop, close: run.close, publication: run.sample, registrations, rejectPublication: false,
        initialize: () => run.open(),
        async ready() {
            for (let attempt = 0; attempt < 500; attempt++) {
                const publication = run.sample();
                if (publication.draft && Object.values(publication.draft.tools).some(tool => tool.name === 'multi_open_file')) return;
                await delay(10);
            }
            assert.fail('IDE did not reach a published ready state');
        },
        sample() {
            const publication = run.sample();
            assert.ok(publication.draft, JSON.stringify(publication.failure));
            const { views, tools, viewContexts } = publication.draft;
            return {
                views, tools: Object.values(tools),
                invoke(name, input, viewId = 'workspace') {
                    const view = views.find(page => page.id === viewId);
                    const tool = Object.values(tools).find(tool => tool.name === name && view?.toolIds.includes(tool.id));
                    assert.ok(view && tool, `${name} is available on ${viewId}`);
                    return run.invokeTool(tool, { viewId, viewInstanceId: view.viewInstanceId }, input, viewContexts?.[viewId]);
                },
                close(viewId) {
                    const view = views.find(page => page.id === viewId);
                    assert.equal(view?.canClose, true);
                    return run.closeView(view.type, { viewId, viewInstanceId: view.viewInstanceId }, viewContexts?.[viewId]);
                },
            };
        },
    };
    run.connect(factory ?? createApp({ app_name: ide.app_name, initialize(author) {
        return initializeIDE({ ...author,
            registerLifecycle(callbacks) {
                registrations.push(callbacks);
                author.registerLifecycle(callbacks);
            },
            publish(build) {
                return author.publish(() => {
                    const frames = build();
                    if (result.rejectPublication) throw new SnapshotDataError('SNAPSHOT_CAPACITY', '$.views', 'Fixture frame limit');
                    return frames;
                });
            },
        });
    } }));
    t.after(async () => {
        try { await run.close(); }
        finally { await fs.rm(working, { recursive: true, force: true }); }
    });
    return result;
}

async function completed(terminal) {
    const response = await terminal;
    assert.equal(response.status, 'completed', JSON.stringify(response));
    return response.result;
}

async function call(app, name, input, viewId) {
    return completed(app.sample().invoke(name, input, viewId));
}

function fileView(app, file) {
    const view = app.sample().views.find(page => page.type === 'FileDetail' && page.name === 'File: ' + file);
    assert.ok(view, 'Expected an open FileDetail');
    return view;
}

test('real IDE publishes mutable Root, shared tools and concise receipts', async t => {
    const app = await fixture(t);
    const file = path.join(app.projectPath, 'a.txt');
    const renamed = path.join(app.projectPath, 'renamed.txt');
    await fs.writeFile(file, 'original');
    await app.initialize();
    const root = app.sample().views.find(view => view.id === 'root');
    assert.equal(root.static ?? false, false);
    assert.match(root.body, /Restoring the IDE session/);
    await app.ready();
    assert.doesNotMatch(app.sample().views.find(view => view.id === 'root').body, /Restoring the IDE session/);
    assert.equal((await call(app, 'multi_open_file', { filePaths: [file] })).success, true);
    const view = fileView(app, file);
    assert.ok(app.sample().tools.some(tool => tool.name === 'read_loaded_diagnostics'));
    assert.ok(app.sample().tools.some(tool => tool.name === 'multi_open_file'));
    assert.ok(app.sample().tools.every(tool => !['multi_close_file', 'close_file_detail', 'close_search_view'].includes(tool.name)));

    const pattern = await call(app, 'search_files_by_pattern', { pattern: '*.txt' });
    assert.deepEqual({ ...pattern.data }, {
        message: 'search_files_by_pattern completed. Read the current IDE Views for the updated state.', view_id: 'search',
    });
    const firstSearch = app.sample();
    assert.match(firstSearch.views.find(page => page.id === 'search').body, /a\.txt/);
    const content = await call(app, 'search_files_by_content', { pattern: 'original' });
    assert.deepEqual({ ...content.data }, {
        message: 'search_files_by_content completed. Read the current IDE Views for the updated state.', view_id: 'search',
    });
    const lateSearchClose = await firstSearch.close('search');
    assert.equal(lateSearchClose.status, 'rejected');
    assert.equal(lateSearchClose.issue.code, 'VIEW_INSTANCE_REVOKED');
    assert.equal((await completed(app.sample().close('search'))).data.view_id, 'workspace');
    assert.ok(!app.sample().views.some(page => page.id === 'search'));

    let hoverValue = { contents: 'published LSP payload' };
    t.mock.method(ScopedLSP.prototype, 'query', async () => ({ documentVersion: 1, value: hoverValue }));
    const hover = await call(app, 'lsp_hover', { line: 1, character: 1 }, view.id);
    assert.deepEqual({ ...hover.data }, {
        message: `Hover information available at 1:1. See FileDetail ${view.id}, hover section.`, view_id: view.id,
    });
    assert.match(fileView(app, file).body, /published LSP payload/);
    hoverValue = null;
    const empty = await call(app, 'lsp_hover', { line: 2, character: 1 }, view.id);
    assert.match(empty.data.message, /No hover information at 2:1/);
    assert.equal((await call(app, 'edit_file', { oldString: 'original', newString: 'updated' }, view.id)).data.view_id, view.id);
    assert.equal((await call(app, 'write_file', { content: 'written' }, view.id)).data.view_id, view.id);
    const batch = await call(app, 'batch_edit', { edits: [{ filePath: file, oldString: 'written', newString: 'batched' }] });
    assert.deepEqual({ ...batch.data }, {
        message: 'batch_edit completed. Read the current IDE Views for the updated state.', view_id: 'workspace',
    });
    assert.equal(await fs.readFile(file, 'utf8'), 'batched');
    assert.equal((await call(app, 'rename_file', { newPath: renamed }, view.id)).data.view_id, view.id);
    assert.equal(fileView(app, renamed).viewInstanceId, view.viewInstanceId);
    assert.equal((await call(app, 'delete_file', {}, view.id)).data.view_id, 'workspace');

    const creation = app.sample().views.find(page => page.type === 'WorkspaceCreate');
    const created = await call(app, 'create_file_if_absent', { relativePath: 'new.txt', content: 'body' }, creation.id);
    assert.equal(created.success, true);
    assert.equal(created.data.view_id, 'workspace');
    assert.equal(await fs.readFile(path.join(app.projectPath, 'new.txt'), 'utf8'), 'body');
    t.mock.method(IDESession.prototype, 'createWorkspaceFile', async () => ({
        success: false, error: { code: 'RESOURCE_WRITE_FAILED', message: 'Some file bytes were written.' },
    }));
    const partial = await call(app, 'create_file_if_absent', { relativePath: 'partial.txt', content: 'body' }, creation.id);
    assert.equal(partial.error.message, 'Some file bytes were written.');
});

test('old FileDetail and Workspace batch calls cannot write a newer file version', async t => {
    const app = await fixture(t, ide, { enableDiagnosticsRead: false });
    const file = path.join(app.projectPath, 'versioned.txt');
    const other = path.join(app.projectPath, 'other.txt');
    await fs.writeFile(file, 'original');
    await fs.writeFile(other, 'untouched');
    await app.initialize();
    await app.ready();
    await call(app, 'multi_open_file', { filePaths: [file, other] });
    const view = fileView(app, file), original = app.sample();
    assert.ok(!original.tools.some(tool => tool.name === 'read_loaded_diagnostics'));
    assert.equal(original.tools.filter(tool => tool.name === 'write_file').length, 1);
    await fs.writeFile(file, 'external');
    const conflict = await completed(original.invoke('write_file', { content: 'incorrect' }, view.id));
    assert.equal(conflict.error.code, 'RESOURCE_CONFLICT');
    assert.equal((await call(app, 'multi_open_file', { filePaths: [file] })).success, true);
    assert.equal(fileView(app, file).viewInstanceId, view.viewInstanceId);
    const oldWrite = await completed(original.invoke('write_file', { content: 'incorrect' }, view.id));
    assert.equal(oldWrite.error.code, 'IDE_FILE_VIEW_STALE');
    const oldBatch = await completed(original.invoke('batch_edit', { edits: [
        { filePath: other, oldString: 'untouched', newString: 'incorrect' },
        { filePath: file, oldString: 'external', newString: 'incorrect' },
    ] }));
    assert.equal(oldBatch.error.code, 'IDE_FILE_VIEW_STALE');
    assert.equal(await fs.readFile(file, 'utf8'), 'external');
    assert.equal(await fs.readFile(other, 'utf8'), 'untouched');
    assert.equal((await call(app, 'write_file', { content: 'authorized' }, view.id)).success, true);
    assert.equal(await fs.readFile(file, 'utf8'), 'authorized');
    assert.equal((await completed(original.close(view.id))).data.view_id, 'workspace');
    assert.ok(app.sample().views.every(page => page.id !== view.id));
    await call(app, 'multi_open_file', { filePaths: [file] });
    assert.notEqual(fileView(app, file).id, view.id);
    assert.equal((await original.invoke('write_file', { content: 'incorrect' }, view.id)).issue.code, 'VIEW_INSTANCE_REVOKED');
});

test('an adopted Workspace bulk close targets the current file at a reopened path', async t => {
    const fixtureApp = await fixture(t);
    const file = path.join(fixtureApp.projectPath, 'a.txt');
    const other = path.join(fixtureApp.projectPath, 'b.txt');
    await fs.writeFile(file, 'original');
    await fs.writeFile(other, 'untouched');

    const runtime = createRuntime();
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'ide', name: ide.app_name, modulePath: new URL('../dist/index.js', import.meta.url).href,
            config: fixtureApp.config });
        const running = await desktop.openApp('ide');
        async function preview() {
            const result = await running.preview();
            assert.equal(result.status, 'previewed', JSON.stringify(result));
            return result;
        }
        async function adopt() {
            const turn = desktop.beginTurn();
            try {
                const batch = await turn.observe([running]);
                assert.equal(batch.status, 'observed', JSON.stringify(batch));
                const observed = batch.apps[0];
                assert.equal(observed.status, 'observed', JSON.stringify(observed));
                const { appId, instanceId, views, tools } = observed.observation;
                const result = turn.adopt({ turn, apps: [{ appId, instanceId, views: views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
                    refs: [], closeViewIds: views.filter(view => view.canClose).map(view => view.id) }] });
                assert.equal(result.status, 'adopted', JSON.stringify(result));
                assert.deepEqual(result.cleanupIssues, []);
                return { turn, tools, views };
            } finally { if (!turn.isCurrent) turn.release(); }
        }

        let opening;
        for (let attempt = 0; attempt < 500; attempt++) {
            const observed = await adopt();
            if (observed.tools.some(tool => tool.name === 'multi_open_file')) {
                opening = observed;
                break;
            }
            observed.turn.release();
            await delay(10);
        }
        assert.ok(opening, 'IDE did not reach a published ready state');
        try {
            const tool = opening.tools.find(tool => tool.name === 'multi_open_file');
            assert.ok(tool);
            const receiver = opening.views.find(view => view.toolIds.includes(tool.id));
            assert.ok(receiver);
            assert.equal((await completed(opening.turn.invoke({
                kind: 'tool', appId: running.appId, invocationId: 'open-both', toolId: tool.id, viewId: receiver.id, args: { filePaths: [file, other] },
            }))).success, true);
        } finally { opening.turn.release(); }

        const { turn, tools, views } = await adopt();
        let reopened;
        let untouched;
        try {
            const original = views.find(view => view.name === 'File: ' + file);
            untouched = views.find(view => view.name === 'File: ' + other);
            assert.ok(original && untouched);
            const closeDetail = invocationId => turn.invoke({ kind: 'closeView', appId: running.appId, invocationId, viewId: original.id });
            function workspaceTool(name) {
                const tool = tools.find(candidate => candidate.name === name);
                assert.ok(tool, 'Expected Workspace tool ' + name);
                const receiver = views.find(view => view.toolIds.includes(tool.id));
                assert.ok(receiver, 'Expected receiving View for ' + name);
                return completed(turn.invoke({ kind: 'tool', appId: running.appId, invocationId: name,
                    toolId: tool.id, viewId: receiver.id, args: { filePaths: [file] } }));
            }
            const fileAt = async () => (await preview()).views.find(view => view.name === 'File: ' + file);
            assert.equal((await completed(closeDetail('close-original'))).data.closed, 1);
            assert.equal(await fileAt(), undefined);
            assert.equal((await workspaceTool('multi_open_file')).data.opened, 1);
            reopened = await fileAt();
            assert.ok(reopened);
            assert.notEqual(reopened.id, original.id);
            assert.notEqual(reopened.viewInstanceId, original.viewInstanceId);
            assert.equal(turn.isCurrent, true);

            const rejected = await closeDetail('close-old-opening');
            assert.equal(rejected.status, 'rejected');
            assert.equal(rejected.admitted, true);
            assert.equal(rejected.issue.code, 'VIEW_INSTANCE_REVOKED');
            assert.equal((await fileAt()).viewInstanceId, reopened.viewInstanceId);
        } finally { turn.release(); }

        const next = await adopt();
        try {
            const closed = await completed(next.turn.invoke({
                kind: 'closeView', appId: running.appId, invocationId: 'close-reopened', viewId: reopened.id,
            }));
            assert.equal(closed.data.closed, 1);
            const remaining = (await preview()).views.filter(view => view.type === 'FileDetail');
            assert.deepEqual(remaining.map(view => view.viewInstanceId), [untouched.viewInstanceId]);
        } finally { next.turn.release(); }
    } finally {
        const closed = await runtime.beginClose().completion;
        assert.equal(closed.resourcesReleased, true, JSON.stringify(closed));
    }
});

test('removing the observed root revokes file writes until the file is loaded under another authorized root', async t => {
    const app = await fixture(t);
    const nested = path.join(app.projectPath, 'nested');
    const file = path.join(nested, 'a.txt');
    await fs.mkdir(nested);
    await fs.writeFile(file, 'original');
    await app.initialize();
    await app.ready();
    assert.equal((await call(app, 'add_folder_to_workspace', { folderPath: nested })).success, true);
    assert.equal((await call(app, 'multi_open_file', { filePaths: [file] })).success, true);
    const view = fileView(app, file), original = app.sample();
    assert.equal((await call(app, 'remove_folder_from_workspace', { folderPath: nested })).success, true);
    assert.equal(fileView(app, file).viewInstanceId, view.viewInstanceId);
    const denied = await completed(original.invoke('write_file', { content: 'incorrect' }, view.id));
    assert.equal(denied.error.code, 'WORKSPACE_REMOVED');
    assert.equal(await fs.readFile(file, 'utf8'), 'original');
    assert.equal((await call(app, 'multi_open_file', { filePaths: [file] })).success, true);
    assert.equal((await call(app, 'write_file', { content: 'reloaded' }, view.id)).success, true);
    assert.equal(await fs.readFile(file, 'utf8'), 'reloaded');
});

test('a rejected publication preserves the opening and a completed write keeps its disk receipt', async t => {
    const app = await fixture(t);
    const file = path.join(app.projectPath, 'open.txt');
    const other = path.join(app.projectPath, 'closed.txt');
    await fs.writeFile(file, 'original');
    await fs.writeFile(other, 'second');
    await app.initialize();
    await app.ready();
    assert.equal((await call(app, 'multi_open_file', { filePaths: [file] })).success, true);
    const view = fileView(app, file), original = app.sample();
    app.rejectPublication = true;
    const failed = await completed(original.invoke('multi_open_file', { filePaths: [other] }));
    assert.equal(failed.error.code, 'SNAPSHOT_CAPACITY');
    assert.equal(failed.data.projectionIssue.path, '$.views');
    assert.equal(app.publication().failure.issue.code, 'SNAPSHOT_CAPACITY');
    const failedClose = await completed(original.close(view.id));
    assert.equal(failedClose.error.code, 'SNAPSHOT_CAPACITY');
    const written = await completed(original.invoke('write_file', { content: 'committed' }, view.id));
    assert.equal(written.success, true);
    assert.equal(written.data.diskCommitted, true);
    assert.equal(written.data.view_id, 'workspace');
    assert.ok(written.data.warnings.includes('Disk effect completed; view synchronization did not complete'));
    assert.equal(await fs.readFile(file, 'utf8'), 'committed');
    const createdFile = path.join(app.projectPath, 'created.txt');
    const created = await completed(original.invoke('create_file', { filePath: createdFile, content: 'created' }));
    assert.equal(created.success, true);
    assert.equal(created.data.diskCommitted, true);
    assert.equal(created.data.viewOpened, false);
    assert.equal(await fs.readFile(createdFile, 'utf8'), 'created');
    app.rejectPublication = false;
    const recovered = await completed(original.invoke('multi_open_file', { filePaths: [file] }));
    assert.equal(recovered.data.reloaded, 1);
    assert.match(fileView(app, file).body, /committed/);
    assert.deepEqual(app.sample().views.filter(page => page.type === 'FileDetail').map(page => page.id), [view.id]);
});

test('a loaded page can close during initialization failure while file tools stay disabled', async t => {
    let filePath;
    let historyPath;
    const factory = createApp({
        app_name: 'ide_author_test',
        async initialize(app) {
            const owner = new IDESession({ sessionKey: 'unready', historyPath, projectPath: app.launchConfig.projectPath }, render);
            app.registerLifecycle({ close: () => owner.close() });
            const { FileDetailType } = defineIDEToolViews(owner, true);
            app.defineViewTypes([FileDetailType]);
            function render(next) {
                const result = app.publish(() => [...(next?.files ?? owner.files).values()].map(file =>
                    FileDetailType.frame({ key: file.key, body: file.page, context: { ready: owner.ready, file: loadedFileTarget(file) } })));
                assert.equal(result.ok, true);
            }
            await owner.start();
            const opened = await owner.invoke('multi_open_file', { filePaths: [filePath] });
            assert.equal(opened.success, true);
            await owner.sessionStore.flush();
            // Simulate a restore error after this page was loaded.
            owner.ready = false;
            render();
        },
    });
    const app = await fixture(t, factory);
    filePath = path.join(app.projectPath, 'open.txt');
    historyPath = path.join(path.dirname(app.projectPath), 'history.json');
    await fs.writeFile(filePath, 'loaded');
    await app.initialize();
    const observed = app.sample();
    assert.deepEqual(observed.tools, []);
    assert.equal((await completed(observed.close(observed.views[0].id))).success, true);
    assert.deepEqual(app.sample().views, []);
    const saved = JSON.parse(await fs.readFile(path.join(path.dirname(historyPath), 'session.json'), 'utf8'));
    assert.deepEqual(saved.activeFiles, [filePath]);
});

test('standard abort notifies the IDE synchronously and cleanup is registered before first publication', async t => {
    const stop = t.mock.method(IDESession.prototype, 'stop');
    const alreadyStopped = await fixture(t);
    alreadyStopped.stop();
    await assert.rejects(alreadyStopped.initialize());
    assert.equal(alreadyStopped.registrations.length, 0);

    const failedStartup = await fixture(t);
    failedStartup.rejectPublication = true;
    await assert.rejects(failedStartup.initialize(), { code: 'SNAPSHOT_CAPACITY' });
    assert.equal(failedStartup.registrations.length, 1);
    assert.deepEqual(Object.keys(failedStartup.registrations[0]), ['close']);
    const before = stop.mock.callCount();
    failedStartup.stop();
    assert.equal(stop.mock.callCount(), before + 1);
    assert.equal(stop.mock.calls.at(-1).this.live, false);
    assert.equal((await failedStartup.close()).cleanup.status, 'completed');

    const starting = await fixture(t);
    await starting.initialize();
    const startCalls = stop.mock.callCount();
    starting.stop();
    assert.equal(stop.mock.callCount(), startCalls + 1);
    assert.equal((await starting.close()).cleanup.status, 'completed');
    assert.equal(stop.mock.calls.at(-1).this.inspect().pending, 0);
});
