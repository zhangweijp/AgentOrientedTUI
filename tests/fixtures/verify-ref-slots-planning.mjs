import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const [consumer, entry, ...flags] = process.argv.slice(2);
assert.ok(consumer && entry, 'Pass an installed Host consumer directory and the built Planning entry.');
const installed = name => import(pathToFileURL(join(resolve(consumer), 'node_modules', '@aotui', name, 'dist/index.js')).href);
const { createRuntime } = await installed('runtime');
const { SemanticAOTUIDrivenSource } = await installed('agent-driver-adapter');
const { AgentDriverV2, createProviderToolSchemaPolicy } = await installed('agent-driver-v2');
const live = flags.includes('--live');
const baseline = flags.includes('--baseline');
if (live) console.log = console.error;
const taskTitle = 'Review the migration';
const taskDescription = 'Detail-only acceptance evidence';
const taskTool = 'planning_app-PlanDetail-complete_task';
const ref = 'planning_app.plan_detail.pending_tasks[0]';
const scratch = await mkdtemp(join(tmpdir(), 'aotui-ref-planning-'));
const report = {};

function rows(file) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        return db.prepare(`SELECT todos.id, todos.title, todos.status, phases.title AS phase,
            plans.title AS plan, plans.desktop_id AS desktop FROM todos
            JOIN phases ON phases.id = todos.phase_id JOIN plans ON plans.id = phases.plan_id
            ORDER BY desktop, plan, phase, todos.position`).all().map(row => ({ ...row }));
    } finally { db.close(); }
}

function planningState(file) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        return {
            plans: db.prepare('SELECT * FROM plans ORDER BY id').all().map(row => ({ ...row })),
            phases: db.prepare('SELECT * FROM phases ORDER BY id').all().map(row => ({ ...row })),
            todos: db.prepare('SELECT * FROM todos ORDER BY id').all().map(row => ({ ...row })),
        };
    } finally { db.close(); }
}

function rowChanges(before, after) {
    return Object.fromEntries(Object.entries(before).map(([table, previous]) => {
        const next = after[table];
        const oldById = new Map(previous.map(row => [row.id, row]));
        const newById = new Map(next.map(row => [row.id, row]));
        const changes = [...new Set([...oldById.keys(), ...newById.keys()])].flatMap(id => {
            const old = oldById.get(id), updated = newById.get(id);
            return isDeepStrictEqual(old, updated) ? [] : [{ before: old ?? null, after: updated ?? null }];
        });
        return [table, changes];
    }));
}

async function attach(runtime, id, file, policy) {
    const desktop = await runtime.createDesktop({ id });
    desktop.registerApp({ installationId: 'planning', name: 'planning_app', modulePath: resolve(entry), config: { planningDbPath: file } });
    const app = await desktop.openApp('planning', policy && { policy });
    return { desktop, app };
}

async function observed({ desktop, app }, only) {
    const turn = desktop.beginTurn();
    const result = (await turn.observe([app])).apps[0];
    assert.equal(result.status, 'observed', JSON.stringify(result));
    const sample = result.observation;
    const views = sample.views.filter(view => !only || view.id === only);
    assert.equal(turn.adopt({ apps: [{ appId: app.appId, instanceId: app.instanceId,
        views: views.map(({ id, toolIds }) => ({ viewId: id, toolIds })),
        refs: sample.refs.filter(ref => views.some(view => view.id === ref.viewId)).map(({ viewId, refId }) => ({ viewId, refId })),
        closeViewIds: [],
    }] }).status, 'adopted');
    return { turn, sample };
}

async function low(instance, name, invocationId, args, refSlots = []) {
    const { turn, sample } = await observed(instance);
    try {
        const tool = sample.tools.find(tool => tool.name === name);
        const view = sample.views.find(view => view.toolIds.includes(tool.id));
        return await turn.invoke({ kind: 'tool', appId: sample.appId, toolId: tool.id, viewId: view.id, invocationId, args, refSlots });
    } finally { turn.release(); }
}

