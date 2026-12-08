import { afterAll, beforeAll, expect, it } from 'vitest';
import { tuple, plainTuple } from '../../../sdk/type-tests/plain-tuple.js';
import { adopt, authorSdk, hostedNodeFixture, inspectObservation, invoke, observeOne, selection } from './__tests__/hosted-node-fixture.js';

let fixture: Awaited<ReturnType<typeof hostedNodeFixture>>;
beforeAll(async () => { fixture = await hostedNodeFixture(); });
afterAll(async () => { await fixture?.remove(); });

it('isolates real Worker samples and keeps original Ref and Context through a same-ID View reopening', async () => {
    const { modulePath } = await fixture.app(`
        import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'identity', initialize(author) {
            let target = 'A';
            const prefix = author.launchConfig.prefix;
            const read = { description: 'Read the frozen target',
                enabled: ({ context }) => context.enabled,
                execute: ({ context }) => ({ success: true, data: { target: context.target } }),
            };
            const detail = defineViewType()({ name: 'Detail', id: 'detail', multiplicity: 'single', tools: { read },
                onClose: { enabled: ({ context }) => context.enabled, execute({ context }) {
                    pageOpen = false;
                    return { success: publish().ok, data: { closed: context.target } };
                } },
            });
            const panel = defineViewType({ name: 'Panel', id: 'panel', multiplicity: 'single', tools: {
                update: { description: 'Change the active target', execute() {
                    target = 'B';
                    return { success: publish().ok };
                } },
                reopen: { description: 'Open a new Detail page', execute() {
                    target = 'A';
                    pageOpen = true;
                    return { success: publish().ok };
                } },
                receive: { description: 'Receive text from the original frame',
                    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
                    execute: ({ input }) => ({ success: true, data: { text: input.text } }),
                },
            } });

            let pageOpen = true;
            function publish() {
                const text = prefix + target;
                const enabled = target === 'A';
                return author.publish(() => [panel.frame({ body: 'Panel' }), ...(pageOpen ? [detail.frame(({ ref }) => {
                    ref('value', text, { schema: { type: 'string' } });
                    return { body: text, context: { target: text, enabled } };
                })] : [])]);
            }
            author.defineViewTypes([detail, panel]);
            publish();
        } });
    `);
    const runtime = fixture.createRuntime({ worker: { timeoutMs: 2500 } });
    try {
        const left = await runtime.createDesktop();
        const right = await runtime.createDesktop();
        left.registerApp({ installationId: 'identity', name: 'identity', modulePath, config: { prefix: 'one-' } });
        right.registerApp({ installationId: 'identity', name: 'identity', modulePath, config: { prefix: 'two-' } });
        const [first, second] = await Promise.all([left.openApp('identity'), right.openApp('identity')]);
        expect(first.appId).toBe(second.appId);
        expect(first.instanceId).not.toBe(second.instanceId);

        const leftCandidate = left.beginTurn(), rightTurn = right.beginTurn();
        try {
            expect(await leftCandidate.observe([second])).toMatchObject({ status: 'rejected', issue: { code: 'TURN_OBSERVE_INVALID' } });
            expect(await leftCandidate.observe([first])).toMatchObject({ status: 'observed' });
            const result = await observeOne(rightTurn, second);
            if (result.status !== 'observed') throw new Error(result.issue.message);
            const foreign = result.observation;
            const plan = { turn: rightTurn, apps: [selection(foreign)] };
            expect(leftCandidate.adopt(plan)).toMatchObject({ status: 'rejected' });
            expect(rightTurn.adopt(plan)).toMatchObject({ status: 'adopted' });
            expect(await invoke(rightTurn, foreign, 'read', 'read-isolated')).toMatchObject({
                status: 'completed', admitted: true, result: { success: true, data: { target: 'two-A' } },
            });
        } finally {
            expect(leftCandidate.release()).toEqual([]);
            expect(rightTurn.release()).toEqual([]);
        }

        const { turn, snapshot } = await adopt(left, first);
        const original = snapshot.views.find(view => view.id === 'detail')!;
        expect(original).toMatchObject({ id: 'detail', body: 'one-A', canClose: true });
        const address = '' + first.appId + '.detail.value';
        expect(await invoke(turn, snapshot, 'update', 'change')).toMatchObject({
            status: 'completed', admitted: true, result: { success: true },
        });
        expect(await first.preview()).toMatchObject({ status: 'previewed', views: expect.arrayContaining([
            expect.objectContaining({ id: 'detail', body: 'one-B', viewInstanceId: original.viewInstanceId }),
        ]) });

        expect(await invoke(turn, snapshot, 'read', 'before-close')).toMatchObject({
            status: 'completed', admitted: true, result: { success: true, data: { target: 'one-A' } },
        });
        const closeView = (invocationId: string) => turn.invoke({ kind: 'closeView', appId: first.appId,
            viewId: 'detail', invocationId });
        expect(await closeView('close-original')).toMatchObject({
            status: 'completed', admitted: true, result: { success: true, data: { closed: 'one-A' } },
        });
        expect(await first.preview()).toMatchObject({ status: 'previewed', views: [{ id: 'panel' }] });
        expect(await invoke(turn, snapshot, 'receive', 'copy-after-source-closed', { text: address }, undefined, ['text'])).toMatchObject({
            status: 'completed', admitted: true, result: { success: true, data: { text: 'one-A' } },
        });
        expect(await invoke(turn, snapshot, 'reopen', 'reopen-A')).toMatchObject({
            status: 'completed', admitted: true, result: { success: true },
        });
        const rejected = { status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } };
        expect(await invoke(turn, snapshot, 'read', 'old-tool')).toMatchObject(rejected);
        expect(await closeView('old-close')).toMatchObject(rejected);
        expect(turn.inspectRef(address, 'value')).toEqual({ status: 'ready', value: 'one-A' });
        expect(await second.preview()).toMatchObject({ status: 'previewed',
            views: [{ id: 'panel' }, { id: 'detail', body: 'two-A' }],
        });
        expect(turn.release()).toEqual([]);
        const reopened = await inspectObservation(left, first);
        if (reopened.status !== 'observed') throw new Error(reopened.issue.message);
        {
            const replacement = reopened.observation.views.find(view => view.id === 'detail');
            expect(replacement).toMatchObject({ id: 'detail', body: 'one-A', canClose: true });
            expect(replacement?.viewInstanceId).not.toBe(original.viewInstanceId);
            expect(reopened.observation).not.toHaveProperty('id');
            expect(reopened.observation).not.toHaveProperty('release');
        }

    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
    }
});


