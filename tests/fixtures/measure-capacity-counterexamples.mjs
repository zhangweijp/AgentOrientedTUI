// Real-path cross-layer capacity inversion counterexamples & boundary controls (Backlog 12 · Wave 2 N2).
// Runs real @aotui/core, @aotui/sdk, @aotui/runtime, and @aotui/agent-driver-adapter
// against either a clean installed release consumer (--consumer <dir>) or workspace dist.
// Exit code 0 means all 7 inversions and 3 boundary controls were verified with exact error codes.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const consumerIdx = args.indexOf('--consumer');
const consumerDir = consumerIdx >= 0 ? resolve(args[consumerIdx + 1]) : process.env.AOTUI_PACKAGE_CONSUMER_DIR;
const expectMode = args.includes('--baseline')
    ? 'baseline'
    : args.includes('--expect-n3')
        ? 'n3'
        : 'fixed';
const expectN3Fixed = expectMode === 'n3' || expectMode === 'fixed';
const expectS3Fixed = expectMode === 'fixed';
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

function pkgRootDir(pkgName) {
    return consumerDir
        ? join(consumerDir, 'node_modules', ...pkgName.split('/'))
        : join(repoRoot, pkgName.replace('@aotui/', ''));
}

async function resolvePkgExport(pkgName, subpath = '.') {
    const pkgDir = pkgRootDir(pkgName);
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
    strictJsonl: pathToFileURL(resolve(pkgRootDir('@aotui/runtime'), 'dist/transport/strict-jsonl.js')).href,
};

const { checkWireJson, checkJsonLimits } = await import(urls.core);
const { createSnapshotCore } = await import(urls.coreHost);
const { AppProducer } = await import(urls.coreProducer);
const { createRuntime } = await import(urls.runtime);
const { SemanticAOTUIDrivenSource } = await import(urls.adapter);
const { parseStrictJsonLine } = await import(urls.strictJsonl);

const scratch = await realpath(await mkdtemp(join(tmpdir(), 'aotui-cap-ce-')));
const results = [];

