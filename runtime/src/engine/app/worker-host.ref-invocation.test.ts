import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { AppObservation, JsonObject, Turn } from '@aotui/core';
import type { AppInteractionPolicy, InvocationContext } from '@aotui/core/host';
import { createAppId, createDesktopId } from '../../spi/core/id-factory.js';
import type { AppExecutionEvent, AppExecutionRequest, ExecutionReply } from '../../spi/runtime/execution-backend.js';
import { authorSdk, executionHostFixture } from './__tests__/execution-host-fixture.js';

const ownNames = ['', '__proto__', 'constructor', 'x-aotui-ref', 'x-aotui-parameter-contract', 'line\nname'];
const literal = { 'x-aotui-ref': { kind: 'DATA' }, 'x-aotui-parameter-contract': 'DATA', refSource: 'DATA',
    note: '  白纸  ', nestedAddress: '$ref.example.other.text' };
const publicValue = { label: 'public value', type: 'File', literal };

const appSource = `
import { appendFileSync } from 'node:fs';
import { createApp, defineViewType, refParam } from ${JSON.stringify(authorSdk)};
export default createApp({ app_name: 'reference_fixture', initialize(app) {
    const objectSchema = { type: 'object', properties: {}, additionalProperties: true };
    const fileSchema = { type: 'object', properties: {
        label: { type: 'string' }, type: { type: 'string' }, literal: objectSchema,
    }, required: ['label', 'type', 'literal'] };
    const literal = ${JSON.stringify(literal)};
    const publicValue = ${JSON.stringify(publicValue)};
    const taggedFile = refParam('File', fileSchema);
    const names = ${JSON.stringify(ownNames)};
    function execute({ input, context }) {
        appendFileSync(app.launchConfig.log, JSON.stringify(context.target) + '\\n');
        return { success: true, data: {
            args: input, target: context.target, frozen: Object.isFrozen(input),
            nestedFrozen: Object.values(input).every(value => typeof value !== 'object' ||
                (Object.isFrozen(value) && (!value.literal || Object.isFrozen(value.literal)))),
        } };
    }
    const detail = defineViewType()({ name: 'Detail', multiplicity: 'multiple', tools: {
        named: { description: 'Return exact named Ref slots and ordinary JSON.', inputSchema: {
            type: 'object', additionalProperties: true,
            properties: Object.fromEntries([...names.map(name => [name, taggedFile]),
                ['literal', objectSchema], ['escaped', { type: 'string' }]]),
            required: [...names, 'literal', 'escaped'],
        }, execute },
        select: { description: 'Return one File from the original Ref grant.', inputSchema: {
            type: 'object', properties: { file: taggedFile }, required: ['file'],
        }, execute },
        count: { description: 'Count the bytes selected from a different App.', inputSchema: {
            type: 'object', properties: { chunks: { type: 'array', items: { type: 'string' } } }, required: ['chunks'],
        }, execute({ input, context }) {
            appendFileSync(app.launchConfig.log, JSON.stringify(context.target) + '\\n');
            return { success: true, data: { bytes: input.chunks.reduce((total, chunk) => total + chunk.length, 0) } };
        } },
    } });
    app.defineViewTypes([detail]);
    const first = app.publish(() => [
        detail.frame(({ ref }) => {
            ref('public', publicValue, { scope: 'public', refType: 'File', schema: fileSchema });
            ref('private', { label: 'private value', type: 'File', literal }, { scope: 'private', refType: 'File', schema: fileSchema });
            ref('protected', { label: 'protected value', type: 'File', literal }, { scope: 'protected', refType: 'File', schema: fileSchema });
            ref('wrongNominal', publicValue, { scope: 'public', refType: 'Data', schema: fileSchema });
            ref('excluded', publicValue, { scope: 'public', refType: 'File', schema: fileSchema });
            ref('unselected', publicValue, { scope: 'public', refType: 'File', schema: fileSchema });
            ref('files', [publicValue], { scope: 'public', refType: 'Folder', itemType: 'File',
                schema: { type: 'array', items: fileSchema } });
            ref('largeText', 'r'.repeat(500 * 1024), { scope: 'public', schema: { type: 'string' } });
            return { key: 'owner', name: 'owner', body: 'Owner', context: { target: 'owner' } };
        }),
        detail.frame({ key: 'sibling', name: 'sibling', body: 'Sibling', context: { target: 'sibling' } }),
    ]);
    if (!first.ok) throw new Error(first.issue.message);
} });
`;

let fixture: Awaited<ReturnType<typeof executionHostFixture>>;
const cleanup: Array<() => Promise<void>> = [];
beforeAll(async () => { fixture = await executionHostFixture(); });
afterEach(async () => { await Promise.all(cleanup.splice(0).reverse().map(close => close())); });
afterAll(async () => { await fixture?.remove(); });

