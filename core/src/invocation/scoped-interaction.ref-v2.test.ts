import { afterEach, expect, it } from 'vitest';
import type { Invocation, JsonObject, RefConsumer } from '../index.js';
import { createAppInteraction, createSnapshotCore, createTurnCoordinator, type InstanceInteraction, type InvocationContext } from '../host.js';
import { AppProducer, type AppFrameRef } from '../producer.js';

const fileSchema = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false };
const toolSchema = { type: 'object', properties: {
    file: fileSchema,
    choice: { type: 'string', enum: ['ok'] },
}, required: ['file'] };
const viewId = 'file';
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function gate() {
    let resume!: () => void, enter!: () => void;
    const decision = new Promise<void>(resolve => { resume = resolve; });
    const started = new Promise<void>(resolve => { enter = resolve; });
    return { started, resume, wait() { enter(); return decision; } };
}

function files(label: string): readonly AppFrameRef[] {
    return [
        { id: 'selected', value: { label }, valueSchema: fileSchema },
        { id: 'private', value: { label: 'private ' + label }, valueSchema: fileSchema },
        { id: 'protected', value: { label: 'protected ' + label }, valueSchema: fileSchema },
    ];
}

function desktop() {
    const coordinator = createTurnCoordinator();
    cleanup.push(() => { coordinator.close(); });
    return coordinator;
}

function app(appId: string, instanceId: string, label: string) {
    const identity = { appId, instanceId };
    const core = createSnapshotCore(identity);

    const producer = new AppProducer(identity.appId, identity.instanceId);
    const calls = { entered: [] as JsonObject[], dispatched: [] as InvocationContext[], released: 0 };
    const control: { waitBeforeHandler?: () => Promise<void> } = {};
    const execute = (args: JsonObject) => {
        calls.entered.push(args);
        return { success: true as const, data: { file: args.file } };
    };
    producer.defineViewTypes([{ name: 'File', id: viewId, multiplicity: 'single', contextual: false, tools: [
        { name: 'read', description: 'Read the selected file', inputSchema: toolSchema, execute },
        { name: 'write', description: 'Write the supplied text', inputSchema: { type: 'object', properties: {
            body: { type: 'string' }, items: { type: 'array', items: { type: 'string' } },
        }, required: ['body'] }, execute(args) {
            calls.entered.push(args);
            return { success: true, data: args };
        } },
    ] }]);
    function publish(refs: readonly AppFrameRef[], key = 'original') {
        const committed = producer.commit(() => ({ views: [{
            key, type: 'File', refs, body: 'Current file',
        }] }));
        if (!committed.ok) throw Error(committed.issue.message);
        const result = producer.publishTo(core.committer, { includeViewTypes: core.store.inspect().currentSnapshots === 0 });
        if (result.status === 'rejected') throw Error(result.issue.message);
        return result.snapshot;
    }
    const original = publish(files(label));
    const client = createAppInteraction(core.store, { ...identity, execution: { retain() {
        return {
            execution: { resolve: source => source.kind === 'tool' ? { async execute(context) {
                calls.dispatched.push(context);
                await control.waitBeforeHandler?.();
                return producer.invokeTypeTool(source.tool, source.receiver, context.effectiveArgs);
            } } : null },
            retainExecution: () => () => {},
            release() { calls.released++; },
        };
    } } });
    async function close() {
        client.close();
        await client.whenClosed();
        producer.close();

        core.lifecycle.dispose();
    }
    cleanup.push(close);
    function request(invocationId: string, file: string, extra: JsonObject = {}): Invocation {
        const tool = Object.values(original.tools).find(tool => tool.name === 'read')!;
        return { kind: 'tool', appId: original.appId, invocationId, toolId: tool.id, viewId,
            args: { file, ...extra }, refSlots: ['file'] };
    }
    function write(invocationId: string, args: JsonObject, refSlots?: readonly string[]) {
        const tool = Object.values(original.tools).find(tool => tool.name === 'write')!;
        return { kind: 'tool' as const, appId: original.appId, invocationId, toolId: tool.id, viewId, args,
            ...(refSlots === undefined ? {} : { refSlots }) };
    }
    return { core, producer, original, calls, control, publish, client, close, request, write };
}

async function adopt(desktop: ReturnType<typeof createTurnCoordinator>, ...sources: readonly InstanceInteraction[]) {
    return adoptWithConsumers(desktop, undefined, ...sources);
}

async function adoptWithConsumers(desktop: ReturnType<typeof createTurnCoordinator>, consumers: readonly RefConsumer[] | undefined,
    ...sources: readonly InstanceInteraction[]) {
    const turn = desktop.beginTurn();
    const observed = await turn.observe(sources);
    if (observed.status === 'rejected') throw Error(observed.issue.message);
    const observations = observed.apps.map(app => {
        if (app.status === 'rejected') throw Error(app.issue.message);
        return app.observation;
    });
    const result = turn.adopt({ apps: observations.map(snapshot => ({ appId: snapshot.appId, instanceId: snapshot.instanceId,
        views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId,
            ...(consumers && snapshot.appId === 'files' && refId === 'selected' ? { consumers } : {}),
        })), closeViewIds: [],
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
            id, value, valueSchema: { type: 'string' },
        })),
    ]);
    return { content, note, identical, literal };
}

