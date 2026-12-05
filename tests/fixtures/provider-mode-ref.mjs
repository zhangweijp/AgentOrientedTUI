import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Check } from 'typebox/value';
import { createProviderToolSchemaPolicy, jsonSchema } from '@aotui/agent-driver-v2';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { createRuntime } from '@aotui/runtime';
import { projectNativeToolSchema } from '@aotui/runtime/adapters';
import { installFixture, journal, modelCall, observationSelection, trackProviderInvocations } from './batch-two-support.mjs';
import { localModel, providerConfig, providerIds, sourceContext, wireTools } from './provider-mode-local.mjs';

const draftName = 'reference_draft';
const fields = { count: 'set_count', mode: 'set_mode', exact: 'set_exact', to: 'set_recipients', text: 'set_text' };
const name = field => draftName + '-draft-' + fields[field];
const address = field => 'contacts.list.' + field;
const first = 'first@example.test', second = 'second@example.test', other = 'copy@example.test';
const emails = [first, second, first];
const localMode = 'reference_draft.options.mode';
const whole = address('emails');
const numeric = address('numbers');
const score = address('score');
const options = name => new URL('./dist/' + name + '.js', import.meta.url).href;
const clone = object => JSON.parse(JSON.stringify(object));

function replaceFields(context, schemas, onlyField) {
    const tools = { ...context.tools };
    for (const field of onlyField ? [onlyField] : Object.keys(fields)) {
        const tool = tools[name(field)];
        if (!tool) continue;
        const previous = tool.inputSchema.jsonSchema;
        tools[name(field)] = { ...tool, inputSchema: jsonSchema({
            ...previous, properties: { ...previous.properties, args: {
                ...previous.properties.args,
                properties: { ...previous.properties.args.properties, [field]: schemas[field].properties.args.properties[field] },
            } },
        }) };
    }
    return { ...context, tools };
}

async function sampleMetadata(desktop, { draft, contacts }) {
    const turn = desktop.beginTurn();
    try {
        const batch = await turn.observe([draft, contacts].filter(Boolean));
        assert.equal(batch.status, 'observed', JSON.stringify(batch));
        return batch.apps.map(prepared => {
            assert.equal(prepared.status, 'observed', JSON.stringify(prepared));
            return prepared.observation;
        });
    } finally { assert.deepEqual(turn.release(), []); }
}

function schemasFor([draft]) {
    return Object.fromEntries(Object.entries(fields).flatMap(([field, operation]) => {
        const tool = draft.tools.find(value => value.name === operation);
        return tool ? [[field, projectNativeToolSchema(tool)]] : [];
    }));
}

async function setup(folder, { explicit = false, includeConst = true } = {}) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'people.json'), JSON.stringify({
        revision: 'experiment', people: [], emails, numbers: [2, 7], score: 7,
    }));
    const runtime = createRuntime(), desktop = await runtime.createDesktop();
    const identify = trackProviderInvocations(desktop);
    const { running: draft } = await installFixture(desktop, draftName, draftName, options('provider-mode-values'), folder);
    const without = await sampleMetadata(desktop, { draft });
    const { running: contacts } = await installFixture(desktop, 'contacts', 'contacts', options('batch-three-contacts'), folder);
    const withContacts = await sampleMetadata(desktop, { draft, contacts });
    if (!includeConst) {
        for (const samples of [without, withContacts]) samples[0] = {
            ...samples[0], tools: samples[0].tools.filter(tool => tool.name !== fields.exact),
        };
    }
    let consumerGrant;
    if (explicit) {
        const turn = desktop.beginTurn();
        try {
            const batch = await turn.observe([draft, contacts]);
            assert.equal(batch.status, 'observed');
            assert.ok(batch.apps.every(result => result.status === 'observed'));
            const [target, source] = batch.apps.map(result => result.observation);
            const tool = target.tools.find(tool => tool.name === fields.count);
            const view = target.views.find(view => view.toolIds.includes(tool.id));
            const consumer = { appId: draft.appId, instanceId: draft.instanceId, viewId: view.id, viewInstanceId: view.viewInstanceId };
            const from = observationSelection(source);
            const refs = from.refs.map(ref => ({ ...ref, consumers: [consumer] }));
            assert.equal(turn.adopt({ apps: [observationSelection(target), { ...from, refs }] }).status, 'adopted');
            const receipt = await turn.invoke({ kind: 'tool', appId: draft.appId, toolId: tool.id, viewId: view.id,
                invocationId: 'explicit-opening', args: { count: score }, refSlots: ['count'] });
            assert.equal(receipt.status, 'completed');
            assert.equal(receipt.result.success, true);
            assert.deepEqual(JSON.parse(await readFile(join(folder, 'ref-draft.json'), 'utf8')), { field: 'count', value: 7 });
            consumerGrant = { refs, receipt };
        } finally { assert.deepEqual(turn.release(), []); }
    }
    const source = new SemanticAOTUIDrivenSource(desktop);
    return { without, withContacts, source, identify, consumerGrant, readReceipt: draft.readReceipt, async close() {
        await source.dispose();
        const shutdown = await runtime.beginClose().completion;
        assert.equal(shutdown.resourcesReleased, true);
        await writeFile(join(folder, 'shutdown.json'), JSON.stringify(shutdown, null, 2));
    } };
}

