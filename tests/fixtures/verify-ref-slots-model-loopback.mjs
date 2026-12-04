import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fixtureProvider, modelCall } from './batch-two-support.mjs';

const [consumer, entry, ...flags] = process.argv.slice(2);
assert.ok(consumer && entry, 'Pass an installed Host consumer directory and the built Planning entry.');
const baseline = flags.includes('--baseline');
const run = promisify(execFile);
const replay = fileURLToPath(new URL('./verify-ref-slots-planning.mjs', import.meta.url));
const complete = 'planning_app-PlanDetail-complete_task';
const address = 'planning_app.plan_detail.pending_tasks';
const firstTask = address + '[0]';
const calls = [
    modelCall('native', complete, baseline ? { args: { task: '$ref.' + firstTask } }
        : { args: { task_id: firstTask + '.id' }, refSlots: ['task_id'] }),
    modelCall('console', 'run_code', baseline ? {
        code: 'await tools[' + JSON.stringify(complete) + ']({args:{task:ref(' + JSON.stringify(firstTask) + ')}});',
    } : {
        imports: [address],
        code: 'const task = refs.planning_app.plan_detail.pending_tasks.find(task => task.title === "Review the migration"); ' +
            'await tools[' + JSON.stringify(complete) + ']({args:{task_id:task.id}});',
    }),
];
const evidence = {};

for (const call of calls) {
    const provider = await fixtureProvider({ captureRaw: true });
    try {
        provider.replyNext({ label: call.id, calls: [call], usage: { prompt_tokens: 17, completion_tokens: 4, total_tokens: 21 } });
        const { stdout } = await run(process.execPath, [replay, consumer, entry, '--live', ...flags], {
            env: { ...process.env, AOTUI_REF_MODEL_PROVIDER: 'openai', AOTUI_REF_MODEL_ID: 'fixture',
                AOTUI_REF_MODEL_KEY: 'fixture-only', AOTUI_REF_MODEL_BASE_URL: provider.url, AOTUI_REF_MODEL_MODE: 'non-strict' },
        });
        const result = JSON.parse(stdout).model;
        const { model, ...business } = result;
        assert.deepEqual(provider.failures, []);
        assert.equal(provider.requests.length, 1);
        assert.equal(result.success, true);
        assert.equal(model.rounds, 1);
        assert.equal(model.httpRequests, 1);
        const [round] = model.perRound;
        assert.deepEqual(round.calls, [{ toolCallId: call.id, toolName: call.function.name, outcomeStatus: 'succeeded' }]);
        assert.equal(round.requests[0].bytes, provider.requests[0].inputBytes);
        assert.equal(round.requests[0].status, 200);
        assert.equal(round.usage.inputTokens, 17);
        assert.equal(round.usage.outputTokens, 4);
        assert.equal(round.usage.totalTokens, 21);
        assert.ok(Number.isInteger(round.elapsedMs) && round.elapsedMs >= 0);
        assert.deepEqual(round.changes.plans, []);
        assert.deepEqual(round.changes.phases, []);
        assert.equal(round.changes.todos.length, 1);
        assert.deepEqual(result.changedRows, [{ title: 'Review the migration', plan: 'Acceptance', status: 'completed' }]);
        evidence[call.id] = { model, ...business, wire: provider.requests[0].raw };
    } finally { await provider.close(); }
}
process.stdout.write(JSON.stringify(evidence, null, 2) + '\n');
