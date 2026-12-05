// Real-path cross-layer capacity inversion counterexample probes (Backlog 12 · Wave 2 N2).
// Runs real @aotui/core, @aotui/sdk, @aotui/runtime, and @aotui/agent-driver-adapter
// against either a clean installed release consumer (--consumer <dir>) or workspace dist.
// Exit code 0 means all counterexamples were reproduced and recorded as structured JSON.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const consumerIdx = args.indexOf('--consumer');
const consumerDir = consumerIdx >= 0 ? resolve(args[consumerIdx + 1]) : process.env.AOTUI_PACKAGE_CONSUMER_DIR;
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

async function resolvePkgExport(pkgName, subpath = '.') {
    const pkgDir = consumerDir
        ? join(consumerDir, 'node_modules', ...pkgName.split('/'))
        : join(repoRoot, pkgName.replace('@aotui/', ''));
    const pkgJson = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'));
    const entry = pkgJson.exports?.[subpath];
    const rel = typeof entry === 'string' ? entry : entry?.import ?? entry?.default;
    if (!rel) throw new Error(`Cannot resolve ${pkgName} export ${subpath} in ${pkgDir}`);
    return pathToFileURL(resolve(pkgDir, rel)).href;
}

const urls = {
    core: await resolvePkgExport('@aotui/core', '.'),
    coreHost: await resolvePkgExport('@aotui/core', './host'),
    coreProducer: await resolvePkgExport('@aotui/core', './producer'),
    sdk: await resolvePkgExport('@aotui/sdk', '.'),
    runtime: await resolvePkgExport('@aotui/runtime', '.'),
    adapter: await resolvePkgExport('@aotui/agent-driver-adapter', '.'),
};

const { createSnapshotCore } = await import(urls.coreHost);
const { AppProducer } = await import(urls.coreProducer);
const { createRuntime } = await import(urls.runtime);
const { SemanticAOTUIDrivenSource } = await import(urls.adapter);

const scratch = await realpath(await mkdtemp(join(tmpdir(), 'aotui-cap-ce-')));
const results = [];

async function runProbe(id, title, fn) {
    const start = performance.now();
    const detail = await fn();
    results.push({ id, title, elapsedMs: +(performance.now() - start).toFixed(1), ...detail });
}

function makePythonCommandApp(scriptBody) {
    return `
import json, sys

app_id = None
instance_id = None
${scriptBody}

def send(msg):
    sys.stdout.write(json.dumps(msg, ensure_ascii=False, separators=(",", ":")) + "\\n")
    sys.stdout.flush()

for raw in sys.stdin:
    pkt = json.loads(raw)
    t = pkt.get("type")
    if t == "hello":
        send({"type": "hello", "protocol": "aotui-app", "major": 8, "capabilities": [], "requires": []})
    elif t == "initialize":
        app_id, instance_id = pkt["appId"], pkt["instanceId"]
        send({"type": "reply", "id": pkt["id"], "appId": app_id, "instanceId": instance_id, "status": "ready"})
    elif t == "open":
        send({"type": "reply", "id": pkt["id"], "appId": app_id, "instanceId": instance_id, "status": "done", "frame": make_frame(1), "viewTypes": VIEW_TYPES})
    elif t == "observe":
        send({"type": "reply", "id": pkt["id"], "appId": app_id, "instanceId": instance_id, "status": "done", "frame": make_frame(2)})
    elif t == "invoke":
        res = handle_tool(pkt)
        send({"type": "reply", "id": pkt["id"], "appId": app_id, "instanceId": instance_id, "status": "tool", "terminal": {"status": "completed", "result": res}})
    elif t == "stop":
        send({"type": "reply", "id": pkt["id"], "appId": app_id, "instanceId": instance_id, "status": "done"})
    elif t == "close":
        send({"type": "reply", "id": pkt["id"], "appId": app_id, "instanceId": instance_id, "status": "done", "cleanup": {"status": "completed"}})
        break
`;
}

