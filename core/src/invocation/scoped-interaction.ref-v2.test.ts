import { afterEach, expect, it } from 'vitest';
import type { Invocation, JsonObject, RefConsumer, RefSlot } from '../index.js';
import { createAppInteraction, createSnapshotCore, createTurnCoordinator, type InstanceInteraction, type InvocationContext } from '../host.js';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator, type AppFrameRef } from '../producer.js';

const fileSchema = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false };
const toolSchema = { type: 'object', properties: {
    file: { 'x-aotui-ref-kind': 'File', 'x-aotui-ref-value': fileSchema },
    choice: { type: 'string', enum: ['ok'] },
}, required: ['file'] };
const viewId = 'file';
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function gate() {
    let authorize!: (allowed: boolean) => void, enter!: () => void;
    const decision = new Promise<boolean>(resolve => { authorize = resolve; });
    const started = new Promise<void>(resolve => { enter = resolve; });
    return { started, authorize, wait() { enter(); return decision; } };
}

function files(label: string, scope: AppFrameRef['scope'] = 'public'): readonly AppFrameRef[] {
    return [
        { id: 'selected', value: { label }, valueSchema: fileSchema, scope, refType: 'File' },
        { id: 'private', value: { label: 'private ' + label }, valueSchema: fileSchema, scope: 'private', refType: 'File' },
        { id: 'protected', value: { label: 'protected ' + label }, valueSchema: fileSchema, scope: 'protected', refType: 'File' },
    ];
}

function desktop() {
    const coordinator = createTurnCoordinator();
    cleanup.push(() => { coordinator.close(); });
    return coordinator;
}

function app(appId: string, instanceId: string, label: string, consumers?: readonly RefConsumer[]) {
    const identity = { appId, instanceId };
    const core = createSnapshotCore(identity);
    const registry = createViewOwnedTools(appId, instanceId);
    const producer = new SemanticProjectionCoordinator({ identity: () => identity });
    const calls = { entered: [] as JsonObject[], authorized: [] as InvocationContext[], dispatched: [] as InvocationContext[],
        projected: [] as string[], released: 0 };
    const control: { authorize: () => boolean | Promise<boolean> } = { authorize: () => true };
    const execute = (args: JsonObject) => {
        calls.entered.push(args);
        return { success: true as const, data: { file: args.file } };
    };
    registry.defineViewTypes([{ name: 'File', id: viewId, multiplicity: 'single', contextual: false, tools: [
        { name: 'read', description: 'Read the selected file', inputSchema: toolSchema, execute },
        { name: 'write', description: 'Write the supplied text', inputSchema: { type: 'object', properties: {
            body: { type: 'string' }, items: { type: 'array', items: { type: 'string' } },
        }, required: ['body'] }, execute(args) {
            calls.entered.push(args);
            return { success: true, data: args };
        } },
    ] }]);
    function publish(refs: readonly AppFrameRef[], key = 'original') {
        const committed = commitAppFrame(producer, registry, () => ({ views: [{
            key, type: 'File', refs, body: 'Current file',
        }] }));
        if (!committed.ok) throw Error(committed.issue.message);
        const result = producer.publishTo(core.committer, core.store.inspect().currentSnapshots ? undefined : registry.viewTypes());
        if (result.status === 'rejected') throw Error(result.issue.message);
        return result.snapshot;
    }
    const original = publish(files(label));
    const client = createAppInteraction(core.store, { ...identity, policy: {
        project({ source }) {
            calls.projected.push(source.id);
            return {
                refs: Object.values(source.refs).map(ref => ({
                    viewId: ref.ownerViewId, refId: ref.id,
                    ...(ref.id === 'selected' && consumers ? { consumers } : {}),
                })),
                views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), closeViewIds: [],
            };
        },
        authorize(context) { calls.authorized.push(context); return control.authorize(); },
        canReadReceipt: () => true,
    }, execution: { retain() {
        return {
            execution: { resolve: source => source.kind === 'tool' ? { execute: context => {
                calls.dispatched.push(context);
                return registry.invokeTypeTool(source.tool, source.receiver, context.effectiveArgs);
            } } : null },
            retainExecution: () => () => {},
            release() { calls.released++; },
        };
    } } });
    async function close() {
        client.close();
        await client.whenClosed();
        producer.close();
        registry.dispose();
        core.lifecycle.dispose();
    }
    cleanup.push(close);
    function request(invocationId: string, file: string, extra: JsonObject = {}): Invocation {
        const tool = Object.values(original.tools).find(tool => tool.name === 'read')!;
        return { kind: 'tool', appId: original.appId, invocationId, toolId: tool.id, viewId,
            args: { file, ...extra }, refSlots: [{ param: 'file' }] };
    }
    function write(invocationId: string, args: JsonObject, refSlots?: readonly RefSlot[]) {
        const tool = Object.values(original.tools).find(tool => tool.name === 'write')!;
        return { kind: 'tool' as const, appId: original.appId, invocationId, toolId: tool.id, viewId, args,
            ...(refSlots === undefined ? {} : { refSlots }) };
    }
    return { core, registry, original, calls, control, publish, client, close, request, write };
}