it('distinguishes values copied from public reads, ordinary literals and explicit original sources', async () => {
    const turns = desktop(), source = app('files', 'run', 'original'), writer = app('writer', 'run', 'writer');
    const { content, note, literal } = textRefs(source);
    const { turn } = await adopt(turns, source.client, writer.client);
    const read = turn.readRefs([note]);
    if (read.status !== 'ready') throw Error(read.issue.code);
    expect(read.refs[0]?.value).toBe(literal);
    for (const [id, body, refSlots, expected] of [
        ['copied', read.refs[0]!.value, undefined, literal],
        ['ordinary', literal, undefined, literal],
        ['reference-to-literal', note, ['body'], literal],
        ['reference-to-value', content, ['body'], 'Hello'],
    ] as const) {
        expect(await turn.invoke(writer.write(id, { body }, refSlots))).toMatchObject({
            status: 'completed', admitted: true, result: { data: { body: expected } },
        });
        const context = writer.calls.dispatched.at(-1)!;
        expect(context.rawArgs).toEqual({ body });
        expect(context.effectiveArgs).toEqual({ body: expected });
        expect(context.refSources).toEqual(refSlots ? [expect.objectContaining({
            targetPath: ['body'], address: body, appId: 'files', viewId, snapshotId: expect.any(String), value: expected,
        })] : []);
    }
    expect(turn.inspectRef(literal, 'value')).toMatchObject({ status: 'rejected', issue: { code: 'REF_INSPECTION_INVALID' } });
    expect(turn.readRefs([literal])).toMatchObject({ status: 'rejected', issue: { code: 'REF_INSPECTION_INVALID' } });
});

it('normalizes empty and reordered slots while recording a change in reference intent', async () => {
    const turns = desktop(), source = app('files', 'run', 'original'), writer = app('writer', 'run', 'writer');
    const { content, note, identical } = textRefs(source);
    const { turn } = await adopt(turns, source.client, writer.client);
    const literal = writer.write('literal', { body: identical });
    const original = await turn.invoke(literal);
    expect(original).toMatchObject({ status: 'completed', result: { data: { body: identical } } });
    expect(await turn.invoke({ ...literal, refSlots: [] })).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
    const whole = 'body', first = 'items[0]', second = 'items[1]';
    expect(await turn.invoke({ ...literal, refSlots: [whole] })).toMatchObject({
        ...unavailable, issue: { code: 'INVOCATION_ALREADY_ADMITTED' },
    });
    expect(await turn.invoke({ ...literal, invocationId: 'separate-reference', refSlots: [whole] })).toMatchObject({
        status: 'completed', result: { data: { body: identical } },
    });
    const args = { items: [note, content], body: content };
    const reordered = writer.write('reordered', args, [second, whole, first]);
    const receipt = await turn.invoke(reordered);
    expect(receipt).toMatchObject({ status: 'completed' });
    expect(await turn.invoke({ ...reordered, args: { body: args.body, items: args.items }, refSlots: ['["items"][0]', second, '["body"]'] })).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_ALREADY_ADMITTED' } });
    expect(writer.calls.dispatched).toHaveLength(3);
    expect(writer.calls.entered).toHaveLength(3);
    expect(writer.calls.dispatched[2]!.refSources.map(({ targetPath }) => targetPath))
        .toEqual([['body'], ['items', 0], ['items', 1]]);
});

it('rejects legacy request fields and malformed slot declarations before dispatch', async () => {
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
    for (const slots of [['body', 'body'], ['body[-1]'],
        ['body[1.5]'], ['absent']]) {
        expect(await turn.invoke({ ...valid, refSlots: slots })).toMatchObject({ ...unavailable, issue: { code: 'TOOL_INVALID_ARGS' } });
    }
    expect(writer.calls.dispatched).toEqual([]);
    expect(writer.calls.entered).toEqual([]);
    expect(await turn.invoke(valid)).toMatchObject({ status: 'completed' });
});