try {
    // =========================================================================
    // CE-1a: Producer (96 MiB approx) accepts -> SDK Worker (48 MiB approx) fails on observe
    // =========================================================================
    await runProbe('CE-1a', 'Producer accepts 26M ASCII frame (approx ~52 MiB <= 96 MiB), then SDK/Worker transport rejects at 48 MiB approx', async () => {
        const appPath = join(scratch, 'ce1a-worker.mjs');
        const diagPath = join(scratch, 'ce1a-diag.json');
        await writeFile(appPath, `
            import { writeFileSync } from 'node:fs';
            import { createApp, defineViewType } from ${JSON.stringify(urls.sdk)};
            export default createApp({
                app_name: 'ce1a',
                initialize(app) {
                    const Page = defineViewType({
                        name: 'Page', id: 'page', multiplicity: 'single',
                        tools: {
                            grow: {
                                description: 'Publish 26M ASCII body',
                                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                                execute() {
                                    const pub = app.publish(() => [Page.frame({ body: 'a'.repeat(26_000_000) })]);
                                    writeFileSync(${JSON.stringify(diagPath)}, JSON.stringify({ publishOk: pub.ok, issue: pub.ok ? null : pub.issue }));
                                    return { success: true, data: { publishOk: pub.ok } };
                                },
                            },
                        },
                    });
                    app.defineViewTypes([Page]);
                    const first = app.publish(() => [Page.frame({ body: 'ready' })]);
                    if (!first.ok) throw new Error(first.issue.message);
                },
            });
        `, 'utf8');

        const runtime = createRuntime({ worker: { timeoutMs: 10_000 } });
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'ce1a', name: 'ce1a', modulePath: appPath });
            const running = await desktop.openApp('ce1a');
            const t1 = desktop.beginTurn();
            try {
                const o1 = await t1.observe([running]);
                assert.equal(o1.status, 'observed');
                const obs = o1.apps[0];
                assert.equal(obs.status, 'observed');
                const tool = obs.observation.tools.find(t => t.name === 'grow');
                assert.equal(t1.adopt({ apps: [{ appId: obs.observation.appId, instanceId: obs.observation.instanceId, views: [{ viewId: 'page', toolIds: [tool.id] }], refs: [], closeViewIds: [] }] }).status, 'adopted');
                const invoked = await t1.invoke({ kind: 'tool', appId: obs.observation.appId, viewId: 'page', toolId: tool.id, invocationId: 'grow-1', args: {} });
                assert.equal(invoked.status, 'completed');
                assert.equal(invoked.result.success, true);
            } finally {
                assert.deepEqual(t1.release(), []);
            }
            const diag = JSON.parse(await readFile(diagPath, 'utf8'));
            const afterPreview = await running.preview();
            assert.equal(diag.publishOk, true, 'Expected Producer app.publish() to succeed under 96 MiB LOCAL_JSON_LIMITS');
            assert.equal(afterPreview.status, 'rejected', 'Expected Worker observe/preview to fail under 48 MiB transport limit');
            return {
                inversionReproduced: true,
                bodyChars: 26_000_000,
                wireUtf8Bytes: 26_000_000,
                approxBodyBytes: 52_000_000,
                producerPublishOk: diag.publishOk,
                runtimePreviewStatus: afterPreview.status,
                runtimePreviewIssue: afterPreview.issue,
            };
        } finally {
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-1b: CJK 1.5x UTF-8 amplification — 5.6M CJK chars (~10.68 MiB approx, ~16.02 MiB UTF-8)
    //        succeeds over Worker (48 MiB approx), but kills Command channel (16 MiB raw line)!
    // =========================================================================
    await runProbe('CE-1b', '5.6M CJK chars (~10.68 MiB approx, 16,800,000 B UTF-8) succeeds on Worker but kills default 16 MiB Command channel', async () => {
        const cjkChars = 5_600_000;
        const workerPath = join(scratch, 'ce1b-worker.mjs');
        await writeFile(workerPath, `
            import { createApp, defineViewType } from ${JSON.stringify(urls.sdk)};
            export default createApp({
                app_name: 'ce1b_w',
                initialize(app) {
                    const Page = defineViewType({ name: 'Page', id: 'page', multiplicity: 'single' });
                    app.defineViewTypes([Page]);
                    const first = app.publish(() => [Page.frame({ body: '汉'.repeat(${cjkChars}) })]);
                    if (!first.ok) throw new Error(first.issue.message);
                },
            });
        `, 'utf8');

        const cmdPath = join(scratch, 'ce1b-cmd.py');
        await writeFile(cmdPath, makePythonCommandApp(`
VIEW_TYPES = [{"name": "Page", "id": "page", "multiplicity": "single", "contextual": False, "hasClose": False, "tools": []}]
def make_frame(epoch):
    return {"sourceEpoch": epoch, "refs": [], "views": [{"id": "page", "type": "Page", "viewInstanceId": "m:1", "name": "Page", "body": "汉" * ${cjkChars}, "tools": [], "canClose": False}]}
def handle_tool(pkt):
    return {"success": True}
`), 'utf8');

        const runtime = createRuntime({ worker: { timeoutMs: 10_000, maxWorkers: 2 } });
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'ce1b_w', name: 'ce1b_w', modulePath: workerPath });
            desktop.registerApp({ installationId: 'ce1b_c', name: 'ce1b_c', command: ['python3', '-u', cmdPath] });

            // Worker path succeeds!
            const wApp = await desktop.openApp('ce1b_w');
            const wPreview = await wApp.preview();
            assert.equal(wPreview.status, 'previewed');
            assert.equal(wPreview.views[0].body.length, cjkChars);

            // Command path fails at open with APP_PROTOCOL_CAPACITY!
            let cmdError = null;
            try {
                await desktop.openApp('ce1b_c');
            } catch (err) {
                cmdError = {
                    code: err?.code,
                    message: err?.message,
                    causeCode: err?.cause?.code ?? err?.cause?.cause?.code,
                    causeMessage: err?.cause?.message,
                };
            }
            assert.ok(cmdError, 'Expected Command App to fail on 5.6M CJK > 16 MiB raw line');
            return {
                inversionReproduced: true,
                cjkChars,
                utf8BodyBytes: cjkChars * 3,
                approxBodyBytes: cjkChars * 2,
                workerPreviewStatus: wPreview.status,
                commandOpenError: cmdError,
            };
        } finally {
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-2: Unloaded SnapshotStore maxCurrentBytes (64 MiB) rejects 8.5M CJK frame
    //       because bytesOwned (~17 MiB) + canonicalBytes (2 * 25.5 MiB = 51 MiB) > 64 MiB,
    //       even though Producer, SDK connectApp, Worker transport, and Receiver all accept it!
    // =========================================================================
    await runProbe('CE-2', '8.5M CJK frame passes Producer/SDK/Worker/Receiver (approx ~17 MiB << 48 MiB) then fails unloaded SnapshotStore due to 2x canonicalBytes', async () => {
        const cjkChars = 8_500_000;
        const appPath = join(scratch, 'ce2-worker.mjs');
        const diagPath = join(scratch, 'ce2-diag.json');
        await writeFile(appPath, `
            import { writeFileSync } from 'node:fs';
            import { createApp, defineViewType } from ${JSON.stringify(urls.sdk)};
            export default createApp({
                app_name: 'ce2',
                initialize(app) {
                    const Page = defineViewType({
                        name: 'Page', id: 'page', multiplicity: 'single',
                        tools: {
                            publishBigCjk: {
                                description: 'Publish 8.5M CJK body',
                                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                                execute() {
                                    const pub = app.publish(() => [Page.frame({ body: '汉'.repeat(${cjkChars}) })]);
                                    writeFileSync(${JSON.stringify(diagPath)}, JSON.stringify({ publishOk: pub.ok, issue: pub.ok ? null : pub.issue }));
                                    return { success: true, data: { publishOk: pub.ok } };
                                },
                            },
                        },
                    });
                    app.defineViewTypes([Page]);
                    const first = app.publish(() => [Page.frame({ body: 'ready' })]);
                    if (!first.ok) throw new Error(first.issue.message);
                },
            });
        `, 'utf8');

        const runtime = createRuntime({ worker: { timeoutMs: 15_000 } });
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'ce2', name: 'ce2', modulePath: appPath });
            const running = await desktop.openApp('ce2');
            const t1 = desktop.beginTurn();
            try {
                const o1 = await t1.observe([running]);
                const obs = o1.apps[0].observation;
                const tool = obs.tools.find(t => t.name === 'publishBigCjk');
                assert.equal(t1.adopt({ apps: [{ appId: obs.appId, instanceId: obs.instanceId, views: [{ viewId: 'page', toolIds: [tool.id] }], refs: [], closeViewIds: [] }] }).status, 'adopted');
                const invoked = await t1.invoke({ kind: 'tool', appId: obs.appId, viewId: 'page', toolId: tool.id, invocationId: 'cjk-1', args: {} });
                assert.equal(invoked.status, 'completed');
                assert.equal(invoked.result.success, true);
            } finally {
                assert.deepEqual(t1.release(), []);
            }
            const diag = JSON.parse(await readFile(diagPath, 'utf8'));
            const afterPreview = await running.preview();
            assert.equal(diag.publishOk, true);
            assert.equal(afterPreview.status, 'rejected');
            assert.equal(afterPreview.issue.code, 'SNAPSHOT_CAPACITY');
            return {
                inversionReproduced: true,
                cjkChars,
                approxBodyBytes: cjkChars * 2,
                wireUtf8Bytes: cjkChars * 3,
                storeCanonicalChargeBytes: cjkChars * 6,
                storeTotalLogicalBytesApprox: cjkChars * 8,
                producerPublishOk: diag.publishOk,
                storePreviewStatus: afterPreview.status,
                storePreviewIssue: afterPreview.issue,
            };
        } finally {
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-2b: First-frame viewTypes (sealedViewTypeBytes) shrinks remaining frameBudget
    //        in SnapshotStore (64 MiB) AND inflates the open packet over Command (16 MiB)
    // =========================================================================
    await runProbe('CE-2b', 'First-frame viewTypes staticText (4 MiB ASCII) subtracts ~8 MiB from Store maxCurrentBytes AND pushes Command open packet over 16 MiB', async () => {
        const staticChars = 4 * 1024 * 1024; // 4 MiB ASCII -> 8 MiB approx in sealedViewTypeBytes
        const bodyCjk = 4_500_000;           // 4.5M CJK -> 13.5M UTF-8 -> open packet = 4.19M + 13.5M = 17.69M > 16 MiB!
        const workerPath = join(scratch, 'ce2b-worker.mjs');
        await writeFile(workerPath, `
            import { createApp, defineViewType } from ${JSON.stringify(urls.sdk)};
            export default createApp({
                app_name: 'ce2b_w',
                initialize(app) {
                    const Guide = defineViewType({ name: 'Guide', id: 'guide', staticText: 'S'.repeat(${staticChars}) });
                    const Page = defineViewType({ name: 'Page', id: 'page', multiplicity: 'single' });
                    app.defineViewTypes([Guide, Page]);
                    const first = app.publish(() => [Guide.frame(), Page.frame({ body: '汉'.repeat(${bodyCjk}) })]);
                    if (!first.ok) throw new Error(first.issue.message);
                },
            });
        `, 'utf8');

        const cmdPath = join(scratch, 'ce2b-cmd.py');
        await writeFile(cmdPath, makePythonCommandApp(`
VIEW_TYPES = [
    {"name": "Guide", "id": "guide", "multiplicity": "single", "staticText": "S" * ${staticChars}},
    {"name": "Page", "id": "page", "multiplicity": "single", "contextual": False, "hasClose": False, "tools": []},
]
def make_frame(epoch):
    return {
        "sourceEpoch": epoch, "refs": [],
        "views": [
            {"id": "guide", "type": "Guide", "viewInstanceId": "m:1"},
            {"id": "page", "type": "Page", "viewInstanceId": "m:2", "name": "Page", "body": "汉" * ${bodyCjk}, "tools": [], "canClose": False},
        ],
    }
def handle_tool(pkt):
    return {"success": True}
`), 'utf8');

        const runtime = createRuntime({ worker: { timeoutMs: 12_000, maxWorkers: 2 } });
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'ce2b_w', name: 'ce2b_w', modulePath: workerPath });
            desktop.registerApp({ installationId: 'ce2b_c', name: 'ce2b_c', command: ['python3', '-u', cmdPath] });

            // Same first frame + viewTypes succeeds on Worker (total Store charge ~48 MiB <= 64 MiB),
            // whereas Command open packet combines viewTypes (4 MiB) + frame (13.5M B) = 17.7M B > 16 MiB!
            const wApp = await desktop.openApp('ce2b_w');
            const wPreview = await wApp.preview();
            assert.equal(wPreview.status, 'previewed');

            let cmdError = null;
            try {
                await desktop.openApp('ce2b_c');
            } catch (err) {
                cmdError = { code: err?.code, causeCode: err?.cause?.code ?? err?.cause?.cause?.code, causeMessage: err?.cause?.message };
            }
            assert.ok(cmdError, 'Expected Command open packet (frame + viewTypes) to exceed 16 MiB');
            return {
                inversionReproduced: true,
                staticTextUtf8Bytes: staticChars,
                frameBodyCjkChars: bodyCjk,
                frameBodyUtf8Bytes: bodyCjk * 3,
                combinedOpenWireBytesApprox: staticChars + bodyCjk * 3,
                workerPreviewStatus: wPreview.status,
                commandOpenError: cmdError,
            };
        } finally {
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-3: Dense small nodes (1,050,000 empty arrays = 3.00 MiB UTF-8 wire << 16 MiB)
    //       passes Producer (2M nodes / 96 MiB approx), fails Worker (1,048,576 nodes / 48 MiB approx)
    //       AND fails Command parseStrictJsonLine (approx 48 MiB) despite being only 3 MiB on wire!
    // =========================================================================
    await runProbe('CE-3', 'Dense small nodes (1,050,000 empty arrays = 3.00 MiB UTF-8 wire) passes Producer, fails Worker & Command approx/node limits', async () => {
        const count = 1_050_000;
        const workerPath = join(scratch, 'ce3-worker.mjs');
        const diagPath = join(scratch, 'ce3-diag.json');
        await writeFile(workerPath, `
            import { writeFileSync } from 'node:fs';
            import { createApp, defineViewType } from ${JSON.stringify(urls.sdk)};
            export default createApp({
                app_name: 'ce3',
                initialize(app) {
                    const Page = defineViewType()({
                        name: 'Page', id: 'page', multiplicity: 'single',
                        tools: {
                            publishDense: {
                                description: 'Publish dense array in View context',
                                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                                execute() {
                                    const dense = Array.from({ length: ${count} }, () => []);
                                    const pub = app.publish(() => [Page.frame({
                                        body: 'dense context frame',
                                        context: { dense },
                                    })]);
                                    writeFileSync(${JSON.stringify(diagPath)}, JSON.stringify({ publishOk: pub.ok, issue: pub.ok ? null : pub.issue }));
                                    return { success: true, data: { publishOk: pub.ok } };
                                },
                            },
                        },
                    });
                    app.defineViewTypes([Page]);
                    const first = app.publish(() => [Page.frame({ body: 'ready', context: { dense: [] } })]);
                    if (!first.ok) throw new Error(first.issue.message);
                },
            });
        `, 'utf8');

        const cmdPath = join(scratch, 'ce3-cmd.py');
        await writeFile(cmdPath, makePythonCommandApp(`
VIEW_TYPES = [{"name": "Page", "id": "page", "multiplicity": "single", "contextual": True, "hasClose": False, "tools": []}]
def make_frame(epoch):
    return {
        "sourceEpoch": epoch,
        "refs": [],
        "views": [{"id": "page", "type": "Page", "viewInstanceId": "m:1", "name": "Page", "body": "dense context frame", "tools": [], "canClose": False, "context": {"dense": [[] for _ in range(${count})]}}],
    }
def handle_tool(pkt):
    return {"success": True}
`), 'utf8');

        const runtime = createRuntime({ worker: { timeoutMs: 15_000, maxWorkers: 2 } });
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'ce3_w', name: 'ce3', modulePath: workerPath });
            desktop.registerApp({ installationId: 'ce3_c', name: 'ce3_c', command: ['python3', '-u', cmdPath] });

            const wApp = await desktop.openApp('ce3_w');
            const t1 = desktop.beginTurn();
            try {
                const o1 = await t1.observe([wApp]);
                const obs = o1.apps[0].observation;
                const tool = obs.tools.find(t => t.name === 'publishDense');
                assert.equal(t1.adopt({ apps: [{ appId: obs.appId, instanceId: obs.instanceId, views: [{ viewId: 'page', toolIds: [tool.id] }], refs: [], closeViewIds: [] }] }).status, 'adopted');
                const invoked = await t1.invoke({ kind: 'tool', appId: obs.appId, viewId: 'page', toolId: tool.id, invocationId: 'dense-1', args: {} });
                assert.equal(invoked.status, 'completed');
            } finally {
                assert.deepEqual(t1.release(), []);
            }
            const diag = JSON.parse(await readFile(diagPath, 'utf8'));
            const wPreview = await wApp.preview();
            assert.equal(diag.publishOk, true, 'Expected Producer to accept 1.05M nodes under 2M/96MiB');
            assert.equal(wPreview.status, 'rejected', 'Expected Worker to reject >1,048,576 nodes');

            let cmdError = null;
            try {
                await desktop.openApp('ce3_c');
            } catch (err) {
                cmdError = { code: err?.code, causeCode: err?.cause?.code ?? err?.cause?.cause?.code, causeMessage: err?.cause?.message };
            }
            assert.ok(cmdError, 'Expected Command App to fail parseStrictJsonLine on dense nodes despite ~3 MiB UTF-8 line');
            return {
                inversionReproduced: true,
                emptyArrayElements: count,
                compactUtf8WireBytesApprox: count * 3 + 2,
                approxBytesAt48PerNode: (count + 1) * 48,
                producerPublishOk: diag.publishOk,
                workerPreviewStatus: wPreview.status,
                workerPreviewIssue: wPreview.issue,
                commandOpenError: cmdError,
            };
        } finally {
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-4: Native ToolResult (520 KiB) vs PTC Console FRAME_BYTES (192 KiB) split
    //       Same 250 KiB ToolResult succeeds via Native, fails post-side-effect in Console!
    // =========================================================================
    await runProbe('CE-4', '250 KiB ToolResult succeeds on Native (520 KiB limit) but fails post-side-effect in PTC Console (192 KiB FRAME_BYTES)', async () => {
        const payloadBytes = 250 * 1024;
        const logPath = join(scratch, 'ce4-writes.log');
        const appPath = join(scratch, 'ce4-worker.mjs');
        await writeFile(appPath, `
            import { appendFileSync } from 'node:fs';
            import { createApp, defineViewType } from ${JSON.stringify(urls.sdk)};
            export default createApp({
                app_name: 'ce4',
                initialize(app) {
                    const Page = defineViewType({
                        name: 'Page', id: 'page', multiplicity: 'single',
                        tools: {
                            write_big_reply: {
                                description: 'Write marker to disk and return 250 KiB data',
                                inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'], additionalProperties: false },
                                execute({ input }) {
                                    appendFileSync(${JSON.stringify(logPath)}, input.tag + '\\n');
                                    return { success: true, data: { tag: input.tag, blob: 'x'.repeat(${payloadBytes}) } };
                                },
                            },
                        },
                    });
                    app.defineViewTypes([Page]);
                    const first = app.publish(() => [Page.frame({ body: 'ready' })]);
                    if (!first.ok) throw new Error(first.issue.message);
                },
            });
        `, 'utf8');

        const runtime = createRuntime({ worker: { timeoutMs: 10_000 } });
        let source;
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'ce4', name: 'ce4', modulePath: appPath });
            await desktop.openApp('ce4');
            source = new SemanticAOTUIDrivenSource(desktop);
            const ctx = await source.getContext();
            try {
                await ctx.adopt();
                const toolName = Object.keys(ctx.tools).find(n => n.endsWith('-write_big_reply'));
                assert.ok(toolName && ctx.tools.run_code);

                const nativeRes = await ctx.executeTool(toolName, { args: { tag: 'native' } }, 'call-native');
                assert.equal(nativeRes.outcomeStatus, 'succeeded');
                assert.equal(nativeRes.result.blob.length, payloadBytes);

                const consoleRes = await ctx.executeTool('run_code', {
                    code: `await tools[${JSON.stringify(toolName)}]({ args: { tag: "console" } });`,
                }, 'call-console');
                assert.equal(consoleRes.outcomeStatus, 'failed');
                assert.match(consoleRes.error.message, /CONSOLE_TOOL_RESULT_CAPACITY|exceeds the Console limit/);
                const diskWrites = (await readFile(logPath, 'utf8')).trim().split('\n');
                assert.deepEqual(diskWrites, ['native', 'console'], 'Side effect already landed before Console rejected the 250 KiB return value');
                return {
                    inversionReproduced: true,
                    payloadBytes,
                    nativeOutcome: nativeRes.outcomeStatus,
                    nativeReturnedBytes: nativeRes.result.blob.length,
                    consoleOutcome: consoleRes.outcomeStatus,
                    consoleError: consoleRes.error,
                    consoleSubcalls: consoleRes.result?.subcalls,
                    diskWrites,
                };
            } finally {
                await ctx.release();
            }
        } finally {
            await source?.dispose();
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-5: Ref expansion pre-dispatch check & Command checkDispatch placeholder vs real envelope
    // =========================================================================
    await runProbe('CE-5', 'Ref expansion pre-admission interception (zero side effect) & placeholder UUID vs actual Command envelope check', async () => {
        const logPath = join(scratch, 'ce5-writes.log');
        const cmdPath = join(scratch, 'ce5-cmd.py');
        const refChunk = 'R'.repeat(1200);
        await writeFile(cmdPath, makePythonCommandApp(`
from pathlib import Path
VIEW_TYPES = [{
    "name": "Page", "id": "page", "multiplicity": "single", "contextual": False, "hasClose": False,
    "tools": [{
        "name": "use_refs", "description": "Accept expanded refs",
        "inputSchema": {"type": "object", "properties": {"a": {"type": "string"}, "b": {"type": "string"}, "c": {"type": "string"}, "d": {"type": "string"}}, "additionalProperties": False},
    }],
}]
def make_frame(epoch):
    return {
        "sourceEpoch": epoch,
        "refs": [{"viewId": "page", "id": "chunk", "value": ${JSON.stringify(refChunk)}, "valueSchema": {"type": "string"}}],
        "views": [{"id": "page", "type": "Page", "viewInstanceId": "m:1", "name": "Page", "body": "[chunk](chunk)", "tools": ["use_refs"], "canClose": False}],
    }
def handle_tool(pkt):
    with open(${JSON.stringify(logPath)}, "a", encoding="utf-8") as f:
        f.write(str(pkt.get("id")) + "\\n")
    return {"success": True}
`), 'utf8');

        const runtime = createRuntime({ worker: { timeoutMs: 5_000, commandMaxLineBytes: 4096 } });
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'ce5', name: 'ce5', command: ['python3', '-u', cmdPath] });
            const app = await desktop.openApp('ce5');
            const t = desktop.beginTurn();
            try {
                const o = await t.observe([app]);
                const obs = o.apps[0].observation;
                const tool = obs.tools.find(x => x.name === 'use_refs');
                const addr = `${obs.appId}.page.chunk`;
                assert.equal(t.adopt({
                    apps: [{ appId: obs.appId, instanceId: obs.instanceId, views: [{ viewId: 'page', toolIds: [tool.id] }], refs: [{ viewId: 'page', refId: 'chunk' }], closeViewIds: [] }],
                }).status, 'adopted');

                // 4x expansion of 1200B ref = 4800B > 4096B commandMaxLineBytes, whereas raw args are only ~80B!
                const blocked = await t.invoke({
                    kind: 'tool', appId: obs.appId, viewId: 'page', toolId: tool.id,
                    invocationId: 'expand-over-4k',
                    args: { a: addr, b: addr, c: addr, d: addr },
                    refSlots: ['a', 'b', 'c', 'd'],
                });
                assert.equal(blocked.status, 'rejected');
                assert.equal(blocked.admitted, false);
                assert.equal(blocked.issue.code, 'REF_ARGUMENT_BUDGET_EXCEEDED');

                // 3x expansion = 3600B + envelope < 4096B succeeds!
                const ok = await t.invoke({
                    kind: 'tool', appId: obs.appId, viewId: 'page', toolId: tool.id,
                    invocationId: 'expand-under-4k',
                    args: { a: addr, b: addr, c: addr },
                    refSlots: ['a', 'b', 'c'],
                });
                assert.equal(ok.status, 'completed');
                assert.equal(ok.admitted, true);
                const writes = (await readFile(logPath, 'utf8')).trim().split('\n');
                assert.equal(writes.length, 1, 'Over-budget Ref expansion must never enter handler');
                return {
                    commandMaxLineBytes: 4096,
                    rawArgsBytes: Buffer.byteLength(JSON.stringify({ a: addr, b: addr, c: addr, d: addr })),
                    expanded4xBytesApprox: 4 * refChunk.length,
                    blockedResult: { status: blocked.status, admitted: blocked.admitted, code: blocked.issue.code },
                    allowed3xStatus: ok.status,
                    handlerEntryCount: writes.length,
                };
            } finally {
                assert.deepEqual(t.release(), []);
            }
        } finally {
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-6: Non-wire standalone local Core API is NOT capped by 16 MiB Command wire limit
    // =========================================================================
    await runProbe('CE-6', 'Standalone non-wire local Core AppProducer -> SnapshotStore publishes 21 MiB UTF-8 CJK frame cleanly (unthrottled by 16 MiB Command cap)', async () => {
        const cjkChars = 7_000_000; // UTF-8 = 21,000,000 B (> 16 MiB), approx = 14M B, canonical = 42M B, total = 56M B <= 64 MiB
        const core = createSnapshotCore({ appId: 'local_core', instanceId: 'run-1' });
        const producer = new AppProducer('local_core', 'run-1');
        try {
            producer.defineViewTypes([{ name: 'Page', id: 'page', multiplicity: 'single', contextual: false, tools: [] }]);
            const committed = producer.commit(() => ({
                views: [{ key: 'page', type: 'Page', name: 'Page', body: '汉'.repeat(cjkChars), refs: [] }],
            }));
            assert.equal(committed.ok, true);
            const published = producer.publishTo(core.committer, { includeViewTypes: true });
            assert.equal(published.status, 'published');
            const stats = core.store.inspect();
            return {
                cjkChars,
                utf8BodyBytes: cjkChars * 3,
                publishStatus: published.status,
                storeStats: stats,
            };
        } finally {
            producer.close();
            core.lifecycle.dispose();
        }
    });

    console.log(JSON.stringify({
        probe: 'measure-capacity-counterexamples',
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        resolvedPackages: urls,
        status: 'ALL_REPRODUCED',
        count: results.length,
        results,
    }, null, 2));
} finally {
    await rm(scratch, { recursive: true, force: true });
}