export async function isolatedReplay(folder) {
    const { without, withContacts, source, close } = await setup(folder, { includeConst: false });
    const before = schemasFor(without), after = schemasFor(withContacts);
    const facts = {};
    try {
        assert.deepEqual(before, after);
        assert.deepEqual(after.count.properties.args.properties.count.anyOf.map(branch => branch.type), ['integer', 'string']);
        for (const id of providerIds) {
            const policy = await createProviderToolSchemaPolicy(providerConfig(id, 'http://127.0.0.1:1/v1'));
            const base = await source.getContext(policy);
            try {
                const preamble = { role: 'user', region: 'static', timestamp: 0,
                    content: [{ type: 'text', text: 'Experiment transcript prefix. Keep this text fixed.\n'.repeat(400),
                        ...(id === 'anthropic' ? { providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } } : {}) }] };
                const { messages, tools: { [name('exact')]: _exact, ...tools } } = base;
                let selected = before;
                const run = await localModel(id, [sourceContext('fixed replay', async () =>
                    replaceFields({ messages: [preamble, ...messages], tools, preserveTools: true }, selected, 'count'))], { saveHistory: false });
                try {
                    const first = await run.step('A original');
                    const repeated = await run.step('A original replay');
                    selected = after;
                    const switched = await run.step('A with reference Schema');
                    const repeatedSwitch = await run.step('A reference replay');
                    assert.equal(first.raw, repeated.raw);
                    assert.equal(switched.raw, repeatedSwitch.raw);
                    assert.deepEqual(first.body, switched.body);
                    if (id === 'anthropic') assert.ok(first.body.messages.flatMap(message => message.content)
                        .some(part => part.cache_control?.type === 'ephemeral'));
                    facts[id] = run.requests;
                } finally { await run.close(); }
            } finally { await base.release(); }
        }
        return facts;
    } finally { await close(); }
}