it('opens a real Worker using the same fixed-tuple Ref declaration checked by the public SDK type test', async () => {
    const { modulePath } = await fixture.app(`
        import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
        const Page = defineViewType({ name: 'Page', multiplicity: 'single' });
        export default createApp({ app_name: 'tuple_example', initialize(app) {
            app.defineViewTypes([Page]);
            const result = app.publish(() => [Page.frame(({ ref }) => {
                const tuple = ref('tuple', ${JSON.stringify(tuple)}, { schema: ${JSON.stringify(plainTuple)} });
                return { body: tuple.link('Tuple') };
            })]);
            if (!result.ok) throw new Error(JSON.stringify(result.issue));
        } });
    `);
    const runtime = fixture.createRuntime({ worker: { timeoutMs: 2500 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'tuple_example', name: 'tuple_example', modulePath });
        const app = await desktop.openApp('tuple_example');
        const { turn, snapshot } = await adopt(desktop, app);
        try {
            const page = snapshot.views[0]!;
            expect(page.body).toContain('[Tuple](tuple:[number,string])');
            expect(turn.inspectRef(app.appId + '.' + page.id + '.tuple', 'value')).toEqual({ status: 'ready', value: tuple });
        } finally { expect(turn.release()).toEqual([]); }
        // Negative check: omitting minItems on the fixed-tuple Ref rejects with exact author path.
        const { minItems: _omitted, ...missingMinItems } = plainTuple;
        const { modulePath: badPath } = await fixture.app(`
            import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
            const Page = defineViewType({ name: 'Page', multiplicity: 'single' });
            export default createApp({ app_name: 'bad_tuple', initialize(app) {
                app.defineViewTypes([Page]);
                const result = app.publish(() => [Page.frame(({ ref }) => {
                    const plain = ref('plain', ${JSON.stringify(tuple)}, { schema: ${JSON.stringify(missingMinItems)} });
                    return { body: plain.link('Plain') };
                })]);
                if (!result.ok) throw Object.assign(new Error(result.issue.message), result.issue);
            } });
        `);
        desktop.registerApp({ installationId: 'bad_tuple', name: 'bad_tuple', modulePath: badPath });
        await expect(desktop.openApp('bad_tuple')).rejects.toMatchObject({
            code: 'INSTALL_FAILED',
            cause: { code: 'TOOL_SCHEMA_INVALID', path: 'Ref plain.schema.minItems' },
        });
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
    }
});