async function runProbe(id, kind, title, fn) {
    const start = performance.now();
    const detail = await fn();
    results.push({ id, kind, title, elapsedMs: +(performance.now() - start).toFixed(1), ...detail });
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
    // CE-1a [INVERSION]: Producer (96 MiB approx) accepts -> SDK Worker (48 MiB approx) rejects
    // =========================================================================
    await runProbe('CE-1a', 'inversion', 'Producer accepts 26M ASCII frame (approx ~52 MiB <= 96 MiB), then SDK/Worker transport rejects with TRANSPORT_MESSAGE_TOO_LARGE', async () => {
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
                const obs = o1.apps[0].observation;
                const tool = obs.tools.find(t => t.name === 'grow');
                assert.equal(t1.adopt({ apps: [{ appId: obs.appId, instanceId: obs.instanceId, views: [{ viewId: 'page', toolIds: [tool.id] }], refs: [], closeViewIds: [] }] }).status, 'adopted');
                const invoked = await t1.invoke({ kind: 'tool', appId: obs.appId, viewId: 'page', toolId: tool.id, invocationId: 'grow-1', args: {} });
                assert.equal(invoked.status, 'completed');
                assert.equal(invoked.result.success, true);
            } finally {
                assert.deepEqual(t1.release(), []);
            }
            const diag = JSON.parse(await readFile(diagPath, 'utf8'));
            const afterPreview = await running.preview();
            if (expectS3Fixed) {
                assert.equal(diag.publishOk, false, 'Expected wire-profile app.publish() to reject 26M ASCII frame atomically before installing');
                assert.equal(diag.issue?.code, 'SNAPSHOT_CAPACITY');
                assert.equal(afterPreview.status, 'rejected');
                assert.equal(afterPreview.issue.code, 'SNAPSHOT_CAPACITY');
            } else {
                assert.equal(diag.publishOk, true, 'Expected Producer app.publish() to succeed under 96 MiB LOCAL_JSON_LIMITS');
                assert.equal(afterPreview.status, 'rejected');
                assert.equal(afterPreview.issue.code, 'TRANSPORT_MESSAGE_TOO_LARGE');
            }
            return {
                inversionReproduced: !expectS3Fixed,
                fixedVerified: expectS3Fixed,
                bodyChars: 26_000_000,
                wireUtf8Bytes: 26_000_000,
                approxBodyBytes: 52_000_000,
                producerPublishOk: diag.publishOk,
                producerIssue: diag.issue,
                runtimePreviewStatus: afterPreview.status,
                runtimePreviewIssue: afterPreview.issue,
            };
        } finally {
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-1b [INVERSION]: CJK 1.5x UTF-8 amplification — 5.6M CJK succeeds on Worker, kills Command (16 MiB)
    // =========================================================================
    await runProbe('CE-1b', 'inversion', '5.6M CJK chars (~10.68 MiB approx, 16,800,000 B UTF-8) succeeds on Worker but kills default 16 MiB Command channel with APP_PROTOCOL_CAPACITY', async () => {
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

            let wPreview = null;
            let workerError = null;
            try {
                const wApp = await desktop.openApp('ce1b_w');
                wPreview = await wApp.preview();
            } catch (err) {
                workerError = {
                    code: err?.code,
                    causeCode: err?.cause?.code ?? err?.cause?.cause?.code,
                    causeMessage: err?.cause?.message,
                };
            }

            let cmdError = null;
            try {
                await desktop.openApp('ce1b_c');
            } catch (err) {
                cmdError = {
                    code: err?.code,
                    causeCode: err?.cause?.code ?? err?.cause?.cause?.code,
                    causeMessage: err?.cause?.message,
                };
            }
            assert.ok(cmdError, 'Expected Command App to fail on 5.6M CJK > 16 MiB raw line');
            assert.equal(cmdError.causeCode, 'APP_PROTOCOL_CAPACITY');
            assert.match(cmdError.causeMessage, /16777216/);
            if (expectS3Fixed) {
                assert.ok(workerError, 'Expected Worker wire-profile publish to reject 16.8M UTF-8 CJK (> 10 MiB) at open');
                assert.equal(workerError.causeCode, 'SNAPSHOT_CAPACITY');
                assert.match(workerError.causeMessage, /10485760|App wire (frame|draft)/);
            } else {
                assert.equal(wPreview?.status, 'previewed');
                assert.equal(wPreview.views[0].body.length, cjkChars);
            }
            return {
                inversionReproduced: !expectS3Fixed,
                fixedVerified: expectS3Fixed,
                cjkChars,
                utf8BodyBytes: cjkChars * 3,
                approxBodyBytes: cjkChars * 2,
                workerPreviewStatus: wPreview?.status ?? 'open-rejected',
                workerOpenError: workerError,
                commandOpenError: cmdError,
            };
        } finally {
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-2 [INVERSION]: Unloaded SnapshotStore maxCurrentBytes (64 MiB) rejects 8.5M CJK due to 2x canonicalBytes
    // =========================================================================
    await runProbe('CE-2', 'inversion', '8.5M CJK frame passes Producer/SDK/Worker/Receiver (approx ~17 MiB << 48 MiB) then fails unloaded SnapshotStore due to 2x canonicalBytes', async () => {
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
            if (expectS3Fixed) {
                assert.equal(diag.publishOk, false, 'Expected wire-profile app.publish() to reject 25.5M UTF-8 CJK frame before reaching Store');
                assert.equal(diag.issue?.code, 'SNAPSHOT_CAPACITY');
                assert.equal(afterPreview.status, 'rejected');
                assert.equal(afterPreview.issue.code, 'SNAPSHOT_CAPACITY');
            } else {
                assert.equal(diag.publishOk, true);
                assert.equal(afterPreview.status, 'rejected');
                assert.equal(afterPreview.issue.code, 'SNAPSHOT_CAPACITY');
                assert.equal(afterPreview.issue.path, '$["views"][0]["body"]');
            }
            return {
                inversionReproduced: !expectS3Fixed,
                fixedVerified: expectS3Fixed,
                cjkChars,
                approxBodyBytes: cjkChars * 2,
                wireUtf8Bytes: cjkChars * 3,
                storeCanonicalChargeBytes: cjkChars * 6,
                storeTotalLogicalBytesApprox: cjkChars * 8,
                producerPublishOk: diag.publishOk,
                producerIssue: diag.issue,
                storePreviewStatus: afterPreview.status,
                storePreviewIssue: afterPreview.issue,
            };
        } finally {
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-2b [INVERSION + VALID SMALL CONTROL]: First-frame valid staticText viewType + body
    //        (Strictly omits illegal multiplicity on staticText declaration; small control passes first!)
    // =========================================================================
    await runProbe('CE-2b', 'inversion', 'Valid staticText viewType (4 MiB) + 4.5M CJK succeeds on small control & Worker, but pushes Command open packet over 16 MiB', async () => {
        const staticChars = 4 * 1024 * 1024;
        const bodyCjk = 4_500_000;

        const makeCmdSource = (sLen, bLen) => makePythonCommandApp(`
# Static ViewType declaration permits ONLY name, id, staticText (no multiplicity).
VIEW_TYPES = [
    {"name": "Guide", "id": "guide", "staticText": "S" * ${sLen}},
    {"name": "Page", "id": "page", "multiplicity": "single", "contextual": False, "hasClose": False, "tools": []},
]
def make_frame(epoch):
    return {
        "sourceEpoch": epoch, "refs": [],
        "views": [
            {"id": "guide", "type": "Guide", "viewInstanceId": "m:1"},
            {"id": "page", "type": "Page", "viewInstanceId": "m:2", "name": "Page", "body": "汉" * ${bLen}, "tools": [], "canClose": False},
        ],
    }
def handle_tool(pkt):
    return {"success": True}
`);

        const smallCmdPath = join(scratch, 'ce2b-cmd-small.py');
        const bigCmdPath = join(scratch, 'ce2b-cmd-big.py');
        const workerPath = join(scratch, 'ce2b-worker.mjs');
        await writeFile(smallCmdPath, makeCmdSource(1024, 1024), 'utf8');
        await writeFile(bigCmdPath, makeCmdSource(staticChars, bodyCjk), 'utf8');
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

        const runtime = createRuntime({ worker: { timeoutMs: 12_000, maxWorkers: 3 } });
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'ce2b_small', name: 'ce2b_small', command: ['python3', '-u', smallCmdPath] });
            desktop.registerApp({ installationId: 'ce2b_w', name: 'ce2b_w', modulePath: workerPath });
            desktop.registerApp({ installationId: 'ce2b_c', name: 'ce2b_c', command: ['python3', '-u', bigCmdPath] });

            // 1. Small control proves exact staticText declaration shape is protocol-valid and publishes cleanly.
            const smallApp = await desktop.openApp('ce2b_small');
            const smallPreview = await smallApp.preview();
            assert.equal(smallPreview.status, 'previewed');
            assert.equal(smallPreview.views.find(v => v.id === 'guide').body.length, 1024);

            // 2. Worker path: succeeds on baseline/n3, rejected consistently under S3 (4 MiB viewTypes > 2 MiB cap).
            let wPreview = null;
            let workerError = null;
            try {
                const wApp = await desktop.openApp('ce2b_w');
                wPreview = await wApp.preview();
            } catch (err) {
                workerError = { code: err?.code, causeCode: err?.cause?.code ?? err?.cause?.cause?.code, causeMessage: err?.cause?.message };
            }

            // 3. Same large first frame kills Command open packet at 16 MiB raw line.
            let cmdError = null;
            try {
                await desktop.openApp('ce2b_c');
            } catch (err) {
                cmdError = { code: err?.code, causeCode: err?.cause?.code ?? err?.cause?.cause?.code, causeMessage: err?.cause?.message };
            }
            assert.ok(cmdError);
            assert.equal(cmdError.causeCode, 'APP_PROTOCOL_CAPACITY');
            assert.match(cmdError.causeMessage, /16777216/);
            if (expectS3Fixed) {
                assert.ok(workerError, 'Expected Worker to reject 4 MiB viewTypes (> 2 MiB cap) at open');
                assert.equal(workerError.causeCode, 'SNAPSHOT_CAPACITY');
                assert.match(workerError.causeMessage, /2097152|App wire viewTypes/);
            } else {
                assert.equal(wPreview?.status, 'previewed');
            }
            return {
                inversionReproduced: !expectS3Fixed,
                fixedVerified: expectS3Fixed,
                smallControlPreviewStatus: smallPreview.status,
                staticTextUtf8Bytes: staticChars,
                frameBodyCjkChars: bodyCjk,
                frameBodyUtf8Bytes: bodyCjk * 3,
                combinedOpenWireBytesApprox: staticChars + bodyCjk * 3,
                workerPreviewStatus: wPreview?.status ?? 'open-rejected',
                workerOpenError: workerError,
                commandOpenError: cmdError,
            };
        } finally {
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-3 [INVERSION]: Dense small nodes (1,050,000 empty arrays = 3.00 MiB wire)
    // =========================================================================
    await runProbe('CE-3', 'inversion', 'Dense small nodes (1,050,000 empty arrays = 3.00 MiB UTF-8 wire) passes Producer, fails Worker & Command approx/node limits', async () => {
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
            if (expectS3Fixed) {
                assert.equal(diag.publishOk, false, 'Expected wire-profile app.publish() to reject 1.05M nodes (> 200,000 cap)');
                assert.equal(diag.issue?.code, 'SNAPSHOT_CAPACITY');
                assert.equal(wPreview.status, 'rejected');
                assert.equal(wPreview.issue.code, 'SNAPSHOT_CAPACITY');
            } else {
                assert.equal(diag.publishOk, true);
                assert.equal(wPreview.status, 'rejected');
                assert.equal(wPreview.issue.code, 'TRANSPORT_MESSAGE_TOO_LARGE');
            }

            let cmdError = null;
            try {
                await desktop.openApp('ce3_c');
            } catch (err) {
                cmdError = { code: err?.code, causeCode: err?.cause?.code ?? err?.cause?.cause?.code, causeMessage: err?.cause?.message };
            }
            assert.ok(cmdError);
            assert.equal(cmdError.causeCode, 'APP_PROTOCOL_CAPACITY');
            assert.match(cmdError.causeMessage, /allocation|byte budget|node/i);
            return {
                inversionReproduced: !expectS3Fixed,
                fixedVerified: expectS3Fixed,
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
    // CE-4 [INVERSION]: Native ToolResult (520 KiB) vs PTC Console FRAME_BYTES (192 KiB)
    // =========================================================================
    await runProbe('CE-4', 'inversion', '250 KiB ToolResult succeeds on Native (520 KiB) but fails post-side-effect in PTC Console (192 KiB FRAME_BYTES)', async () => {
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
                    code: `const res = await tools[${JSON.stringify(toolName)}]({ args: { tag: "console" } }); console.log("LEN=" + res.blob.length);`,
                }, 'call-console');
                const subcalls = consoleRes.result?.subcalls ?? [];
                assert.equal(subcalls.length, 1);
                assert.equal(subcalls[0].toolName, toolName);
                assert.equal(subcalls[0].status, 'completed');
                assert.equal(subcalls[0].admitted, true);
                const diskWrites = (await readFile(logPath, 'utf8')).trim().split('\n');
                assert.deepEqual(diskWrites, ['native', 'console']);
                if (expectN3Fixed) {
                    assert.equal(consoleRes.outcomeStatus, 'succeeded', JSON.stringify(consoleRes));
                    assert.ok(consoleRes.result.output.includes('LEN=' + payloadBytes), JSON.stringify(consoleRes.result.output));
                } else {
                    assert.equal(consoleRes.outcomeStatus, 'failed');
                    assert.equal(consoleRes.error.code, 'CONSOLE_PROGRAM_FAILED');
                    assert.match(consoleRes.error.message, /exceeds the Console limit/i);
                }
                return {
                    inversionReproduced: !expectN3Fixed,
                    fixedVerified: expectN3Fixed,
                    payloadBytes,
                    nativeOutcome: nativeRes.outcomeStatus,
                    nativeReturnedBytes: nativeRes.result.blob.length,
                    consoleOutcome: consoleRes.outcomeStatus,
                    consoleOutput: consoleRes.result?.output,
                    consoleError: consoleRes.error,
                    consoleSubcalls: subcalls,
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
    // CE-5 [POSITIVE CONTROL]: Existing Ref expansion pre-admission interception (zero side effect)
    //        Note: worker-host.ts:284 uses Runtime randomUUID() (always 36 ASCII bytes) as wire id,
    //        NOT caller invocationId; checkDispatch 36B placeholder matches actual wire envelope exactly.
    // =========================================================================
    await runProbe('CE-5', 'positive-control', 'Existing Ref expansion pre-dispatch check intercepts 4x expansion before handler entry (zero side effect) while 3x succeeds', async () => {
        const logPath = join(scratch, 'ce5-writes.log');
        const cmdPath = join(scratch, 'ce5-cmd.py');
        const refChunk = 'R'.repeat(1200);
        await writeFile(cmdPath, makePythonCommandApp(`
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

                const blocked = await t.invoke({
                    kind: 'tool', appId: obs.appId, viewId: 'page', toolId: tool.id,
                    invocationId: 'expand-over-4k',
                    args: { a: addr, b: addr, c: addr, d: addr },
                    refSlots: ['a', 'b', 'c', 'd'],
                });
                assert.equal(blocked.status, 'rejected');
                assert.equal(blocked.admitted, false);
                assert.equal(blocked.issue.code, 'REF_ARGUMENT_BUDGET_EXCEEDED');
                if (expectN3Fixed) {
                    assert.match(blocked.issue.message, /4096 UTF-8 bytes/);
                    assert.match(blocked.issue.message, /required >= 4097/);
                }

                const ok = await t.invoke({
                    kind: 'tool', appId: obs.appId, viewId: 'page', toolId: tool.id,
                    invocationId: 'expand-under-4k',
                    args: { a: addr, b: addr, c: addr },
                    refSlots: ['a', 'b', 'c'],
                });
                assert.equal(ok.status, 'completed');
                assert.equal(ok.admitted, true);
                const writes = (await readFile(logPath, 'utf8')).trim().split('\n');
                assert.equal(writes.length, 1);
                assert.equal(writes[0].length, 36, 'Wire packet id is Runtime randomUUID() (36 ASCII bytes)');
                return {
                    controlVerified: true,
                    commandMaxLineBytes: 4096,
                    rawArgsBytes: Buffer.byteLength(JSON.stringify({ a: addr, b: addr, c: addr, d: addr })),
                    expanded4xBytesApprox: 4 * refChunk.length,
                    blockedResult: { status: blocked.status, admitted: blocked.admitted, code: blocked.issue.code, message: blocked.issue.message },
                    allowed3xStatus: ok.status,
                    handlerEntryCount: writes.length,
                    wirePacketIdBytes: writes[0].length,
                };
            } finally {
                assert.deepEqual(t.release(), []);
            }
        } finally {
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-6 [POSITIVE CONTROL]: Standalone non-wire local Core is NOT capped by 16 MiB Command limit
    // =========================================================================
    await runProbe('CE-6', 'positive-control', 'Standalone non-wire local Core AppProducer -> SnapshotStore publishes 21 MiB UTF-8 CJK frame cleanly', async () => {
        const cjkChars = 7_000_000;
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
                controlVerified: true,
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

    // =========================================================================
    // CE-7 [NEW INVERSION — N2-B2]: Receiver expanded route ID amplification
    //       512-char ViewType x 800 views x 100 short tool names: raw Frame is < 1 MiB
    //       and passes raw wire limits (10 MiB / 200K nodes / 16 MiB raw / 48 MiB raw approx),
    //       but Receiver expands each binding to a ~539B [appId,type,toolName] route repeated 80,000x
    //       -> ~86 MiB approx in expanded draft -> unloaded SnapshotStore rejects SNAPSHOT_CAPACITY!
    // =========================================================================
    await runProbe('CE-7', 'inversion', 'Receiver route expansion turns <1 MiB raw Frame (512B ViewType x 800 views x 100 tools) into >86 MiB expanded draft and fails unloaded Store with SNAPSHOT_CAPACITY', async () => {
        const makeRouteApp = (viewCount) => makePythonCommandApp(`
TYPE_NAME = "T" * 512
TOOL_NAMES = [f"t{i}" for i in range(100)]
VIEW_TYPES = [{
    "name": TYPE_NAME, "multiplicity": "multiple", "contextual": False, "hasClose": False,
    "tools": [{"name": name, "description": "d", "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}} for name in TOOL_NAMES],
}]
def make_frame(epoch):
    return {
        "sourceEpoch": epoch, "refs": [],
        "views": [
            {"id": f"p_{i+1}", "type": TYPE_NAME, "viewInstanceId": f"m:{i+1}", "name": f"v{i}", "body": "b", "tools": TOOL_NAMES, "canClose": False}
            for i in range(${viewCount})
        ],
    }
def handle_tool(pkt):
    return {"success": True}
`);

        const smallPath = join(scratch, 'ce7-small.py');
        const bigPath = join(scratch, 'ce7-big.py');
        await writeFile(smallPath, makeRouteApp(2), 'utf8');
        await writeFile(bigPath, makeRouteApp(800), 'utf8');

        // Independently build the exact raw frame/viewTypes object in JS to check raw wire limits
        const typeName = 'T'.repeat(512);
        const toolNames = Array.from({ length: 100 }, (_, i) => `t${i}`);
        const rawViewTypes = [{
            name: typeName, multiplicity: 'multiple', contextual: false, hasClose: false,
            tools: toolNames.map(name => ({ name, description: 'd', inputSchema: { type: 'object', properties: {}, additionalProperties: false } })),
        }];
        const rawFrame = {
            sourceEpoch: 1, refs: [],
            views: Array.from({ length: 800 }, (_, i) => ({
                id: `p_${i + 1}`, type: typeName, viewInstanceId: `m:${i + 1}`, name: `v${i}`, body: 'b', tools: toolNames, canClose: false,
            })),
        };
        const rawFrameBytes = Buffer.byteLength(JSON.stringify(rawFrame), 'utf8');
        const rawViewTypesBytes = Buffer.byteLength(JSON.stringify(rawViewTypes), 'utf8');
        // Verify raw inputs pass proposed 10 MiB / 200K / 128 frame, 2 MiB / 20K / 32 viewTypes, and 48 MiB raw approx
        checkWireJson(rawFrame, { maxDepth: 128, maxNodes: 200_000, maxCanonicalBytes: 10 * 1024 * 1024 });
        checkWireJson(rawViewTypes, { maxDepth: 32, maxNodes: 20_000, maxCanonicalBytes: 2 * 1024 * 1024 });
        checkJsonLimits({ frame: rawFrame, viewTypes: rawViewTypes }, { maxDepth: 164, maxNodes: 1_048_576, maxApproxBytes: 48 * 1024 * 1024, nodeBytes: 48 });

        const runtime = createRuntime({ worker: { timeoutMs: 12_000, maxWorkers: 2 } });
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'ce7_small', name: 'ce7_small', command: ['python3', '-u', smallPath] });
            desktop.registerApp({ installationId: 'ce7_big', name: 'ce7_big', command: ['python3', '-u', bigPath] });

            // 1. Small control (2 views x 100 tools) succeeds cleanly!
            const smallApp = await desktop.openApp('ce7_small');
            const smallPreview = await smallApp.preview();
            assert.equal(smallPreview.status, 'previewed');
            assert.equal(smallPreview.views.length, 2);

            // 2. Large 800 views x 100 tools fails unloaded Store with SNAPSHOT_CAPACITY!
            let bigError = null;
            try {
                await desktop.openApp('ce7_big');
            } catch (err) {
                bigError = { code: err?.code, causeCode: err?.cause?.code ?? err?.cause?.cause?.code, causeMessage: err?.cause?.message };
            }
            assert.ok(bigError, 'Expected 800x100 expanded routes to fail');
            assert.equal(bigError.causeCode, 'SNAPSHOT_CAPACITY');
            if (expectS3Fixed) {
                assert.match(bigError.causeMessage, /App wire draft|10485760/);
            }
            const shortRouteBytes = Buffer.byteLength(JSON.stringify(['ce7_big', typeName, 't0']), 'utf8');
            const longRouteBytes = Buffer.byteLength(JSON.stringify(['ce7_big', typeName, 't99']), 'utf8');
            const exactToolIdsApproxBytes = 800 * (10 * shortRouteBytes * 2 + 90 * longRouteBytes * 2);
            return {
                inversionReproduced: !expectS3Fixed,
                fixedVerified: expectS3Fixed,
                smallControlPreviewStatus: smallPreview.status,
                viewTypeNameBytes: typeName.length,
                views: 800,
                toolsPerView: 100,
                totalBindings: 80_000,
                rawFrameBytes,
                rawViewTypesBytes,
                rawCombinedBytes: rawFrameBytes + rawViewTypesBytes,
                minExpandedRouteBytes: shortRouteBytes,
                maxExpandedRouteBytes: longRouteBytes,
                expandedToolIdsApproxFloorBytes: 80_000 * (shortRouteBytes * 2),
                expandedToolIdsApproxExactBytes: exactToolIdsApproxBytes,
                commandOpenError: bigError,
            };
        } finally {
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    });

    // =========================================================================
    // CE-8 [BOUNDARY CONTROL — N2-B2]: Redundant \uXXXX escaping violates 16 MiB raw line
    //       even when compact UTF-8 is only 2.67 MiB (proving compact sender encoding is required)
    // =========================================================================
    await runProbe('CE-8', 'boundary-control', '2.8M ASCII chars encoded with redundant \\u0061 escapes (2.67 MiB compact vs 16.8M B raw line) rejected by strict-jsonl with APP_PROTOCOL_CAPACITY', async () => {
        const count = 2_800_000;
        const rawLine = '"' + '\\u0061'.repeat(count) + '"';
        const rawBuf = Buffer.from(rawLine, 'utf8');
        const compactBytes = count + 2;
        const limit16MiB = 16 * 1024 * 1024;
        assert.ok(compactBytes < 3 * 1024 * 1024);
        assert.ok(rawBuf.length > limit16MiB);

        const res = parseStrictJsonLine(rawBuf, {
            maxLineBytes: limit16MiB,
            maxDepth: 164,
            maxNodes: 1_048_576,
            maxApproxBytes: 48 * 1024 * 1024,
        }, { stdioMode: false, checkValueDomain: false });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'APP_PROTOCOL_CAPACITY');
        return {
            controlVerified: true,
            charCount: count,
            compactUtf8Bytes: compactBytes,
            rawLineBytes: rawBuf.length,
            maxLineBytes: limit16MiB,
            strictJsonlResult: { ok: res.ok, kind: res.kind, code: res.code, message: res.message },
        };
    });

    const inversions = results.filter(r => r.kind === 'inversion');
    const controls = results.filter(r => r.kind !== 'inversion');
    console.log(JSON.stringify({
        probe: 'measure-capacity-counterexamples',
        expectMode,
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        resolvedPackages: urls,
        status: 'ALL_VERIFIED',
        counts: { total: results.length, inversions: inversions.length, controls: controls.length },
        results,
    }, null, 2));
} finally {
    await rm(scratch, { recursive: true, force: true });
}
