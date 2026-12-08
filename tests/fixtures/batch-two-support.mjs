import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const ORIGINAL = ['beta@example.test', 'alpha@example.test', 'beta@example.test'];
export const CHANGED = ['alpha@example.test', 'beta@example.test'];

export async function installFixture(desktop, appName, installationId, moduleURL, folder) {
    const modulePath = moduleURL.startsWith('file:') ? fileURLToPath(moduleURL) : resolve(moduleURL);
    desktop.registerApp({ installationId, modulePath, name: appName, config: { folder } });
    const opened = await desktop.openApp(installationId);
    return appClient(desktop, opened.appId);
}

function appClient(desktop, appId) {
    const app = desktop.listApps().find(item => item.appId === appId);
    const access = desktop.getRunningApp(appId, app?.instanceId);
    assert.equal(access.status, 'ready', JSON.stringify(access));
    return { app, running: access.app };
}

export function observationSelection(observation) {
    return {
        appId: observation.appId, instanceId: observation.instanceId,
        views: observation.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: observation.refs.map(({ viewId, refId }) => ({ viewId, refId })),
        closeViewIds: observation.views.filter(view => view.canClose).map(view => view.id),
    };
}

export async function observeOne(turn, running) {
    const result = await turn.observe([running]);
    return result.status === 'observed' ? result.apps[0] : result;
}

export async function inspectObservation(desktop, running) {
    const turn = desktop.beginTurn();
    try { return await observeOne(turn, running); }
    finally { assert.deepEqual(turn.release(), []); }
}

export async function watchUntil(check, timeoutMs = 5_000) {
    const end = Date.now() + timeoutMs;
    while (true) {
        const value = await check();
        if (value) return value;
        if (Date.now() >= end) throw new Error('The expected fixture state did not arrive');
        await delay(15);
    }
}

export async function journal(folder, name) {
    try { return (await readFile(join(folder, name + '.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export function modelCall(id, name, input) {
    return { id, type: 'function', function: { name, arguments: JSON.stringify(input) } };
}

// At the Provider request boundary, read the identity of the Turn that actually adopted.
export function trackProviderInvocations(desktop) {
    const begin = desktop.beginTurn.bind(desktop);
    let turn;
    desktop.beginTurn = () => (turn = begin());
    return (callId, consoleSlot) => {
        assert.ok(turn?.isCurrent, 'The Provider request must have an original adopted Turn');
        assert.ok(desktop.ownsTurn(turn), 'The original Desktop must own the Turn');
        const turnId = turn.id;
        const invocationId = createHash('sha256').update(JSON.stringify([desktop.id, turnId, callId, consoleSlot ?? null])).digest('base64url');
        return { turnId, invocationId };
    };
}

export function consoleBindings(body) {
    const parts = (body.messages ?? body.input).filter(message => message.role === 'user').flatMap(({ content }) =>
        typeof content === 'string' ? [content] : (content ?? []).map(part => part.text));
    const block = parts.map(part => part?.match(/<console_bindings>\n([\s\S]*?)\n<\/console_bindings>/)?.[1]).find(Boolean);
    assert.ok(block, 'The request must include the current Console bindings');
    return block.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// Same deterministic HTTP Provider for both consumers. Hosts assemble and route their respective requests.
export async function fixtureProvider({ captureRaw = false } = {}) {
    let scripted;
    const requests = [];
    const failures = [];
    const server = createServer(async (request, response) => {
        try {
            assert.equal(request.method, 'POST');
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            const encoded = Buffer.concat(chunks);
            const body = JSON.parse(encoded);
            const inputBytes = encoded.byteLength;
            const raw = captureRaw ? { raw: encoded.toString('utf8') } : {};
            const turn = scripted;
            scripted = undefined;
            assert.equal(request.url, turn?.path ?? '/v1/chat/completions');
            await turn?.beforeReply?.(body);
            if (turn?.errorStatus) {
                const payload = { error: { message: 'Intentional fixture response failure' } };
                requests.push({ label: turn.label, body, inputBytes, ...raw, response: payload, status: turn.errorStatus });
                response.writeHead(turn.errorStatus, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
                return;
            }
            const sendStream = (frames) => {
                requests.push({ label: turn?.label, path: request.url, body, inputBytes, ...raw, response: frames });
                response.writeHead(200, { 'content-type': 'text/event-stream' })
                    .end(frames.map(item => 'data: ' + JSON.stringify(item) + '\n\n').join('') + 'data: [DONE]\n\n');
            };
            if (turn?.frames) {
                sendStream(turn.frames);
                return;
            }
            const calls = turn?.calls ?? [];
            for (const call of calls) assert.ok(body.tools.some(tool => tool.function.name === call.function.name), call.function.name);
            const message = { role: 'assistant', ...(calls.length ? { tool_calls: calls } : {}),
                ...(turn?.text !== undefined || !calls.length ? { content: turn?.text ?? 'Done.' } : {}) };
            const finish = turn?.finishReason ?? (calls.length ? 'tool_calls' : 'stop');
            if (body.stream) {
                const delta = { ...message, ...(calls.length ? { tool_calls: calls.map((call, index) => ({ ...call, index })) } : {}) };
                const chunk = (delta, finish_reason) => ({ id: 'local-' + requests.length, object: 'chat.completion.chunk',
                    model: body.model, created: 1, choices: [{ index: 0, delta, finish_reason }] });
                const finished = chunk({}, finish);
                const payload = [
                    ...(turn?.reasoning ? [chunk({ reasoning_content: turn.reasoning }, null)] : []),
                    chunk(delta, null), finished,
                    ...(turn && Object.hasOwn(turn, 'usage') ? [{ ...finished, choices: [], usage: turn.usage }] : []),
                ];
                sendStream(payload);
            } else {
                const payload = { choices: [{ message, finish_reason: finish }] };
                requests.push({ label: turn?.label, path: request.url, body, inputBytes, ...raw, response: payload });
                response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
            }
        } catch (error) {
            failures.push(String(error));
            response.writeHead(500).end(String(error));
        }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    return {
        url: 'http://127.0.0.1:' + server.address().port + '/v1',
        requests, failures,
        replyNext(turn) { assert.equal(scripted, undefined); scripted = turn; },
        close: () => new Promise(resolve => server.close(resolve)),
    };
}
