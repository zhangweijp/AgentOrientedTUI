import { expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { JsonObject, Turn } from '@aotui/core';
import type { MinimalViewType } from '@aotui/core';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { AgentDriverV2, type AgentDriverV2Config, type MessageWithTimestamp, type ToolResult } from '@aotui/agent-driver-v2';
import {
    createRuntime, type AppExecutionBackend, type AppExecutionEvent, type AppExecutionProjection, type RunningApp,
} from '@aotui/runtime';
import { fixtureProvider, modelCall, observeOne, trackProviderInvocations, watchUntil } from '../fixtures/batch-two-support.mjs';

const inputSchema = {
    type: 'object', properties: { value: { type: 'string' } },
    required: ['value'], additionalProperties: false,
} satisfies JsonObject;
const workspace = { name: 'Workspace', id: 'workspace', multiplicity: 'single',
    contextual: false, hasClose: false,
    tools: [{ name: 'run', description: 'Process the requested value.', inputSchema }],
} satisfies MinimalViewType;
const invalidAlias = { name: 'InvalidAlias', id: 'invalid_alias', multiplicity: 'single',
    contextual: false, hasClose: false,
    tools: [{ name: 'run_' + 'x'.repeat(68), description: 'Test the native alias boundary.', inputSchema }],
} satisfies MinimalViewType;
const quietWorkspace = { ...workspace, tools: [] };

function peer(body: string, types: readonly [typeof workspace | typeof invalidAlias, ...MinimalViewType[]] = [workspace]) {
    let type: typeof workspace | typeof invalidAlias = types[0];
    let sourceEpoch = 1;
    let opening = 1;
    let visible = true;
    const calls: string[] = [];
    const frame = (): AppExecutionProjection => ({
        sourceEpoch, refs: [],
        views: visible ? [{ id: type.id, type: type.name, name: type.name, viewInstanceId: 'm:' + opening,
            body, tools: type.tools.map(tool => tool.name), canClose: false }] : [],
    });
    return {
        types, calls, frame, beforeObserve: undefined as (() => void) | undefined,
        change(next: { body?: string; type?: typeof workspace | typeof invalidAlias; close?: true; remount?: true }) {
            sourceEpoch++;
            if (next.body !== undefined) body = next.body;
            if (next.type) type = next.type;
            if (next.type || next.remount) opening++;
            if (next.close) visible = false;
        },
    };
}

type Peer = ReturnType<typeof peer>;
type ExecutionReply = Extract<AppExecutionEvent, { kind: 'reply' }>;
type ReplyBody<T extends ExecutionReply = ExecutionReply> = T extends ExecutionReply
    ? Omit<T, 'kind' | 'id' | 'appId' | 'instanceId'> : never;

function runtimeWithPeers(peers: Map<string, Peer>, maxWorkers?: number) {
    const observed: string[] = [];
    const backend: AppExecutionBackend = {
        start({ installationId, appId, instanceId }, emit) {
            const owner = peers.get(installationId);
            if (!owner) throw new Error('Missing test execution owner for ' + installationId);
            return {
                send(request) {
                    const reply = (body: ReplyBody) => emit({ kind: 'reply', id: request.id, appId, instanceId, ...body });
                    switch (request.kind) {
                        case 'initialize': return reply({ status: 'ready' });
                        case 'open': return reply({ status: 'done', frame: owner.frame(), viewTypes: owner.types });
                        case 'observe': {
                            owner.beforeObserve?.();
                            const frame = owner.frame();
                            expect(Object.keys(request).sort()).toEqual(['id', 'kind']);
                            observed.push(instanceId);
                            return reply({ status: 'done', frame });
                        }
                        case 'stop': return reply({ status: 'done' });
                        case 'close': return reply({ status: 'done', cleanup: { status: 'completed' } });
                        case 'invoke': {
                            const current = owner.frame().views.find(view => view.id === request.viewId);
                            expect(request).not.toHaveProperty('sampleId');
                            expect(request).not.toHaveProperty('context');
                            if (!current || current.viewInstanceId !== request.viewInstanceId || current.type !== request.viewType) {
                                return reply({ status: 'tool', terminal: { status: 'rejected',
                                    issue: { code: 'VIEW_INSTANCE_REVOKED', message: 'The original receiving opening ended.' } } });
                            }
                            if (request.operation !== 'tool') throw new Error('Unexpected close operation');
                            const value = String(request.input.value);
                            owner.calls.push(value);
                            return reply({ status: 'tool', terminal: { status: 'completed',
                                result: { success: true, data: { appId, value } } } });
                        }
                    }
                },
                terminate() { emit({ kind: 'exited' }); },
            };
        },
    };
    return { runtime: createRuntime({ executionBackends: { integration: backend },
        ...(maxWorkers === undefined ? {} : { worker: { maxWorkers } }) }), observed };
}

async function writeEvidence(name: string, facts: unknown) {
    const folder = process.env.AOTUI_BATCH_TWO_EVIDENCE;
    if (!folder) return;
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, name + '.json'), JSON.stringify(facts, null, 2));
}

