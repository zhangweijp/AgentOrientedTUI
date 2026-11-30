import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppSnapshot, JsonObject, Turn } from '@aotui/core';
import { createTurnCoordinator } from '@aotui/core/host';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { AppExecutionEvent, AppExecutionRequest } from '../../spi/runtime/execution-backend.js';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import { authorSdk, executionHostFixture } from './__tests__/execution-host-fixture.js';

let fixture: Awaited<ReturnType<typeof executionHostFixture>>;
beforeAll(async () => { fixture = await executionHostFixture(); });
afterAll(async () => { await fixture?.remove(); });
const appId = createAppId('files');

const appCode = `
import { writeFileSync } from 'node:fs';
import { createApp, createView, defineViewType, ref } from ${JSON.stringify(authorSdk)};
export default createApp({ app_name: 'files', initialize(app) {
    const context = { version: 1 };
    let refValue = 'first', writes = 0, open = true, fault = '', reads = 0;
    let body = 'File', enabled = true, showRoot = app.launchConfig.initialEmpty !== true;
    if (!showRoot) open = false;
    const bulkSchema = { type: 'object', properties: { values: { type: 'array', items: { type: 'number' } } }, required: ['values'] };
    const bulk = ref('bulk', { values: Array.from({ length: 6_000 }, (_, index) => index) }, { scope: 'public', schema: bulkSchema });
    const Root = defineViewType({ name: 'Root', id: 'root', multiplicity: 'single', tools: {
        vary_context: { description: 'Publish the same data with a new local version.', execute() {
            context.version++;
            return { success: publish().ok };
        } },
        vary_ref: { description: 'Publish a changed Ref with the same body.', execute() {
            refValue = 'updated';
            return { success: publish().ok };
        } },
        write: { description: 'Write once and force a projection failure.', execute() {
            writeFileSync(app.launchConfig.log, String(++writes));
            fault = 'duplicate';
            const result = publish();
            return { success: true, data: { saved: writes, issue: result.ok ? 'unexpected' : result.issue.code } };
        } },
        repair: { description: 'Repair the projection.', execute() {
            fault = '';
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
    app.defineViewTypes([Root, File]);
    const root = createView(Root), file = createView(File);
    const getter = () => Object.defineProperty({}, 'value', {
        get() { reads++; return 'must not be read'; }, enumerable: true,
    });
    function publish() {
        return app.publish(() => {
            const value = ref('text', refValue, { scope: 'public', schema: { type: 'string' } });
            const data = fault === 'getter' ? getter() : context;
            const refs = fault === 'duplicate' ? [value, value] : [value, bulk];
            if (fault === 'ref-getter' || fault === 'ref-oversize') {
                const payload = fault === 'ref-getter' ? getter() : { value: 'x'.repeat(8 * 1024 * 1024) };
                refs.push(ref('invalid_payload', payload, { scope: 'public', schema: { type: 'object' } }));
            }
            return [
                ...(showRoot ? [root.frame({ body: 'stable' })] : []),
                ...(open ? [file.frame({ body, refs, context: data })] : []),
            ];
        });
    }
    const first = publish();
    if (!first.ok) throw Error(first.issue.message);
} });
`;

async function openFixture(initialEmpty = false) {
    const { folder, modulePath } = await fixture.app(appCode);
    const log = join(folder, 'writes');
    const events: AppExecutionEvent[] = [];
    const requests: AppExecutionRequest[] = [];
    const host = new fixture.AppWorkerHost({
        appId, desktopId: createDesktopId('desktop'), instanceId: 'first', installationId: 'files', name: 'files',
        appModulePath: modulePath, config: { log, initialEmpty }, backend: { start(launch, emit) {
            const worker = fixture.nodeWorkerBackend.start(launch, event => { events.push(event); emit(event); });
            return {
                send(request) { requests.push(request); worker.send(request); },
                terminate: () => worker.terminate(),
            };
        } },
    });
    const desktop = createTurnCoordinator();
    await host.start();
    return {
        log, host, events, requests,
        async sample() {
            const result = await desktop.observe(host.interaction);
            if (result.status === 'rejected') throw Error(JSON.stringify(result.issue));
            return result.snapshot;
        },
        adopt(snapshot: AppSnapshot) {
            const result = desktop.adoptTurn({ apps: [{ snapshot,
                viewIds: snapshot.views.map(view => view.id), toolIds: snapshot.tools.map(tool => tool.id),
                refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })),
                closeViewIds: snapshot.views.filter(view => view.canClose).map(view => view.id),
            }] });
            if (result.status === 'rejected') throw Error(result.issue.message);
            expect(snapshot.release()).toEqual([]);
            return result.turn;
        },
        observe: () => desktop.observe(host.interaction),
        async finish() {
            desktop.close();
            expect(await host.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
        },
    };
}

