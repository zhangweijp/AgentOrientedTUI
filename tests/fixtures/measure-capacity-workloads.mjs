// Real single-app and multi-app workload capacity measurement for Backlog 12 (Wave 2 N2).
// Separates two independent passes so instrumentation NEVER contaminates latency/CPU/RSS:
//   Pass 1 (benchmark, zero hook): clean observe/getContext latency, CPU, process stage memory, and presentation estimate.
//   Pass 2 (inspect, test-only Receiver/Store wrapper): exact incoming rawFrame, first-frame viewTypes,
//          and actual SnapshotStore.inspect() (currentBytes, heldSnapshotBytes, activeHolds) correlated by app/instance/epoch.
// Usage: node --expose-gc tests/fixtures/measure-capacity-workloads.mjs [--consumer <dir>] [--mode both|benchmark|inspect]
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const consumerIdx = args.indexOf('--consumer');
const consumerDir = consumerIdx >= 0 ? resolve(args[consumerIdx + 1]) : process.env.AOTUI_PACKAGE_CONSUMER_DIR;
const modeIdx = args.indexOf('--mode');
const mode = modeIdx >= 0 ? args[modeIdx + 1] : 'both';
assert.ok(['both', 'benchmark', 'inspect'].includes(mode), `Invalid --mode: ${mode}`);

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
    runtime: await resolvePkgExport('@aotui/runtime', '.'),
    adapter: await resolvePkgExport('@aotui/agent-driver-adapter', '.'),
    receiver: pathToFileURL(resolve(pkgRootDir('@aotui/runtime'), 'dist/transport/snapshot/receiver.js')).href,
};

const { createRuntime, readAppManifest } = await import(urls.runtime);
const { SemanticAOTUIDrivenSource } = await import(urls.adapter);
const { SemanticSnapshotReceiver } = await import(urls.receiver);

const mib = 1024 * 1024;
const round = (n, digits = 2) => +n.toFixed(digits);

function memStageSample() {
    const { rss, heapUsed } = process.memoryUsage();
    return {
        rssMiB: round(rss / mib),
        heapUsedMiB: round(heapUsed / mib),
        processMaxRssKiB: process.resourceUsage().maxRSS,
    };
}

function measureJsonMetrics(value) {
    let nodes = 0;
    let maxDepth = 0;
    let approxBytes48 = 0;
    let compactUtf8Bytes = 0;

    function jsonStrBytes(str) {
        let b = 2;
        for (let i = 0; i < str.length; i++) {
            const c = str.charCodeAt(i);
            if (c < 0x80) {
                if (c === 0x22 || c === 0x5c || c < 0x20) {
                    b += c >= 0x20 || c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6;
                } else b += 1;
            } else if (c < 0x800) b += 2;
            else if (c >= 0xd800 && c <= 0xdbff) { b += 4; i++; }
            else b += 3;
        }
        return b;
    }

    function walk(v, depth) {
        nodes++;
        if (depth > maxDepth) maxDepth = depth;
        approxBytes48 += 48;
        if (v === null || typeof v === 'boolean') {
            compactUtf8Bytes += v === false ? 5 : 4;
            return;
        }
        if (typeof v === 'number') {
            approxBytes48 += 24;
            compactUtf8Bytes += String(v).length;
            return;
        }
        if (typeof v === 'string') {
            approxBytes48 += v.length * 2;
            compactUtf8Bytes += jsonStrBytes(v);
            return;
        }
        if (Array.isArray(v)) {
            compactUtf8Bytes += 2 + Math.max(v.length - 1, 0);
            for (let i = 0; i < v.length; i++) walk(v[i], depth + 1);
            return;
        }
        if (typeof v === 'object') {
            const keys = Object.keys(v);
            compactUtf8Bytes += 2 + Math.max(keys.length - 1, 0);
            for (const k of keys) {
                approxBytes48 += k.length * 2 + 4;
                compactUtf8Bytes += jsonStrBytes(k) + 1;
                walk(v[k], depth + 1);
            }
        }
    }

    walk(value, 0);
    return { compactUtf8Bytes, nodes, maxDepth, approxBytes48 };
}