async function adopt(desktop: ReturnType<typeof createTurnCoordinator>, ...sources: readonly InstanceInteraction[]) {
    const turn = desktop.beginTurn();
    const observed = await turn.observe(sources);
    if (observed.status === 'rejected') throw Error(observed.issue.message);
    const observations = observed.apps.map(app => {
        if (app.status === 'rejected') throw Error(app.issue.message);
        return app.observation;
    });
    const result = turn.adopt({ apps: observations.map(snapshot => ({ appId: snapshot.appId, instanceId: snapshot.instanceId,
        views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [],
    })) });
    if (result.status !== 'adopted') throw Error(result.issue.message);
    return { turn, observations };
}

const publicFile = 'files.file.selected';
const activeReader = 'reader.file.selected';
const unavailable = { status: 'rejected', admitted: false };

function textRefs(source: ReturnType<typeof app>) {
    const content = 'files.file.content', note = 'files.file.note', identical = 'files.file.identical';
    const literal = '$ref.' + content;
    source.publish([...files('original'),
        ...([['content', 'Hello'], ['note', literal], ['identical', identical]] as const).map(([id, value]) => ({
            id, value, scope: 'public' as const, valueSchema: { type: 'string' },
        })),
    ]);
    return { content, note, identical, literal };
}

it('distinguishes values copied from public reads, ordinary literals and explicit original sources', async () => {
    const turns = desktop(), source = app('files', 'run', 'original'), writer = app('writer', 'run', 'writer');
    const { content, note, literal } = textRefs(source);
    const { turn } = await adopt(turns, source.client, writer.client);
    const read = turn.readPublicRefs([note]);
    if (read.status !== 'ready') throw Error(read.issue.code);
    expect(read.refs[0]?.value).toBe(literal);
    for (const [id, body, refSlots, expected] of [
        ['copied', read.refs[0]!.value, undefined, literal],
        ['ordinary', literal, undefined, literal],
        ['reference-to-literal', note, [{ param: 'body' }], literal],
        ['reference-to-value', content, [{ param: 'body' }], 'Hello'],
    ] as const) {
        expect(await turn.invoke(writer.write(id, { body }, refSlots))).toMatchObject({
            status: 'completed', admitted: true, result: { data: { body: expected } },
        });
        const context = writer.calls.authorized.at(-1)!;
        expect(context.rawArgs).toEqual({ body });
        expect(context.effectiveArgs).toEqual({ body: expected });
        expect(context.refSources).toEqual(refSlots ? [expect.objectContaining({
            param: 'body', address: body, appId: 'files', viewId, snapshotId: source.calls.projected[0], value: expected,
        })] : []);
    }
    expect(turn.inspectRef(literal, 'value')).toMatchObject({ status: 'rejected', issue: { code: 'REF_INSPECTION_INVALID' } });
    expect(turn.readPublicRefs([literal])).toMatchObject({ status: 'rejected', issue: { code: 'REF_INSPECTION_INVALID' } });
});