function invoke(turn: Turn, snapshot: AppSnapshot, name: string, invocationId = name, input: JsonObject = {}) {
    const tool = snapshot.tools.find(value => value.name === name);
    if (!tool) throw Error('Expected tool ' + name);
    return turn.invoke({ kind: 'tool', appId, toolId: tool.id, invocationId, input });
}

it('keeps the original execution version even when the visible bytes are identical', async () => {
    const run = await openFixture();
    try {
        const first = await run.sample();
        const turn = run.adopt(first);
        expect(await invoke(turn, first, 'vary_context')).toMatchObject({ status: 'completed', result: { success: true } });
        const second = await run.sample();
        expect(second.views).toEqual(first.views);
        expect(second.id).not.toBe(first.id);
        expect(await invoke(turn, first, 'read')).toMatchObject({ status: 'completed', result: { data: { version: 1 } } });
        const next = run.adopt(second);
        expect(await invoke(next, second, 'read', 'second-read')).toMatchObject({ status: 'completed', result: { data: { version: 2 } } });
    } finally { await run.finish(); }
});

it('reports an atomic projection failure after one real write, allowing repair and replay', async () => {
    const run = await openFixture();
    try {
        const first = await run.sample(), turn = run.adopt(first);
        const written = await invoke(turn, first, 'write');
        expect(written).toMatchObject({ status: 'completed', result: { success: true, data: { saved: 1, issue: 'SNAPSHOT_INVALID' } } });
        expect(await run.host.preview()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
        expect(await run.observe()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
        expect(turn.inspectRef('$ref.files.file.text', 'value')).toEqual({ status: 'ready', value: 'first' });
        expect(await invoke(turn, first, 'read')).toMatchObject({ status: 'completed', result: { data: { version: 1 } } });
        expect(await invoke(turn, first, 'write')).toEqual(written);
        expect(await invoke(turn, first, 'repair')).toMatchObject({ status: 'completed', result: { success: true } });
        expect(await readFile(run.log, 'utf8')).toBe('1');
        const repaired = await run.sample();
        try { expect(repaired.views.find(view => view.id === 'file')?.viewInstanceId).toBe(first.views.find(view => view.id === 'file')?.viewInstanceId); }
        finally { repaired.release(); }
    } finally { await run.finish(); }
});

it('delivers changed Ref values with the same body and retains original public values after their page closes', async () => {
    const run = await openFixture();
    try {
        const first = await run.sample(), turn = run.adopt(first);
        const address = '$ref.files.file.text';
        expect(await invoke(turn, first, 'vary_ref')).toMatchObject({ status: 'completed', result: { success: true } });
        const second = await run.sample();
        expect(second.views).toEqual(first.views);
        expect(turn.inspectRef(address, 'value')).toEqual({ status: 'ready', value: 'first' });
        const next = run.adopt(second);
        expect(next.inspectRef(address, 'value')).toEqual({ status: 'ready', value: 'updated' });
        expect(await next.invoke({ kind: 'closeView', appId, invocationId: 'close-one', viewId: 'file' }))
            .toMatchObject({ status: 'completed', result: { data: { version: 1 } } });
        expect(next.inspectRef(address, 'value')).toEqual({ status: 'ready', value: 'updated' });
        expect(await invoke(next, second, 'read')).toMatchObject({ status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } });
    } finally { await run.finish(); }
});

it('requests a complete unretained preview and releases every discarded actual sample', async () => {
    const run = await openFixture();
    try {
        expect(await run.host.preview()).toMatchObject({ status: 'previewed' });
        for (let index = 0; index < 100; index++) expect((await run.sample()).release()).toEqual([]);
        const observes = run.requests.filter(request => request.kind === 'observe');
        const released = run.requests.filter(request => request.kind === 'releaseSample');
        expect(observes[0]).toMatchObject({ retain: false });
        expect(observes.slice(1).every(request => 'retain' in request && request.retain)).toBe(true);
        expect(released.map(request => request.id)).toEqual(observes.slice(1).map(request => request.id));
        const first = await run.sample(), turn = run.adopt(first);
        expect(await invoke(turn, first, 'attention')).toMatchObject({ status: 'completed' });
        expect(run.events).toContainEqual(expect.objectContaining({ kind: 'update', reason: 'attention_requested' }));
        expect(run.events.filter(event => event.kind === 'update').every(event => !('frame' in event))).toBe(true);
    } finally { await run.finish(); }
});

it('rejects reentrant, non-JSON and oversized commits before delivering a replacement frame', async () => {
    const run = await openFixture();
    try {
        const first = await run.sample(), turn = run.adopt(first);
        for (const [kind, code] of [
            ['getter', 'SNAPSHOT_SERIALIZATION_ERROR'], ['reentrant', 'SNAPSHOT_INVALID'],
            ['ref-getter', 'SNAPSHOT_SERIALIZATION_ERROR'], ['ref-oversize', 'SNAPSHOT_CAPACITY'],
        ]) {
            expect(await invoke(turn, first, 'invalid', 'invalid-' + kind, { kind }), kind).toMatchObject({ status: 'completed',
                result: { success: true, data: { reads: 0, issue: code } },
            });
            expect(await run.observe()).toMatchObject({ status: 'rejected', issue: { code } });
            expect(run.events.findLast(event => event.kind === 'reply')).toMatchObject({ status: 'failed', issue: { code } });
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
        const first = await run.sample(), turn = run.adopt(first);
        expect(await invoke(turn, first, 'reshape', 'expand-body', { kind: 'body' })).toMatchObject({ status: 'completed', result: { success: true } });
        const expanded = await run.sample();
        try {
            expect(expanded.views.find(view => view.id === 'file')?.body).toBe('Expanded file');
            expect(expanded.refs).toEqual(first.refs);
            expect(expanded.tools).toEqual(first.tools);
        } finally { expanded.release(); }
        expect(await invoke(turn, first, 'reshape', 'disable-read', { kind: 'disable' })).toMatchObject({ status: 'completed', result: { success: true } });
        const disabled = await run.sample();
        try {
            expect(disabled.views.find(view => view.id === 'file')?.body).toBe('Expanded file');
            expect(disabled.refs).toEqual(first.refs);
            expect(disabled.tools.find(tool => tool.name === 'read')).toBeUndefined();
        } finally { disabled.release(); }
        expect(await invoke(turn, first, 'read')).toMatchObject({ status: 'completed', result: { data: { version: 1 } } });
        expect(await invoke(turn, first, 'reshape', 'publish-empty', { kind: 'empty' })).toMatchObject({ status: 'completed', result: { success: true } });
        const empty = await run.sample();
        try { expect(empty).toMatchObject({ views: [], refs: [], tools: [] }); }
        finally { empty.release(); }
    } finally { await run.finish(); }
});

it('opens a healthy App that publishes an empty first frame', async () => {
    const run = await openFixture(true);
    try {
        expect(await run.host.preview()).toMatchObject({ status: 'previewed', views: [] });
        const sample = await run.sample();
        try { expect(sample).toMatchObject({ views: [], refs: [], tools: [] }); }
        finally { sample.release(); }
    } finally { await run.finish(); }
});

it('passes an actual 6000-item Ref through the Node backend without a field-count quota', async () => {
    const run = await openFixture();
    try {
        const sample = await run.sample(), turn = run.adopt(sample);
        expect(await invoke(turn, sample, 'count', 'count-values', { bulk: '$ref.files.file.bulk' })).toMatchObject({
            status: 'completed', result: { success: true, data: { count: 6000 } },
        });
    } finally { await run.finish(); }
});