type ToolReply = Extract<ExecutionReply, { status: 'tool' }>;

async function start(route: string, interceptReply?: (reply: ToolReply, emit: (event: AppExecutionEvent) => void) => void) {
    const app = await fixture.app(appSource), log = join(app.folder, 'entries');
    const authorized: InvocationContext[] = [];
    const dispatched: Array<Extract<AppExecutionRequest, { kind: 'invoke'; operation: 'tool' }>> = [];
    let exited = false;
    const policy: AppInteractionPolicy = {
        project({ source }) { return {
            views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), closeViewIds: [],
            refs: Object.values(source.refs).filter(ref => ref.id !== 'excluded')
                .map(ref => ({ viewId: ref.ownerViewId, refId: ref.id })),
        }; },
        authorize(context) { authorized.push(context); return true; },
        canReadReceipt: () => true,
    };
    const host = new fixture.AppWorkerHost({
        appId: createAppId(route), desktopId: createDesktopId('refs'), instanceId: route + '-run',
        name: 'reference_fixture', installationId: route, appModulePath: app.modulePath, config: { log }, policy,
        backend: { start(launch, emit) {
            const worker = fixture.nodeWorkerBackend.start(launch, event => {
                if (event.kind === 'exited') exited = true;
                if (interceptReply && event.kind === 'reply' && event.status === 'tool') return interceptReply(event, emit);
                emit(event);
            });
            return { send(request) {
                if (request.kind === 'invoke' && request.operation === 'tool') dispatched.push(request);
                worker.send(request);
            }, terminate: () => worker.terminate() };
        } },
    });
    cleanup.push(async () => { expect((await host.beginClose().completion).resourcesReleased).toBe(true); });
    await host.start();
    return { host, authorized, dispatched, log, exited: () => exited };
}

function invoke(turn: Turn, snapshot: AppObservation, invocationId: string, tool: 'named' | 'select' | 'count', args: JsonObject, view = 'owner', slots?: readonly {param: string; index?: number}[]) {
    const viewId = snapshot.views.find(candidate => candidate.name === view)!.id;
    const toolId = snapshot.tools.find(candidate => candidate.name === tool)!.id;
    const refSlots = slots ?? (tool === 'count' && Array.isArray(args.chunks)
        ? args.chunks.map((_, index) => ({ param: 'chunks', index }))
        : tool === 'select' && typeof args.file === 'string' ? [{ param: 'file' }]
        : tool === 'named' ? ownNames.map(param => ({ param })) : []);
    return turn.invoke({ kind: 'tool', appId: snapshot.appId, invocationId, toolId, viewId, args, refSlots });
}

async function adopt(...hosts: Awaited<ReturnType<typeof start>>[]) {
    const coordinator = fixture.createTurnCoordinator(), turn = coordinator.beginTurn();
    cleanup.push(async () => { expect(coordinator.close()).toEqual([]); });
    try {
        const observed = await turn.observe(hosts.map(({ host }) => host.interaction));
        if (observed.status !== 'observed') throw new Error(JSON.stringify(observed));
        const snapshots = observed.apps.map(result => {
            if (result.status !== 'observed') throw new Error(JSON.stringify(result));
            return result.observation;
        });
        const result = turn.adopt({ apps: snapshots.map(snapshot => ({
            appId: snapshot.appId, instanceId: snapshot.instanceId,
            views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
            refs: snapshot.refs.filter(ref => ref.refId !== 'unselected').map(({ viewId, refId }) => ({ viewId, refId })),
            closeViewIds: [],
        })) });
        if (result.status !== 'adopted') throw new Error(JSON.stringify(result));
        return { turn, snapshots };
    } finally { if (!turn.isCurrent) expect(turn.release()).toEqual([]); }
}

const refused = (code: string) => ({ status: 'rejected', admitted: false, issue: { code } });
const completed = (target: string, label: string) => ({
    status: 'completed', admitted: true, result: { success: true, data: {
        target, args: { file: { label } }, frozen: true, nestedFrozen: true,
    } },
});