it('distinguishes frame enabled:false, live business recheck after read-only update, and opening revocation counts', async () => {
    const { modulePath, folder } = await fixture.app(`
        import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
        export default createApp({ app_name: 'enabled_states', initialize(app) {
            const dir = app.launchConfig.dir;
            const filePath = join(dir, 'A.txt');
            const logPath = join(dir, 'entries.log');
            writeFileSync(filePath, 'v1');
            let writable = true, open = true, key = 'k1';
            const Dir = defineViewType({ name: 'Dir', multiplicity: 'single', tools: {
                make_readonly: { description: 'Disable writes', execute() { writable = false; publish(); return { success: true }; } },
                reopen: { description: 'Reopen File', execute() { open = false; publish(); open = true; writable = true; key = 'k2'; publish(); return { success: true }; } },
            } });
            const File = defineViewType()({ name: 'File', multiplicity: 'single', tools: {
                edit: {
                    description: 'Edit A.txt',
                    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
                    enabled: ({ context }) => context.writable,
                    execute({ input }) {
                        appendFileSync(logPath, input.text + '\\n');
                        if (!writable) return { success: false, error: { code: 'FILE_READ_ONLY', message: 'A.txt is read-only.' } };
                        writeFileSync(filePath, input.text);
                        return { success: true };
                    },
                },
            } });
            app.defineViewTypes([Dir, File]);
            function publish() {
                const r = app.publish(() => [Dir.frame({ body: 'dir' }), ...(open ? [File.frame({ key, body: readFileSync(filePath, 'utf8'), context: { writable } })] : [])]);
                if (!r.ok) throw new Error(r.issue.message);
            }
            publish();
        } });
    `);
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const runtime = fixture.createRuntime({ worker: { timeoutMs: 2500 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'enabled_states', name: 'enabled_states', modulePath, config: { dir: folder } });
        const app = await desktop.openApp('enabled_states');
        const t1 = await adopt(desktop, app);
        try {
            const editTool = t1.snapshot.tools.find(t => t.name === 'edit')!;
            // Flip writable -> false AFTER Turn 1 was adopted; Turn 1's call still enters handler (entry count = 1)
            // and handler re-checks live state, returning business failure while file stays 'v1'.
            expect(await invoke(t1.turn, t1.snapshot, 'make_readonly', 'ro')).toMatchObject({ status: 'completed', result: { success: true } });
            expect(await invoke(t1.turn, t1.snapshot, 'edit', 'live-recheck', { text: 'v2' })).toMatchObject({
                status: 'completed', admitted: true, result: { success: false, error: { code: 'FILE_READ_ONLY' } },
            });
            expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('v1');
            expect((await readFile(join(folder, 'entries.log'), 'utf8')).trim().split('\n')).toEqual(['v2']);

            // Reopen File -> new viewInstanceId -> Core rejects before handler entry (admitted: true, entries stay 1)
            expect(await invoke(t1.turn, t1.snapshot, 'reopen', 'reopen-1')).toMatchObject({ status: 'completed', result: { success: true } });
            expect(await invoke(t1.turn, t1.snapshot, 'edit', 'revoked-opening', { text: 'v3' })).toMatchObject({
                status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' },
            });
            expect((await readFile(join(folder, 'entries.log'), 'utf8')).trim().split('\n')).toEqual(['v2']);

            // Release Turn 1 -> post-release call rejected unadmitted (admitted: false, entries stay 1)
            expect(t1.turn.release()).toEqual([]);
            expect(await t1.turn.invoke({
                kind: 'tool', appId: app.appId, toolId: editTool.id, viewId: 'File', invocationId: 'after-release', args: { text: 'v4' },
            })).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TURN_NOT_ACTIVE' } });
        } finally { if (t1.turn.isCurrent) expect(t1.turn.release()).toEqual([]); }

        // Now disable again and observe in a fresh Turn: frame has enabled:false -> edit not offered -> unadmitted (admitted: false)
        const t2 = await adopt(desktop, app);
        try {
            expect(await invoke(t2.turn, t2.snapshot, 'make_readonly', 'ro-2')).toMatchObject({ status: 'completed', result: { success: true } });
        } finally { expect(t2.turn.release()).toEqual([]); }
        const t3 = await adopt(desktop, app);
        try {
            expect(t3.snapshot.tools.some(t => t.name === 'edit')).toBe(false);
            expect(await t3.turn.invoke({
                kind: 'tool', appId: app.appId, toolId: JSON.stringify([app.appId, 'File', 'edit']), viewId: 'File', invocationId: 'disabled-in-frame', args: { text: 'v5' },
            })).toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'TOOL_UNAVAILABLE' } });
            expect((await readFile(join(folder, 'entries.log'), 'utf8')).trim().split('\n')).toEqual(['v2']);
            expect(await readFile(join(folder, 'A.txt'), 'utf8')).toBe('v1');
        } finally { expect(t3.turn.release()).toEqual([]); }
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
    }
});