function estimatePresentationCost(messages, tools) {
    const serializedMessages = JSON.stringify(messages);
    const serializedTools = JSON.stringify(Object.entries(tools).map(([name, t]) => ({
        name,
        description: t.description,
        inputSchema: t.inputSchema?.jsonSchema ?? t.inputSchema,
    })));
    const messagesBytes = Buffer.byteLength(serializedMessages, 'utf8');
    const toolsBytes = Buffer.byteLength(serializedTools, 'utf8');
    const totalBytes = messagesBytes + toolsBytes;
    const msgCount = messages.length;
    const toolCount = Object.keys(tools).length;
    const safety = Math.max(256, Math.ceil(totalBytes * 0.05)) + 8 * (msgCount + toolCount);
    const utf8PlusSafetyUpperBound = totalBytes + safety;
    const combinedText = serializedMessages + serializedTools;
    let ascii = 0;
    let nonAscii = 0;
    for (let i = 0; i < combinedText.length; i++) {
        if (combinedText.charCodeAt(i) < 0x80) ascii++;
        else nonAscii++;
    }
    const heuristicBpeTokens = Math.ceil(ascii / 4 + nonAscii / 1.5);
    return {
        messagesBytes,
        toolsBytes,
        totalBytes,
        messageCount: msgCount,
        toolCount,
        utf8PlusSafetyUpperBound,
        heuristicBpeTokens,
        note: 'Presentation-level estimate from SemanticAOTUIDrivenSource.getContext(); NOT an llm-client.ts Provider-encoded request measurement or exact model tokenizer count.',
    };
}

async function waitUntil(fn, label, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
        const value = await fn();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
        await new Promise(r => setTimeout(r, 25));
    }
}