it('refuses a real 500 KiB × 200 cross-App expansion before encoding or entering a Worker', async () => {
    const source = await start('source'), target = await start('target');
    const { turn, snapshots: [original, receiver] } = await adopt(source, target);
    const view = original!.views.find(candidate => candidate.name === 'owner')!;
    const address = 'source.' + view.id + '.largeText';
    const encoder = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
        expect(await invoke(turn, receiver!, 'too-large', 'count', { chunks: Array(200).fill(address) }))
            .toMatchObject(refused('REF_ARGUMENT_BUDGET_EXCEEDED'));
        expect(encoder.mock.calls.every(([text]) => (text?.length ?? 0) < 16 * 1024)).toBe(true);
        expect(target.authorized).toHaveLength(0);
        expect(target.dispatched).toHaveLength(0);
        await expect(readFile(target.log, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { encoder.mockRestore(); }
    expect(await invoke(turn, receiver!, 'larger-than-old-limit', 'count', { chunks: Array(10).fill(address) }))
        .toMatchObject({ status: 'completed', admitted: true, result: { success: true, data: { bytes: 5_120_000 } } });
    expect(target.dispatched).toHaveLength(1);
    expect(await readFile(target.log, 'utf8')).toBe('"owner"\n');
});

it('preserves own Ref parameter names, ordinary syntax, and exact data through the Node execution boundary', async () => {
    const run = await start('files');
    const { turn, snapshots: [snapshot] } = await adopt(run);
    const owner = snapshot!.views.find(view => view.name === 'owner')!;
    const address = 'files.' + owner.id + '.public';
    const input = Object.fromEntries([...ownNames.map(name => [name, address]), ['literal', literal],
        ['escaped', '$$ref.example.other.text'], ['open', '  $ref.example.other.text  ']]);
    const expected = Object.fromEntries([...ownNames.map(name => [name, publicValue]), ['literal', literal],
        ['escaped', '$$ref.example.other.text'], ['open', '  $ref.example.other.text  ']]);
    expect(await invoke(turn, snapshot!, 'wrong-shape', 'named', { ...input, literal: 'files.' + owner.id + '.files' }, 'owner', [...ownNames, 'literal'].map(param => ({param}))))
        .toMatchObject(refused('REF_VALUE_UNSUPPORTED'));
    const result = await invoke(turn, snapshot!, 'special-slots', 'named', input);
    if (result.status !== 'completed' || !result.result.success) throw new Error(JSON.stringify(result));
    const args = result.result.data?.args;
    if (!args || typeof args !== 'object') throw new Error('The Worker did not return an argument object.');
    expect(args).toEqual(expected);
    expect(ownNames.every(name => Object.hasOwn(args, name))).toBe(true);
    expect(result.result.data).toMatchObject({ target: 'owner', frozen: true, nestedFrozen: true });
    expect(run.authorized).toHaveLength(1);
    expect(run.authorized[0]).toMatchObject({ rawArgs: input, effectiveArgs: expected });
    expect(run.authorized[0]!.refSources.map(ref => ref.param)).toEqual([...ownNames].sort());
    expect(run.dispatched).toHaveLength(1);
    expect(run.dispatched[0]).toMatchObject({ input: expected });
    expect(run.dispatched[0]).not.toHaveProperty('rawArgs');
    expect(run.dispatched[0]).not.toHaveProperty('refSources');
    expect(await readFile(run.log, 'utf8')).toBe('"owner"\n');
});

it('enforces nominal and scope grants before dispatch and uses public data after its source Worker exits', async () => {
    const source = await start('files'), reader = await start('reader');
    const { turn, snapshots: [original, target] } = await adopt(source, reader);
    const view = original!.views.find(candidate => candidate.name === 'owner')!;
    const address = (suffix: string) => 'files.' + view.id + '.' + suffix;
    expect(JSON.stringify(original!.refs)).not.toContain('private value');
    const expectedPrivateSchema = {
        status: 'ready',
        schema: {
            type: 'object',
            properties: {
                label: { type: 'string' },
                type: { type: 'string' },
                literal: { type: 'object', properties: {}, additionalProperties: true },
            },
            required: ['label', 'type', 'literal'],
        },
        path: ['label'],
    };
    expect(turn.inspectRef(address('private.label'), 'schema')).toEqual(expectedPrivateSchema);
    for (const scope of ['private', 'protected']) {
        expect(turn.inspectRef(address(scope), 'value')).toMatchObject({ status: 'rejected', issue: { code: 'REF_VALUE_PRIVATE' } });
        expect(await invoke(turn, target!, scope, 'select', { file: address(scope) })).toMatchObject(refused('TOOL_PERMISSION_DENIED'));
    }
    expect(await invoke(turn, original!, 'wrong-receiver', 'select', { file: address('private') }, 'sibling'))
        .toMatchObject(refused('TOOL_PERMISSION_DENIED'));
    for (const refId of ['excluded', 'unselected']) {
        expect(await invoke(turn, target!, refId, 'select', { file: address(refId) })).toMatchObject(refused('REF_NOT_VISIBLE'));
    }
    expect(await invoke(turn, target!, 'literal-imitation', 'select', { file: publicValue }))
        .toMatchObject({ ...refused('TOOL_INVALID_ARGS'), issue: { code: 'TOOL_INVALID_ARGS', path: '$.args.file', message: expect.stringContaining('not marked as a Ref') } });
    for (const refId of ['wrongNominal', 'files']) {
        expect(await invoke(turn, target!, refId, 'select', { file: address(refId) })).toMatchObject(refused('REF_TYPE_MISMATCH'));
    }
    expect(source.authorized).toEqual([]);
    expect(reader.authorized).toEqual([]);
    expect(source.dispatched).toEqual([]);
    expect(reader.dispatched).toEqual([]);

    expect(await invoke(turn, original!, 'own-private', 'select', { file: address('private') }))
        .toMatchObject(completed('owner', 'private value'));
    expect(await invoke(turn, original!, 'same-app-protected', 'select', { file: address('protected') }, 'sibling'))
        .toMatchObject(completed('sibling', 'protected value'));
    const originalSampleId = source.authorized[0]!.source.snapshotId;
    expect(typeof originalSampleId).toBe('string');
    const close = await source.host.beginClose().completion;
    expect(close).toMatchObject({ ok: true, resourcesReleased: true });
    expect(source.exited()).toBe(true);
    expect(await readFile(source.log, 'utf8')).toBe('"owner"\n"sibling"\n');

    expect(turn.inspectRef(address('private.label'), 'schema')).toEqual(expectedPrivateSchema);
    expect(turn.inspectRef(address('public'), 'value')).toEqual({ status: 'ready', value: publicValue });
    expect(await invoke(turn, target!, 'after-exit', 'select', { file: address('files[0]') }))
        .toMatchObject(completed('owner', 'public value'));
    expect(reader.authorized[0]!.refSources).toEqual([expect.objectContaining({
        appId: original!.appId, instanceId: original!.instanceId, snapshotId: originalSampleId,
        viewInstanceId: view.viewInstanceId, refId: 'files', refType: 'File', path: [0], value: publicValue,
    })]);
    expect(reader.dispatched).toHaveLength(1);
    expect(await readFile(reader.log, 'utf8')).toBe('"owner"\n');
});

it('ignores unrelated replies, settles unknown on correlated protocol fault, and releases the slot on late legitimate completion without rewriting unknown', async () => {
    let intercepted = false;
    let intercept!: NonNullable<Parameters<typeof start>[1]>;
    const terminal = new Promise<{ reply: ToolReply; emit: (event: AppExecutionEvent) => void }>(resolve => {
        intercept = (reply, emit) => {
            if (intercepted) { emit(reply); return; }
            intercepted = true;
            resolve({ reply, emit });
        };
    });
    const run = await start('files', intercept);
    const { turn, snapshots: [snapshot] } = await adopt(run);
    const owner = snapshot!.views.find(view => view.name === 'owner')!;
    const file = 'files.' + owner.id + '.public';
    const actual = invoke(turn, snapshot!, 'delayed', 'select', { file });
    const { reply, emit } = await terminal;
    try {
        for (const unrelated of [
            { ...reply, appId: createAppId('other') },
            { ...reply, instanceId: 'other-instance' },
            { ...reply, id: 'other-request' },
        ] as const) {
            emit(unrelated);
            expect(await run.host.interaction.readReceipt('delayed')).toMatchObject({ status: 'pending', admitted: true });
        }
        expect(await invoke(turn, snapshot!, 'while-pending', 'select', { file })).toMatchObject(refused('INVOCATION_BUSY'));

        const malformed = { ...reply, extra: true };
        emit(malformed);
        const receipt = await actual;
        expect(receipt).toMatchObject({ status: 'unknown', admitted: true, issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });
        expect(await run.host.interaction.readReceipt('delayed')).toEqual(receipt);
        expect(await invoke(turn, snapshot!, 'while-unknown-held', 'select', { file })).toMatchObject(refused('INVOCATION_BUSY'));
    } finally { emit(reply); }
    expect(await run.host.interaction.readReceipt('delayed')).toMatchObject({ status: 'unknown', admitted: true, issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });
    expect(await invoke(turn, snapshot!, 'delayed', 'select', { file })).toMatchObject({ status: 'unknown', admitted: true, issue: { code: 'ACTION_OUTCOME_UNKNOWN' } });
    expect(run.dispatched).toHaveLength(1);
    expect(await readFile(run.log, 'utf8')).toBe('"owner"\n');
    expect(await invoke(turn, snapshot!, 'after-release', 'select', { file })).toMatchObject(completed('owner', 'public value'));
    expect(run.dispatched).toHaveLength(2);
});