it('normalizes empty and reordered slots while recording a change in reference intent', async () => {
    const turns = desktop(), source = app('files', 'run', 'original'), writer = app('writer', 'run', 'writer');
    const { content, note, identical } = textRefs(source);
    const { turn } = await adopt(turns, source.client, writer.client);
    const literal = writer.write('literal', { body: identical });
    const original = await turn.invoke(literal);
    expect(original).toMatchObject({ status: 'completed', result: { data: { body: identical } } });
    expect(await turn.invoke({ ...literal, refSlots: [] })).toEqual(original);
    const whole = { param: 'body' }, first = { param: 'items', index: 0 }, second = { param: 'items', index: 1 };
    expect(await turn.invoke({ ...literal, refSlots: [whole] })).toMatchObject({
        ...unavailable, issue: { code: 'INVOCATION_ID_CONFLICT' },
    });
    expect(await turn.invoke({ ...literal, invocationId: 'separate-reference', refSlots: [whole] })).toMatchObject({
        status: 'completed', result: { data: { body: identical } },
    });
    const args = { items: [note, content], body: content };
    const reordered = writer.write('reordered', args, [second, whole, first]);
    const receipt = await turn.invoke(reordered);
    expect(receipt).toMatchObject({ status: 'completed' });
    expect(await turn.invoke({ ...reordered, args: { body: args.body, items: args.items }, refSlots: [first, second, whole] })).toEqual(receipt);
    expect(writer.calls.authorized).toHaveLength(3);
    expect(writer.calls.entered).toHaveLength(3);
    expect(writer.calls.authorized[2]!.refSources.map(({ param, index }) => [param, index]))
        .toEqual([['body', undefined], ['items', 0], ['items', 1]]);
});

it('rejects legacy request fields and malformed slot declarations before authorization', async () => {
    const turns = desktop(), writer = app('writer', 'run', 'writer');
    const { turn } = await adopt(turns, writer.client);
    const valid = writer.write('attempt', { body: 'unchanged' });
    const { args, ...outer } = valid;
    for (const malformed of [
        { ...outer, input: args }, { ...valid, input: args }, { ...valid, refSlots: {} },
        { ...valid, refSlots: null }, { ...valid, refSlots: Array(1) }, { ...valid, refSlots: [{ index: 0 }] },
        { ...valid, refSlots: [{ param: 'body', index: '0' }] },
        { ...valid, refSlots: [{ param: 'body', address: 'writer.file.selected' }] },
        { ...valid, refSlots: [{ param: 'body', index: 9007199254740992 }] },
    ]) {
        expect(await turn.invoke(malformed as Invocation)).toMatchObject({ ...unavailable, issue: { code: 'INVOCATION_INVALID' } });
    }
    for (const slots of [[{ param: 'body' }, { param: 'body' }], [{ param: 'body', index: -1 }],
        [{ param: 'body', index: 1.5 }], [{ param: 'absent' }]]) {
        expect(await turn.invoke({ ...valid, refSlots: slots })).toMatchObject({ ...unavailable, issue: { code: 'TOOL_INVALID_ARGS' } });
    }
    expect(writer.calls.authorized).toEqual([]);
    expect(writer.calls.entered).toEqual([]);
    expect(await turn.invoke(valid)).toMatchObject({ status: 'completed' });
});

