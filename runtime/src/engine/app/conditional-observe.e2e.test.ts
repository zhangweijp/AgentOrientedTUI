import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRuntime as createDistRuntime } from '../../../dist/index.js';
import { createRuntime, type AppObservation, type Turn } from '../../index.js';
import type { AppExecutionBackend, AppExecutionEvent, AppExecutionRequest } from '../../spi/runtime/execution-backend.js';
import { createAppId } from '../../spi/core/id-factory.js';
import { SemanticSnapshotReceiver } from '../../transport/snapshot/receiver.js';

const sdkUrl = pathToFileURL(resolve(process.cwd(), '../sdk/dist/index.js')).href;

function selectAll(obs: AppObservation) {
    return {
        appId: obs.appId,
        instanceId: obs.instanceId,
        views: obs.views.map(v => ({ viewId: v.id, toolIds: v.toolIds })),
        refs: obs.refs.map(r => ({ viewId: r.viewId, refId: r.refId })),
        closeViewIds: [],
    };
}

async function observeAndAdopt(turn: Turn, app: Parameters<Turn['observe']>[0][number]) {
    const observed = await turn.observe([app]);
    if (observed.status !== 'observed') throw new Error(`observe failed: ${observed.issue.code}: ${observed.issue.message}`);
    const entry = observed.apps[0]!;
    if (entry.status !== 'observed') throw new Error(`app observe failed: ${entry.issue.code}: ${entry.issue.message}`);
    const adopted = turn.adopt({ turn, apps: [selectAll(entry.observation)] });
    if (adopted.status !== 'adopted') throw new Error(`adopt failed: ${adopted.issue.code}`);
    return entry.observation;
}