export async function refStrategy(folder, strategy, explicit = false) {
    const { without, withContacts, source, identify, consumerGrant, readReceipt, close } = await setup(folder, { explicit });
    const empty = schemasFor(without);
    const selected = schemasFor(withContacts);
    let projection = selected;
    const run = await localModel('openai', [sourceContext(source.name, async policy => {
        const { fitModelBudget, ...context } = await source.getContext(policy);
        return replaceFields(context, projection);
    })], { strict: false });
    const schema = field => selected[field].properties.args.properties[field];
    const grants = withContacts[1].refs;
    assert.ok(grants.every(ref => !Object.hasOwn(ref, 'consumers')));
    const disk = async () => JSON.parse(await readFile(join(folder, 'ref-draft.json'), 'utf8'));
    const writes = () => journal(folder, 'ref-writes');
    const expectWrite = async (id, field, input, expected = input, refSlots = []) => {
        const count = (await writes()).length;
        let lookup;
        await run.step(id, [modelCall(id, name(field), { args: { [field]: input }, refSlots })], () => {
            lookup = identify(id);
        });
        const result = run.results.get(id);
        assert.equal(result?.outcomeStatus, 'succeeded', id + ': ' + JSON.stringify(result));
        assert.equal(result.toolCallId, id);
        const value = await disk();
        assert.deepEqual(value, { field, value: expected });
        assert.equal((await writes()).length, count + 1);
        const { turnId, invocationId } = lookup;
        assert.notEqual(invocationId, id);
        assert.ok(!JSON.stringify(result).includes(invocationId));
        assert.equal((await readReceipt({ turnId, invocationId: id })).status, 'unavailable');
        const original = await readReceipt(lookup);
        assert.equal(original.status, 'completed', JSON.stringify(original));
        assert.equal(original.admitted, true);
        assert.equal(original.invocationId, invocationId);
        assert.equal(original.result.success, true);
        return { input, value, result, receipt: original };
    };
    const expectReject = async (id, field, input, code, refSlots = []) => {
        const before = await disk(), count = (await writes()).length;
        await run.step(id, [modelCall(id, name(field), { args: { [field]: input }, refSlots })]);
        const result = run.results.get(id);
        assert.equal(result?.error?.code, code, id + ': ' + JSON.stringify(result));
        assert.deepEqual(await disk(), before);
        assert.equal((await writes()).length, count);
        return { input, value: before, result, writes: 0 };
    };

    try {
        const request = await run.step('two real Apps with contact and draft pages');
        for (const field of Object.keys(fields)) {
            const tool = wireTools(request.body).find(tool => tool.name === name(field));
            assert.deepEqual(tool.schema.properties.args.properties[field], clone(schema(field)));
        }
        assert.equal(Check(schema('count'), score), true);
        assert.equal(Check(schema('to'), whole), true);
        assert.equal(Check(schema('to'), [other, whole + '[1]']), true);
        for (const field of ['mode', 'exact']) {
            assert.equal(Check(schema(field), localMode), true);
            assert.equal(Check(schema(field), 'fast'), true);
            assert.equal(Check(schema(field), 'turbo'), true);
        }
        assert.equal(Check(schema('mode'), 'accurate'), true);
        assert.equal(Check(schema('exact'), 'accurate'), true);

        const facts = {};
        facts.whole = { path: 'one native address', extraTools: 0, edit: await expectWrite('send whole address', 'to', whole, emails, ['to']) };
        facts.integer = { path: 'one native address', extraTools: 0, edit: await expectWrite('send integer address', 'count', score, 7, ['count']) };
        facts.mixed = await expectWrite('send mixed single items', 'to', [other, whole + '[1]'], [other, second], ['to[1]']);
        assert.equal(Check(schema('to'), numeric), true);
        facts.wrongArray = await expectReject('wrong array address', 'to', numeric, 'REF_VALUE_UNSUPPORTED', ['to']);
        facts.mode = {
            literal: await expectWrite('literal accurate', 'mode', 'accurate'),
            address: await expectWrite('protected mode', 'mode', localMode, 'fast', ['mode']),
            rejected: await expectReject('synthetic invalid mode', 'mode', 'turbo', 'TOOL_INVALID_ARGS'),
        };
        facts.exact = {
            literal: await expectWrite('literal fast', 'exact', 'fast'),
            address: await expectWrite('protected exact', 'exact', localMode, 'fast', ['exact']),
            rejected: await expectReject('synthetic invalid exact', 'exact', 'turbo', 'TOOL_INVALID_ARGS'),
        };

        if (strategy === 1) {
            // Injected cases measure disk behavior for selected and literal input.
            const wrongItem = await expectWrite('synthetic wrong index', 'text', whole + '[1]', second, ['text']);
            const rejectedAddress = await expectReject('synthetic malformed marked address', 'text', 'incomplete', 'TOOL_INVALID_ARGS', ['text']);
            const sameAddress = await expectWrite('literal address keeps its spelling', 'text', whole + '[0]');
            const dollars = await expectWrite('literal dollars use exact bytes', 'text', '$$ref.example');
            facts.scoring = {
                wrongElement: { expected: first, actual: wrongItem.value.value, miss: wrongItem.value.value !== first },
                rejectedAddress: { outcome: rejectedAddress.result.error.code, writeSucceeded: false },
                literalAddress: sameAddress.value,
                literalDollars: dollars.value,
            };
            assert.equal(facts.scoring.wrongElement.miss, true);
        }

        await run.step('close the contacts App', [modelCall('close', 'system-close_app', { app_id: 'contacts' })]);
        assert.equal(run.results.get('close').outcomeStatus, 'succeeded');
        projection = empty;
        const after = await run.step('new request with the sources withdrawn');
        assert.ok(!after.body.tools.some(entry => entry.function.name.startsWith('contacts-')));
        assert.deepEqual(wireTools(after.body).find(tool => tool.name === name('count')).schema.properties.args.properties.count, clone(empty.count.properties.args.properties.count));
        assert.equal(Check(empty.count.properties.args.properties.count, score), true);
        assert.deepEqual(selected, empty);
        facts.closedSource = await expectReject('static permits the unavailable address at the wire', 'count', score, 'REF_NOT_VISIBLE', ['count']);
        facts.literalAfterClose = await expectWrite('write literal count after close', 'count', 8);

        const preflight = {};
        for (const provider of providerIds) {
            const policy = await createProviderToolSchemaPolicy(providerConfig(provider, 'http://127.0.0.1:1/v1'));
            preflight[provider] = Object.fromEntries(Object.entries(selected).map(([field, toolSchema]) => [field, policy.check(toolSchema) ?? null]));
        }
        assert.equal(preflight.openai.exact, null);
        assert.equal(preflight.deepseek.exact, null);
        assert.ok(Object.values(preflight.anthropic).every(issue => issue === null));
        const actualWrites = await writes();
        assert.ok(actualWrites.every(record => record.threadId > 0));
        return { facts, preflight, selected, empty, grants, consumerGrant, exactDisk: await disk(), writes: actualWrites,
            requests: run.requests, results: Object.fromEntries(run.results) };
    } finally { await run.close(); await close(); }
}