it('uses the adopted source across same-name replacement and disposal, including during authorization', async () => {
    const turns = desktop(), source = app('files', 'run', 'original'), reader = app('reader', 'run', 'reader');
    const { turn, observations } = await adopt(turns, source.client, reader.client);
    const sampleA = observations[0]!;

    expect(await turn.invoke(reader.request('invalid', publicFile, { choice: 7 }))).toMatchObject({
        ...unavailable, issue: { code: 'TOOL_INVALID_ARGS' },
    });
    for (const scope of ['private', 'protected']) {
        const hidden = 'files.file.' + scope;
        expect(await turn.invoke(reader.request(scope, hidden))).toMatchObject({
            ...unavailable, issue: { code: 'TOOL_PERMISSION_DENIED' },
        });
        expect(turn.inspectRef(hidden, 'value')).toMatchObject({ status: 'rejected', issue: { code: 'REF_VALUE_PRIVATE' } });
    }
    expect(reader.calls.authorized).toHaveLength(0);
    expect(reader.calls.entered).toHaveLength(0);

    const replacement = source.publish(files('changed ordinary data', 'protected'), 'replacement');
    expect(replacement.views[0]?.viewInstanceId).not.toBe(sampleA.views[0]?.viewInstanceId);
    expect(turn.inspectRef(publicFile, 'value')).toEqual({ status: 'ready', value: { label: 'original' } });
    const authorization = gate();
    reader.control.authorize = authorization.wait;
    const inFlight = turn.invoke(reader.request('during-close', publicFile, { choice: 'ok' }));
    try {
        await authorization.started;
        await source.close();
        expect(source.core.store.inspect()).toMatchObject({ state: 'disposed', activeHolds: 0 });
        expect(source.registry.inspect()).toMatchObject({ state: 'disposed', views: 0 });
        expect(source.calls.released).toBe(1);
    } finally {
        authorization.authorize(true);
        reader.control.authorize = () => true;
    }
    expect(await inFlight).toMatchObject({ status: 'completed', admitted: true, result: { success: true, data: { file: { label: 'original' } } } });
    const restarted = app('files', 'new-run', 'new instance');
    const candidate = turns.beginTurn();
    expect(await candidate.observe([restarted.client])).toMatchObject({ status: 'observed', apps: [{ status: 'observed' }] });
    candidate.release();
    expect(turn.inspectRef('files.file.private.label', 'schema')).toEqual({ status: 'ready', schema: fileSchema, path: ['label'] });
    expect(turn.inspectRef('files.file.protected', 'schema')).toEqual({ status: 'ready', schema: fileSchema, path: [] });
    expect(turn.readPublicRefs([publicFile, activeReader])).toEqual({ status: 'ready', refs: [
        { appId: 'files', viewId, refId: 'selected', path: [], value: { label: 'original' } },
        { appId: 'reader', viewId, refId: 'selected', path: [], value: { label: 'reader' } },
    ] });
    expect(await turn.invoke(source.request('stopped', publicFile))).toMatchObject({
        ...unavailable, issue: { code: 'APP_INTERACTION_UNAVAILABLE' },
    });
    expect(restarted.calls.entered).toHaveLength(0);

    expect(await turn.invoke(reader.request('after-close', publicFile))).toMatchObject({
        status: 'completed', admitted: true, result: { success: true, data: { file: { label: 'original' } } },
    });
    expect(reader.calls.entered).toEqual([{ file: { label: 'original' }, choice: 'ok' }, { file: { label: 'original' } }]);
    for (const context of [...reader.calls.authorized, ...reader.calls.dispatched]) {
        expect(context.source.snapshotId).toBe(reader.calls.projected[0]);
        expect(context.rawArgs.file).toBe(publicFile);
        expect(context.refSources).toEqual([expect.objectContaining({
            appId: sampleA.appId, instanceId: sampleA.instanceId, snapshotId: source.calls.projected[0],
            viewInstanceId: sampleA.views[0]?.viewInstanceId, address: publicFile, value: { label: 'original' }, refType: 'File',
        })]);
    }
    turn.release();
    expect(turn.inspectRef(publicFile, 'schema')).toMatchObject({ status: 'rejected', issue: { code: 'TURN_NOT_ACTIVE' } });
    expect(turn.readPublicRefs([])).toMatchObject({ status: 'rejected', issue: { code: 'TURN_NOT_ACTIVE' } });
});

it('keeps a consumer grant bound to the original opening and rejects dispatch after replacement', async () => {
    const turns = desktop(), reader = app('reader', 'run', 'reader');
    const firstReader = reader.original;
    const consumers = [{ appId: firstReader.appId, instanceId: firstReader.instanceId, viewId, viewInstanceId: firstReader.views[0]!.viewInstanceId }];
    const source = app('files', 'source-run', 'original', consumers);
    const { turn: old } = await adopt(turns, source.client, reader.client);
    expect(await old.invoke(reader.request('original', publicFile))).toMatchObject({ status: 'completed', admitted: true });

    const authorization = gate();
    reader.control.authorize = authorization.wait;
    const inFlight = old.invoke(reader.request('replaced-during-authorization', publicFile));
    try {
        await authorization.started;
        reader.publish(files('reopened'), 'replacement');
        expect(old.inspectRef(publicFile, 'value')).toEqual({ status: 'ready', value: { label: 'original' } });
    } finally {
        authorization.authorize(true);
        reader.control.authorize = () => true;
    }
    expect(await inFlight).toMatchObject({ status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } });
    expect(reader.calls.entered).toHaveLength(1);
    const { turn: reopened } = await adopt(turns, source.client, reader.client);
    expect(await reopened.invoke(reader.request('reopened', publicFile))).toMatchObject({ ...unavailable, issue: { code: 'REF_NOT_VISIBLE' } });
    expect(reader.calls.entered).toHaveLength(1);

    await reader.close();
    const nextReader = app('reader', 'other-run', 'new reader');
    const { turn: next } = await adopt(turns, source.client, nextReader.client);
    expect(await next.invoke(nextReader.request('new-instance', publicFile))).toMatchObject({ ...unavailable, issue: { code: 'REF_NOT_VISIBLE' } });
    expect(nextReader.calls.authorized).toHaveLength(0);
    expect(nextReader.calls.entered).toHaveLength(0);
    expect(next.inspectRef(publicFile, 'value')).toEqual({ status: 'ready', value: { label: 'original' } });
});