it.each([
    ['private-malformed', 'SNAPSHOT_SERIALIZATION_ERROR', '$.frame.views[1].context'],
    ['private-capacity', 'SNAPSHOT_CAPACITY', '$.views[1].context'],
] as const)('keeps real %s Context diagnostics safe in Adapter messages and Desktop logs', async (mode, code, path) => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-adapter-context-'));
    const runtime = createRuntime({ worker: { timeoutMs: 5000 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'privacy', name: 'privacy',
            command: ['python3', '-B', resolve('runtime/src/e2e-test/fixtures/neutral-raw.py'), mode], config: { folder } });
        const app = await desktop.openApp('privacy');
        const turn = desktop.beginTurn();
        const first = await observeOne(turn, app);
        if (first.status !== 'observed') throw new Error(first.issue.message);
        const snapshot = first.observation;
        const selection = turn.adopt({ apps: [{ appId: snapshot.appId, instanceId: snapshot.instanceId, views: [{ viewId: 'work', toolIds: [snapshot.tools[0]!.id] }], refs: [{ viewId: 'work', refId: 'text' }], closeViewIds: [] }] });
        if (selection.status !== 'adopted') throw new Error(selection.issue.message);
        const receiver = snapshot.views.find(view => view.toolIds.includes(snapshot.tools[0]!.id));
        expect(receiver).toBeDefined();
        expect(await turn.invoke({ kind: 'tool', appId: app.appId, toolId: snapshot.tools[0]!.id, viewId: receiver!.id,
            invocationId: 'fault', args: {} })).toMatchObject({ status: 'completed', result: { success: true } });
        expect(turn.inspectRef('privacy.work.text', 'value')).toEqual({ status: 'ready', value: 'pre-fault-ref' });
        expect(turn.release()).toEqual([]);
        const source = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
        try {
            const next = await source.getContext();
            try {
                const messages = next.messages.map(message => String(message.content)).join('\n');
                expect(messages).toContain(code);
                expect(messages).toContain(path);
                expect(messages).not.toContain('PRIVATE_CONTEXT_COMMAND_KEY');
                expect(messages).not.toContain('PRIVATE_CONTEXT_COMMAND_VALUE');
            } finally { await next.release?.(); }
        } finally { source.dispose(); }
        expect(turn.release()).toEqual([]);
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        await rm(folder, { recursive: true, force: true });
    }
}, 15000);