describe('G4.2 conditional observe (knownSourceEpoch / unchanged) across all 10 state transitions and error cases', () => {
    it('covers open, unchanged, change, same-body fault recovery, context-only update, missed update, restart, and hold release on real Worker', async () => {
        const scratch = await mkdtemp(join(tmpdir(), 'aotui-g42-worker-'));
        const logFile = join(scratch, 'wire-log.ndjson');
        const workerPath = join(scratch, 'worker-app.mjs');
        await writeFile(workerPath, `
import { appendFileSync } from 'node:fs';
import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};

const Doc = defineViewType()({
    name: 'Doc',
    multiplicity: 'single',
    id: 'doc',
    tools: {
        read_ctx: {
            description: 'Return current captured Context.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            execute({ context }) { return { success: true, data: context }; },
        },
        set_body: {
            description: 'Update body.',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
            execute({ input }) { return mutate('body', input.text); },
        },
        set_ctx: {
            description: 'Update private Context only (body unchanged).',
            inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'], additionalProperties: false },
            execute({ input }) { return mutate('ctx', input.tag); },
        },
        fail_publish: {
            description: 'Trigger a confirmed projection failure.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            execute() { return mutate('fail'); },
        },
        recover_same: {
            description: 'Recover with exact same body and Context.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            execute() { return mutate('recover'); },
        },
    },
});

let mutate = () => ({ success: true });
let suppressUpdates = false;

const factory = createApp({
    app_name: 'g42_worker',
    initialize(app) {
        let body = 'Body-A';
        let tag = 'ctx-1';
        let refText = 'frozen-ref-v1';
        const publish = () => {
            const res = app.publish(() => [Doc.frame(({ ref }) => {
                const r = ref('payload', refText, { schema: { type: 'string' } });
                return { body: body + ' ' + r.link('Payload'), context: { tag } };
            })]);
            if (!res.ok) throw new Error(res.issue.message);
        };
        mutate = (op, value) => {
            if (op === 'body') { body = value; refText = 'frozen-' + value; publish(); }
            else if (op === 'ctx') { tag = value; publish(); }
            else if (op === 'fail') {
                const failed = app.publish(() => { throw new Error('forced publish fault'); });
                return { success: true, data: { ok: failed.ok } };
            }
            else if (op === 'recover') { publish(); }
            return { success: true, data: { body, tag } };
        };
        app.defineViewTypes([Doc]);
        publish();
    },
});

export default {
    app_name: 'g42_worker',
    connect(send) {
        const log = (dir, pkt) => {
            appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
                dir, type: pkt.type, status: pkt.status, knownSourceEpoch: pkt.knownSourceEpoch,
                sourceEpoch: pkt.sourceEpoch ?? pkt.frame?.sourceEpoch, hasFrame: Boolean(pkt.frame),
                hasViewTypes: Boolean(pkt.viewTypes), reason: pkt.reason,
            }) + '\\n');
        };
        const receive = factory.connect(pkt => {
            if (suppressUpdates && pkt.type === 'update') return;
            log('out', pkt);
            send(pkt);
        });
        return pkt => {
            if (pkt.type === 'initialize' && pkt.config?.suppressUpdates) suppressUpdates = true;
            log('in', pkt);
            receive(pkt);
        };
    },
};
`, 'utf8');

        const runtime = createDistRuntime({ worker: { timeoutMs: 5_000, maxWorkers: 2 } });
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({
                installationId: 'w1', name: 'g42_worker', modulePath: workerPath,
                config: { suppressUpdates: true }, // Case 6: Runtime never receives view_updated
            });
            // Case 1: First open (no knownSourceEpoch, full frame + viewTypes)
            const app1 = await desktop.openApp('w1');

            // Case 2 & 10: Unchanged observe returns status: 'unchanged', acquires valid hold, readable Ref, clean release
            const turn1 = desktop.beginTurn();
            const obs1 = await observeAndAdopt(turn1, app1);
            expect(obs1.views[0]?.body).toContain('Body-A');
            expect(turn1.inspectRef(`${obs1.appId}.doc.payload`, 'value')).toEqual({ status: 'ready', value: 'frozen-ref-v1' });
            const ctx1 = await turn1.invoke({
                appId: obs1.appId, kind: 'tool', invocationId: 'c1',
                toolId: obs1.tools.find(t => t.name === 'read_ctx')!.id, viewId: 'doc', args: {},
            });
            expect(ctx1).toMatchObject({ status: 'completed', result: { success: true, data: { tag: 'ctx-1' } } });

            // Case 3 & 6: Real change with suppressed update (missed update) -> knownSourceEpoch=1 misses epoch 2 -> full done frame
            const setBody = await turn1.invoke({
                appId: obs1.appId, kind: 'tool', invocationId: 'c2',
                toolId: obs1.tools.find(t => t.name === 'set_body')!.id, viewId: 'doc', args: { text: 'Body-B' },
            });
            expect(setBody).toMatchObject({ status: 'completed', result: { success: true } });
            expect(turn1.release()).toEqual([]);

            const turn2 = desktop.beginTurn();
            const obs2 = await observeAndAdopt(turn2, app1);
            expect(obs2.views[0]?.body).toContain('Body-B');
            expect(turn2.inspectRef(`${obs2.appId}.doc.payload`, 'value')).toEqual({ status: 'ready', value: 'frozen-Body-B' });

            // Case 5: Context-only update (body identical, private Context changed -> epoch 3 -> full done frame)
            const setCtx = await turn2.invoke({
                appId: obs2.appId, kind: 'tool', invocationId: 'c3',
                toolId: obs2.tools.find(t => t.name === 'set_ctx')!.id, viewId: 'doc', args: { tag: 'ctx-2' },
            });
            expect(setCtx).toMatchObject({ status: 'completed', result: { success: true } });
            expect(turn2.release()).toEqual([]);

            const turn3 = desktop.beginTurn();
            const obs3 = await observeAndAdopt(turn3, app1);
            expect(obs3.views[0]?.body).toContain('Body-B');
            const ctx3 = await turn3.invoke({
                appId: obs3.appId, kind: 'tool', invocationId: 'c4',
                toolId: obs3.tools.find(t => t.name === 'read_ctx')!.id, viewId: 'doc', args: {},
            });
            expect(ctx3).toMatchObject({ status: 'completed', result: { success: true, data: { tag: 'ctx-2' } } });

            // Case 4: Same-body fault recovery (Healthy(3) -> Failed(4) -> plain observe -> Healthy(5) same body -> unchanged(5))
            const failPub = await turn3.invoke({
                appId: obs3.appId, kind: 'tool', invocationId: 'c5',
                toolId: obs3.tools.find(t => t.name === 'fail_publish')!.id, viewId: 'doc', args: {},
            });
            expect(failPub).toMatchObject({ status: 'completed', result: { success: true } });
            expect(await app1.preview()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
            // Next preview while degraded MUST NOT send knownSourceEpoch
            expect(await app1.preview()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });

            const recover = await turn3.invoke({
                appId: obs3.appId, kind: 'tool', invocationId: 'c6',
                toolId: obs3.tools.find(t => t.name === 'recover_same')!.id, viewId: 'doc', args: {},
            });
            expect(recover).toMatchObject({ status: 'completed', result: { success: true } });
            expect(turn3.release()).toEqual([]);

            const turn4 = desktop.beginTurn();
            const obs4 = await observeAndAdopt(turn4, app1);
            expect(obs4.views[0]?.body).toContain('Body-B');
            expect(turn4.release()).toEqual([]);

            // Repeat observe after recovery hits unchanged at epoch 5
            const turn5 = desktop.beginTurn();
            const obs5 = await observeAndAdopt(turn5, app1);
            expect(obs5.views[0]?.body).toContain('Body-B');
            expect(turn5.release()).toEqual([]);

            // Case 8: Instance restart -> fresh open, never carries old instance's knownSourceEpoch=5
            await app1.beginClose().completion;
            const app2 = await desktop.openApp('w1');
            const turn6 = desktop.beginTurn();
            const obs6 = await observeAndAdopt(turn6, app2);
            expect(obs6.instanceId).not.toBe(obs1.instanceId);
            expect(obs6.views[0]?.body).toContain('Body-A');
            expect(turn6.release()).toEqual([]);

            await runtime.beginClose().completion;

            const { readFile } = await import('node:fs/promises');
            const lines = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
            const observes = lines.filter(l => l.dir === 'in' && l.type === 'observe');
            const unchangedReplies = lines.filter(l => l.dir === 'out' && l.type === 'reply' && l.status === 'unchanged');
            const opens = lines.filter(l => l.dir === 'in' && l.type === 'open');
            expect(opens.every(o => o.knownSourceEpoch === undefined)).toBe(true);
            // Case 2 hit unchanged(1), Case 4 post-recovery hit unchanged(5), Case 8 post-restart hit unchanged(1)
            expect(unchangedReplies.map(r => r.sourceEpoch)).toEqual([1, 5, 1]);
            // While degraded (after epoch 4 fault), observe was sent without knownSourceEpoch
            expect(observes.some(o => o.knownSourceEpoch === undefined)).toBe(true);
        } finally {
            await runtime.beginClose().completion;
            await rm(scratch, { recursive: true, force: true });
        }
    });

    it('covers Case 7 (late fault), Case 9 (local retention-blocked), late stale unchanged, abandoned observe, and malformed/unsolicited unchanged rejections', async () => {
        // Case 9: Local retention-blocked clears knownHealthyEpoch() and accepts exact resubmission once hold releases
        const appId = createAppId('ret');
        const receiver = new SemanticSnapshotReceiver(appId, 'inst-1');
        const decl = [{ name: 'Page', id: 'page', multiplicity: 'single', contextual: false, hasClose: false, tools: [] }];
        const mkFrame = (epoch: number, body: string) => ({
            sourceEpoch: epoch,
            views: [{ id: 'page', type: 'Page', name: 'page', viewInstanceId: 'm:1', body, tools: [], canClose: false }],
            refs: [],
        });
        const first = receiver.accept(mkFrame(1, 'A'), decl);
        expect(first.status).toBe('published');
        expect(receiver.knownHealthyEpoch()).toBe(1);
        const hold1 = receiver.acquireUnchanged(1, true);
        expect(hold1.ok).toBe(true);
        expect(hold1.ok && hold1.hold?.snapshot.views[0]?.body).toBe('A');
        // Late stale unchanged(1) after Healthy(2) -> SNAPSHOT_SEQUENCE_STALE preserving Healthy(2)
        expect(receiver.accept(mkFrame(2, 'B')).status).toBe('published');
        expect(receiver.knownHealthyEpoch()).toBe(2);
        expect(receiver.acquireUnchanged(1, true)).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_SEQUENCE_STALE' } });
        expect(receiver.knownHealthyEpoch()).toBe(2);
        expect(receiver.issue).toBeUndefined();
        // Unexpected higher epoch unchanged(3) -> SNAPSHOT_SOURCE_EPOCH_CONFLICT
        expect(receiver.acquireUnchanged(3, true)).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_SOURCE_EPOCH_CONFLICT' } });
        // Case 7: Degraded store refuses unchanged(2) with SNAPSHOT_UNAVAILABLE
        expect(receiver.reportFailure(3, { code: 'SNAPSHOT_INVALID', message: 'fault at 3' }).status).toBe('rejected');
        expect(receiver.knownHealthyEpoch()).toBeUndefined();
        expect(receiver.acquireUnchanged(2, true)).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_UNAVAILABLE' } });
        if (hold1.ok) hold1.hold?.release();
        receiver.dispose();

        // Custom AppExecutionBackend never gets knownSourceEpoch; unsolicited unchanged reply is rejected with APP_PROTOCOL_INVALID
        const sent: AppExecutionRequest[] = [];
        let emitEvent!: (event: AppExecutionEvent) => void;
        let ids!: { appId: ReturnType<typeof createAppId>; instanceId: string };
        const backend: AppExecutionBackend = {
            start(launch, emit) {
                emitEvent = emit;
                ids = { appId: launch.appId, instanceId: launch.instanceId };
                return {
                    send(req) {
                        sent.push(req);
                        if (req.kind === 'initialize') emit({ kind: 'reply', id: req.id, ...ids, status: 'ready' });
                        else if (req.kind === 'open') emit({
                            kind: 'reply', id: req.id, ...ids, status: 'done',
                            frame: mkFrame(1, 'init'), viewTypes: decl,
                        });
                        else if (req.kind === 'stop') emit({ kind: 'reply', id: req.id, ...ids, status: 'done' });
                        else if (req.kind === 'close') {
                            emit({ kind: 'reply', id: req.id, ...ids, status: 'done', cleanup: { status: 'completed' } });
                            emit({ kind: 'exited' });
                        }
                    },
                    terminate() { emit({ kind: 'exited' }); },
                };
            },
        };
        const runtime = createRuntime({ worker: { timeoutMs: 3_000 }, executionBackends: { controlled: backend } });
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'custom', name: 'custom', backend: 'controlled' });
            const app = await desktop.openApp('custom');

            const pending = app.preview();
            const obsReq = sent.at(-1)!;
            expect(obsReq).toEqual({ kind: 'observe', id: expect.any(String) });
            // Unsolicited unchanged reply on plain observe -> APP_PROTOCOL_INVALID
            emitEvent({ kind: 'reply', id: obsReq.id, ...ids, status: 'unchanged', sourceEpoch: 1 });
            expect(await pending).toMatchObject({ status: 'rejected', issue: { code: 'APP_PROTOCOL_INVALID' } });
            expect(desktop.listApps()[0]).not.toHaveProperty('issue');
        } finally {
            await runtime.beginClose().completion;
        }
    });

    it('rejects malformed/wrong-epoch unchanged replies and Case 7 late fault + abandoned observe on real Python Command transport', async () => {
        const scratch = await mkdtemp(join(tmpdir(), 'aotui-g42-cmd-'));
        const script = join(scratch, 'adversarial-cmd.py');
        await writeFile(script, `#!/usr/bin/env python3
import json, sys

VIEW_TYPES = [{"name": "Page", "id": "page", "multiplicity": "single", "contextual": False, "hasClose": False, "tools": []}]
def send(pkt):
    sys.stdout.write(json.dumps(pkt, separators=(",", ":")) + "\\n")
    sys.stdout.flush()

app_id = instance_id = None
mode = None
for raw in sys.stdin:
    p = json.loads(raw)
    t = p["type"]
    if t == "hello":
        send({"type": "hello", "protocol": "aotui-app", "major": 9, "capabilities": [], "requires": []})
    elif t == "initialize":
        app_id, instance_id = p["appId"], p["instanceId"]
        mode = p["config"]["mode"]
        send({"type": "reply", "id": p["id"], "appId": app_id, "instanceId": instance_id, "status": "ready"})
    elif t == "open":
        send({"type": "reply", "id": p["id"], "appId": app_id, "instanceId": instance_id, "status": "done",
              "frame": {"sourceEpoch": 1, "views": [{"id": "page", "type": "Page", "name": "page", "viewInstanceId": "m:1", "body": "ok", "tools": [], "canClose": False}], "refs": []},
              "viewTypes": VIEW_TYPES})
    elif t == "observe":
        if mode == "wrong-epoch":
            send({"type": "reply", "id": p["id"], "appId": app_id, "instanceId": instance_id, "status": "unchanged", "sourceEpoch": 99})
        elif mode == "zero-epoch":
            send({"type": "reply", "id": p["id"], "appId": app_id, "instanceId": instance_id, "status": "unchanged", "sourceEpoch": 0})
        elif mode == "late-fault":
            # Emit async projection_failed(2) before replying unchanged(1) to in-flight observe(knownSourceEpoch=1)
            send({"type": "update", "appId": app_id, "instanceId": instance_id, "reason": "projection_failed", "sourceEpoch": 2,
                  "issue": {"code": "SNAPSHOT_INVALID", "message": "fault while observe in flight"}})
            send({"type": "reply", "id": p["id"], "appId": app_id, "instanceId": instance_id, "status": "unchanged", "sourceEpoch": 1})
        elif mode == "unchanged-ok":
            assert p.get("knownSourceEpoch") == 1, f"expected knownSourceEpoch=1 got {p}"
            send({"type": "reply", "id": p["id"], "appId": app_id, "instanceId": instance_id, "status": "unchanged", "sourceEpoch": 1})
    elif t == "stop":
        send({"type": "reply", "id": p["id"], "appId": app_id, "instanceId": instance_id, "status": "done"})
    elif t == "close":
        send({"type": "reply", "id": p["id"], "appId": app_id, "instanceId": instance_id, "status": "done", "cleanup": {"status": "completed"}})
        break
`, 'utf8');

        const runtime = createRuntime({ worker: { timeoutMs: 3_000, maxWorkers: 4 } });
        try {
            const desktop = await runtime.createDesktop();
            for (const [mode, expectedCode] of [
                ['wrong-epoch', 'APP_PROTOCOL_INVALID'],
                ['zero-epoch', 'APP_PROTOCOL_INVALID'],
                ['late-fault', 'SNAPSHOT_UNAVAILABLE'],
            ] as const) {
                desktop.registerApp({ installationId: mode, name: 'adv', command: ['python3', '-u', script], config: { mode } });
                const app = await desktop.openApp(mode);
                const turn = desktop.beginTurn();
                const res = await turn.observe([app]);
                expect(res.status).toBe('observed');
                if (res.status === 'observed') {
                    expect(res.apps[0]).toMatchObject({ status: 'rejected', issue: { code: expectedCode } });
                }
                expect(turn.release()).toEqual([]);
                await app.beginClose().completion;
            }

            // Positive Command unchanged + abandoned observe (zero leaked holds on release/close)
            desktop.registerApp({ installationId: 'ok', name: 'adv', command: ['python3', '-u', script], config: { mode: 'unchanged-ok' } });
            const app = await desktop.openApp('ok');
            const turn = desktop.beginTurn();
            const obs = await observeAndAdopt(turn, app);
            expect(obs.views[0]?.body).toBe('ok');
            expect(turn.release()).toEqual([]);

            // Abandon immediately before reply arrives
            const abandonedTurn = desktop.beginTurn();
            const pending = abandonedTurn.observe([app]);
            expect(abandonedTurn.release()).toEqual([]);
            const settled = await pending;
            expect(settled.status === 'rejected' || (settled.status === 'observed' && settled.apps[0]?.status === 'rejected')).toBe(true);
            await app.beginClose().completion;
        } finally {
            await runtime.beginClose().completion;
            await rm(scratch, { recursive: true, force: true });
        }
    });
});
