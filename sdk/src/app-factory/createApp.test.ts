import { describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import type { PreparedAppSnapshotDraft } from '@aotui/core';
import { bindAuthor } from '../../tests/fixtures/static-tool-cases.mjs';
import * as SDK from '../index.js';
import { createApp, defineViewType, type AppAuthorContext, type FrameRef, type ViewType } from '../index.js';
import { capturePublication, type FrameCopier } from './frames.js';

const Guide = defineViewType({ name: 'Guide', id: 'instructions', staticText: '# Fixed guide' });
const Directory = defineViewType({ name: 'Directory', multiplicity: 'single' });
const File = defineViewType({ name: 'File', multiplicity: 'multiple' });
const bind = bindAuthor;

function draftOf(app: ReturnType<typeof bind>) {
    const publication = app.sample();
    if ('failure' in publication) throw Error(publication.failure.issue.message);
    return publication.draft as PreparedAppSnapshotDraft;
}

describe('TypeScript App factory', () => {
    it('exports the SDK author API and captures factory metadata without reading accessors', () => {
        expect(Object.keys(SDK).sort()).toEqual([
            'AOTUIError', 'createApp', 'defineViewType', 'refParam',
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
            app_name: 'file_app', connect: expect.any(Function),
        });
        for (const app_name of [null, [], {}, 1, 'System-Ide']) {
            expect(() => createApp({ app_name, initialize } as never))
                .toThrow(expect.objectContaining({ code: 'APP_METADATA_INVALID', path: 'app_name' }));
        }
        expect(initialize).not.toHaveBeenCalled();
    });

    it.each(['viewTypes', 'typo'])('rejects unexpected config field %s without evaluating it', field => {
        const read = vi.fn();
        const config = { app_name: 'files', get [field]() { return read(); }, initialize() {} };
        expect(() => createApp(config)).toThrow(expect.objectContaining({ code: 'APP_INVALID_EXPORT', path: field }));
        expect(read).not.toHaveBeenCalled();
    });

    it('registers descriptors once during initialization before the first successful publication', async () => {
        let author!: AppAuthorContext;
        const page = Directory;
        const run = bind();
        try {
            await run.open(createApp({ app_name: 'files', async initialize(app) {
                author = app;
                expect(app.publish(() => [])).toMatchObject({ ok: false, issue: { code: 'VIEW_TYPE_INVALID' } });
                await Promise.resolve();
                const declarations = [Directory, File];
                app.defineViewTypes(declarations);
                declarations.splice(0);
                expect(() => app.defineViewTypes([])).toThrow(expect.objectContaining({ code: 'VIEW_TYPE_DUPLICATE' }));
                expect(app.publish(() => [page.frame({ body: 'directory' })])).toMatchObject({ ok: true });
            } }));
            expect(run.viewTypes().map((type: { name: string }) => type.name)).toEqual(['Directory', 'File']);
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
                const initialized = run.open(createApp({ app_name: 'files', initialize(app) {
                    define = app.defineViewTypes;
                    if (thrown) throw thrown;
                } }));
                if (thrown) await expect(initialized).rejects.toMatchObject({ code: 'E_OPEN_FAILED', message: thrown.message });
                else await expect(initialized).rejects.toMatchObject({ code: 'VIEW_TYPE_INVALID' });
                expect(() => define([Directory])).toThrow();
                expect(run.viewTypes()).toEqual([]);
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
                const initialized = run.open(createApp({ app_name: 'files', initialize(app) {
                    app.defineViewTypes(bad as readonly ViewType[]);
                } }));
                await expect(initialized).rejects.toMatchObject({ code });
                expect(run.viewTypes()).toEqual([]);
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
            await run.open(factory);
            expect(Object.keys(author).sort()).toEqual([
                'appId', 'defineViewTypes', 'desktopId', 'launchConfig', 'publish', 'readViewId',
                'registerLifecycle', 'requestAttention', 'signal',
            ]);
            expect(author.signal).toBeInstanceOf(AbortSignal);
            expect(author.launchConfig).toEqual(launchConfig);
            expect(author.launchConfig).not.toBe(launchConfig);
            expect(draftOf(run).views).toEqual([]);
            author.requestAttention();
            expect(notify).toHaveBeenCalledOnce();
        } finally { await run.close(); }
        expect(order).toEqual(['abort', 'close']);
        author.requestAttention();
        expect(notify).toHaveBeenCalledOnce();
        expect(author.publish(() => [])).toMatchObject({ ok: false, issue: { code: 'APP_STOPPED' } });
    });

    it('does not enter author initialization when the execution has already stopped', async () => {
        const initialize = vi.fn();
        const run = bind();
        run.connect(createApp({ app_name: 'files', initialize }));
        try {
            run.stop();
            await expect(run.open()).rejects.toMatchObject({ code: 'APP_STOPPED' });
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
            await expect(run.open(factory)).rejects.toMatchObject({ code: 'APP_INVALID_INSTANCE', path: 'initialize' });
        } finally { await run.close(); }
        expect(close).toHaveBeenCalledOnce();
        expect(legacyClose).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
        expect(readClose).not.toHaveBeenCalled();
    });

    it('preserves committed routing IDs across updates and allocates an opening sequence across types', async () => {
        let author!: AppAuthorContext, title = 'index.ts';
        const guide = Guide;
        const Editor = defineViewType({ name: 'File', multiplicity: 'multiple', idPrefix: 'fd' });
        const reserved = defineViewType({ name: 'Reserved', multiplicity: 'single', id: 'fd_2' });
        const fileData = { 'file.path': 'src/index.ts' };
        const firstFrame = () => Editor.frame(({ ref }) => ({ key: 'first',
            name: title,
            body: '<view>Literal</view>\n' + ref('file', fileData, { scope: 'public', schema: { type: 'object' } }).link('File'),
        }));
        const secondFrame = () => Editor.frame({ key: 'second', name: 'index.ts', body: 'second' });
        const run = bind();
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                author = app;
                app.defineViewTypes([Guide, Editor, reserved]);
                expect(app.readViewId(Editor, 'first')).toBeUndefined();
                expect(app.publish(() => [guide.frame(), firstFrame()]).ok).toBe(true);
            } }));
            const initial = draftOf(run);
            expect(initial.views).toMatchObject([
                { id: 'instructions', body: '# Fixed guide', static: true, name: 'instructions', canClose: false, toolIds: [] },
                { id: 'fd_3', body: expect.stringContaining('<view>Literal</view>') },
            ]);
            const opened = author.publish(() => [firstFrame(), secondFrame()]);
            if (!opened.ok) throw Error(opened.issue.message);
            expect(opened.viewId(Editor, 'first')).toBe('fd_3');
            expect(opened.viewId(Editor, 'second')).toBe('fd_4');
            title = 'src/index.ts';
            fileData['file.path'] = 'src/renamed.ts';
            expect(author.publish(() => [secondFrame(), firstFrame()]).ok).toBe(true);
            const updated = draftOf(run);
            expect(updated.views.map(view => view.id)).toEqual(['fd_4', 'fd_3']);
            expect(updated.views[1]).toMatchObject({ name: title, viewInstanceId: initial.views[1]!.viewInstanceId });
            expect(Object.values(initial.refs)[0]?.value).toEqual({ 'file.path': 'src/index.ts' });
            expect(Object.values(updated.refs)[0]?.value).toEqual(fileData);
            expect(author.publish(() => [firstFrame()]).ok).toBe(true);
            expect(author.readViewId(Editor, 'second')).toBeUndefined();
            expect(author.publish(() => [firstFrame(), guide.frame(), secondFrame()]).ok).toBe(true);
            expect(author.readViewId(guide)).toBe('instructions');
            expect(draftOf(run).views[1]!.viewInstanceId).not.toBe(initial.views[0]!.viewInstanceId);
            expect(draftOf(run).views[1]!.body).toBe(initial.views[0]!.body);
            expect(author.readViewId(Editor, 'second')).toBe('fd_6');
            expect(opened.viewId(Editor, 'second')).toBe('fd_4');
        } finally { await run.close(); }
        expect(author.readViewId(Editor, 'first')).toBeUndefined();
    });

    it('isolates shared declarations across instances and rejects unregistered lookalike descriptors', async () => {
        const error = new Error('File could not render');
        const shared = Directory;
        let author!: AppAuthorContext;
        const start = (label: string, instance: string) => {
            const run = bind({ instanceId: instance });
            const initialized = run.open(createApp({ app_name: 'files', initialize(app) {
                if (label === 'first') author = app;
                app.defineViewTypes([Directory]);
                expect(app.readViewId(shared)).toBeUndefined();
                expect(app.publish(() => [shared.frame({ body: label })]).ok).toBe(true);
            } }));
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
            expect(main.sample()).toMatchObject({ failure: { issue: failed.issue } });
            expect(author.readViewId(shared)).toBeUndefined();
            const foreign = defineViewType({ name: 'Directory', multiplicity: 'single' });
            expect(author.publish(() => [foreign.frame({ body: 'foreign' })]))
                .toMatchObject({ ok: false, issue: { code: 'VIEW_TYPE_INVALID' } });
            expect(author.publish(() => [shared.frame({ body: 'replacement' })]).ok).toBe(true);
            expect(author.readViewId(shared)).toBe('Directory');
            expect(draftOf(main).views[0]).toMatchObject({ body: 'replacement', viewInstanceId: first.viewInstanceId });
            expect(draftOf(other).views[0]?.body).toBe('second');
        } finally { await Promise.all([main.close(), other.close()]); }
    });

    it('registers a Ref once for multiple links and closes the registration scope before returning', async () => {
        const page = Directory;
        const options = { scope: 'public', schema: { type: 'string' } } as const;
        let escaped!: FrameRef;
        let link!: (label: string) => string;
        const render = vi.fn(({ ref }: { ref: FrameRef }) => {
            escaped = ref;
            const item = ref('entry', 'selected', options);
            link = item.link;
            expect(() => ref('entry', 'duplicate', options)).toThrow(/entry/);
            ref('unlinked', 'known address', options);
            return { body: item.link('First [label]\nLine') + '\n' + item.link('Second') + '\n[Handwritten](other)' };
        });
        const frame = page.frame(render);
        expect(render).toHaveBeenCalledOnce();
        expect(() => escaped('later', 'escaped', options)).toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID' }));
        expect(link('Third')).toBe('[Third](entry)');

        const run = bind();
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                app.defineViewTypes([Directory]);
                expect(app.publish(() => [frame]).ok).toBe(true);
            } }));
            const draft = draftOf(run);
            expect(draft.views[0]?.body).toBe('[First \\[label\\]&#10;Line](entry)\n[Second](entry)\n[Handwritten](other)');
            expect(Object.values(draft.refs)).toMatchObject([
                { id: 'entry', scope: 'public', value: 'selected' },
                { id: 'unlinked', scope: 'public', value: 'known address' },
            ]);
            expect(render).toHaveBeenCalledOnce();
        } finally { await run.close(); }
    });

    it('rejects a repeated Ref ID before its Schema can reenter and keeps the prior opening and epoch', async () => {
        const options = { scope: 'public', schema: { type: 'string' } } as const;
        const firstFrame = () => File.frame(({ ref }) => ({ key: 'first',
            body: ref('entry', 'first', options).link('First'),
        }));
        const duplicateExport = vi.fn(() => ({ type: 'string' }));
        const duplicateSchema: SDK.StandardJSONSchemaV1<string> = { '~standard': {
            version: 1, vendor: 'test', jsonSchema: { input: duplicateExport, output: duplicateExport },
        } };
        const run = bind();
        try {
            let author!: AppAuthorContext;
            await run.open(createApp({ app_name: 'files', initialize(app) {
                author = app;
                app.defineViewTypes([File]);
                expect(app.publish(() => [firstFrame()]).ok).toBe(true);
            } }));
            const before = draftOf(run);
            const failed = author.publish(() => [firstFrame(), File.frame(({ ref }) => {
                ref('entry', 'partial', options);
                ref('entry', 'duplicate', { scope: 'public', schema: duplicateSchema });
                return { key: 'second', body: 'Unreachable' };
            })]);
            expect(failed).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_INVALID', path: 'Ref entry', message: expect.stringContaining('entry') } });
            expect(duplicateExport).not.toHaveBeenCalled();
            expect(run.sample()).toMatchObject({ failure: { issue: failed.ok ? undefined : failed.issue } });

            const reentrantExport = vi.fn(() => {
                expect(() => register('entry', 'duplicate', { scope: 'public', schema: duplicateSchema }))
                    .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: 'Ref entry' }));
                return { type: 'string' };
            });
            let register!: FrameRef;
            expect(author.publish(() => [firstFrame(), File.frame(({ ref }) => {
                register = ref;
                const entry = ref('entry', 'second', { scope: 'public', schema: { '~standard': {
                    version: 1, vendor: 'test', jsonSchema: { input: reentrantExport, output: reentrantExport },
                } } });
                return { key: 'second', body: entry.link('Second') };
            })]).ok).toBe(true);
            expect(reentrantExport).toHaveBeenCalledOnce();
            expect(duplicateExport).not.toHaveBeenCalled();
            const after = draftOf(run);
            expect(after.sourceEpoch).toBe(before.sourceEpoch + 1);
            expect(after.views).toMatchObject([
                { id: 'File_1', viewInstanceId: before.views[0]!.viewInstanceId, body: '[First](entry)' },
                { id: 'File_2', viewInstanceId: 'm:2', body: '[Second](entry)' },
            ]);
            expect(Object.values(after.refs).map(ref => [ref.ownerViewId, ref.id, ref.value])).toEqual([
                ['File_1', 'entry', 'first'], ['File_2', 'entry', 'second'],
            ]);
        } finally { await run.close(); }
    });

    it('closes registration on callback errors and invalid output before microtasks and output inspection', async () => {
        const page = Directory;
        const options = { scope: 'public', schema: { type: 'string' } } as const;
        const boom = Error('frame callback failed');
        const then = vi.fn(() => { throw Error('unexpected then access'); });
        const body = vi.fn(() => 'unexpected body access');
        const fail = () => { throw boom; };
        let refuseObserver = false;
        class OwnedPromise extends Promise<unknown> {
            static get [Symbol.species]() {
                if (refuseObserver) throw Error('The App owns this rejection');
                return Promise;
            }
        }
        const appOwned = OwnedPromise.reject(Error('handled by the App'));
        void appOwned.catch(() => {});
        refuseObserver = true;
        const invalidOutputs = [
            fail,
            () => null,
            () => ({ body: 'Thenable', get then() { return then(); } }),
            () => ({ get body() { return body(); } }),
            () => Promise.reject(Error('local rejection')),
            () => runInNewContext('Promise.reject(new Error("foreign rejection"))'),
            () => Object.setPrototypeOf(Promise.reject(Error('rejection with a null prototype')), null),
            () => appOwned,
        ];
        for (const output of invalidOutputs) {
            let escaped!: FrameRef;
            let later!: Promise<void>;
            let calls = 0;
            const build = ({ ref }: { ref: FrameRef }) => {
                calls++;
                escaped = ref;
                ref('before', 'discarded', options);
                later = Promise.resolve().then(() => {
                    expect(() => ref('microtask', 'discarded', options))
                        .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: '$.frame.ref' }));
                });
                return output();
            };
            expect(() => page.frame(build as never)).toThrow(output === fail ? boom : expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: '$.frame' }));
            expect(calls).toBe(1);
            expect(() => escaped('later', 'discarded', options)).toThrow(expect.objectContaining({ path: '$.frame.ref' }));
            await later;
        }
        expect(then).not.toHaveBeenCalled();
        expect(body).not.toHaveBeenCalled();

        const asyncBody = vi.fn();
        expect(() => page.frame((async () => { asyncBody(); return { body: 'Async' }; }) as never))
            .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', message: 'Frame callback must be synchronous' }));
        expect(asyncBody).not.toHaveBeenCalled();
        const foreignAsync = runInNewContext('(async () => { entered(); return { body: "Async" }; })', { entered: asyncBody });
        expect(() => page.frame(foreignAsync))
            .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', message: 'Frame callback must be synchronous' }));
        expect(asyncBody).not.toHaveBeenCalled();

        const checkScope = vi.fn();
        page.frame(({ ref }) => new Proxy({ body: 'Synchronous' }, {
            ownKeys(target) {
                checkScope();
                expect(() => ref('late', 'active only during build', options))
                    .toThrow(expect.objectContaining({ path: '$.frame.ref' }));
                return Reflect.ownKeys(target);
            },
        }));
        expect(checkScope).toHaveBeenCalledOnce();
        // Let the test runner observe any unhandled rejection from an invalid return.
        await new Promise<void>(resolve => setImmediate(resolve));
    });

    it('validates array link indexes against captured values without invoking getters', () => {
        const page = Directory;
        let escaped!: (label: string, index?: number) => string;
        page.frame(({ ref }) => {
            const arrayOptions = { scope: 'protected', schema: { type: 'array', items: { type: 'string' } } } as const;
            const list = ref('entries', ['first', 'second'], arrayOptions);
            escaped = list.link;
            expect(list.link('All')).toBe('[All](entries)');
            expect(list.link('First', 0)).toBe('[First](entries[0])');
            expect(list.link('Second', 1)).toBe('[Second](entries[1])');
            for (const index of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 2, '0', null]) {
                expect(() => Reflect.apply(list.link, undefined, ['Invalid', index]))
                    .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: 'Ref entries' }));
            }
            expect(() => ref('sparse', new Array<string>(1), arrayOptions))
                .toThrow(expect.objectContaining({ code: 'SNAPSHOT_SERIALIZATION_ERROR', path: 'Ref sparse.value' }));
            const scalar = ref('entry', 'not an array', { scope: 'private', schema: { type: 'string' } });
            expect(() => Reflect.apply(scalar.link, undefined, ['Invalid', 0]))
                .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: 'Ref entry' }));

            const read = vi.fn(() => 'value');
            const array = Object.defineProperty(['value'], '0', { get: read });
            expect(() => ref('with_accessor', array, arrayOptions))
                .toThrow(expect.objectContaining({ code: 'SNAPSHOT_SERIALIZATION_ERROR', path: 'Ref with_accessor.value[0]' }));
            expect(read).not.toHaveBeenCalled();
            return { body: list.link('First', 0) };
        });
        expect(escaped('All')).toBe('[All](entries)');
        expect(() => escaped('First', 0)).toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: 'Ref entries' }));
    });

    it('exports each Ref declaration in a page before comparing it with the previous captured Schema', () => {
        let minimum = 1;
        const input = vi.fn(() => ({ type: 'array', items: { type: 'string', minLength: minimum } }));
        const schema: SDK.StandardJSONSchemaV1 = { '~standard': {
            version: 1, vendor: 'test', jsonSchema: { input, output: input },
        } };
        const options = { schema, scope: 'public' } as const;
        Directory.frame(({ ref }) => {
            ref('first', ['one'], options);
            ref('second', ['two'], options);
            minimum = -1;
            expect(() => ref('third', ['three'], options)).toThrow(expect.objectContaining({
                path: expect.stringContaining('Ref third.schema'),
            }));
            minimum = 3;
            return { body: ref('third', ['three'], options).link('Third') };
        });
        expect(input).toHaveBeenCalledTimes(4);
    });

    it('validates each new Ref with the Schema captured when it was created', async () => {
        const schema: { type: string; minLength?: number } = { type: 'string' };
        const page = Directory;
        const makeFrame = (value: string | number) => page.frame(({ ref }) => {
            ref('entry', value, { scope: 'public', schema });
            return { body: 'Directory' };
        });
        const original = makeFrame('a');
        schema.minLength = 10;
        const short = makeFrame('a');
        delete schema.minLength;
        schema.type = 'number';
        const numeric = makeFrame(42);
        const run = bind();
        let author!: AppAuthorContext;
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                author = app;
                app.defineViewTypes([Directory]);
                expect(app.publish(() => [original]).ok).toBe(true);
            } }));
            const publish = (frame: SDK.ViewFrame) => author.publish(() => [frame]);
            const [previous] = Object.values(draftOf(run).refs);
            expect(previous).toMatchObject({ valueSchema: { type: 'string' }, value: 'a' });
            expect.soft(publish(short)).toMatchObject({
                ok: false, issue: { code: 'SNAPSHOT_INVALID', path: expect.stringContaining('entry') },
            });
            expect(publish(numeric).ok).toBe(true);
            const [current] = Object.values(draftOf(run).refs);
            expect(current).toMatchObject({ valueSchema: { type: 'number' }, value: 42 });
            expect(previous!.valueSchema).toEqual({ type: 'string' });

        } finally { await run.close(); }
    });

    it('captures nested ArrayRef Schema and its data at registration', async () => {
        const schema = { type: 'array', items: { type: 'string', minLength: 1 } };
        const values = ['initial'];
        const page = Directory;
        const makeFrame = () => page.frame(({ ref }) => {
            ref('entries', values, { scope: 'public', itemType: 'Entry', schema });
            return { body: 'Directory' };
        });
        const original = makeFrame();
        schema.items.minLength = 10;
        const stricter = makeFrame();
        values[0] = 'first';
        const run = bind();
        let author!: AppAuthorContext;
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                author = app;
                app.defineViewTypes([Directory]);
                expect(app.publish(() => [original]).ok).toBe(true);
            } }));
            const publish = (frame: SDK.ViewFrame) => author.publish(() => [frame]);
            const [previous] = Object.values(draftOf(run).refs);
            expect(previous).toMatchObject({
                itemType: 'Entry', valueSchema: { type: 'array', items: { type: 'string', minLength: 1 } },
                value: ['initial'],
            });
            expect(publish(stricter)).toMatchObject({
                ok: false, issue: { code: 'SNAPSHOT_INVALID', path: expect.stringContaining('entries') },
            });
            values[0] = 'second-published';
            expect(publish(stricter).ok).toBe(false);
            expect(publish(makeFrame()).ok).toBe(true);
            expect(Object.values(draftOf(run).refs)[0]).toMatchObject({
                itemType: 'Entry', valueSchema: { type: 'array', items: { type: 'string', minLength: 10 } },
                value: ['second-published'],
            });
            expect(previous!.value).toEqual(['initial']);

        } finally { await run.close(); }
    });

    it('rejects a Ref options accessor during registration before formatting a marker', () => {
        const read = vi.fn(() => 'getter ran');
        const options = {
            scope: 'public' as const, schema: { type: 'string' } as const,
            get refType() { return read(); },
        };
        const page = Directory;
        expect.soft(() => page.frame(({ ref }) => ({ body: ref('entry', 'value', options).link('Entry') })))
            .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: 'Ref entry.options' }));
        expect(read).not.toHaveBeenCalled();
    });

    it.each(['an accessor', 'a hidden field', 'an unknown field', 'a symbol field'] as const)(
        'rejects Ref options with %s before replacing the installed frame',
        async kind => {
            const read = vi.fn(() => 'getter ran');
            const close = vi.fn(() => ({ success: true as const }));
            const Detail = defineViewType({ name: 'Detail', multiplicity: 'multiple', onClose: { execute: close } });
            const options = { scope: 'public', schema: { type: 'string' } } as const;
            const faults = {
                'an accessor': () => Object.defineProperty({ ...options }, 'schema', { get: read }),
                'a hidden field': () => Object.defineProperty({ ...options }, 'refType', { value: 'Entry' }),
                'an unknown field': () => ({ ...options, extra: true }),
                'a symbol field': () => ({ ...options, [Symbol('extra')]: true }),
            };
            const malformed = faults[kind]();
            const frame = (key: string, body: string, definition = options) => Detail.frame(({ ref }) => {
                ref('entry', 'retained', definition);
                return { key, body };
            });
            const initialFrame = () => frame('first', 'Initial');
            const run = bind();
            try {
                let author!: AppAuthorContext;
                await run.open(createApp({ app_name: 'files', initialize(app) {
                    author = app;
                    app.defineViewTypes([Detail]);
                    expect(app.publish(() => [initialFrame()]).ok).toBe(true);
                } }));
                const old = draftOf(run);
                const view = old.views[0]!;
                {
                    const failed = author.publish(() => [frame('second', 'Malformed', malformed)]);
                    expect.soft(read).not.toHaveBeenCalled();
                    expect(failed).toMatchObject({
                        ok: false, issue: { code: 'SNAPSHOT_INVALID', path: 'Ref entry.options' },
                    });
                    if (failed.ok) throw Error('Expected rejection');
                    expect(run.sample()).toMatchObject({ failure: { issue: failed.issue } });
                    expect(await run.closeView(view.type, { viewId: view.id, viewInstanceId: view.viewInstanceId })).toMatchObject({ status: 'completed' });
                    expect(close).toHaveBeenCalledOnce();
                    expect(Object.values(old.refs)[0]).toMatchObject({ value: 'retained' });
                    expect(author.publish(() => [initialFrame(), frame('second', 'Healthy')]).ok).toBe(true);
                    const repaired = draftOf(run);
                    expect(repaired.sourceEpoch).toBe(old.sourceEpoch + 1);
                    expect(repaired.views).toMatchObject([
                        { id: view.id, viewInstanceId: view.viewInstanceId, body: 'Initial' },
                        { id: 'Detail_2', viewInstanceId: 'm:2', body: 'Healthy' },
                    ]);
                    expect(Object.values(repaired.refs).map(ref => [ref.ownerViewId, ref.id])).toEqual([
                        [view.id, 'entry'], ['Detail_2', 'entry'],
                    ]);
                }
            } finally { await run.close(); }
        },
    );

    it('gives direct tool and close callbacks only their declared arguments', async () => {
        const enabled = vi.fn(() => true), execute = vi.fn(() => ({ success: true as const }));
        const closeEnabled = vi.fn(() => true), close = vi.fn(() => ({ success: true as const }));
        const Panel = defineViewType({ name: 'Panel', multiplicity: 'single', tools: {
            read: { description: 'Read', enabled, execute },
        }, onClose: { enabled: closeEnabled, execute: close } });
        const panel = Panel;
        const run = bind();
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                app.defineViewTypes([Panel]);
                expect(app.publish(() => [panel.frame({ body: 'Panel' })]).ok).toBe(true);
            } }));
            const draft = draftOf(run), view = draft.views[0]!;
            const receiver = { viewId: view.id, viewInstanceId: view.viewInstanceId };
            {
                expect(await run.invokeTool(draft.tools[view.toolIds[0]!]!, receiver, {})).toMatchObject({ status: 'completed' });
                expect(await run.closeView(view.type, receiver)).toMatchObject({ status: 'completed' });
            }
            expect(enabled.mock.calls).toEqual([[]]);
            expect(execute.mock.calls).toEqual([[{ input: {} }]]);
            expect(closeEnabled.mock.calls).toEqual([[]]);
            expect(close.mock.calls).toEqual([[]]);
        } finally { await run.close(); }
    });

    it('applies the same Context presence contract to object frames and synchronous callbacks', async () => {
        const Empty = defineViewType<Record<string, never>>()({
            name: 'Empty', multiplicity: 'single', onClose: { execute: () => ({ success: true }) },
        });
        const ordinary = Directory, contextual = Empty, guide = Guide;
        const run = bind();
        let author!: AppAuthorContext;
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                author = app;
                app.defineViewTypes([Directory, Empty, Guide]);
                expect(app.publish(() => [
                    guide.frame(), ordinary.frame({ body: 'Ordinary' }), contextual.frame({ body: 'Contextual', context: {} }),
                ]).ok).toBe(true);
            } }));
            const objectDraft = draftOf(run);
            expect(objectDraft.viewContexts).toEqual({ Empty: {} });
            for (const context of [{}, undefined]) {
                expect(author.publish(() => [ordinary.frame((() => ({ body: 'Invalid', context })) as never)]))
                    .toMatchObject({ ok: false, issue: { code: 'TOOL_BINDING_INVALID', path: 'View Directory.context' } });
            }
            expect(author.publish(() => [contextual.frame((() => ({ body: 'Missing' })) as never)]))
                .toMatchObject({ ok: false, issue: { code: 'TOOL_BINDING_INVALID', path: 'View Empty.context' } });
            expect(author.publish(() => [
                guide.frame(), ordinary.frame(() => ({ body: 'Ordinary' })),
                contextual.frame(() => ({ body: 'Contextual', context: {} })),
            ]).ok).toBe(true);
            const callbackDraft = draftOf(run);
            expect(callbackDraft.views).toEqual(objectDraft.views);
            expect(callbackDraft.viewContexts).toEqual(objectDraft.viewContexts);

        } finally { await run.close(); }
    });

    it('keeps the original frozen Context for execute and close and the instance service live', async () => {
        type Context = { target: { path: string }; labels: string[] };
        let observed: SDK.DeepReadonly<Context> | undefined;
        let closed: SDK.DeepReadonly<Context> | undefined;
        let closeCandidate: SDK.DeepReadonly<Context> | undefined;
        const original: Context = { target: { path: 'a.txt' }, labels: ['old'] };
        const exposures: Array<{ app: AppAuthorContext; update(): SDK.PublishResult }> = [];
        const factory = createApp({ app_name: 'files', initialize(app) {
            const service = { reads: 0, root: String(app.launchConfig?.root) };
            const Detail = defineViewType<Context>()({ name: 'Detail', multiplicity: 'single', id: 'current', tools: {
                read: { description: 'Read the observed file', enabled({ context }) {
                    if (!observed && service.root === 'left') observed = context;
                    return context.target.path === 'a.txt';
                }, execute({ context }) {
                    if (service.root === 'left') expect(context).toEqual(observed);
                    expect(Reflect.set(context.target, 'path', 'changed')).toBe(false);
                    return { success: true, data: { target: service.root + '/' + context.target.path, reads: ++service.reads } };
                } },
            }, onClose: { enabled({ context }) {
                if (!closeCandidate && service.root === 'left') closeCandidate = context;
                return true;
            }, execute({ context }) {
                if (service.root === 'left') closed = context;
                return { success: true };
            } } });
            app.defineViewTypes([Detail]);
            let key = 'original';
            const update = () => app.publish(() => [Detail.frame({ key, body: 'File detail', context: original })]);
            const replace = () => { key = 'replacement'; return update(); };
            exposures.push({ app, update: service.root === 'left' ? update : replace });
            expect(update().ok).toBe(true);
        } });
        const left = bind({ instanceId: 'left', launchConfig: { root: 'left' } });
        const right = bind({ instanceId: 'right', launchConfig: { root: 'right' } });
        try {
            await left.open(factory);
            await right.open(factory);
            const a = draftOf(left), b = draftOf(right);
            const leftView = a.views[0]!, rightView = b.views[0]!;
            expect(leftView).toMatchObject({ id: 'current', body: 'File detail', canClose: true });
            expect(leftView).not.toHaveProperty('context');
            expect(closeCandidate).toBe(observed);
            expect(observed).not.toBe(original);
            expect(Object.isFrozen(observed)).toBe(true);
            expect(Object.isFrozen(observed?.target)).toBe(true);
            expect(Object.isFrozen(observed?.labels)).toBe(true);
            {
                original.target.path = 'b.txt';
                original.labels.push('new');
                expect(exposures[0]!.update().ok).toBe(true);
                expect(draftOf(left).views[0]).toMatchObject({ id: 'current', viewInstanceId: leftView.viewInstanceId, toolIds: [] });
                const invokeLeft = () => left.invokeTool(a.tools[leftView.toolIds[0]!]!, {
                    viewId: leftView.id, viewInstanceId: leftView.viewInstanceId,
                }, {}, a.viewContexts?.[leftView.id]);
                const invokeRight = () => right.invokeTool(b.tools[rightView.toolIds[0]!]!, {
                    viewId: rightView.id, viewInstanceId: rightView.viewInstanceId,
                }, {}, b.viewContexts?.[rightView.id]);
                expect(await invokeLeft()).toMatchObject({ status: 'completed', result: { data: { target: 'left/a.txt', reads: 1 } } });
                expect(await invokeLeft()).toMatchObject({ status: 'completed', result: { data: { target: 'left/a.txt', reads: 2 } } });
                expect(await invokeRight()).toMatchObject({ status: 'completed', result: { data: { target: 'right/a.txt', reads: 1 } } });
                expect(await left.closeView(leftView.type, { viewId: leftView.id, viewInstanceId: leftView.viewInstanceId }, a.viewContexts?.[leftView.id])).toMatchObject({ status: 'completed' });
                expect(closed).toEqual(observed);
                expect(closed?.labels).toEqual(['old']);
                expect(exposures[1]!.update().ok).toBe(true);
                expect(draftOf(right).views[0]?.id).toBe(rightView.id);
                expect(draftOf(right).views[0]?.viewInstanceId).not.toBe(rightView.viewInstanceId);
                expect(await invokeRight()).toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            }
        } finally { await Promise.all([left.close(), right.close()]); }
    });

    it('rejects non-JSON typed context before running predicates and repairs the next publication', async () => {
        const getter = vi.fn(), enabled = vi.fn(() => true);
        const Detail = defineViewType<{ target: object }>()({ name: 'Detail', multiplicity: 'multiple', tools: {
            read: { description: 'Read', enabled, execute: () => ({ success: true }) },
        } });
        const page = Detail, cycle: Record<string, unknown> = {};
        cycle.self = cycle;
        const run = bind();
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                app.defineViewTypes([Detail]);
                expect(app.publish(() => [page.frame({ key: 'detail', body: 'missing context' } as never)])).toMatchObject({
                    ok: false, issue: { code: 'TOOL_BINDING_INVALID', path: 'View Detail.context' },
                });
                for (const target of [() => {}, new Date(), new Array(1), Symbol('value'), undefined, cycle,
                    Object.defineProperty({}, 'id', { get: getter, enumerable: true })]) {
                    const result = app.publish(() => [page.frame({ key: 'detail', body: 'invalid context', context: { target } } as never)]);
                    expect(result).toMatchObject({ ok: false, issue: {
                        code: 'SNAPSHOT_SERIALIZATION_ERROR', path: '$.frame.context',
                    } });
                    expect(Object.getOwnPropertyDescriptor(result, 'cause')).toMatchObject({ enumerable: false, value: {
                        path: expect.stringContaining('$.frame.context["target"]'),
                    } });
                    expect(JSON.stringify(result)).not.toContain('target');
                }
                expect(getter).not.toHaveBeenCalled();
                expect(enabled).not.toHaveBeenCalled();
                const committed = app.publish(() => [page.frame({ key: 'detail', body: 'healthy', context: { target: { id: 'first' } } })]);
                expect(committed).toMatchObject({ ok: true });
                if (committed.ok) expect(committed.viewId(Detail, 'detail')).toBe('Detail_1');
            } }));
            expect(enabled).toHaveBeenCalledOnce();
            expect(draftOf(run).views[0]?.body).toBe('healthy');
        } finally { await run.close(); }
    });

    it('keeps prebuilt Ref and Context values across failed and successful commits', async () => {
        const refValue = { title: 'Original' }, contextValue = { title: 'Original' };
        const enumerateRef = vi.fn(Reflect.ownKeys), enumerateContext = vi.fn(Reflect.ownKeys);
        const value = new Proxy(refValue, { ownKeys: enumerateRef });
        const context = new Proxy(contextValue, { ownKeys: enumerateContext });
        const exportToolSchema = vi.fn(() => ({ type: 'object', properties: {} }));
        const toolSchema: SDK.StandardJSONSchemaV1 = { '~standard': {
            version: 1, vendor: 'test', jsonSchema: { input: exportToolSchema, output: exportToolSchema },
        } };
        let author!: AppAuthorContext;
        let reenter = false;
        const enabled = vi.fn(() => {
            refValue.title = 'Mutation from enabled';
            contextValue.title = 'Mutation from enabled';
            if (reenter) expect(author.publish(() => [])).toMatchObject({ ok: false });
            return true;
        });
        const Control = defineViewType({ name: 'Control', multiplicity: 'single', tools: {
            read: { description: 'Read', inputSchema: toolSchema, enabled, execute: () => ({ success: true }) },
        } });
        const Detail = defineViewType<typeof contextValue>()({
            name: 'Detail', multiplicity: 'multiple', onClose: { execute: () => ({ success: true }) },
        });
        const control = Control, detail = Detail;
        const options = { scope: 'private', schema: { type: 'object', properties: { title: { type: 'string' } },
            required: ['title'] } } as const;
        const buildDetail = (payload: typeof refValue) => detail.frame(({ ref }) => ({
            key: 'detail', body: ref('entry', payload, options).link('Entry'),
            context,
        }));
        const detailFrame = buildDetail(value);
        expect(enumerateRef).toHaveBeenCalledOnce();
        expect(enumerateContext).toHaveBeenCalledOnce();
        refValue.title = 'Mutation after building';
        contextValue.title = 'Mutation after building';
        const controlFrame = control.frame({ body: 'Control' });
        const run = bind();
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                author = app;
                app.defineViewTypes([Control, Detail]);
                expect(app.publish(() => [controlFrame, detailFrame]).ok).toBe(true);
            } }));
            expect(enumerateRef).toHaveBeenCalledOnce();
            expect(enumerateContext).toHaveBeenCalledOnce();
            const before = draftOf(run);
            const originalDetail = before.views[1]!;
            const [record] = Object.values(before.refs);
            expect(record).toMatchObject({ scope: 'private', value: { title: 'Original' } });
            expect(before.viewContexts?.[originalDetail.id]).toEqual({ title: 'Original' });
            expect(Object.isFrozen(record!.value)).toBe(true);
            expect(Object.isFrozen(refValue)).toBe(false);

            const getTitle = vi.fn(() => 'Accessed getter');
            const getValue = Object.defineProperty({ title: 'Getter' }, 'title', { get: getTitle });
            const cycle = { title: 'Cycle', next: null as object | null };
            cycle.next = cycle;
            for (const malformed of [getValue, cycle, { title: 'Non-JSON', extra: () => {} }]) {
                expect(author.publish(() => [controlFrame, buildDetail(malformed)])).toMatchObject({
                    ok: false, issue: { code: 'SNAPSHOT_SERIALIZATION_ERROR', path: expect.stringContaining('Ref entry.value') },
                });
            }
            expect(getTitle).not.toHaveBeenCalled();
            expect(enabled).toHaveBeenCalledOnce();

            reenter = true;
            expect(author.publish(() => [controlFrame, detailFrame])).toMatchObject({
                ok: false, issue: { code: 'SNAPSHOT_INVALID', path: '$.build' },
            });
            reenter = false;
            expect(author.publish(() => [controlFrame, detailFrame]).ok).toBe(true);
            const repaired = draftOf(run);
            expect(repaired.sourceEpoch).toBe(before.sourceEpoch + 1);
            expect(repaired.views[1]).toMatchObject({ id: originalDetail.id, viewInstanceId: originalDetail.viewInstanceId });
            expect(exportToolSchema).toHaveBeenCalledOnce();
            expect(enumerateRef).toHaveBeenCalledOnce();
            expect(enumerateContext).toHaveBeenCalledOnce();
            expect(Object.values(repaired.refs)[0]?.value).toEqual({ title: 'Original' });
            expect(repaired.viewContexts?.[originalDetail.id]).toEqual({ title: 'Original' });
            expect(record?.value).toEqual({ title: 'Original' });
        } finally { await run.close(); }
    });

    it('selects array elements from each Ref as registered, even within one builder', async () => {
        const Detail = defineViewType<{ version: string }>()({
            name: 'Detail', multiplicity: 'multiple',
            tools: { read: { description: 'Read the original version', execute: ({ context }) => ({ success: true, data: context }) } },
        });
        const rows = ['A', 'B'];
        const options = { scope: 'public', schema: { type: 'array', items: { type: 'string' } } } as const;
        const context = { version: 'v1' };
        const prebuilt = Detail.frame(({ ref }) => {
            const selected = ref('rows', rows, options);
            rows.pop();
            return { key: 'original', body: selected.link('B', 1), context };
        });
        rows.unshift('B');
        context.version = 'v2';
        const run = bind();
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                app.defineViewTypes([Detail]);
                const result = app.publish(() => {
                    const second = Detail.frame(({ ref }) => ({
                        key: 'second', body: ref('rows', rows, options).link('B', 0), context,
                    }));
                    rows.reverse();
                    context.version = 'v3';
                    const third = Detail.frame(({ ref }) => ({
                        key: 'third', body: ref('rows', rows, options).link('A', 0), context,
                    }));
                    return [prebuilt, second, third];
                });
                expect(result.ok).toBe(true);
            } }));
            const draft = draftOf(run);
            expect(draft.views.map(view => view.body)).toEqual(['[B](rows[1])', '[B](rows[0])', '[A](rows[0])']);
            expect(Object.values(draft.refs).map(ref => ref.value)).toEqual([['A', 'B'], ['B', 'A'], ['A', 'B']]);
            const [view] = draft.views;
            expect(Object.values(draft.viewContexts ?? {})).toEqual([{ version: 'v1' }, { version: 'v2' }, { version: 'v3' }]);
            expect(await run.invokeTool(draft.tools[view!.toolIds[0]!]!, {
                viewId: view!.id, viewInstanceId: view!.viewInstanceId,
            }, {}, draft.viewContexts?.[view!.id])).toMatchObject({ status: 'completed', result: { data: { version: 'v1' } } });
        } finally { await run.close(); }
    });

    it.each(['refs', 'pages'] as const)('bounds early copies across all %s in one builder', async mode => {
        const Page = defineViewType<{ note: string }>()({
            name: 'Page', multiplicity: 'multiple', onClose: { execute: () => ({ success: true }) },
        });
        const value = 'x'.repeat(8 * 1024 * 1024);
        const options = { scope: 'private', schema: { type: 'string' } } as const;
        let attempted = 0;
        const run = bind();
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                app.defineViewTypes([Page]);
                const small = Page.frame({ key: 'small', body: 'Small page', context: { note: '' } });
                const result = app.publish(() => Array.from({ length: mode === 'pages' ? 100 : 1 }, (_, index) =>
                    Page.frame(({ ref }) => {
                        if (mode === 'refs') {
                            for (; attempted < 100; attempted++) ref('r' + attempted, value, options);
                        } else attempted++;
                        return { key: String(index), body: 'Large page', context: { note: value } };
                    })));
                expect(result).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY' } });
                expect(attempted).toBe(mode === 'refs' ? 5 : 6);
                const retried = app.publish(() => [small]);
                expect(retried.ok && retried.viewId(Page, 'small')).toBe('Page_1');
            } }));
            expect(draftOf(run).views[0]?.body).toBe('Small page');
        } finally { await run.close(); }
    });

    it('shares early Ref and Context capture across registered SDK components', async () => {
        vi.resetModules();
        const component = await import('../index.js');
        expect(component.defineViewType).not.toBe(defineViewType);
        const Local = defineViewType<{ note: string }>()({
            name: 'Local', multiplicity: 'single', onClose: { execute: () => ({ success: true }) },
        });
        const Foreign = component.defineViewType({ name: 'Foreign', multiplicity: 'multiple' });
        const prebuilt = Foreign.frame({ key: 'existing', body: 'Existing page' });
        const note = 'x'.repeat(25 * 1024 * 1024);
        const madeRef = vi.fn();
        const run = bind();
        let author!: AppAuthorContext;
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                author = app;
                app.defineViewTypes([Local, Foreign]);
                expect(app.publish(() => [prebuilt]).ok).toBe(true);
            } }));
            const original = draftOf(run).views[0];
            const result = author.publish(() => [
                Local.frame({ body: 'Large Context', context: { note } }),
                Foreign.frame(({ ref }) => {
                    ref('large', note, { scope: 'private', schema: { type: 'string' } });
                    madeRef();
                    return { key: 'replacement', body: 'Large Ref' };
                }),
            ]);
            expect(result).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY', path: 'Ref large.value' } });
            expect(madeRef).not.toHaveBeenCalled();
            expect(author.publish(() => [prebuilt]).ok).toBe(true);
            expect(draftOf(run).views).toEqual([original]);
        } finally { await run.close(); }
    });

    it('revokes the copy function and restores every scope when a restoration fails', () => {
        const errors = { build: new Error('build failed'), restore: new Error('restore failed') };
        const left = vi.fn();
        let retained!: FrameCopier;
        const scopes = new Set([
            (copy: FrameCopier) => { retained = copy; return left; },
            () => () => { throw errors.restore; },
        ]);
        const copier = Object.assign(vi.fn(() => null), { reserveNodes: vi.fn() });
        expect(() => capturePublication(scopes, () => {
            expect(retained).not.toHaveProperty('reserveNodes');
            expect(retained({}, '$.test')).toBeNull();
            throw errors.build;
        }, copier)).toThrow(errors.build);
        expect(left).toHaveBeenCalledOnce();
        expect(() => retained({}, '$.test')).toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID' }));
        expect(copier).toHaveBeenCalledOnce();
        expect(() => capturePublication(scopes, () => [], copier)).toThrow(errors.restore);
        expect(left).toHaveBeenCalledTimes(2);
    });

    it('isolates nested publications and restores the outer capture budget', async () => {
        const Page = defineViewType<{ note: string }>()({
            name: 'Page', multiplicity: 'single', onClose: { execute: () => ({ success: true }) },
        });
        const note = 'x'.repeat(25 * 1024 * 1024);
        const large = () => Page.frame({ body: 'Large', context: { note } });
        const small = () => Page.frame({ body: 'Small', context: { note: '' } });
        const inner = bind();
        const outer = bind();
        let publishInner!: AppAuthorContext['publish'];
        let innerResult: ReturnType<AppAuthorContext['publish']> | undefined;
        try {
            await inner.open(createApp({ app_name: 'inner', initialize(app) {
                app.defineViewTypes([Page]);
                publishInner = app.publish;
                expect(app.publish(() => [small()]).ok).toBe(true);
            } }));
            await outer.open(createApp({ app_name: 'outer', initialize(app) {
                app.defineViewTypes([Page]);
                const result = app.publish(() => {
                    const first = large();
                    innerResult = publishInner(() => [large()]);
                    large();
                    return [first];
                });
                expect(result).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY', path: '$.frame.context' } });
                expect(app.publish(() => [small()]).ok).toBe(true);
            } }));
            expect(innerResult).toMatchObject({ ok: true });
            expect(draftOf(outer).views[0]?.body).toBe('Small');
        } finally { await Promise.all([inner.close(), outer.close()]); }
    });

    it('counts a reused value at each occurrence and at its final Frame depth', async () => {
        const Page = defineViewType<{ data: string }>()({
            name: 'Page', multiplicity: 'multiple', onClose: { execute: () => ({ success: true }) },
        });
        const run = bind();
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                app.defineViewTypes([Page]);
                const repeated = app.publish(() => {
                    const frame = Page.frame({ key: 'large', body: 'Large', context: { data: 'x'.repeat(8 * 1024 * 1024) } });
                    return Array.from({ length: 7 }, (_, index) => ({ ...frame, key: String(index) }));
                });
                expect(repeated).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY', path: '$.views[5].context' } });
                let nested: object = {};
                for (let i = 0; i < 159; i++) nested = { entry: nested };
                const tooDeep = app.publish(() => [Page.frame(({ ref }) => {
                    ref('detail', nested, { scope: 'private', schema: { type: 'object' } });
                    return { key: 'deep', body: 'Deep', context: { data: '' } };
                })]);
                expect(tooDeep).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_SERIALIZATION_ERROR',
                    path: expect.stringContaining('$.views[0].refs') } });
                const healthy = app.publish(() => [Page.frame({ key: 'first', body: 'Ready', context: { data: '' } })]);
                expect(healthy.ok && healthy.viewId(Page, 'first')).toBe('Page_1');
            } }));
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
        const page = Directory, guide = Guide;
        const run = bind();
        try {
            await run.open(createApp({ app_name: 'files', initialize(app) {
                app.defineViewTypes([Directory, Guide]);
                for (const options of [{ id: 'other' }, { idPrefix: 'other' }, { region: 'static' }]) {
                    expect(app.publish(() => [Directory.frame({ body: '', ...options } as never)]).ok).toBe(false);
                }
                for (const data of [{ body: 'wrong' }, { name: 'wrong' }, { refs: [] }, { context: {} }, undefined, () => ({ body: 'wrong' })]) {
                    expect(app.publish(() => [(guide.frame as (...args: unknown[]) => SDK.ViewFrame)(data)]).ok).toBe(false);
                }
                for (const extra of [{ context: {} }, { context: undefined }, { refs: [] }, { bindingKey: 'old' }, { name: null }]) {
                    const output = { body: '', ...extra };
                    expect(app.publish(() => [page.frame(output as never)]).ok).toBe(false);
                    expect(app.publish(() => [page.frame((() => output) as never)]).ok).toBe(false);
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
            } }));
            expect(draftOf(run).views).toMatchObject([
                { body: '', viewInstanceId: 'm:1' }, { body: '# Fixed guide', viewInstanceId: 'm:2' },
            ]);
        } finally { await run.close(); }
    });
});