it('isolates a provider alias diagnostic while preserving independent real App samples and recovery', async () => {
    const bad = peer('BAD_APP_BODY', [invalidAlias, workspace]);
    const one = peer('FIRST_BODY');
    const two = peer('SECOND_BODY');
    const healthy = peer('<view id="literal">HEALTHY_APP_BODY</view>');
    const peers = new Map([['bad', bad], ['one', one], ['two', two], ['healthy', healthy]]);
    const { runtime, observed } = runtimeWithPeers(peers);
    try {
        const desktop = await runtime.createDesktop();
        for (const [installationId, name] of [['bad', 'bad_app'], ['one', 'shared_app'], ['two', 'shared_app'], ['healthy', 'healthy_app']] as const) {
            desktop.registerApp({ installationId, name, backend: 'integration' });
            await desktop.openApp(installationId);
        }
        const source = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
        try {
            const first = await source.getContext();
            await first.adopt!();
            expect(first.tools['bad_app-InvalidAlias-' + invalidAlias.tools[0]!.name]).toBeUndefined();
            expect(first.tools['shared_app-Workspace-run']).toBeDefined();
            expect(first.tools['shared_app_1-Workspace-run']).toBeDefined();
            expect(first.tools['healthy_app-Workspace-run']).toBeDefined();
            const text = first.messages.map(message => String(message.content)).join('\n');
            for (const body of ['BAD_APP_BODY', 'FIRST_BODY', 'SECOND_BODY', 'HEALTHY_APP_BODY']) expect(text).toContain(body);
            expect(text).toContain('<view view_id="workspace" view_type="Workspace" view_name="Workspace" app_id="healthy_app" app_name="healthy_app" tools="run">');
            expect(text).toContain('\n&lt;view id="literal"&gt;HEALTHY_APP_BODY&lt;/view&gt;\n</view>');
            expect(text).toContain('AOTUI_TOOL_NAME_INVALID');
            expect(await first.executeTool!('shared_app-Workspace-run', { args: { value: 'one' } }, 'shared-first'))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { appId: 'shared_app', value: 'one' } });
            expect(await first.executeTool!('shared_app_1-Workspace-run', { args: { value: 'two' } }, 'shared-second'))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { appId: 'shared_app_1', value: 'two' } });
            expect(await first.executeTool!('healthy_app-Workspace-run', { args: { value: 'usable' } }, 'healthy'))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { appId: 'healthy_app', value: 'usable' } });
            expect([one.calls, two.calls, healthy.calls, bad.calls]).toEqual([['one'], ['two'], ['usable'], []]);
            expect(observed).toHaveLength(4);
            await first.release!();
            expect(await first.executeTool!('healthy_app-Workspace-run', { args: { value: 'lost' } }, 'after-release'))
                .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'SEMANTIC_CONTEXT_RELEASED' } });
            expect(healthy.calls).toEqual(['usable']);

            // Both ViewTypes were sealed at open. Publish the valid type in its own new opening.
            bad.change({ body: 'REPAIRED_APP_BODY', type: workspace });
            const recovered = await source.getContext();
            await recovered.adopt!();
            expect(recovered.tools['bad_app-Workspace-run']).toBeDefined();
            const after = recovered.messages.map(message => String(message.content)).join('\n');
            expect(after).toContain('REPAIRED_APP_BODY');
            expect(after).not.toContain('AOTUI_TOOL_NAME_INVALID');
            expect(await recovered.executeTool!('bad_app-Workspace-run', { args: { value: 'recovered' } }, 'recovered'))
                .toMatchObject({ outcomeStatus: 'succeeded', result: { appId: 'bad_app', value: 'recovered' } });
            expect(bad.calls).toEqual(['recovered']);
            await recovered.release!();
            expect(observed).toHaveLength(8);
        } finally { source.dispose(); }
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
    }
});

it('sends frozen page A when it changes during B sampling and rejects only revoked execution or adoption', async () => {
    const facts = [];
    for (const change of ['close', 'remount', 'body', 'release'] as const) {
        const a = peer('original A body'), b = peer('original B body');
        const { runtime, observed } = runtimeWithPeers(new Map([['first', a], ['second', b]]));
        const provider = await fixtureProvider();
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'first', name: 'first_app', backend: 'integration' });
        desktop.registerApp({ installationId: 'second', name: 'second_app', backend: 'integration' });
        const first = await desktop.openApp('first');
        await desktop.openApp('second');
        const source = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
        const errors: Array<Error & { code?: string; cause?: { code?: string } }> = [];
        const results: ToolResult[] = [];
        const driver = new AgentDriverV2({ sources: [source], llm: {
            model: 'atomic-fixture', provider: { id: 'atomic-fixture', baseURL: provider.url }, apiKey: 'test-only',
        }, onRunError: error => errors.push(error), onToolResult: (_message, batch) => { results.push(...batch); } });
        try {
            const prior = await source.getContext();
            await prior.adopt!();
            if (change === 'release') {
                expect(await prior.executeTool!('second_app-Workspace-run', { args: { value: 'prior' } }, 'retained-b'))
                    .toMatchObject({ outcomeStatus: 'succeeded' });
            }
            await prior.release!();
            const watchTurn = vi.spyOn(desktop, 'beginTurn');
            observed.length = 0;
            let changes = 0;
            b.beforeObserve = () => {
                b.beforeObserve = undefined;
                changes++;
                expect(observed).toEqual([first.instanceId]);
                if (change === 'release') {
                    const preparing = watchTurn.mock.results[0]!.value as Turn<RunningApp>;
                    expect(preparing.release()).toEqual([]);
                }
                else if (change === 'close') a.change({ close: true });
                else if (change === 'remount') a.change({ remount: true, body: 'new A body' });
                else a.change({ body: 'new A body' });
            };
            if (change !== 'release') {
                provider.replyNext({ label: change, calls: [modelCall('same-round-a', 'first_app-Workspace-run', { args: { value: 'first' } })] });
            }
            await driver.trigger();
            await watchUntil(() => driver.getState() === 'idle');
            watchTurn.mockRestore();
            expect(changes).toBe(1);
            expect(provider.failures).toEqual([]);
            if (change === 'release') {
                expect(provider.requests).toHaveLength(0);
                expect(errors).toMatchObject([{ code: 'TURN_NOT_ACTIVE' }]);
                expect(b.calls).toEqual(['prior']);
            } else {
                expect(errors).toEqual([]);
                expect(provider.requests).toHaveLength(1);
                const original = JSON.stringify(provider.requests[0].body.messages);
                expect(original).toContain('original A body');
                expect(original).not.toContain('new A body');
                if (change === 'body') {
                    expect(a.calls).toEqual(['first']);
                    expect(results).toMatchObject([{ outcomeStatus: 'succeeded', result: { value: 'first' } }]);
                    await driver.trigger();
                    await watchUntil(() => driver.getState() === 'idle');
                    expect(provider.requests).toHaveLength(2);
                    expect(JSON.stringify(provider.requests[1].body.messages)).toContain('new A body');
                } else {
                    expect(a.calls).toEqual([]);
                    expect(results).toMatchObject([{ outcomeStatus: 'rejected', error: { code: 'VIEW_INSTANCE_REVOKED' } }]);
                }
            }
            await prior.release!();
            expect(await prior.executeTool!('second_app-Workspace-run', { args: { value: 'after release' } }, 'released-b'))
                .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'SEMANTIC_CONTEXT_RELEASED' } });
            facts.push({ change, requests: provider.requests, results, errors: errors.map(error => [error.code, error.cause?.code]),
                firstCalls: a.calls, secondCalls: b.calls });
        } finally {
            driver.dispose();
            source.dispose();
            await provider.close();
            expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        }
    }
    await writeEvidence('atomic-driver', facts);
});