it('uses the adopted source across same-name replacement and disposal, including during dispatch', async () => {
    const turns = desktop(), source = app('files', 'run', 'original'), reader = app('reader', 'run', 'reader');
    const { turn, observations } = await adopt(turns, source.client, reader.client);
    const sampleA = observations[0]!;

    expect(await turn.invoke(reader.request('invalid', publicFile, { choice: 7 }))).toMatchObject({
        ...unavailable, issue: { code: 'TOOL_INVALID_ARGS' },
    });
    expect(reader.calls.dispatched).toHaveLength(0);
    expect(reader.calls.entered).toHaveLength(0);

    const replacement = source.publish(files('changed ordinary data'), 'replacement');
    expect(replacement.views[0]?.viewInstanceId).not.toBe(sampleA.views[0]?.viewInstanceId);
    expect(turn.inspectRef(publicFile, 'value')).toEqual({ status: 'ready', value: { label: 'original' } });
    const dispatch = gate();
    reader.control.waitBeforeHandler = dispatch.wait;
    const inFlight = turn.invoke(reader.request('during-close', publicFile, { choice: 'ok' }));
    try {
        await dispatch.started;
        await source.close();
        expect(source.core.store.inspect()).toMatchObject({ state: 'disposed', activeHolds: 0 });
        expect(() => source.producer.nextPublication()).toThrow(expect.objectContaining({ code: 'PROJECTION_CLOSED' }));
        expect(source.calls.released).toBe(1);
    } finally {
        dispatch.resume();
        reader.control.waitBeforeHandler = undefined;
    }
    expect(await inFlight).toMatchObject({ status: 'completed', admitted: true, result: { success: true, data: { file: { label: 'original' } } } });
    const restarted = app('files', 'new-run', 'new instance');
    const candidate = desktop().beginTurn();
    expect(await candidate.observe([restarted.client])).toMatchObject({ status: 'observed', apps: [{ status: 'observed' }] });
    candidate.release();
    expect(turn.inspectRef('files.file.private.label', 'schema')).toEqual({ status: 'ready', schema: fileSchema, path: ['label'] });
    expect(turn.inspectRef('files.file.protected', 'schema')).toEqual({ status: 'ready', schema: fileSchema, path: [] });
    expect(turn.readRefs([publicFile, activeReader])).toEqual({ status: 'ready', refs: [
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
    for (const context of reader.calls.dispatched) {
        expect(context.source.snapshotId).toBe(reader.calls.dispatched[0]?.source.snapshotId);
        expect(context.rawArgs.file).toBe(publicFile);
        expect(context.refSources).toEqual([expect.objectContaining({
            appId: sampleA.appId, instanceId: sampleA.instanceId, snapshotId: expect.any(String),
            viewInstanceId: sampleA.views[0]?.viewInstanceId, address: publicFile, value: { label: 'original' },
        })]);
    }
    turn.release();
    expect(turn.inspectRef(publicFile, 'schema')).toMatchObject({ status: 'rejected', issue: { code: 'TURN_NOT_ACTIVE' } });
    expect(turn.readRefs([])).toMatchObject({ status: 'rejected', issue: { code: 'TURN_NOT_ACTIVE' } });
});

it('keeps a consumer grant bound to the original opening and rejects dispatch after replacement', async () => {
    const turns = desktop(), reader = app('reader', 'run', 'reader');
    const firstReader = reader.original;
    const consumers = [{ appId: firstReader.appId, instanceId: firstReader.instanceId, viewId, viewInstanceId: firstReader.views[0]!.viewInstanceId }];
    const source = app('files', 'source-run', 'original');
    const { turn: old } = await adoptWithConsumers(turns, consumers, source.client, reader.client);
    expect(await old.invoke(reader.request('original', publicFile))).toMatchObject({ status: 'completed', admitted: true });

    const dispatch = gate();
    reader.control.waitBeforeHandler = dispatch.wait;
    const inFlight = old.invoke(reader.request('replaced-during-dispatch', publicFile));
    try {
        await dispatch.started;
        reader.publish(files('reopened'), 'replacement');
        expect(old.inspectRef(publicFile, 'value')).toEqual({ status: 'ready', value: { label: 'original' } });
    } finally {
        dispatch.resume();
        reader.control.waitBeforeHandler = undefined;
    }
    expect(await inFlight).toMatchObject({ status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } });
    expect(reader.calls.entered).toHaveLength(1);
    expect(old.release()).toEqual([]);
    const { turn: reopened } = await adoptWithConsumers(turns, consumers, source.client, reader.client);
    expect(await reopened.invoke(reader.request('reopened', publicFile))).toMatchObject({ ...unavailable, issue: { code: 'REF_NOT_VISIBLE' } });
    expect(reader.calls.entered).toHaveLength(1);

    await reader.close();
    const nextReader = app('reader', 'other-run', 'new reader');
    expect(reopened.release()).toEqual([]);
    const { turn: next } = await adoptWithConsumers(turns, consumers, source.client, nextReader.client);
    expect(await next.invoke(nextReader.request('new-instance', publicFile))).toMatchObject({ ...unavailable, issue: { code: 'REF_NOT_VISIBLE' } });
    expect(nextReader.calls.dispatched).toHaveLength(0);
    expect(nextReader.calls.entered).toHaveLength(0);
    expect(next.inspectRef(publicFile, 'value')).toEqual({ status: 'ready', value: { label: 'original' } });
});