it('publishes and opens a real Worker using normalized annotations, binary nullable schemas, and independent dual-budget schemas', async () => {
    const dualProps: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) {
        dualProps[`f_${i}`] = {
            type: ['string', 'null'],
            title: `Field ${i}`,
            description: 'd'.repeat(2_000),
        };
    }
    const { modulePath } = await fixture.app(`
        import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
        const dualProps = ${JSON.stringify(dualProps)};
        const Form = defineViewType({
            name: 'Form',
            multiplicity: 'single',
            tools: {
                submit: {
                    description: 'Submit normalized schema input',
                    inputSchema: {
                        $schema: 'https://json-schema.org/draft/2020-12/schema',
                        title: 'SubmitInput',
                        $comment: 'Root comment',
                        examples: [{ title: 'hi', note: null }],
                        type: 'object',
                        properties: {
                            title: { type: 'string', title: 'Business title field', minLength: 1 },
                            note: { type: ['string', 'null'], minLength: 2, enum: ['ab', null], default: null, title: 'Optional note' },
                            strictNote: { type: ['null', 'string'], minLength: 2, enum: ['ab'] },
                            unicode: { type: ['string', 'null'], minLength: 2 },
                        },
                        required: ['title', 'note', 'strictNote'],
                        additionalProperties: false,
                    },
                    execute({ input }) {
                        return { success: true, data: { received: input } };
                    },
                },
                dual_budget: {
                    description: 'Independent input/output dual budget positive case',
                    inputSchema: {
                        type: 'object',
                        title: 'LargeInput',
                        properties: dualProps,
                        additionalProperties: false,
                    },
                    execute({ input }) {
                        return { success: true, data: { keys: Object.keys(input).length } };
                    },
                },
            },
        });
        export default createApp({ app_name: 'norm_worker', initialize(app) {
            app.defineViewTypes([Form]);
            const result = app.publish(() => [Form.frame(({ ref }) => {
                const opt = ref('opt', null, {
                    schema: {
                        title: 'OptionalObj',
                        type: ['object', 'null'],
                        properties: { label: { type: ['string', 'null'], title: 'Label' } },
                        required: ['label'],
                        additionalProperties: false,
                    },
                });
                return { body: 'Form ready ' + opt.link('Opt') };
            })]);
            if (!result.ok) throw new Error(JSON.stringify(result.issue));
        } });
    `);
    const runtime = fixture.createRuntime({ worker: { timeoutMs: 2500 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'norm_worker', name: 'norm_worker', modulePath });
        const app = await desktop.openApp('norm_worker');
        const { turn, snapshot } = await adopt(desktop, app);
        try {
            expect(turn.inspectRef(`${app.appId}.Form.opt`, 'value')).toEqual({ status: 'ready', value: null });
            expect(await invoke(turn, snapshot, 'submit', 'ok-1', { title: 'Doc', note: null, strictNote: 'ab', unicode: '😀a' })).toMatchObject({
                status: 'completed', admitted: true, result: { success: true, data: { received: { title: 'Doc', note: null, strictNote: 'ab', unicode: '😀a' } } },
            });
            // enum: ['ab'] rejects null even though type includes 'null'
            expect(await invoke(turn, snapshot, 'submit', 'bad-null', { title: 'Doc', note: null, strictNote: null })).toMatchObject({
                status: 'rejected', admitted: false, issue: { code: 'TOOL_INVALID_ARGS' },
            });
            // Unicode minLength: 2 rejects single emoji code point '😀'
            expect(await invoke(turn, snapshot, 'submit', 'bad-unicode', { title: 'Doc', note: null, strictNote: 'ab', unicode: '😀' })).toMatchObject({
                status: 'rejected', admitted: false, issue: { code: 'TOOL_INVALID_ARGS' },
            });
            // Dual-budget tool compiled, published, opened, and executes cleanly!
            expect(await invoke(turn, snapshot, 'dual_budget', 'dual-ok', { f_0: 'ok', f_1: null })).toMatchObject({
                status: 'completed', admitted: true, result: { success: true, data: { keys: 2 } },
            });
        } finally {
            expect(turn.release()).toEqual([]);
        }
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
    }
});