it('executes and replays two legitimate Provider calls that reuse a request-local tool ID', async () => {
    const worker = peer('Workspace body');
    const { runtime } = runtimeWithPeers(new Map([['test', worker]]));
    const provider = await fixtureProvider();
    const admitted: Array<{ turnId: string; invocationId: string }> = [];
    const desktop = await runtime.createDesktop();
    const identify = trackProviderInvocations(desktop);
    desktop.registerApp({ installationId: 'test', name: 'test_app', backend: 'integration' });
    const app = await desktop.openApp('test');
    const source = new SemanticAOTUIDrivenSource(desktop, { includeInstruction: false });
    const messages: MessageWithTimestamp[] = [];
    const results: ToolResult[] = [];
    const errors: Error[] = [];
    const append = (message: Parameters<NonNullable<AgentDriverV2Config['onAssistantMessage']>>[0]) =>
        messages.push({ ...message, timestamp: messages.length + 1 });
    const driver = new AgentDriverV2({
        sources: [source, { name: 'history', onUpdate: () => () => {},
            async getContext() { return { messages: messages.slice(), tools: {} }; } }],
        llm: { model: 'repeated-id', provider: { id: 'repeated-id', baseURL: provider.url }, apiKey: 'test-only' },
        onAssistantMessage: message => { append(message); },
        onToolResult(message, batch) { append(message); results.push(...batch); },
        onRunError: error => errors.push(error),
    });
    try {
        const rawId = 'request-local-1';
        for (const value of ['first', 'second']) {
            append({ role: 'user', content: value });
            provider.replyNext({ label: value, calls: [modelCall(rawId, 'test_app-Workspace-run', { args: { value } })],
                beforeReply() { admitted.push(identify(rawId)); },
            });
            await driver.trigger();
            await watchUntil(() => driver.getState() === 'idle' &&
                (errors.length || provider.failures.length || provider.requests.some(request => request.label === value)));
            expect(errors).toEqual([]);
            expect(provider.failures).toEqual([]);
        }
        expect(worker.calls).toEqual(['first', 'second']);
        expect(results).toMatchObject(['first', 'second'].map(value =>
            ({ toolCallId: rawId, outcomeStatus: 'succeeded', result: { value } })));
        expect(new Set(admitted.map(call => call.turnId)).size).toBe(2);
        expect(admitted.map(call => call.invocationId)).not.toContain(rawId);
        for (const [index, lookup] of admitted.entries())
            expect(await app.readReceipt(lookup)).toMatchObject({ status: 'completed', admitted: true, result: { success: true,
                data: { value: worker.calls[index] } } });

        append({ role: 'user', content: 'recap' });
        provider.replyNext({ label: 'recap' });
        await driver.trigger();
        const recap = await watchUntil(() => provider.requests.find(request => request.label === 'recap'));
        await watchUntil(() => driver.getState() === 'idle');
        const history = recap.body.messages.filter(({ role }: { role: string }) => role === 'assistant' || role === 'tool');
        expect(history.map(({ role }: { role: string }) => role)).toEqual(['assistant', 'tool', 'assistant', 'tool']);
        expect(history[0].tool_calls[0].id).toBe(rawId);
        expect(history[1]).toMatchObject({ tool_call_id: rawId, content: expect.stringContaining('first') });
        expect(history[2].tool_calls[0].id).toBe(rawId);
        expect(history[3]).toMatchObject({ tool_call_id: rawId, content: expect.stringContaining('second') });
        expect(errors).toEqual([]);
        expect(provider.failures).toEqual([]);
        await writeEvidence('request-local-tool-ids', { admitted, results, requests: provider.requests });
    } finally {
        driver.dispose();
        source.dispose();
        await provider.close();
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
    }
});