function completed(receipt) {
    assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
    assert.equal(receipt.result.success, true, JSON.stringify(receipt));
    return receipt.result.data;
}

async function modelTask(source, file, targetId) {
    const provider = process.env.AOTUI_REF_MODEL_PROVIDER;
    const model = process.env.AOTUI_REF_MODEL_ID;
    const apiKey = process.env.AOTUI_REF_MODEL_KEY;
    assert.ok(provider && model && apiKey, 'Set AOTUI_REF_MODEL_PROVIDER, AOTUI_REF_MODEL_ID and AOTUI_REF_MODEL_KEY.');
    const strict = process.env.AOTUI_REF_MODEL_MODE === 'strict';
    const profile = { id: provider, toolSchemaMode: strict ? 'strict' : 'non-strict',
        ...(process.env.AOTUI_REF_MODEL_BASE_URL ? { baseURL: process.env.AOTUI_REF_MODEL_BASE_URL } : {}) };
    const config = { model, provider: profile, apiKey, temperature: 0,
        inputBudget: () => ({ contextWindow: 96_000, maxOutputTokens: 2_000 }) };
    const messages = [{ role: 'user', content: 'In the active Acceptance plan, complete only the task titled "Review the migration". Leave the phase and all other tasks pending.', timestamp: Date.now() }];
    const initial = planningState(file);
    const perRound = [];
    const roundLimit = 4;
    let round, idle, success = false;
    const send = globalThis.fetch;
    const driver = new AgentDriverV2({
        // Keep collecting Desktop attention, with the replay loop scheduling each model round.
        llm: config, sources: [{ name: source.name, getContext: source.getContext.bind(source),
            onUpdate: () => source.onUpdate(() => {}) }, { name: 'history', onUpdate: () => () => {},
            getContext: () => ({ tools: {}, messages: [...messages] }) }],
        onAssistantMessage(message) { messages.push(message); },
        onToolResult(message, delivered) {
            messages.push(message);
            round.calls.push(...delivered.map(({ toolCallId, toolName, outcomeStatus, error }) =>
                ({ toolCallId, toolName, outcomeStatus, code: error?.code })));
        },
        onLLMUsage({ inputTokens, inputTokenDetails, outputTokens, outputTokenDetails, totalTokens, raw }) {
            round.usage = { inputTokens, inputTokenDetails, outputTokens, outputTokenDetails, totalTokens, raw };
        },
        onRunError(error) { round.errorCode ??= error.code ?? error.name; },
        onStateChange(_previous, next) { if (next === 'idle') idle?.(true); },
    });
    globalThis.fetch = async (input, options) => {
        // The Driver sends the measured UTF-8 JSON body. Keep transport facts without request headers.
        const body = options?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
        const request = { bytes: typeof body === 'string' ? Buffer.byteLength(body) : null };
        if (typeof body === 'string') {
            request.tools = JSON.parse(body).tools?.map(tool => tool.function?.name ?? tool.name ?? tool.type);
        }
        round.requests.push(request);
        const response = await send(input, options);
        request.status = response.status;
        return response;
    };
    try {
        let previous = initial;
        for (let index = 1; index <= roundLimit; index++) {
            round = { index, calls: [], requests: [], usage: null };
            perRound.push(round);
            const finished = Promise.withResolvers();
            idle = finished.resolve;
            const timer = setTimeout(finished.resolve, 45_000, false);
            const started = performance.now();
            try {
                await driver.trigger();
                if (!await finished.promise) {
                    round.errorCode = 'MODEL_ROUND_TIMEOUT';
                    await driver.closeToolTurn();
                }
            }
            finally { clearTimeout(timer); }
            round.elapsedMs = Math.round(performance.now() - started);
            const after = planningState(file);
            const target = after.todos.find(row => row.id === targetId);
            const expected = { ...initial, todos: initial.todos.map(row => row.id === targetId
                ? { ...row, status: 'completed', completed_at: target?.completed_at } : row) };
            success = Number.isInteger(target?.completed_at) && isDeepStrictEqual(after, expected);
            round.changes = rowChanges(previous, after);
            round.success = success;
            if (success || round.errorCode || round.requests.length === 0) break;
            previous = after;
        }
        return { provider, model, strict, temperature: config.temperature, roundLimit, success, rounds: perRound.length,
            httpRequests: perRound.reduce((count, trace) => count + trace.requests.length, 0), perRound };
    } finally {
        try { await driver.closeToolTurn(); }
        finally { globalThis.fetch = send; driver.dispose(); }
    }
}

