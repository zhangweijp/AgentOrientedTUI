import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppObservation, JsonObject, Turn } from '@aotui/core';
import { createTurnCoordinator } from '@aotui/core/host';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { AppExecutionEvent, AppExecutionRequest } from '../../spi/runtime/execution-backend.js';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import { authorSdk, executionHostFixture } from './__tests__/execution-host-fixture.js';
import { inspectObservation, observeOne, selection } from '../../e2e-test/__tests__/hosted-node-fixture.js';

let fixture: Awaited<ReturnType<typeof executionHostFixture>>;
beforeAll(async () => { fixture = await executionHostFixture(); });
afterAll(async () => { await fixture?.remove(); });
const appId = createAppId('files');

const appCode = `
import { writeFileSync } from 'node:fs';
import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
export default createApp({ app_name: 'files', initialize(app) {
    const context = { version: 1 };
    let refValue = 'first', writes = 0, open = true, fault = '', reads = 0;
    let body = 'File', enabled = true, showRoot = app.launchConfig.initialEmpty !== true;
    if (!showRoot) open = false;
    const bulkSchema = { type: 'object', properties: { values: { type: 'array', items: { type: 'number' } } }, required: ['values'] };
    const bulk = { values: Array.from({ length: 6_000 }, (_, index) => index) };
    const Root = defineViewType({ name: 'Root', id: 'root', multiplicity: 'single', tools: {
        vary_context: { description: 'Publish the same data with a new local version.', execute() {
            context.version++;
            return { success: publish().ok };
        } },
        vary_ref: { description: 'Publish a changed Ref with the same body.', execute() {
            refValue = 'updated';
            return { success: publish().ok };
        } },
        write: { description: 'Write once and change the projection.', inputSchema: {
            type: 'object', properties: { kind: { enum: ['private-malformed', 'private-capacity', 'tool-product'] } },
        }, execute({ input }) {
            writeFileSync(app.launchConfig.log, String(++writes));
            fault = input.kind ?? 'duplicate';
            const result = publish();
            return { success: true, data: { saved: writes, ...(result.ok ? {} : { issue: result.issue.code }) } };
        } },
        repair: { description: 'Repair the projection.', execute() {
            fault = fault === 'tool-product' ? 'small-product' : '';
            return { success: publish().ok };
        } },
        invalid: { description: 'Try a malformed synchronous Frame.', inputSchema: {
            type: 'object', properties: { kind: { enum: ['getter', 'ref-getter', 'ref-oversize', 'reentrant'] } }, required: ['kind'],
        }, execute({ input }) {
            fault = input.kind;
            const result = publish();
            return { success: !result.ok, data: { reads, issue: result.ok ? 'unexpected' : result.issue.code } };
        } },
        reshape: { description: 'Change one part of the page projection.', inputSchema: {
            type: 'object', properties: { kind: { enum: ['body', 'disable', 'empty'] } }, required: ['kind'],
        }, execute({ input }) {
            if (input.kind === 'body') body = 'Expanded file';
            if (input.kind === 'disable') enabled = false;
            if (input.kind === 'empty') {
                showRoot = false;
                open = false;
            }
            return { success: publish().ok };
        } },
        attention: { description: 'Send a lightweight attention notification.', execute() {
            app.requestAttention();
            return { success: true };
        } },
    } });
    const File = defineViewType()({ name: 'File', id: 'file', multiplicity: 'single', tools: {
        read: { description: 'Return the original snapshot context.', enabled() {
            if (fault === 'reentrant') app.publish(() => []);
            return enabled;
        }, execute({ context }) {
            return { success: true, data: context };
        } },
        count: { description: 'Report the quantity of resolved input values.', inputSchema: {
            type: 'object', properties: { bulk: bulkSchema }, required: ['bulk'],
        }, execute({ input }) { return { success: true, data: { count: input.bulk.values.length } }; } },
    }, onClose: { execute({ context }) {
        open = false;
        return { success: publish().ok, data: context };
    } } });
    const Guide = app.launchConfig.contextPressure === true
        ? defineViewType({ name: 'Guide', staticText: 'x'.repeat(10 * 1024 * 1024) }) : undefined;
    const Product = app.launchConfig.toolPressure === true
        ? defineViewType({ name: 'Product', multiplicity: 'multiple', tools: Object.fromEntries(
            Array.from({ length: 1500 }, (_, index) => ['tool_' + index, {
                description: 'Product test tool.', execute: () => ({ success: true }),
            }])) }) : undefined;
    app.defineViewTypes([Root, File, ...(Guide ? [Guide] : []), ...(Product ? [Product] : [])]);
    const product = Product ? Array.from({ length: 1500 }, (_, index) => String(index)) : [];
    const getter = () => Object.defineProperty({}, 'value', {
        get() { reads++; return 'must not be read'; }, enumerable: true,
    });
    function publish() {
        return app.publish(() => {
            const data = fault === 'getter' ? getter() : fault === 'private-malformed'
                ? { PRIVATE_CONTEXT_WORKER_KEY: { PRIVATE_CONTEXT_WORKER_VALUE: undefined } }
                : fault === 'private-capacity'
                    ? { PRIVATE_CONTEXT_WORKER_KEY: 'PRIVATE_CONTEXT_WORKER_VALUE' + 'x'.repeat(13 * 1024 * 1024) }
                    : context;
            const pages = fault === 'tool-product' ? product : fault === 'small-product' ? product.slice(0, 1) : [];
            return [
                ...(showRoot ? [Root.frame({ body: 'stable' })] : []),
                ...(open ? [File.frame(({ ref }) => {
                    const textOptions = { schema: { type: 'string' } };
                    ref('text', refValue, textOptions);
                    if (fault === 'duplicate') ref('text', refValue, textOptions);
                    ref('bulk', bulk, { schema: bulkSchema });
                    if (fault === 'ref-getter' || fault === 'ref-oversize') {
                        const payload = fault === 'ref-getter' ? getter() : { value: 'x'.repeat(96 * 1024 * 1024 + 1) };
                        ref('invalid_payload', payload, { schema: { type: 'object' } });
                    }
                    return { body, context: data };
                })] : []),
                ...(Guide ? [Guide.frame()] : []),
                ...pages.map(key => Product.frame({ key, body: 'small' })),
            ];
        });
    }
    const first = publish();
    if (!first.ok) throw Error(first.issue.message);
} });
`;