it('uses the configured Host directory limit and adopts more than 128 actual sources', async () => {
    const maxApps = 150;
    const peers = new Map<string, Peer>();
    const { runtime, observed } = runtimeWithPeers(peers, 256);
    const provider = await fixtureProvider();
    const desktop = await runtime.createDesktop();
    const issueClient = vi.spyOn(desktop, 'getRunningApp');
    const begin = vi.spyOn(desktop, 'beginTurn');
    const facts = [];
    try {
        const running: RunningApp[] = [];
        for (const directorySize of [128, 129, maxApps + 1]) {
            for (let index = running.length; index < directorySize; index++) {
                const name = 'capacity_' + index;
                peers.set(name, peer('Short page.', [quietWorkspace]));
                desktop.registerApp({ installationId: name, name, backend: 'integration' });
                running.push(await desktop.openApp(name));
            }
            expect(desktop.listApps()).toHaveLength(directorySize);
            const errors: Error[] = [];
            const source = new SemanticAOTUIDrivenSource(desktop, { maxApps, includeInstruction: false });
            const driver = new AgentDriverV2({ sources: [source], llm: {
                model: 'capacity-fixture', provider: { id: 'capacity-fixture', baseURL: provider.url }, apiKey: 'test-only',
            }, onRunError: error => errors.push(error) });
            begin.mockClear();
            issueClient.mockClear();
            observed.length = 0;
            const sent = provider.requests.length;
            let adopted = 0;
            if (directorySize <= maxApps) provider.replyNext({ label: 'capacity-' + directorySize, beforeReply() {
                const candidate = begin.mock.results[0]!.value as Turn<RunningApp>;
                expect(candidate.isCurrent).toBe(true);
                adopted++;
            } });
            try {
                await driver.trigger();
                await watchUntil(() => driver.getState() === 'idle');
                const requests = provider.requests.slice(sent);
                const pages = requests.flatMap(request => request.body.messages.flatMap(({ role, content }: { role: string; content: unknown }) =>
                    role === 'user' && typeof content === 'string'
                        ? [...content.matchAll(/<view\b[^>]*>[\s\S]*?<\/view>/g)].map(match => match[0]) : []));
                facts.push({ directorySize, maxApps, issuedClients: issueClient.mock.calls.length, observed: observed.length,
                    bound: adopted, requests: requests.length, pages: pages.length, errors: errors.map(error => error.message) });
                if (directorySize > maxApps) {
                    expect(errors.map(error => error.message)).toEqual(['SEMANTIC_APP_CAPACITY']);
                    expect(issueClient).not.toHaveBeenCalled();
                    expect(observed).toEqual([]);
                    expect(adopted).toBe(0);
                    expect(requests).toHaveLength(0);
                } else {
                    expect(errors).toEqual([]);
                    expect(issueClient.mock.calls).toEqual(running.map(app => [app.appId, app.instanceId]));
                    expect(observed).toEqual(running.map(app => app.instanceId));
                    expect(begin).toHaveBeenCalledTimes(1);
                    expect(adopted).toBe(1);
                    expect(pages).toHaveLength(directorySize);
                    expect(requests).toHaveLength(1);
                }
                expect(provider.failures).toEqual([]);
            } finally {
                driver.dispose();
                source.dispose();
            }
        }
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        await provider.close();
    }
    await writeEvidence('source-capacity', facts);
});