it('reports exact original Ref author field path when a Worker Ref root nullable object contains an unsupported child keyword', async () => {
    const { modulePath } = await fixture.app(`
        import { createApp, defineViewType } from ${JSON.stringify(authorSdk)};
        const Page = defineViewType({ name: 'Page', multiplicity: 'single' });
        export default createApp({ app_name: 'bad_ref_worker', initialize(app) {
            app.defineViewTypes([Page]);
            const badPublish = app.publish(() => [Page.frame(({ ref }) => {
                ref('data', null, {
                    schema: {
                        type: ['object', 'null'],
                        properties: { child: { type: 'string', pattern: '^a' } },
                    },
                });
                return { body: 'unreachable' };
            })]);
            const ok = app.publish(() => [Page.frame(({ ref }) => {
                ref('report', {
                    ok: badPublish.ok,
                    code: badPublish.ok ? null : badPublish.issue.code,
                    path: badPublish.ok ? null : (badPublish.issue.path ?? null),
                    message: badPublish.ok ? null : badPublish.issue.message,
                }, {
                    schema: {
                        type: 'object',
                        properties: {
                            ok: { type: 'boolean' },
                            code: { type: ['string', 'null'] },
                            path: { type: ['string', 'null'] },
                            message: { type: ['string', 'null'] },
                        },
                        required: ['ok', 'code', 'path', 'message'],
                        additionalProperties: false,
                    },
                });
                return { body: 'recovered' };
            })]);
            if (!ok.ok) throw new Error(JSON.stringify(ok.issue));
        } });
    `);
    const runtime = fixture.createRuntime({ worker: { timeoutMs: 2500 } });
    try {
        const desktop = await runtime.createDesktop();
        desktop.registerApp({ installationId: 'bad_ref_worker', name: 'bad_ref_worker', modulePath });
        const app = await desktop.openApp('bad_ref_worker');
        const { turn } = await adopt(desktop, app);
        try {
            expect(turn.inspectRef(`${app.appId}.Page.report`, 'value')).toMatchObject({
                status: 'ready',
                value: {
                    ok: false,
                    code: 'TOOL_SCHEMA_UNSUPPORTED',
                    path: 'Ref data.schema.properties.child.pattern',
                },
            });
        } finally {
            expect(turn.release()).toEqual([]);
        }
    } finally {
        expect(await runtime.beginClose().completion).toMatchObject({ ok: true, resourcesReleased: true });
    }
});