async function openFixture(initialEmpty = false, contextPressure = false, toolPressure = false) {
    const { folder, modulePath } = await fixture.app(appCode);
    const log = join(folder, 'writes');
    const events: AppExecutionEvent[] = [];
    const requests: AppExecutionRequest[] = [];
    const host = new fixture.AppWorkerHost({
        appId, desktopId: createDesktopId('desktop'), instanceId: 'first', installationId: 'files', name: 'files',
        appModulePath: modulePath, config: { log, initialEmpty, contextPressure, toolPressure }, backend: { start(launch, emit) {
            const worker = fixture.nodeWorkerBackend.start(launch, event => { events.push(event); emit(event); });
            return {
                send(request) { requests.push(request); worker.send(request); },
                terminate: () => worker.terminate(),
            };
        } },
    });
    const desktop = createTurnCoordinator(), observer = createTurnCoordinator();
    await host.start();
    return {
        log, host, events, requests,
        async prepare() {
            const turn = desktop.beginTurn();
            const observed = await observeOne(turn, host.interaction);
            if (observed.status === 'rejected') {
                turn.release();
                throw Error(JSON.stringify(observed.issue));
            }
            return { turn, snapshot: observed.observation };
        },
        adopt(candidate: { turn: Turn; snapshot: AppObservation }) {
            const result = candidate.turn.adopt({ apps: [selection(candidate.snapshot)] });
            if (result.status === 'rejected') throw Error(result.issue.message);
            expect(result.cleanupIssues).toEqual([]);
            return candidate.turn;
        },
        async sample() {
            const observed = await inspectObservation(observer, host.interaction);
            if (observed.status === 'rejected') throw Error(JSON.stringify(observed.issue));
            return observed.observation;
        },
        observe: () => inspectObservation(observer, host.interaction),
        async finish() {
            desktop.close(); observer.close();
            expect(await host.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        },
    };
}

function invoke(turn: Turn, snapshot: AppObservation, name: string, invocationId = name, args: JsonObject = {}, refSlots?: readonly {param: string}[]) {
    const tool = snapshot.tools.find(value => value.name === name);
    if (!tool) throw Error('Expected tool ' + name);
    const receiver = snapshot.views.find(view => view.toolIds.includes(tool.id));
    if (!receiver) throw Error('Expected receiving view for ' + name);
    return turn.invoke({ kind: 'tool', appId, toolId: tool.id, viewId: receiver.id, invocationId, args, ...(refSlots && {refSlots}) });
}

it('keeps the original execution version even when the visible bytes are identical', async () => {
    const run = await openFixture();
    try {
        const original = await run.prepare(), first = original.snapshot, turn = run.adopt(original);
        expect(await invoke(turn, first, 'vary_context')).toMatchObject({ status: 'completed', result: { success: true } });
        expect(await invoke(turn, first, 'read')).toMatchObject({ status: 'completed', result: { data: { version: 1 } } });
        expect(turn.release()).toEqual([]);
        const updated = await run.prepare(), second = updated.snapshot;
        expect(second.views).toEqual(first.views);
        expect(updated.turn).not.toBe(turn);
        expect(second).not.toHaveProperty('id');
        expect(second).not.toHaveProperty('release');
        const next = run.adopt(updated);
        expect(await invoke(next, second, 'read', 'second-read')).toMatchObject({ status: 'completed', result: { data: { version: 2 } } });
    } finally { await run.finish(); }
});

it('reports an atomic projection failure after one real write, allowing repair and replay', async () => {
    const run = await openFixture();
    try {
        const original = await run.prepare(), first = original.snapshot, turn = run.adopt(original);
        const written = await invoke(turn, first, 'write');
        expect(written).toMatchObject({ status: 'completed', result: { success: true, data: { saved: 1, issue: 'SNAPSHOT_INVALID' } } });
        expect(await run.host.preview()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
        expect(await run.observe()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
        expect(turn.inspectRef('files.file.text', 'value')).toEqual({ status: 'ready', value: 'first' });
        expect(await invoke(turn, first, 'read')).toMatchObject({ status: 'completed', result: { data: { version: 1 } } });
        expect(await invoke(turn, first, 'write')).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await run.host.interaction.readReceipt({ turnId: turn.id, invocationId: 'write' })).toEqual(written);
        expect(await invoke(turn, first, 'repair')).toMatchObject({ status: 'completed', result: { success: true } });
        expect(await readFile(run.log, 'utf8')).toBe('1');
        const repaired = await run.sample();
        expect(repaired.views.find(view => view.id === 'file')?.viewInstanceId).toBe(first.views.find(view => view.id === 'file')?.viewInstanceId);
    } finally { await run.finish(); }
});

it.each([
    ['private-malformed', 'SNAPSHOT_SERIALIZATION_ERROR'],
    ['private-capacity', 'SNAPSHOT_CAPACITY'],
] as const)('keeps a real Worker %s Context fault out of public diagnostics and preserves the write', async (kind, code) => {
    const run = await openFixture(false, kind === 'private-capacity');
    try {
        const original = await run.prepare(), first = original.snapshot, turn = run.adopt(original);
        const receipt = await invoke(turn, first, 'write', 'context-write', { kind });
        expect(receipt).toMatchObject({ status: 'completed', admitted: true, result: { success: true, data: { saved: 1 } } });
        if (kind === 'private-capacity') expect(receipt).not.toHaveProperty('result.data.issue');
        else expect(receipt).toHaveProperty('result.data.issue', code);
        const preview = await run.host.preview();
        const observed = await run.observe();
        const issue = { code, path: kind === 'private-malformed' ? '$.frame.context' : '$.views[1].context' };
        expect(preview).toMatchObject({ status: 'rejected', issue });
        expect(observed).toMatchObject({ status: 'rejected', issue });
        expect(run.host.issue).toMatchObject(issue);
        const notifications = run.events.filter(event => event.kind === 'update' && event.reason === 'projection_failed');
        if (kind === 'private-malformed') expect(notifications).toContainEqual(expect.objectContaining({ issue: expect.objectContaining(issue) }));
        for (const part of [receipt, preview, observed, run.host.issue, notifications]) {
            expect(JSON.stringify(part)).not.toContain('PRIVATE_CONTEXT_WORKER_KEY');
            expect(JSON.stringify(part)).not.toContain('PRIVATE_CONTEXT_WORKER_VALUE');
        }
        expect(turn.inspectRef('files.file.text', 'value')).toEqual({ status: 'ready', value: 'first' });
        expect(await invoke(turn, first, 'read')).toMatchObject({ status: 'completed', result: { data: { version: 1 } } });
        expect(await invoke(turn, first, 'write', 'context-write', { kind })).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await run.host.interaction.readReceipt({ turnId: turn.id, invocationId: 'context-write' })).toEqual(receipt);
        expect(await readFile(run.log, 'utf8')).toBe('1');
        expect(await invoke(turn, first, 'repair')).toMatchObject({ status: 'completed', result: { success: true } });
        const repaired = await run.sample();
        expect(repaired.views.find(view => view.id === 'file')?.viewInstanceId).toBe(first.views.find(view => view.id === 'file')?.viewInstanceId);
    } finally { await run.finish(); }
}, 15000);

it('guards derived Tool relationships on a real Worker without replacing the adopted Turn', async () => {
    const run = await openFixture(false, false, true);
    try {
        const original = await run.prepare(), first = original.snapshot, turn = run.adopt(original);
        const write = () => invoke(turn, first, 'write', 'tool-pressure-write', { kind: 'tool-product' });
        const receipt = await write();
        expect(receipt).toMatchObject({ admitted: true, status: 'completed',
            result: { success: true, data: { saved: 1, issue: 'SNAPSHOT_CAPACITY' } } });
        expect(await run.observe()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(await run.host.preview()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
        expect(turn.inspectRef('files.file.text', 'value')).toEqual({ status: 'ready', value: 'first' });
        expect(await invoke(turn, first, 'read')).toMatchObject({ status: 'completed', result: { data: { version: 1 } } });
        expect(await write()).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
        expect(await run.host.interaction.readReceipt({ turnId: turn.id, invocationId: 'tool-pressure-write' })).toEqual(receipt);
        expect(await readFile(run.log, 'utf8')).toBe('1');
        expect(await invoke(turn, first, 'repair')).toMatchObject({ status: 'completed', result: { success: true } });
        const repaired = await run.sample();
        const page = repaired.views.find(view => view.type === 'Product');
        expect(page).toMatchObject({ id: 'Product_3', viewInstanceId: 'm:3' });
        expect(page?.toolIds).toHaveLength(1500);
    } finally { await run.finish(); }
}, 15000);

it('delivers changed Ref values with the same body and retains original public values after their page closes', async () => {
    const run = await openFixture();
    try {
        const original = await run.prepare(), first = original.snapshot, turn = run.adopt(original);
        const address = 'files.file.text';
        expect(await invoke(turn, first, 'vary_ref')).toMatchObject({ status: 'completed', result: { success: true } });
        expect(turn.inspectRef(address, 'value')).toEqual({ status: 'ready', value: 'first' });
        expect(turn.release()).toEqual([]);
        const updated = await run.prepare(), second = updated.snapshot;
        expect(second.views).toEqual(first.views);
        const next = run.adopt(updated);
        expect(next.inspectRef(address, 'value')).toEqual({ status: 'ready', value: 'updated' });
        expect(await next.invoke({ kind: 'closeView', appId, invocationId: 'close-one', viewId: 'file' }))
            .toMatchObject({ status: 'completed', result: { data: { version: 1 } } });
        expect(next.inspectRef(address, 'value')).toEqual({ status: 'ready', value: 'updated' });
        expect(await invoke(next, second, 'read')).toMatchObject({ status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } });
    } finally { await run.finish(); }
});

it('uses the same Pull for preview and formal observation and discards 100 Runtime samples', async () => {
    const run = await openFixture();
    try {
        expect(await run.host.preview()).toMatchObject({ status: 'previewed' });
        for (let index = 0; index < 100; index++) expect(await run.observe()).toMatchObject({ status: 'observed' });
        const observes = run.requests.filter(request => request.kind === 'observe');
        expect(observes).toHaveLength(101);
        expect(observes.every(request => Object.keys(request).sort().join(',') === 'id,kind')).toBe(true);
        expect(run.requests.every(request => ['initialize', 'open', 'observe'].includes(request.kind))).toBe(true);
        const original = await run.prepare(), first = original.snapshot, turn = run.adopt(original);
        expect(await invoke(turn, first, 'attention')).toMatchObject({ status: 'completed' });
        expect(run.events).toContainEqual(expect.objectContaining({ kind: 'update', reason: 'attention_requested' }));
        expect(run.events.filter(event => event.kind === 'update').every(event => !('frame' in event))).toBe(true);
    } finally { await run.finish(); }
});

it('rejects reentrant, non-JSON and oversized commits before delivering a replacement frame', async () => {
    const run = await openFixture();
    try {
        const original = await run.prepare(), first = original.snapshot, turn = run.adopt(original);
        for (const [kind, code] of [
            ['getter', 'SNAPSHOT_SERIALIZATION_ERROR'], ['reentrant', 'SNAPSHOT_INVALID'],
            ['ref-getter', 'SNAPSHOT_SERIALIZATION_ERROR'], ['ref-oversize', 'SNAPSHOT_CAPACITY'],
        ]) {
            expect(await invoke(turn, first, 'invalid', 'invalid-' + kind, { kind }), kind).toMatchObject({ status: 'completed',
                result: { success: true, data: { reads: 0, issue: code } },
            });
            expect(await run.observe()).toMatchObject({ status: 'rejected', issue: { code } });
            expect(run.events.findLast(event => event.kind === 'reply')).toMatchObject({
                status: 'projection_failed', sourceEpoch: expect.any(Number), issue: { code },
            });
            expect(await invoke(turn, first, 'read', 'read-' + kind)).toMatchObject({ status: 'completed',
                result: { data: { version: 1 } },
            });
            expect(await invoke(turn, first, 'repair', 'repair-' + kind)).toMatchObject({ status: 'completed', result: { success: true } });
        }
    } finally { await run.finish(); }
});

it('samples view and tool changes independently, including a complete empty frame', async () => {
    const run = await openFixture();
    try {
        const original = await run.prepare(), first = original.snapshot, turn = run.adopt(original);
        expect(await invoke(turn, first, 'reshape', 'expand-body', { kind: 'body' })).toMatchObject({ status: 'completed', result: { success: true } });
        const expanded = await run.sample();
        expect(expanded.views.find(view => view.id === 'file')?.body).toBe('Expanded file');
        expect(expanded.refs).toEqual(first.refs);
        expect(expanded.tools).toEqual(first.tools);

        expect(await invoke(turn, first, 'reshape', 'disable-read', { kind: 'disable' })).toMatchObject({ status: 'completed', result: { success: true } });
        const disabled = await run.sample();
        expect(disabled.views.find(view => view.id === 'file')?.body).toBe('Expanded file');
        expect(disabled.refs).toEqual(first.refs);
        expect(disabled.tools.find(tool => tool.name === 'read')).toBeUndefined();

        expect(await invoke(turn, first, 'read')).toMatchObject({ status: 'completed', result: { data: { version: 1 } } });
        expect(await invoke(turn, first, 'reshape', 'publish-empty', { kind: 'empty' })).toMatchObject({ status: 'completed', result: { success: true } });
        const empty = await run.sample();
        expect(empty).toMatchObject({ views: [], refs: [], tools: [] });
    } finally { await run.finish(); }
});

it('opens a healthy App that publishes an empty first frame', async () => {
    const run = await openFixture(true);
    try {
        expect(await run.host.preview()).toMatchObject({ status: 'previewed', views: [] });
        const sample = await run.sample();
        expect(sample).toMatchObject({ views: [], refs: [], tools: [] });
    } finally { await run.finish(); }
});

it('passes an actual 6000-item Ref through the Node backend without a field-count quota', async () => {
    const run = await openFixture();
    try {
        const original = await run.prepare(), sample = original.snapshot, turn = run.adopt(original);
        expect(await invoke(turn, sample, 'count', 'count-values', { bulk: 'files.file.bulk' }, ['bulk'])).toMatchObject({
            status: 'completed', result: { success: true, data: { count: 6000 } },
        });
    } finally { await run.finish(); }
});