async function invokeTool(desktop, app, toolName, args, viewId) {
    const turn = desktop.beginTurn();
    try {
        const obsRes = await turn.observe([app]);
        assert.equal(obsRes.status, 'observed');
        const entry = obsRes.apps[0];
        assert.equal(entry.status, 'observed');
        const { observation } = entry;
        const tool = observation.tools.find(t => t.name === toolName);
        assert.ok(tool, `Tool not found: ${toolName}`);
        const targetView = viewId
            ? observation.views.find(v => v.id === viewId)
            : observation.views.find(v => v.toolIds.includes(tool.id));
        assert.ok(targetView, `View not found for ${toolName}`);
        const adopted = turn.adopt({
            apps: [{
                appId: observation.appId,
                instanceId: observation.instanceId,
                views: [{ viewId: targetView.id, toolIds: [tool.id] }],
                refs: [],
                closeViewIds: [],
            }],
        });
        assert.equal(adopted.status, 'adopted');
        const res = await turn.invoke({
            kind: 'tool',
            appId: observation.appId,
            viewId: targetView.id,
            toolId: tool.id,
            invocationId: `${toolName}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            args,
        });
        assert.equal(res.status, 'completed', `${toolName}: ${JSON.stringify(res)}`);
        assert.equal(res.result.success, true, `${toolName}: ${JSON.stringify(res.result)}`);
        return res.result;
    } finally {
        assert.deepEqual(turn.release(), []);
    }
}

async function populateIdeFiles(dir, count, bytesPerFile, cjkMix = false) {
    await mkdir(dir, { recursive: true });
    const files = [];
    for (let i = 0; i < count; i++) {
        const fp = join(dir, `module-${String(i).padStart(2, '0')}.ts`);
        const line = cjkMix
            ? `export const item_${i} = "中文注释与业务逻辑说明 payload-${i} "; // ${'x'.repeat(48)}\n`
            : `export function handler_${i}(input: string): string { return input + " #${i} ${'a'.repeat(32)}"; }\n`;
        const lineBytes = Buffer.byteLength(line, 'utf8');
        const reps = Math.max(1, Math.floor(bytesPerFile / lineBytes));
        await writeFile(fp, line.repeat(reps), 'utf8');
        files.push(fp);
    }
    return files;
}

async function setupIde(desktop, folder, dataDir, count, bytesPerFile, cjkMix = false) {
    const manifest = await readAppManifest(join(repoRoot, 'demo-apps', 'aotui-ide'));
    const projectPath = join(folder, 'ide-ws');
    const files = await populateIdeFiles(projectPath, count, bytesPerFile, cjkMix);
    desktop.registerApp({
        installationId: 'ide', name: manifest.metadata.app_name, modulePath: manifest.modulePath,
        config: { projectPath, AOTUI_DATA_DIR: join(dataDir, 'ide') },
    });
    const app = await desktop.openApp('ide');
    await waitUntil(async () => {
        const t = desktop.beginTurn();
        try {
            const o = await t.observe([app]);
            return o.status === 'observed' && o.apps[0]?.status === 'observed' &&
                o.apps[0].observation.tools.some(x => x.name === 'multi_open_file');
        } finally { t.release(); }
    }, 'ide ready');
    if (files.length > 0) {
        await invokeTool(desktop, app, 'multi_open_file', { filePaths: files });
    }
    return app;
}

async function setupTerminal(desktop, folder, dataDir, termCount, linesPerTerm, expandTail = 0) {
    const manifest = await readAppManifest(join(repoRoot, 'demo-apps', 'terminal-app'));
    const projectPath = join(folder, 'term-ws');
    await mkdir(projectPath, { recursive: true });
    desktop.registerApp({
        installationId: 'terminal', name: manifest.metadata.app_name, modulePath: manifest.modulePath,
        config: { projectPath, AOTUI_DATA_DIR: join(dataDir, 'terminal') },
    });
    const app = await desktop.openApp('terminal');
    for (let i = 0; i < termCount; i++) {
        const tag = `TERM_DONE_${i}`;
        const cmd = `python3 -c 'for n in range(${linesPerTerm}): print(f"[t${i} #{n:04d}] build output 日志输出 status=ok payload=" + "x"*60); print("${tag}")'`;
        const res = await invokeTool(desktop, app, 'new_terminal_and_send_command', { command: cmd });
        await waitUntil(async () => {
            const pv = await app.preview();
            return pv.status === 'previewed' && pv.views.some(v => v.type === 'Terminal' && v.body.includes(tag) && !v.body.includes('Status:** running'));
        }, `terminal ${i} done`);
        if (expandTail > 0 && res.data?.view_id) {
            await invokeTool(desktop, app, 'load_more_output', { tail_lines: expandTail }, res.data.view_id);
        }
    }
    return app;
}

async function setupPlanning(desktop, folder, dataDir, planCount, phasesPerPlan, tasksPerPhase) {
    const manifest = await readAppManifest(join(repoRoot, 'demo-apps', 'planning-app'));
    const dbPath = join(folder, 'planning.sqlite');
    desktop.registerApp({
        installationId: 'planning', name: manifest.metadata.app_name, modulePath: manifest.modulePath,
        config: { planningDbPath: dbPath, AOTUI_DATA_DIR: join(dataDir, 'planning') },
    });
    const app = await desktop.openApp('planning');
    for (let p = 0; p < planCount; p++) {
        const phases = Array.from({ length: phasesPerPlan }, (_, ph) => ({
            title: `Phase ${ph + 1}: 阶段规划与验收 ${p}-${ph}`,
            description: `阶段 ${ph + 1} 详细目标与跨模块依赖说明（Plan ${p + 1}）`,
            tasks: Array.from({ length: tasksPerPhase }, (_, tk) => ({
                title: `Task ${ph + 1}.${tk + 1}: 执行与回归检查项`,
                description: `验证模块 ${p}-${ph}-${tk} 的数据边界、错误处理与资源归还`,
            })),
        }));
        await invokeTool(desktop, app, 'create_plan', {
            title: `Plan #${p + 1} — 容量与稳定性专项实施`,
            description: `计划 ${p + 1} 覆盖构帧、传输、存储与调用链路的真实负载评估。`,
            phases,
        });
    }
    return app;
}

const scenarioSpecs = [
    {
        id: 'ide-normal', group: 'single-ide', tier: 'normal',
        description: 'IDE: 3 files (~4 KiB each)',
        workloadRationale: 'Typical small editing session (3 open files).',
        setup: async (d, f, data) => [await setupIde(d, f, data, 3, 4 * 1024, true)],
    },
    {
        id: 'ide-peak', group: 'single-ide', tier: 'peak',
        description: 'IDE: 16 files (~64 KiB each, ~1 MiB total)',
        workloadRationale: 'Active multi-file refactor session approaching typical 256K-token model windows.',
        setup: async (d, f, data) => [await setupIde(d, f, data, 16, 64 * 1024, true)],
    },
    {
        id: 'ide-near-limit', group: 'single-ide', tier: 'near-limit',
        description: 'IDE: 32 files (~240 KiB each, ~7.5 MiB total CJK+TS)',
        workloadRationale: 'Near IDE internal 8 MiB projection ceiling (32 large CJK+TS files).',
        setup: async (d, f, data) => [await setupIde(d, f, data, 32, 240 * 1024, true)],
    },
    {
        id: 'terminal-normal', group: 'single-terminal', tier: 'normal',
        description: 'Terminal: 1 terminal, 20 lines',
        workloadRationale: 'Typical single-command shell output.',
        setup: async (d, f, data) => [await setupTerminal(d, f, data, 1, 20, 0)],
    },
    {
        id: 'terminal-peak', group: 'single-terminal', tier: 'peak',
        description: 'Terminal: 4 terminals, 200 lines each, +150 tail',
        workloadRationale: 'Selected high-activity parallel build/test terminal session.',
        setup: async (d, f, data) => [await setupTerminal(d, f, data, 4, 200, 150)],
    },
    {
        id: 'terminal-near-limit', group: 'single-terminal', tier: 'high-business-load',
        description: 'Terminal: 8 terminals, 400 lines each, +350 tail',
        workloadRationale: 'Selected heavy business workload (8 expanded terminals); NOT claimed to be a Runtime hard ceiling.',
        setup: async (d, f, data) => [await setupTerminal(d, f, data, 8, 400, 350)],
    },
    {
        id: 'planning-normal', group: 'single-planning', tier: 'normal',
        description: 'Planning: 1 plan (2 phases x 2 tasks)',
        workloadRationale: 'Typical active task plan.',
        setup: async (d, f, data) => [await setupPlanning(d, f, data, 1, 2, 2)],
    },
    {
        id: 'planning-peak', group: 'single-planning', tier: 'peak',
        description: 'Planning: 5 plans (4 phases x 5 tasks each)',
        workloadRationale: 'Multi-plan workspace with structured Refs and View contexts.',
        setup: async (d, f, data) => [await setupPlanning(d, f, data, 5, 4, 5)],
    },
    {
        id: 'planning-near-limit', group: 'single-planning', tier: 'high-business-load',
        description: 'Planning: 10 plans (8 phases x 6 tasks each)',
        workloadRationale: 'Selected heavy business workload (10 deep plans with Refs + contexts); NOT claimed to be a Runtime hard ceiling.',
        setup: async (d, f, data) => [await setupPlanning(d, f, data, 10, 8, 6)],
    },
    {
        id: 'multi-normal', group: 'multi-app', tier: 'normal',
        description: 'Combined: IDE (3x4KiB) + Terminal (1x20L) + Planning (1 plan)',
        workloadRationale: 'Typical 3-App Personal Desktop.',
        setup: async (d, f, data) => [
            await setupIde(d, f, data, 3, 4 * 1024, true),
            await setupTerminal(d, f, data, 1, 20, 0),
            await setupPlanning(d, f, data, 1, 2, 2),
        ],
    },
    {
        id: 'multi-peak', group: 'multi-app', tier: 'peak',
        description: 'Combined: IDE (12x64KiB) + Terminal (4x200L) + Planning (5 plans)',
        workloadRationale: 'Busy 3-App Personal Desktop.',
        setup: async (d, f, data) => [
            await setupIde(d, f, data, 12, 64 * 1024, true),
            await setupTerminal(d, f, data, 4, 200, 150),
            await setupPlanning(d, f, data, 5, 4, 5),
        ],
    },
    {
        id: 'multi-near-limit', group: 'multi-app', tier: 'near-limit',
        description: 'Combined: IDE (24x180KiB) + Terminal (6x300L) + Planning (8 plans)',
        workloadRationale: 'Heavy 3-App Personal Desktop near multi-megabyte single-turn projection.',
        setup: async (d, f, data) => [
            await setupIde(d, f, data, 24, 180 * 1024, true),
            await setupTerminal(d, f, data, 6, 300, 250),
            await setupPlanning(d, f, data, 8, 6, 5),
        ],
    },
];

// =============================================================================
// Pass 1: Clean unhooked benchmark (latency, CPU, process stage memory, presentation estimate)
// =============================================================================
async function runBenchmarkPass() {
    const out = [];
    for (const spec of scenarioSpecs) {
        const folder = await realpath(await mkdtemp(join(tmpdir(), `aotui-wl-bench-${spec.id}-`)));
        const dataDir = join(folder, 'data');
        await mkdir(dataDir, { recursive: true });
        const runtime = createRuntime({ worker: { timeoutMs: 25_000, maxWorkers: 6 } });
        let source;
        try {
            const desktop = await runtime.createDesktop();
            const apps = await spec.setup(desktop, folder, dataDir);
            source = new SemanticAOTUIDrivenSource(desktop);

            global.gc?.();
            const cpuBefore = process.cpuUsage();

            const obsStart = performance.now();
            const turn = desktop.beginTurn();
            let observationViews = 0;
            try {
                const batch = await turn.observe(apps);
                assert.equal(batch.status, 'observed');
                for (const item of batch.apps) {
                    assert.equal(item.status, 'observed');
                    observationViews += item.observation.views.length;
                }
            } finally {
                assert.deepEqual(turn.release(), []);
            }
            const observeMs = round(performance.now() - obsStart, 2);

            const ctxStart = performance.now();
            const ctx = await source.getContext();
            let presentationEstimate;
            try {
                await ctx.adopt();
                presentationEstimate = estimatePresentationCost(ctx.messages, ctx.tools);
            } finally {
                await ctx.release();
            }
            const getContextMs = round(performance.now() - ctxStart, 2);
            const cpuDelta = process.cpuUsage(cpuBefore);
            const cpuMs = round((cpuDelta.user + cpuDelta.system) / 1000, 2);

            out.push({
                id: spec.id,
                group: spec.group,
                tier: spec.tier,
                description: spec.description,
                workloadRationale: spec.workloadRationale,
                appsCount: apps.length,
                observationViews,
                latency: { observeMs, getContextMs },
                cpuMs,
                processStageMemory: memStageSample(),
                presentationEstimate,
            });
        } finally {
            await source?.dispose();
            const closeReport = await runtime.beginClose().completion;
            assert.equal(closeReport.resourcesReleased, true, `${spec.id}: resources not released`);
            await rm(folder, { recursive: true, force: true });
        }
    }
    return out;
}

// =============================================================================
// Pass 2: Test-only Receiver/Store inspection pass (true incoming Frame, viewTypes, Store.inspect())
// =============================================================================
async function runInspectPass() {
    const origAccept = SemanticSnapshotReceiver.prototype.accept;
    const captureByInstance = new Map();
    let totalAcceptCalls = 0;

    SemanticSnapshotReceiver.prototype.accept = function patchedAccept(frame, declaration) {
        const result = origAccept.call(this, frame, declaration);
        totalAcceptCalls++;
        const key = `${this.appId}::${this.instanceId}`;
        const prev = captureByInstance.get(key) ?? {
            appId: this.appId,
            instanceId: this.instanceId,
            acceptCount: 0,
            firstViewTypes: null,
            latestFrame: null,
            latestStoreInspect: null,
        };
        prev.acceptCount++;
        if (declaration !== undefined) {
            const vt = measureJsonMetrics(declaration);
            prev.firstViewTypes = {
                compactUtf8Bytes: vt.compactUtf8Bytes,
                nodes: vt.nodes,
                maxDepth: vt.maxDepth,
                approxBytes48: vt.approxBytes48,
                viewTypeCount: Array.isArray(declaration) ? declaration.length : 0,
            };
        }
        const fm = measureJsonMetrics(frame);
        const views = Array.isArray(frame?.views) ? frame.views : [];
        const refs = Array.isArray(frame?.refs) ? frame.refs : [];
        const contextualViews = views.filter(v => v && typeof v === 'object' && Object.hasOwn(v, 'context')).length;
        const storeInspect = this.core.store.inspect();
        prev.latestFrame = {
            sourceEpoch: frame?.sourceEpoch ?? null,
            commitStatus: result.status,
            compactUtf8Bytes: fm.compactUtf8Bytes,
            nodes: fm.nodes,
            maxDepth: fm.maxDepth,
            approxBytes48: fm.approxBytes48,
            viewsCount: views.length,
            contextualViewsCount: contextualViews,
            refsCount: refs.length,
        };
        prev.latestStoreInspect = { ...storeInspect };
        captureByInstance.set(key, prev);
        return result;
    };

    const out = [];
    try {
        for (const spec of scenarioSpecs) {
            captureByInstance.clear();
            const folder = await realpath(await mkdtemp(join(tmpdir(), `aotui-wl-insp-${spec.id}-`)));
            const dataDir = join(folder, 'data');
            await mkdir(dataDir, { recursive: true });
            const runtime = createRuntime({ worker: { timeoutMs: 25_000, maxWorkers: 6 } });
            try {
                const desktop = await runtime.createDesktop();
                const apps = await spec.setup(desktop, folder, dataDir);
                // Perform one final observe() + release() so every App's latest Frame has settled in Receiver/Store
                const turn = desktop.beginTurn();
                const perApp = [];
                try {
                    const batch = await turn.observe(apps);
                    assert.equal(batch.status, 'observed');
                    for (const item of batch.apps) {
                        assert.equal(item.status, 'observed');
                        const obs = item.observation;
                        const key = `${obs.appId}::${obs.instanceId}`;
                        const captured = captureByInstance.get(key);
                        assert.ok(captured, `Missing Receiver capture for ${key}`);
                        const obsPublic = measureJsonMetrics({ views: obs.views, refs: obs.refs, tools: obs.tools });
                        perApp.push({
                            appId: obs.appId,
                            instanceId: obs.instanceId,
                            acceptCount: captured.acceptCount,
                            firstViewTypes: captured.firstViewTypes,
                            latestRawFrame: captured.latestFrame,
                            actualStoreInspect: captured.latestStoreInspect,
                            // Kept strictly as diagnostic comparison against actual Receiver/Store measurements
                            publicObservationDiagnostic: {
                                compactUtf8Bytes: obsPublic.compactUtf8Bytes,
                                nodes: obsPublic.nodes,
                                maxDepth: obsPublic.maxDepth,
                            },
                        });
                    }
                } finally {
                    assert.deepEqual(turn.release(), []);
                }

                out.push({
                    id: spec.id,
                    group: spec.group,
                    tier: spec.tier,
                    perApp,
                    totals: {
                        appsCount: perApp.length,
                        viewsCount: perApp.reduce((s, a) => s + a.latestRawFrame.viewsCount, 0),
                        contextualViewsCount: perApp.reduce((s, a) => s + a.latestRawFrame.contextualViewsCount, 0),
                        refsCount: perApp.reduce((s, a) => s + a.latestRawFrame.refsCount, 0),
                        rawFrameCompactUtf8Bytes: perApp.reduce((s, a) => s + a.latestRawFrame.compactUtf8Bytes, 0),
                        maxSingleAppRawFrameBytes: Math.max(...perApp.map(a => a.latestRawFrame.compactUtf8Bytes)),
                        rawFrameNodes: perApp.reduce((s, a) => s + a.latestRawFrame.nodes, 0),
                        maxRawFrameDepth: Math.max(...perApp.map(a => a.latestRawFrame.maxDepth)),
                        firstViewTypesCompactUtf8Bytes: perApp.reduce((s, a) => s + (a.firstViewTypes?.compactUtf8Bytes ?? 0), 0),
                        maxSingleAppViewTypesBytes: Math.max(...perApp.map(a => a.firstViewTypes?.compactUtf8Bytes ?? 0)),
                        actualStoreCurrentBytes: perApp.reduce((s, a) => s + a.actualStoreInspect.currentBytes, 0),
                        maxSingleAppStoreCurrentBytes: Math.max(...perApp.map(a => a.actualStoreInspect.currentBytes)),
                        totalActiveHoldsAtAccept: perApp.reduce((s, a) => s + a.actualStoreInspect.activeHolds, 0),
                    },
                });
            } finally {
                const closeReport = await runtime.beginClose().completion;
                assert.equal(closeReport.resourcesReleased, true, `${spec.id}: resources not released`);
                await rm(folder, { recursive: true, force: true });
            }
        }
    } finally {
        SemanticSnapshotReceiver.prototype.accept = origAccept;
    }
    return { totalAcceptCalls, scenarios: out };
}

const benchmark = (mode === 'both' || mode === 'benchmark') ? await runBenchmarkPass() : null;
const inspection = (mode === 'both' || mode === 'inspect') ? await runInspectPass() : null;

const mergedScenarios = scenarioSpecs.map((spec, idx) => ({
    id: spec.id,
    group: spec.group,
    tier: spec.tier,
    description: spec.description,
    workloadRationale: spec.workloadRationale,
    ...(benchmark ? { benchmark: benchmark[idx] } : {}),
    ...(inspection ? { inspection: inspection.scenarios[idx] } : {}),
}));

console.log(JSON.stringify({
    probe: 'measure-capacity-workloads',
    mode,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    resolvedPackages: urls,
    methodologyNotes: {
        receiverBoundary: 'Inspection pass measures exact incoming compact JSON Frame and first-frame viewTypes at SemanticSnapshotReceiver.accept() plus actual SnapshotStore.inspect(); it is NOT a raw JSONL line or outer transport envelope measurement.',
        benchmarkIsolation: 'Benchmark pass runs completely unhooked before the inspection pass so Receiver instrumentation never affects latency/CPU/RSS.',
        memoryCaveat: 'Benchmark scenarios execute sequentially in one Node process; rssMiB and processMaxRssKiB are sequential process stage samples / high-water marks, not isolated per-scenario RSS peaks.',
        postWave2RebaselineNote: 'Measurements on Gate 1 baseline (5e4d1b5f6) do not include Sol Wave 2 (03) in-flight hold removal; post-merge Gate 2 in-flight hold tests are tracked separately.',
    },
    status: 'ALL_MEASURED',
    count: mergedScenarios.length,
    totalReceiverAcceptCalls: inspection?.totalAcceptCalls ?? 0,
    scenarios: mergedScenarios,
}, null, 2));