try {
    for (const mode of live ? ['model'] : baseline ? ['native'] : ['direct', 'native', 'console', 'console-import', 'openai', 'deepseek']) {
        const file = join(scratch, mode + '.sqlite');
        const runtime = createRuntime();
        let source;
        try {
            const authorizations = [];
            let requireOrigin = false;
            const policy = {
                project: ({ source }) => ({
                    views: source.views.map(({ id, toolIds }) => ({ viewId: id, toolIds })),
                    refs: Object.values(source.refs).map(({ ownerViewId: viewId, id: refId }) => ({ viewId, refId })),
                    closeViewIds: [],
                }),
                authorize(call) {
                    authorizations.push(call);
                    return !requireOrigin || call.source.tool.name !== 'complete_task' || call.refSources.length === 1;
                },
                canReadReceipt: () => true,
            };
            const trial = await attach(runtime, 'ref_main', file, policy);
            const other = await attach(runtime, 'ref_other', file);
            const seed = (instance, title, tasks) => low(instance, 'create_plan', title, { title, description: 'Plan summary',
                phases: [{ title: 'Build', tasks }] });
            const plan = completed(await seed(trial, 'Acceptance', [
                { title: taskTitle, description: taskDescription }, { title: 'Leave this task alone' },
            ]));
            completed(await seed(trial, 'Other plan', [{ title: 'Other plan task' }]));
            completed(await seed(other, 'Other desktop', [{ title: 'Other desktop task' }]));
            const list = await observed(trial, 'plan_list');
            try {
                if (!baseline) {
                    const roots = list.turn.readRefs().refs;
                    assert.deepEqual(Object.keys(roots.find(r => r.refId === 'unfinished_plans').value[0]).sort(), ['description', 'id', 'title']);
                    assert.ok(!JSON.stringify(roots).includes(taskDescription));
                    assert.equal(list.turn.inspectRef(ref, 'value').issue.code, 'REF_NOT_VISIBLE');
                }
            } finally { list.turn.release(); }

            const open = baseline
                ? await low(trial, 'open_plan', 'open', { plan: 'planning_app.plan_list.unfinished_plans[0]' }, [{ param: 'plan' }])
                : await low(trial, 'open_plan', 'open', { plan_id: plan.planId });
            completed(open);
            const detail = await observed(trial, 'plan_detail');
            try {
                if (!baseline) assert.equal(detail.turn.inspectRef(ref, 'value').value.description, taskDescription);
            } finally { detail.turn.release(); }
            const before = rows(file);
            const target = before.find(row => row.title === taskTitle);
            assert.ok(target);
            if (!baseline) {
                for (const row of before.filter(row => row.plan !== 'Acceptance')) {
                    const bad = await low(trial, 'complete_task', 'forbidden-' + row.id, { task_id: row.id });
                    assert.equal(bad.status, 'completed');
                    assert.equal(bad.result.error.code, 'TASK_NOT_FOUND');
                    assert.deepEqual(rows(file), before);
                }
                const count = authorizations.length;
                const malformed = await low(trial, 'complete_task', 'type', { task_id: { id: target.id } });
                assert.equal(malformed.issue.code, 'TOOL_INVALID_ARGS');
                assert.equal(authorizations.length, count);
                requireOrigin = true;
                assert.equal((await low(trial, 'complete_task', 'needs-origin', { task_id: target.id })).issue.code, 'INVOCATION_PERMISSION_DENIED');
                requireOrigin = false;
                assert.deepEqual(rows(file), before);
            }
            source = new SemanticAOTUIDrivenSource(trial.desktop);
            const start = authorizations.length;
            let result, model;
            if (live) model = await modelTask(source, file, target.id);
            else if (mode === 'direct') completed(await low(trial, 'complete_task', 'complete', { task_id: target.id }));
            else {
                const policy = mode === 'openai' || mode === 'deepseek' ? await createProviderToolSchemaPolicy({
                    model: 'fixture', provider: { id: mode, toolSchemaMode: 'strict',
                        ...(mode === 'deepseek' ? { baseURL: 'https://api.deepseek.com/beta' } : {}) } }) : undefined;
                const context = await source.getContext(policy);
                try {
                    await context.adopt();
                    const schema = context.tools[taskTool].inputSchema.jsonSchema;
                    if (!baseline) assert.deepEqual(schema.required, ['args', 'refSlots']);
                    if (mode === 'console-import') result = await context.executeTool('run_code', {
                        imports: ['planning_app.plan_detail.pending_tasks'],
                        code: 'const task = refs.planning_app.plan_detail.pending_tasks.find(item => item.title === ' + JSON.stringify(taskTitle) + '); ' +
                            'await tools[' + JSON.stringify(taskTool) + ']({args:{task_id:task.id}});',
                    }, 'complete');
                    else if (mode === 'console') result = await context.executeTool('run_code', {
                        code: 'await tools[' + JSON.stringify(taskTool) + ']({args:{task_id:ref(' + JSON.stringify(ref + '.id') + ')}});',
                    }, 'complete');
                    else result = await context.executeTool(taskTool, baseline ? { args: { task: '$ref.' + ref } } :
                        { args: { task_id: ref + '.id' }, refSlots: ['task_id'] }, 'complete');
                    assert.equal(result.outcomeStatus, 'succeeded', JSON.stringify(result));
                    report[mode] = { schema, toolNames: Object.keys(context.tools).sort(), outcome: result.outcomeStatus };
                } finally { await context.release(); }
            }
            const after = rows(file);
            const expected = before.map(row => row.id === target.id ? { ...row, status: 'completed' } : row);
            const calls = authorizations.slice(start);
            const baselineById = new Map(before.map(row => [row.id, row]));
            report[mode] = { ...report[mode], model, success: model?.success ?? isDeepStrictEqual(after, expected),
                changedRows: after.filter(row => row.status !== baselineById.get(row.id)?.status).map(({ title, plan, status }) => ({ title, plan, status })),
                sources: calls.flatMap(call => call.refSources.map(({ address, targetPath }) => ({ address, targetPath }))) };
            if (!live) {
                assert.deepEqual(after, expected);
                assert.equal(calls.length, 1);
                assert.equal(calls[0].refSources.length, mode === 'direct' || mode === 'console-import' ? 0 : 1);
                if (!baseline && calls[0].refSources.length) assert.deepEqual(calls[0].refSources[0].targetPath, ['task_id']);
                const phase = 'planning_app.plan_detail.current_phase';
                const receipt = await low(trial, 'complete_phase', 'phase',
                    baseline ? { phase } : { phase_id: phase + '.id' }, baseline ? [{ param: 'phase' }] : ['phase_id']);
                assert.equal(completed(receipt).tasksCompleted, 1);
                assert.deepEqual(rows(file), before.map(row => row.plan === 'Acceptance' ? { ...row, status: 'completed' } : row));
                report[mode].phaseCompletedOnlyInSelectedPlan = true;
            }
        } finally {
            await source?.dispose();
            assert.equal((await runtime.beginClose().completion).resourcesReleased, true);
        }
    }
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    if (live && !report.model.success) process.exitCode = 1;
} finally { await rm(scratch, { recursive: true, force: true }); }
