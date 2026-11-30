import { describe, expect, it, vi } from 'vitest';
import * as producer from '@aotui/core/producer';
import { bindAuthor } from '../../tests/fixtures/static-tool-cases.mjs';
import * as SDK from '../index.js';
import { arrayRef, createApp, createView, defineViewType, formatRef, ref, type AppAuthorContext, type ViewType } from '../index.js';

const Guide = defineViewType({ name: 'Guide', id: 'instructions', staticText: '# Fixed guide' });
const Directory = defineViewType({ name: 'Directory', multiplicity: 'single' });
const File = defineViewType({ name: 'File', multiplicity: 'multiple' });
const bind = (options?: Parameters<typeof bindAuthor>[1]) => bindAuthor(producer, options);

function draftOf(app: ReturnType<typeof bind>) {
    const publication = app.projection.nextPublication();
    if ('failure' in publication) throw Error(publication.failure.issue.message);
    return publication.draft;
}

describe('TypeScript App factory', () => {
    it('exports the SDK author API and captures factory metadata without reading accessors', () => {
        expect(Object.keys(SDK).sort()).toEqual([
            'AOTUIError', 'ViewMultiplicity', 'arrayRef', 'createApp', 'createView',
            'defineViewType', 'formatRef', 'ref', 'refParam',
        ]);
        const initialize = vi.fn();
        const readName = vi.fn(() => 'file_app');
        expect(() => createApp({ get app_name() { return readName(); }, initialize }))
            .toThrow(expect.objectContaining({ code: 'APP_METADATA_INVALID', path: 'app_name' }));
        expect(readName).not.toHaveBeenCalled();
        const original = { app_name: 'file_app', initialize };
        const factory = createApp(original);
        original.app_name = 'changed';
        expect(factory).toEqual({
            app_name: 'file_app', initialize: expect.any(Function),
            appLifecycleSupport: producer.APP_LIFECYCLE_PROTOCOL, toolAuthoringProtocol: producer.VIEW_TYPE_TOOL_PROTOCOL,
        });
        for (const app_name of [null, [], {}, 1, 'System-Ide']) {
            expect(() => createApp({ app_name, initialize } as never))
                .toThrow(expect.objectContaining({ code: 'APP_METADATA_INVALID', path: 'app_name' }));
        }
        expect(initialize).not.toHaveBeenCalled();
    });

    it('rejects outer ViewType registration without evaluating the retired field', () => {
        const read = vi.fn();
        const legacy = { app_name: 'files', get viewTypes() { return read(); }, initialize() {} };
        expect(() => createApp(legacy)).toThrow(expect.objectContaining({ code: 'APP_INVALID_EXPORT', path: 'viewTypes' }));
        expect(read).not.toHaveBeenCalled();
    });

    it('registers descriptors once during initialization before the first successful publication', async () => {
        let author!: AppAuthorContext;
        const page = createView(Directory);
        const run = bind();
        try {
            await createApp({ app_name: 'files', async initialize(app) {
                author = app;
                expect(app.publish(() => [])).toMatchObject({ ok: false, issue: { code: 'VIEW_TYPE_INVALID' } });
                await Promise.resolve();
                const declarations = [Directory, File];
                app.defineViewTypes(declarations);
                declarations.splice(0);
                expect(() => app.defineViewTypes([])).toThrow(expect.objectContaining({ code: 'VIEW_TYPE_DUPLICATE' }));
                expect(app.publish(() => [page.frame({ body: 'directory' })])).toMatchObject({ ok: true });
            } }).initialize(run.context);
            expect(run.registry.viewTypes().map((type: { name: string }) => type.name)).toEqual(['Directory', 'File']);
            expect(() => author.defineViewTypes([Directory])).toThrow();
            expect(draftOf(run).views.map(view => view.body)).toEqual(['directory']);
        } finally { await run.close(); }
    });

    it('requires registration and closes registration if initialize throws or returns', async () => {
        const failure = new Error('App could not start');
        for (const thrown of [failure, undefined]) {
            let define!: AppAuthorContext['defineViewTypes'];
            const run = bind();
            try {
                const initialized = createApp({ app_name: 'files', initialize(app) {
                    define = app.defineViewTypes;
                    if (thrown) throw thrown;
                } }).initialize(run.context);
                if (thrown) await expect(initialized).rejects.toBe(thrown);
                else await expect(initialized).rejects.toMatchObject({ code: 'VIEW_TYPE_INVALID' });
                expect(() => define([Directory])).toThrow();
                expect(run.registry.viewTypes()).toEqual([]);
            } finally { await run.close(); }
        }
    });

    it('rejects unsafe declaration arrays without evaluating their members', async () => {
        const read = vi.fn(() => Directory);
        const then = vi.fn();
        const accessor = Object.defineProperty([Directory], '0', { get: read, enumerable: true });
        const thenable = Object.assign([Directory], { then });
        for (const [bad, code] of [
            [new Array(1), 'VIEW_TYPE_INVALID'], [accessor, 'VIEW_TYPE_INVALID'], [thenable, 'VIEW_TYPE_INVALID'],
            [[Directory, Directory], 'VIEW_TYPE_DUPLICATE'], [null, 'VIEW_TYPE_INVALID'],
        ] as const) {
            const run = bind();
            try {
                const initialized = createApp({ app_name: 'files', initialize(app) {
                    app.defineViewTypes(bad as readonly ViewType[]);
                } }).initialize(run.context);
                await expect(initialized).rejects.toMatchObject({ code });
                expect(run.registry.viewTypes()).toEqual([]);
            } finally { await run.close(); }
        }
        expect(read).not.toHaveBeenCalled();
        expect(then).not.toHaveBeenCalled();
    });

    it('exposes the owner’s standard signal and awaits registered asynchronous cleanup in the owner', async () => {
        let author!: AppAuthorContext;
        const notify = vi.fn();
        const order: string[] = [];
        const launchConfig = Object.freeze({ folder: '/workspace' });
        const run = bind({ requestAttention: notify, launchConfig });
        const factory = createApp({ app_name: 'files', initialize(app) {
            author = app;
            app.signal.addEventListener('abort', () => order.push('abort'), { once: true });
            app.registerLifecycle({ async close() {
                expect(app.signal.aborted).toBe(true);
                await Promise.resolve();
                order.push('close');
            } });
            app.defineViewTypes([]);
            expect(app.publish(() => [])).toMatchObject({ ok: true });
        } });
        try {
            await factory.initialize(run.context);
            expect(Object.keys(author).sort()).toEqual([
                'appId', 'defineViewTypes', 'desktopId', 'launchConfig', 'publish', 'readViewId',
                'registerLifecycle', 'requestAttention', 'signal',
            ]);
            expect(author.signal).toBe(run.controller.signal);
            expect(author.launchConfig).toBe(launchConfig);
            expect(draftOf(run).views).toEqual([]);
            author.requestAttention();
            expect(notify).toHaveBeenCalledOnce();
        } finally { await run.close(); }
        expect(order).toEqual(['abort', 'close']);
        author.requestAttention();
        expect(notify).toHaveBeenCalledOnce();
        expect(author.publish(() => [])).toMatchObject({ ok: false, issue: { code: 'APP_STOPPED' } });
    });

    it('rejects missing lifecycle support, fake signals, and an already stopped owner', async () => {
        const initialize = vi.fn();
        const factory = createApp({ app_name: 'files', initialize });
        const run = bind();
        try {
            await expect(factory.initialize({ ...run.context, appLifecycle: undefined } as never))
                .rejects.toThrow('APP_LIFECYCLE_UNSUPPORTED');
            const structural = { aborted: false, addEventListener() {}, removeEventListener() {} };
            const forged = Object.create(AbortSignal.prototype, { aborted: { value: false } });
            for (const signal of [structural, forged]) {
                await expect(factory.initialize({ ...run.context, signal })).rejects.toMatchObject({
                    code: 'APP_INVALID_INSTANCE', path: 'signal',
                });
            }
            run.controller.abort('already stopped');
            await expect(factory.initialize(run.context)).rejects.toMatchObject({ code: 'PROJECTION_CLOSED' });
            expect(initialize).not.toHaveBeenCalled();
        } finally { await run.close(); }
    });

    it('rejects a returned cleanup object while leaving registered cleanup with the instance owner', async () => {
        const legacyClose = vi.fn(), close = vi.fn();
        const stop = vi.fn(), readClose = vi.fn();
        const run = bind();
        const factory = createApp({ app_name: 'files',
            initialize: ((app: AppAuthorContext) => {
                app.defineViewTypes([]);
                app.registerLifecycle({ close });
                expect(() => app.registerLifecycle({ close, stop } as never))
                    .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: '$.lifecycle' }));
                expect(() => app.registerLifecycle({ get close() { return readClose(); } }))
                    .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: '$.lifecycle' }));
                return { close: legacyClose };
            }) as unknown as (app: AppAuthorContext) => void,
        });
        try {
            await expect(factory.initialize(run.context)).rejects.toMatchObject({ code: 'APP_INVALID_INSTANCE', path: 'initialize' });
        } finally { await run.close(); }
        expect(close).toHaveBeenCalledOnce();
        expect(legacyClose).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
        expect(readClose).not.toHaveBeenCalled();
    });

    it('preserves committed routing IDs across updates and allocates an opening sequence across types', async () => {
        let author!: AppAuthorContext, title = 'index.ts';
        const guide = createView(Guide);
        const first = createView(File, { idPrefix: 'fd' }), second = createView(File, { idPrefix: 'fd' });
        const reserved = defineViewType({ name: 'Reserved', multiplicity: 'single', id: 'fd_2' });
        const fileData = { 'file.path': 'src/index.ts' };
        const firstFrame = () => {
            const item = ref('file', fileData, { scope: 'public', schema: { type: 'object' } });
            return first.frame({ name: title, body: '<view>Literal</view>\n' + formatRef('File', item), refs: [item] });
        };
        const secondFrame = () => second.frame({ name: 'index.ts', body: 'second' });
        const run = bind();
        try {
            await createApp({ app_name: 'files', initialize(app) {
                author = app;
                app.defineViewTypes([Guide, File, reserved]);
                expect(app.readViewId(first)).toBeUndefined();
                expect(app.publish(() => [guide.frame(), firstFrame()]).ok).toBe(true);
            } }).initialize(run.context);
            const initial = draftOf(run);
            expect(initial.views).toMatchObject([
                { id: 'instructions', body: '# Fixed guide', static: true, name: 'instructions', canClose: false, toolIds: [] },
                { id: 'fd_3', body: expect.stringContaining('<view>Literal</view>') },
            ]);
            const opened = author.publish(() => [firstFrame(), secondFrame()]);
            if (!opened.ok) throw Error(opened.issue.message);
            expect(opened.viewId(first)).toBe('fd_3');
            expect(opened.viewId(second)).toBe('fd_4');
            title = 'src/index.ts';
            fileData['file.path'] = 'src/renamed.ts';
            expect(author.publish(() => [secondFrame(), firstFrame()]).ok).toBe(true);
            const updated = draftOf(run);
            expect(updated.views.map(view => view.id)).toEqual(['fd_4', 'fd_3']);
            expect(updated.views[1]).toMatchObject({ name: title, viewInstanceId: initial.views[1]!.viewInstanceId });
            expect(Object.values(initial.refs)[0]?.target.payload).toEqual({ 'file.path': 'src/index.ts' });
            expect(Object.values(updated.refs)[0]?.target.payload).toEqual(fileData);
            expect(author.publish(() => [firstFrame()]).ok).toBe(true);
            expect(author.readViewId(second)).toBeUndefined();
            expect(author.publish(() => [firstFrame(), guide.frame(), secondFrame()]).ok).toBe(true);
            expect(author.readViewId(guide)).toBe('instructions');
            expect(draftOf(run).views[1]!.viewInstanceId).not.toBe(initial.views[0]!.viewInstanceId);
            expect(draftOf(run).views[1]!.body).toBe(initial.views[0]!.body);
            expect(author.readViewId(second)).toBe('fd_6');
            expect(opened.viewId(second)).toBe('fd_4');
        } finally { await run.close(); }
        expect(author.readViewId(first)).toBeUndefined();
    });

    it('isolates shared handles across instances and rejects unregistered lookalike descriptors', async () => {
        const error = new Error('File could not render');
        const shared = createView(Directory);
        let author!: AppAuthorContext;
        const start = (label: string, instance: string) => {
            const run = bind({ instanceId: instance });
            const initialized = createApp({ app_name: 'files', initialize(app) {
                if (label === 'first') author = app;
                app.defineViewTypes([Directory]);
                expect(app.readViewId(shared)).toBeUndefined();
                expect(app.publish(() => [shared.frame({ body: label })]).ok).toBe(true);
            } }).initialize(run.context);
            return { ...run, initialized };
        };
        const main = start('first', 'run-first'), other = start('second', 'run-second');
        try {
            await Promise.all([main.initialized, other.initialized]);
            const first = draftOf(main).views[0]!;
            const failed = author.publish(() => { throw error; });
            expect(failed).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_INVALID' } });
            if (failed.ok) throw Error('Expected rejection');
            expect(failed.cause).toBe(error);
            expect(Object.keys(failed)).not.toContain('cause');
            expect(main.projection.nextPublication()).toMatchObject({ failure: { issue: failed.issue } });
            expect(author.readViewId(shared)).toBeUndefined();
            const foreign = createView(defineViewType({ name: 'Directory', multiplicity: 'single' }));
            expect(author.publish(() => [foreign.frame({ body: 'foreign' })]))
                .toMatchObject({ ok: false, issue: { code: 'VIEW_TYPE_INVALID' } });
            expect(author.publish(() => [shared.frame({ body: 'replacement' })]).ok).toBe(true);
            expect(author.readViewId(shared)).toBe('Directory');
            expect(draftOf(main).views[0]).toMatchObject({ body: 'replacement', viewInstanceId: first.viewInstanceId });
            expect(draftOf(other).views[0]?.body).toBe('second');
        } finally { await Promise.all([main.close(), other.close()]); }
    });

    it('validates each new Ref with the Schema captured when it was created', async () => {
        const schema: { type: string; minLength?: number } = { type: 'string' };
        const original = ref('entry', 'a', { scope: 'public', schema });
        schema.minLength = 10;
        const short = ref('entry', 'a', { scope: 'public', schema });
        delete schema.minLength;
        schema.type = 'number';
        const numeric = ref('entry', 42, { scope: 'public', schema });
        const page = createView(Directory);
        const run = bind();
        try {
            await createApp({ app_name: 'files', initialize(app) {
                app.defineViewTypes([Directory]);
                const publish = (entry: SDK.PublishedRef) =>
                    app.publish(() => [page.frame({ body: 'Directory', refs: [entry] })]);
                expect(publish(original).ok).toBe(true);
                const [previous] = Object.values(draftOf(run).refs);
                expect(previous).toMatchObject({ valueSchema: { type: 'string' }, target: { payload: 'a' } });
                expect.soft(publish(short)).toMatchObject({
                    ok: false, issue: { code: 'SNAPSHOT_INVALID', path: expect.stringContaining('entry') },
                });
                expect(publish(numeric).ok).toBe(true);
                const [current] = Object.values(draftOf(run).refs);
                expect(current).toMatchObject({ valueSchema: { type: 'number' }, target: { payload: 42 } });
                expect(previous!.valueSchema).toEqual({ type: 'string' });
            } }).initialize(run.context);
        } finally { await run.close(); }
    });

    it('captures nested ArrayRef Schema at declaration and copies the data at publish time', async () => {
        const schema = { type: 'array', items: { type: 'string', minLength: 1 } };
        const values = ['initial'];
        const original = arrayRef('entries', values, { scope: 'public', itemType: 'Entry', schema });
        schema.items.minLength = 10;
        const stricter = arrayRef('entries', values, { scope: 'public', itemType: 'Entry', schema });
        values[0] = 'first';
        const page = createView(Directory);
        const run = bind();
        try {
            await createApp({ app_name: 'files', initialize(app) {
                app.defineViewTypes([Directory]);
                const publish = (entry: SDK.PublishedRef) =>
                    app.publish(() => [page.frame({ body: 'Directory', refs: [entry] })]);
                expect(publish(original).ok).toBe(true);
                const [previous] = Object.values(draftOf(run).refs);
                expect(previous).toMatchObject({
                    itemType: 'Entry', valueSchema: { type: 'array', items: { type: 'string', minLength: 1 } },
                    target: { payload: ['first'] },
                });
                expect(publish(stricter)).toMatchObject({
                    ok: false, issue: { code: 'SNAPSHOT_INVALID', path: expect.stringContaining('entries') },
                });
                values[0] = 'second-published';
                expect(publish(stricter).ok).toBe(true);
                expect(Object.values(draftOf(run).refs)[0]).toMatchObject({
                    itemType: 'Entry', valueSchema: { type: 'array', items: { type: 'string', minLength: 10 } },
                    target: { payload: ['second-published'] },
                });
                expect(previous!.target.payload).toEqual(['first']);
            } }).initialize(run.context);
        } finally { await run.close(); }
    });

    it('rejects a Ref accessor before formatting its Markdown marker', () => {
        const read = vi.fn(() => 'getter ran');
        const malformed: SDK.PublishedRef = {
            id: 'entry', scope: 'public', schema: { type: 'string' },
            get value() { return read(); },
        };
        expect.soft(() => formatRef('Entry', malformed)).toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID' }));
        expect(read).not.toHaveBeenCalled();
    });

    it.each(['an accessor', 'a hidden field', 'an unknown field', 'a symbol field'] as const)(
        'rejects a Ref with %s before replacing the installed frame',
        async kind => {
            const read = vi.fn(() => 'getter ran');
            const close = vi.fn(() => ({ success: true as const }));
            const Detail = defineViewType({ name: 'Detail', multiplicity: 'multiple', onClose: { execute: close } });
            const first = createView(Detail), second = createView(Detail);
            const initial: SDK.PublishedRef = { id: 'entry', value: 'retained', scope: 'public', schema: { type: 'string' } };
            const faults = {
                'an accessor': () => Object.defineProperty({ ...initial }, 'value', { get: read }),
                'a hidden field': () => Object.defineProperty({ ...initial }, 'refType', { value: 'Entry' }),
                'an unknown field': () => ({ ...initial, extra: true }),
                'a symbol field': () => ({ ...initial, [Symbol('extra')]: true }),
            };
            const malformed = faults[kind]();
            const initialFrame = () => first.frame({ body: 'Initial', refs: [initial] });
            const run = bind();
            try {
                let author!: AppAuthorContext;
                await createApp({ app_name: 'files', initialize(app) {
                    author = app;
                    app.defineViewTypes([Detail]);
                    expect(app.publish(() => [initialFrame()]).ok).toBe(true);
                } }).initialize(run.context);
                const old = draftOf(run);
                const view = old.views[0]!;
                const execution = run.registry.retainExecution();
                try {
                    const failed = author.publish(() => [second.frame({ body: 'Malformed', refs: [malformed] })]);
                    expect.soft(read).not.toHaveBeenCalled();
                    expect(failed).toMatchObject({
                        ok: false, issue: { code: 'SNAPSHOT_INVALID', path: expect.stringContaining('View Detail.refs[0]') },
                    });
                    if (failed.ok) throw Error('Expected rejection');
                    expect(run.projection.nextPublication()).toMatchObject({ failure: { issue: failed.issue } });
                    expect(await execution.closeView(view.id, view.viewInstanceId)).toMatchObject({ status: 'completed' });
                    expect(close).toHaveBeenCalledOnce();
                    expect(Object.values(old.refs)[0]).toMatchObject({ target: { payload: 'retained' } });
                    expect(author.publish(() => [initialFrame(), second.frame({ body: 'Healthy', refs: [initial] })]).ok).toBe(true);
                    expect(draftOf(run).views).toMatchObject([
                        { id: view.id, viewInstanceId: view.viewInstanceId, body: 'Initial' },
                        { id: 'Detail_2', viewInstanceId: 'm:2', body: 'Healthy' },
                    ]);
                } finally { execution.release(); }
            } finally { await run.close(); }
        },
    );

    it('gives direct tool and close callbacks only their declared arguments', async () => {
        const enabled = vi.fn(() => true), execute = vi.fn(() => ({ success: true as const }));
        const closeEnabled = vi.fn(() => true), close = vi.fn(() => ({ success: true as const }));
        const Panel = defineViewType({ name: 'Panel', multiplicity: 'single', tools: {
            read: { description: 'Read', enabled, execute },
        }, onClose: { enabled: closeEnabled, execute: close } });
        const panel = createView(Panel);
        const run = bind();
        try {
            await createApp({ app_name: 'files', initialize(app) {
                app.defineViewTypes([Panel]);
                expect(app.publish(() => [panel.frame({ body: 'Panel' })]).ok).toBe(true);
            } }).initialize(run.context);
            const draft = draftOf(run), view = draft.views[0]!;
            const receiver = { viewId: view.id, viewInstanceId: view.viewInstanceId };
            const original = run.registry.retainExecution();
            try {
                expect(await original.invokeTypeTool(draft.tools[view.toolIds[0]!]!, receiver, {})).toMatchObject({ status: 'completed' });
                expect(await original.closeView(view.id, view.viewInstanceId)).toMatchObject({ status: 'completed' });
            } finally { original.release(); }
            expect(enabled.mock.calls).toEqual([[]]);
            expect(execute.mock.calls).toEqual([[{ input: {} }]]);
            expect(closeEnabled.mock.calls).toEqual([[]]);
            expect(close.mock.calls).toEqual([[]]);
        } finally { await run.close(); }
    });

    it('uses one frozen context for enabled, execute and close and keeps the instance service live', async () => {
        type Context = { target: { path: string }; labels: string[] };
        let observed: SDK.DeepReadonly<Context> | undefined;
        let closed: SDK.DeepReadonly<Context> | undefined;
        let closeCandidate: SDK.DeepReadonly<Context> | undefined;
        const original: Context = { target: { path: 'a.txt' }, labels: ['old'] };
        const exposures: Array<{ app: AppAuthorContext; update(): SDK.PublishResult }> = [];
        const factory = createApp({ app_name: 'files', initialize(app) {
            const service = { reads: 0, root: String(app.launchConfig?.root) };
            const Detail = defineViewType<Context>()({ name: 'Detail', multiplicity: 'single', id: 'current', tools: {
                read: { description: 'Read the observed file', enabled(context) {
                    if (!observed && service.root === 'left') observed = context;
                    return context.target.path === 'a.txt';
                }, execute({ context }) {
                    if (service.root === 'left') expect(context).toBe(observed);
                    expect(Reflect.set(context.target, 'path', 'changed')).toBe(false);
                    return { success: true, data: { target: service.root + '/' + context.target.path, reads: ++service.reads } };
                } },
            }, onClose: { enabled(context) {
                if (!closeCandidate && service.root === 'left') closeCandidate = context;
                return true;
            }, execute({ context }) {
                if (service.root === 'left') closed = context;
                return { success: true };
            } } });
            app.defineViewTypes([Detail]);
            let page = createView(Detail);
            const update = () => app.publish(() => [page.frame({ body: 'File detail', context: original })]);
            const replace = () => { page = createView(Detail); return update(); };
            exposures.push({ app, update: service.root === 'left' ? update : replace });
            expect(update().ok).toBe(true);
        } });
        const left = bind({ instanceId: 'left', launchConfig: { root: 'left' } });
        const right = bind({ instanceId: 'right', launchConfig: { root: 'right' } });
        try {
            await factory.initialize(left.context);
            await factory.initialize(right.context);
            const a = draftOf(left), b = draftOf(right);
            const leftView = a.views[0]!, rightView = b.views[0]!;
            expect(leftView).toMatchObject({ id: 'current', body: 'File detail', canClose: true });
            expect(leftView).not.toHaveProperty('context');
            expect(closeCandidate).toBe(observed);
            expect(observed).not.toBe(original);
            expect(Object.isFrozen(observed)).toBe(true);
            expect(Object.isFrozen(observed?.target)).toBe(true);
            expect(Object.isFrozen(observed?.labels)).toBe(true);
            const leftExecution = left.registry.retainExecution(), rightExecution = right.registry.retainExecution();
            try {
                original.target.path = 'b.txt';
                original.labels.push('new');
                expect(exposures[0]!.update().ok).toBe(true);
                expect(draftOf(left).views[0]).toMatchObject({ id: 'current', viewInstanceId: leftView.viewInstanceId, toolIds: [] });
                const invokeLeft = () => leftExecution.invokeTypeTool(a.tools[leftView.toolIds[0]!]!, {
                    viewId: leftView.id, viewInstanceId: leftView.viewInstanceId,
                }, {});
                const invokeRight = () => rightExecution.invokeTypeTool(b.tools[rightView.toolIds[0]!]!, {
                    viewId: rightView.id, viewInstanceId: rightView.viewInstanceId,
                }, {});
                expect(await invokeLeft()).toMatchObject({ status: 'completed', result: { data: { target: 'left/a.txt', reads: 1 } } });
                expect(await invokeLeft()).toMatchObject({ status: 'completed', result: { data: { target: 'left/a.txt', reads: 2 } } });
                expect(await invokeRight()).toMatchObject({ status: 'completed', result: { data: { target: 'right/a.txt', reads: 1 } } });
                expect(await leftExecution.closeView(leftView.id, leftView.viewInstanceId)).toMatchObject({ status: 'completed' });
                expect(closed).toBe(observed);
                expect(closed?.labels).toEqual(['old']);
                expect(exposures[1]!.update().ok).toBe(true);
                expect(draftOf(right).views[0]?.id).toBe(rightView.id);
                expect(draftOf(right).views[0]?.viewInstanceId).not.toBe(rightView.viewInstanceId);
                expect(await invokeRight()).toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            } finally { leftExecution.release(); rightExecution.release(); }
        } finally { await Promise.all([left.close(), right.close()]); }
    });

    it('rejects non-JSON typed context before running predicates and repairs the next publication', async () => {
        const getter = vi.fn(), enabled = vi.fn(() => true);
        const Detail = defineViewType<{ target: object }>()({ name: 'Detail', multiplicity: 'multiple', tools: {
            read: { description: 'Read', enabled, execute: () => ({ success: true }) },
        } });
        const page = createView(Detail), cycle: Record<string, unknown> = {};
        cycle.self = cycle;
        const run = bind();
        try {
            await createApp({ app_name: 'files', initialize(app) {
                app.defineViewTypes([Detail]);
                expect(app.publish(() => [page.frame({ body: 'missing context' } as never)])).toMatchObject({
                    ok: false, issue: { code: 'TOOL_BINDING_INVALID', path: 'View Detail.context' },
                });
                for (const target of [() => {}, new Date(), new Array(1), Symbol('value'), undefined, cycle,
                    Object.defineProperty({}, 'id', { get: getter, enumerable: true })]) {
                    expect(app.publish(() => [page.frame({ body: 'invalid context', context: { target } } as never)]))
                        .toMatchObject({ ok: false, issue: { path: expect.stringContaining('.context["target"]') } });
                }
                expect(getter).not.toHaveBeenCalled();
                expect(enabled).not.toHaveBeenCalled();
                const committed = app.publish(() => [page.frame({ body: 'healthy', context: { target: { id: 'first' } } })]);
                expect(committed).toMatchObject({ ok: true });
                if (committed.ok) expect(committed.viewId(page)).toBe('Detail_1');
            } }).initialize(run.context);
            expect(enabled).toHaveBeenCalledOnce();
            expect(draftOf(run).views[0]?.body).toBe('healthy');
        } finally { await run.close(); }
    });

    it('rejects forbidden static fields and instance options, dense-frame violations and reentry', async () => {
        for (const extra of [{ multiplicity: 'single' }, { tools: {} }, { onClose: {} }, { region: 'static' }, { updateMode: 'static' }]) {
            expect(() => defineViewType({ name: 'Static', staticText: '', ...extra } as never))
                .toThrow(expect.objectContaining({ code: 'TOOL_DEFINITION_INVALID' }));
        }
        expect(() => defineViewType({ name: 'File', multiplicity: 'multiple', id: 'wrong' } as never)).toThrow();
        for (const id of ['', '123', 'file.a', 'file a', 'file-a', '文件', 'file"', 'file\n', 'file\r\n']) {
            expect(() => defineViewType({ name: 'Static', id, staticText: '' })).toThrow();
        }
        const page = createView(Directory), guide = createView(Guide);
        const run = bind();
        try {
            await createApp({ app_name: 'files', initialize(app) {
                app.defineViewTypes([Directory, Guide]);
                for (const options of [{ id: 'other' }, { idPrefix: 'other' }, { region: 'static' }]) {
                    expect(app.publish(() => [createView(Directory, options as never).frame({ body: '' })]).ok).toBe(false);
                }
                for (const data of [{ body: 'wrong' }, { name: 'wrong' }, { refs: [] }, { context: {} }, undefined]) {
                    expect(app.publish(() => [(guide.frame as (...args: unknown[]) => SDK.ViewFrame)(data)]).ok).toBe(false);
                }
                for (const extra of [{ context: {} }, { context: undefined }, { bindingKey: 'old' }, { name: null }]) {
                    expect(app.publish(() => [page.frame({ body: '', ...extra } as never)]).ok).toBe(false);
                }
                const asyncBuild = vi.fn();
                expect(app.publish((async () => { asyncBuild(); return []; }) as never)).toMatchObject({
                    ok: false, issue: { code: 'SNAPSHOT_INVALID', path: '$.build' },
                });
                expect(asyncBuild).not.toHaveBeenCalled();
                expect(app.publish(() => Promise.reject(Error('builder promise')) as never).ok).toBe(false);
                expect(app.publish(() => new Array(1)).ok).toBe(false);
                expect(app.publish(() => {
                    expect(app.publish(() => [])).toMatchObject({ ok: false });
                    return [page.frame({ body: 'nested' })];
                })).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_INVALID' } });
                expect(app.publish(() => [page.frame({ body: '' }), guide.frame()]).ok).toBe(true);
            } }).initialize(run.context);
            expect(draftOf(run).views).toMatchObject([
                { body: '', viewInstanceId: 'm:1' }, { body: '# Fixed guide', viewInstanceId: 'm:2' },
            ]);
        } finally { await run.close(); }
    });
});
