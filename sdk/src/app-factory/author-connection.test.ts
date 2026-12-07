import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createApp, defineViewType, type AppAuthorContext, type AppExecutionDiagnostic, type ToolResult } from '../index.js';
import type { JsonObject } from '@aotui/core';

const hello = { type: 'hello', protocol: 'aotui-app', major: 9, capabilities: ['attention'], requires: [] };
const identity = { appId: 'files', instanceId: 'instance' };

function connect(factory: ReturnType<typeof createApp>) {
    const received: JsonObject[] = [];
    const receive = factory.connect(packet => received.push(packet));
    const request = async (type: string, fields: JsonObject = {}) => {
        const id = type + '-' + sequence++;
        receive({ type, id, ...fields });
        await vi.waitFor(() => expect(received.some(packet => packet.id === id)).toBe(true));
        return received.find(packet => packet.id === id)!;
    };
    let sequence = 0;
    return { received, receive, request };
}

const initialization = { ...identity, desktopId: 'desktop', name: 'files', toolsEnabled: true, capabilities: ['attention'] };

describe('SDK author connection', () => {
    it('validates both sides of the handshake before initialization and treats author exceptions as open failures', async () => {
        const initialize = vi.fn(() => { throw Object.assign(new Error('Cannot start'), { code: 'FORGED_CODE', path: 'setup' }); });
        const factory = createApp({ app_name: 'files', initialize });
        for (const [offer, negotiated, code] of [
            [{ ...hello, major: hello.major + 1 }, ['attention'], 'PROTOCOL_UNSUPPORTED'],
            [{ ...hello, capabilities: ['attention', 'attention'] }, ['attention'], 'APP_PROTOCOL_INVALID'],
            [{ ...hello, capabilities: ['future'], requires: ['future'] }, [], 'CAPABILITY_REQUIRED'],
            [hello, [], 'APP_PROTOCOL_INVALID'],
        ] as const) {
            const channel = connect(factory);
            channel.receive(offer);
            expect(channel.received).toEqual([hello]);
            expect(await channel.request('initialize', { ...initialization, capabilities: negotiated })).toMatchObject({
                status: 'failed', issue: { code },
            });
        }
        expect(initialize).not.toHaveBeenCalled();
        const channel = connect(factory);
        channel.receive(hello);
        expect(await channel.request('initialize', initialization)).toMatchObject({ status: 'ready' });
        expect(await channel.request('open')).toMatchObject({
            status: 'failed', issue: { code: 'E_OPEN_FAILED', message: 'Cannot start', path: 'setup' },
        });
        expect(await channel.request('close')).toMatchObject({ status: 'done', cleanup: { status: 'not-required' } });
    });

    it('keeps exact accepted keys local and validates the registered ViewType by reference', async () => {
        const List = defineViewType({ name: 'List', multiplicity: 'multiple', idPrefix: 'row' });
        const Detail = defineViewType({ name: 'Detail', multiplicity: 'single' });
        const Unregistered = defineViewType({ name: 'List', multiplicity: 'multiple', idPrefix: 'row' });
        let app!: AppAuthorContext;
        const initial = () => [List.frame({ key: ' a ', body: 'a' }), List.frame({ key: 'b', body: 'b' }), Detail.frame({ key: 'one', body: 'detail' })];
        const initialize = vi.fn((author: AppAuthorContext) => {
            app = author;
            app.defineViewTypes([List, Detail]);
            expect(app.publish(initial).ok).toBe(true);
        });
        const channel = connect(createApp({ app_name: 'files', initialize }));
        channel.receive(hello);
        expect(channel.received).toEqual([hello]);
        expect(await channel.request('initialize', initialization)).toMatchObject({ status: 'ready' });
        expect(initialize).not.toHaveBeenCalled();
        expect(await channel.request('open')).toMatchObject({ status: 'done', frame: { sourceEpoch: 1, views: [
            { id: 'row_1', viewInstanceId: 'm:1' }, { id: 'row_2', viewInstanceId: 'm:2' }, { id: 'Detail', viewInstanceId: 'm:3' },
        ] } });
        const saved = app.publish(() => initial().reverse());
        expect(saved.ok && saved.viewId(List, ' a ')).toBe('row_1');
        expect(app.readViewId(List, 'a')).toBeUndefined();
        expect(app.readViewId(Detail)).toBeUndefined();

        expect(app.publish(() => [...initial(), List.frame({ key: 'b', body: 'repeat' })]).ok).toBe(false);
        expect(app.readViewId(List, 'b')).toBeUndefined();
        expect(await channel.request('observe')).toMatchObject({ status: 'projection_failed', sourceEpoch: 3 });
        expect(app.publish(() => [Unregistered.frame({ key: 'b', body: 'foreign' })])).toMatchObject({
            ok: false, issue: { code: 'VIEW_TYPE_INVALID' },
        });
        expect(() => app.readViewId(Unregistered, 'b')).toThrow();

        expect(app.publish(() => [initial()[0]!, Detail.frame({ key: 'two', body: 'new detail' })]).ok).toBe(true);
        expect(app.publish(initial).ok).toBe(true);
        expect(app.readViewId(List, 'b')).toBe('row_5');
        expect(saved.ok && saved.viewId(List, 'b')).toBe('row_2');
        expect(saved.ok && saved.viewId(Detail, 'one')).toBe('Detail');
        expect(await channel.request('observe')).toMatchObject({ status: 'done', frame: { sourceEpoch: 6, views: [
            { id: 'row_1', viewInstanceId: 'm:1' }, { id: 'row_5', viewInstanceId: 'm:5' }, { id: 'Detail', viewInstanceId: 'm:6' },
        ] } });
        expect(JSON.stringify(channel.received)).not.toContain('"key"');
        expect(await channel.request('close')).toMatchObject({ status: 'done', cleanup: { status: 'not-required' } });
    });

    it('sends well-formed open diagnostics at Unicode truncation boundaries', async () => {
        const channel = connect(createApp({ app_name: 'files', initialize() {
            throw new Error('\ud800' + 'x'.repeat(4094) + '😀');
        } }));
        channel.receive(hello);
        await channel.request('initialize', initialization);
        try {
            expect(await channel.request('open')).toMatchObject({
                status: 'failed', issue: { code: 'E_OPEN_FAILED', message: '\ufffd' + 'x'.repeat(4094) },
            });
        } finally { await channel.request('close'); }
    });

    it('keeps a prebuilt private Context copy exception out of the open reply', async () => {
        const Page = defineViewType<{ value: string }>()({
            name: 'Page', multiplicity: 'single', onClose: { execute: () => ({ success: true }) },
        });
        const channel = connect(createApp({ app_name: 'files', initialize(app) {
            app.defineViewTypes([Page]);
            Page.frame({ body: 'Private page', context: new Proxy({ value: 'private' }, {
                ownKeys() { throw new Error('PRIVATE_CONTEXT_DETAILS'); },
            }) });
        } }));
        channel.receive(hello);
        await channel.request('initialize', initialization);
        try {
            const reply = await channel.request('open');
            expect(reply).toMatchObject({ status: 'failed', issue: { code: 'SNAPSHOT_SERIALIZATION_ERROR', path: '$.frame.context' } });
            expect(JSON.stringify(reply)).not.toContain('PRIVATE_CONTEXT_DETAILS');
        } finally { await channel.request('close'); }
    });

    it('can send the same committed frame after a single oversized reply envelope', async () => {
        const Panel = defineViewType({ name: 'Panel', multiplicity: 'single' });
        let app!: AppAuthorContext;
        const channel = connect(createApp({ app_name: 'files', initialize(author) {
            app = author;
            app.defineViewTypes([Panel]);
            expect(app.publish(() => [Panel.frame({ body: 'Ready' })]).ok).toBe(true);
        } }));
        channel.receive(hello);
        await channel.request('initialize', initialization);
        expect(await channel.request('open')).toMatchObject({ status: 'done' });
        try {
            const body = 'x'.repeat(10 * 1024 * 1024 - 2048);
            expect(app.publish(() => [Panel.frame({ body })]).ok).toBe(true);
            const get = (id: string) => {
                channel.receive({ type: 'observe', id });
                return channel.received.at(-1);
            };
            const first = get('short-one');
            expect(first).toMatchObject({ status: 'done', frame: { sourceEpoch: 2 } });
            expect(get('long'.repeat(140 * 1024))).toMatchObject({
                status: 'failed', issue: { code: 'TRANSPORT_MESSAGE_TOO_LARGE' },
            });
            expect(get('short-two')).toMatchObject({ status: 'done', frame: first?.frame });
        } finally { await channel.request('close'); }
    });

    it('allows an entered initializer to register cleanup after stop and waits for it before close', async () => {
        let enter!: () => void, continueInitialization!: () => void;
        const entered = new Promise<void>(resolve => { enter = resolve; });
        const proceed = new Promise<void>(resolve => { continueInitialization = resolve; });
        const order: string[] = [];
        const channel = connect(createApp({ app_name: 'files', async initialize(app) {
            app.signal.addEventListener('abort', () => order.push('stop'), { once: true });
            enter();
            await proceed;
            order.push('finish');
            app.registerLifecycle({ close() { order.push('cleanup'); } });
        } }));
        channel.receive(hello);
        expect(await channel.request('initialize', initialization)).toMatchObject({ status: 'ready' });
        const opening = channel.request('open');
        await entered;
        const closing = channel.request('close');
        expect(order).toEqual(['stop']);
        continueInitialization();
        expect(await opening).toMatchObject({ status: 'failed', issue: { code: 'APP_STOPPED' } });
        expect(await closing).toMatchObject({ status: 'done', cleanup: { status: 'completed' } });
        expect(order).toEqual(['stop', 'finish', 'cleanup']);
    });

    it('waits for an entered handler, refuses new work after stop and cleans up once', async () => {
        const order: string[] = [];
        let unblock!: () => void;
        const blocked = new Promise<void>(resolve => { unblock = resolve; });
        const channel = connect(createApp({ app_name: 'files', initialize(app) {
            const Detail = defineViewType<{ path: string }>()({ name: 'Detail', multiplicity: 'single', tools: {
                read: { description: 'Read the original path', enabled: ({ context }) => context.path === 'old',
                    async execute({ context }) {
                        order.push('entered');
                        await blocked;
                        order.push(context.path);
                        return { success: true };
                    } },
            } });
            app.defineViewTypes([Detail]);
            app.registerLifecycle({ close() { order.push('cleanup'); } });
            app.signal.addEventListener('abort', () => order.push('stopped'), { once: true });
            const opened = app.publish(() => [Detail.frame({ body: 'detail', context: { path: 'old' } })]);
            expect(opened.ok).toBe(true);
        } }));
        channel.receive(hello);
        expect(await channel.request('initialize', initialization)).toMatchObject({ status: 'ready' });
        const invoke = { ...identity, viewId: 'Detail', viewInstanceId: 'm:1', viewType: 'Detail',
            operation: 'tool', tool: 'read', input: {}, context: { path: 'old' } };
        expect(await channel.request('invoke', invoke)).toMatchObject({ status: 'tool', terminal: { status: 'rejected' } });
        expect(await channel.request('open')).toMatchObject({ status: 'done' });
        const running = channel.request('invoke', invoke);
        await vi.waitFor(() => expect(order).toEqual(['entered']));
        expect(await channel.request('stop')).toMatchObject({ status: 'done' });
        const closing = channel.request('close');
        expect(await channel.request('invoke', invoke)).toMatchObject({ status: 'tool', terminal: { status: 'rejected' } });
        expect(order).toEqual(['entered', 'stopped']);
        unblock();
        expect(await running).toMatchObject({ status: 'tool', terminal: { status: 'completed' } });
        expect(await closing).toMatchObject({ status: 'done', cleanup: { status: 'completed' } });
        expect(await channel.request('close')).toMatchObject({ status: 'done', cleanup: { status: 'completed' } });
        expect(order).toEqual(['entered', 'stopped', 'old', 'cleanup']);
    });

    it('delivers bounded instance-owned execution diagnostics via registerLifecycle without leaking secrets, retrying side effects, or blocking business slots', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'aotui-lt08-'));
        const output = join(folder, 'notes.txt');
        const diagnostics: AppExecutionDiagnostic[] = [];
        const saveError = new Error('author-fixture-private-save');
        const closeViewError = new Error('author-fixture-private-view-close');
        const cleanupError = new Error('author-fixture-private-cleanup');
        const note = (name: string) => appendFile(output, name + '\n');
        try {
            const channel = connect(createApp({ app_name: 'files', initialize(app) {
                const Notes = defineViewType({
                    name: 'Notes',
                    multiplicity: 'single',
                    tools: {
                        save: { description: 'Save a note', async execute() {
                            await note('save');
                            throw saveError;
                        } },
                        rename: { description: 'Rename a note', async execute() {
                            await note('rename');
                            return { success: true, data: 'author-fixture-private-data' } as unknown as ToolResult;
                        } },
                        rejectBusiness: { description: 'Legal business failure', async execute() {
                            await note('rejectBusiness');
                            return { success: false, error: { code: 'E_CONFLICT', message: 'Already exists' } };
                        } },
                        verify: { description: 'Verify a note', async execute() {
                            await note('verify');
                            return { success: true, data: { saved: true } };
                        } },
                    },
                    onClose: { async execute() {
                        await note('closeView');
                        throw closeViewError;
                    } },
                });
                app.defineViewTypes([Notes]);
                app.registerLifecycle({
                    async close() {
                        await note('appClose');
                        throw cleanupError;
                    },
                    onDiagnostic(diagnostic) { diagnostics.push(diagnostic); },
                });
                expect(app.publish(() => [Notes.frame({ body: 'Sample notes' })]).ok).toBe(true);
            } }));
            channel.receive(hello);
            expect(await channel.request('initialize', initialization)).toMatchObject({ status: 'ready' });
            const opened = await channel.request('open');
            expect(opened).toMatchObject({ status: 'done' });
            const [view] = (opened.frame as { views: Array<{ id: string; type: string; viewInstanceId: string }> }).views;
            const target = { ...identity, viewId: view!.id, viewInstanceId: view!.viewInstanceId, viewType: view!.type };

            const saveReply = await channel.request('invoke', { ...target, operation: 'tool', tool: 'save', input: {} });
            const renameReply = await channel.request('invoke', { ...target, operation: 'tool', tool: 'rename', input: {} });
            const bizReply = await channel.request('invoke', { ...target, operation: 'tool', tool: 'rejectBusiness', input: {} });
            const verifyReply = await channel.request('invoke', { ...target, operation: 'tool', tool: 'verify', input: {} });
            const closeViewReply = await channel.request('invoke', { ...target, operation: 'closeView' });
            expect(saveReply).toMatchObject({ status: 'tool', terminal: { status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } } });
            expect(renameReply).toMatchObject({ status: 'tool', terminal: { status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } } });
            expect(bizReply).toMatchObject({ status: 'tool', terminal: { status: 'completed', result: { success: false, error: { code: 'E_CONFLICT' } } } });
            expect(verifyReply).toMatchObject({ status: 'tool', terminal: { status: 'completed', result: { success: true, data: { saved: true } } } });
            expect(closeViewReply).toMatchObject({ status: 'tool', terminal: { status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } } });

            expect(await channel.request('stop')).toMatchObject({ status: 'done' });
            const closeReply = await channel.request('close');
            expect(closeReply).toMatchObject({
                status: 'failed',
                issue: { code: 'APP_CLEANUP_FAILED', message: 'The App close callback failed.' },
                cleanup: { status: 'failed', issue: { code: 'APP_CLEANUP_FAILED' } },
            });
            // Repeated close returns the memoized cleanup without re-running close() or re-reporting diagnostics.
            expect(await channel.request('close')).toEqual({ ...closeReply, id: expect.any(String) });

            expect(JSON.stringify(channel.received)).not.toContain('author-fixture-private');
            expect(JSON.stringify(diagnostics)).not.toContain('author-fixture-private');
            expect(await readFile(output, 'utf8')).toBe('save\nrename\nrejectBusiness\nverify\ncloseView\nappClose\n');

            expect(diagnostics).toEqual([
                { phase: 'tool', code: 'TOOL_EXECUTION_THREW', viewType: 'Notes', viewId: 'Notes', tool: 'save',
                    message: 'Tool handler threw an error; final business outcome is unknown.' },
                { phase: 'tool', code: 'TOOL_RESULT_INVALID', viewType: 'Notes', viewId: 'Notes', tool: 'rename', path: '$.result.data',
                    message: 'Expected ToolResult.data to be a JSON object.' },
                { phase: 'closeView', code: 'VIEW_CLOSE_THREW', viewType: 'Notes', viewId: 'Notes',
                    message: 'View close handler threw an error; final business outcome is unknown.' },
                { phase: 'close', code: 'APP_CLEANUP_FAILED', message: 'App close callback threw an error.' },
            ]);
            expect(diagnostics[0]!.cause).toBe(saveError);
            expect(diagnostics[1]!.cause).toBeUndefined();
            expect(diagnostics[2]!.cause).toBe(closeViewError);
            expect(diagnostics[3]!.cause).toBe(cleanupError);
            expect(diagnostics.every(d => Object.isFrozen(d) && !Object.keys(d).includes('cause'))).toBe(true);
        } finally {
            await rm(folder, { recursive: true, force: true });
        }
    });

    it('isolates throwing, rejecting, and never-settling onDiagnostic observers and releases the slot and callback cleanly', async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            for (const mode of ['throw', 'reject', 'pending'] as const) {
                let calls = 0;
                const channel = connect(createApp({ app_name: 'files', initialize(app) {
                    const Panel = defineViewType({
                        name: 'Panel',
                        multiplicity: 'single',
                        tools: {
                            boom: { description: 'Throws', execute() { throw new Error('boom-secret'); } },
                            ok: { description: 'Succeeds', execute() { return { success: true, data: { ok: true } }; } },
                        },
                    });
                    app.defineViewTypes([Panel]);
                    app.registerLifecycle({
                        onDiagnostic() {
                            calls++;
                            if (mode === 'throw') throw new Error('observer-throw');
                            if (mode === 'reject') return Promise.reject(new Error('observer-reject')) as unknown as void;
                            return new Promise<void>(() => {}) as unknown as void;
                        },
                    });
                    expect(app.publish(() => [Panel.frame({ body: 'Ready' })]).ok).toBe(true);
                } }));
                channel.receive(hello);
                expect(await channel.request('initialize', initialization)).toMatchObject({ status: 'ready' });
                const opened = await channel.request('open');
                const [view] = (opened.frame as { views: Array<{ id: string; type: string; viewInstanceId: string }> }).views;
                const target = { ...identity, viewId: view!.id, viewInstanceId: view!.viewInstanceId, viewType: view!.type };

                expect(await channel.request('invoke', { ...target, operation: 'tool', tool: 'boom', input: {} }))
                    .toMatchObject({ status: 'tool', terminal: { status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN' } } });
                // Even when onDiagnostic returns a never-settling Promise, the business slot is immediately available.
                expect(await channel.request('invoke', { ...target, operation: 'tool', tool: 'ok', input: {} }))
                    .toMatchObject({ status: 'tool', terminal: { status: 'completed', result: { success: true, data: { ok: true } } } });
                expect(calls).toBe(1);
                expect(await channel.request('close')).toMatchObject({ status: 'done', cleanup: { status: 'not-required' } });
            }
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('rejects non-function or accessor onDiagnostic in registerLifecycle without invoking getters', async () => {
        let reads = 0;
        const channel = connect(createApp({ app_name: 'files', initialize(app) {
            app.defineViewTypes([]);
            expect(() => app.registerLifecycle({ get onDiagnostic() { reads++; return () => {}; } }))
                .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: '$.lifecycle' }));
            expect(() => app.registerLifecycle({ onDiagnostic: 'invalid' as never }))
                .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: '$.lifecycle.onDiagnostic' }));
            app.registerLifecycle({ onDiagnostic() {} });
            expect(() => app.registerLifecycle({ onDiagnostic() {} }))
                .toThrow(expect.objectContaining({ code: 'APP_LIFECYCLE_REGISTRATION_CLOSED', path: '$.lifecycle' }));
            expect(app.publish(() => []).ok).toBe(true);
        } }));
        channel.receive(hello);
        expect(await channel.request('initialize', initialization)).toMatchObject({ status: 'ready' });
        expect(await channel.request('open')).toMatchObject({ status: 'done' });
        expect(reads).toBe(0);
        expect(await channel.request('close')).toMatchObject({ status: 'done', cleanup: { status: 'not-required' } });
    });

    it('preserves branded cross-copy SchemaExportError codes, rejects unbranded spoofing, and allows business view_id input', async () => {
        // Cross-copy branded SchemaExportError preserves stable code/path even when instanceof differs.
        const brandedChannel = connect(createApp({ app_name: 'files', initialize() {
            const crossCopy = Object.assign(new Error('TOOL_SCHEMA_UNSUPPORTED at $.properties.code.pattern: unsupported'), {
                [Symbol.for('@aotui/core/snapshot-data-error')]: true,
                code: 'TOOL_SCHEMA_UNSUPPORTED',
                path: '$.properties.code.pattern',
            });
            throw crossCopy;
        } }));
        brandedChannel.receive(hello);
        expect(await brandedChannel.request('initialize', initialization)).toMatchObject({ status: 'ready' });
        expect(await brandedChannel.request('open')).toMatchObject({
            status: 'failed',
            issue: { code: 'TOOL_SCHEMA_UNSUPPORTED', path: '$.properties.code.pattern' },
        });
        expect(await brandedChannel.request('close')).toMatchObject({ status: 'done', cleanup: { status: 'not-required' } });

        // Unbranded error carrying a framework code must stay E_OPEN_FAILED; private context subpaths are redacted.
        const spoofChannel = connect(createApp({ app_name: 'files', initialize() {
            throw Object.assign(new Error('ordinary author failure'), {
                code: 'TOOL_SCHEMA_UNSUPPORTED',
                path: '$.properties.code.pattern',
            });
        } }));
        spoofChannel.receive(hello);
        expect(await spoofChannel.request('initialize', initialization)).toMatchObject({ status: 'ready' });
        expect(await spoofChannel.request('open')).toMatchObject({
            status: 'failed',
            issue: { code: 'E_OPEN_FAILED', path: '$.properties.code.pattern' },
        });
        expect(await spoofChannel.request('close')).toMatchObject({ status: 'done', cleanup: { status: 'not-required' } });

        const contextChannel = connect(createApp({ app_name: 'files', initialize() {
            throw Object.assign(new Error('leaked secret'), {
                code: 'TOOL_SCHEMA_UNSUPPORTED',
                path: '$.views[0].context.secretToken',
            });
        } }));
        contextChannel.receive(hello);
        expect(await contextChannel.request('initialize', initialization)).toMatchObject({ status: 'ready' });
        const contextOpen = await contextChannel.request('open');
        expect(contextOpen).toMatchObject({
            status: 'failed',
            issue: { code: 'SNAPSHOT_INVALID', path: '$.views[0].context' },
        });
        expect(JSON.stringify(contextOpen)).not.toContain('secretToken');
        expect(await contextChannel.request('close')).toMatchObject({ status: 'done', cleanup: { status: 'not-required' } });

        // App v7 permits business view_id and args inside tool input without interfering with the receiving page.
        const receivedInputs: JsonObject[] = [];
        const channel = connect(createApp({ app_name: 'files', initialize(app) {
            const Doc = defineViewType({
                name: 'Doc', multiplicity: 'multiple', idPrefix: 'fd',
                tools: {
                    forward: {
                        description: 'Forward business view_id',
                        inputSchema: {
                            type: 'object',
                            properties: { view_id: { type: 'string' }, args: { type: 'array', items: { type: 'string' } } },
                            required: ['view_id', 'args'],
                            additionalProperties: false,
                        } as const,
                        execute({ input }) {
                            receivedInputs.push({ view_id: input.view_id, args: [...input.args] });
                            return { success: true, data: { remote: input.view_id, count: input.args.length } };
                        },
                    },
                },
            });
            app.defineViewTypes([Doc]);
            expect(app.publish(() => [Doc.frame({ key: 'one', body: 'One' }), Doc.frame({ key: 'two', body: 'Two' })]).ok).toBe(true);
        } }));
        channel.receive(hello);
        expect(await channel.request('initialize', initialization)).toMatchObject({ status: 'ready' });
        const opened = await channel.request('open');
        const views = (opened.frame as { views: Array<{ id: string; type: string; viewInstanceId: string }> }).views;
        const second = views[1]!;
        expect(await channel.request('invoke', {
            ...identity, viewId: second.id, viewInstanceId: second.viewInstanceId, viewType: second.type,
            operation: 'tool', tool: 'forward', input: { view_id: 'remote-17', args: ['a'] },
        })).toMatchObject({
            status: 'tool',
            terminal: { status: 'completed', result: { success: true, data: { remote: 'remote-17', count: 1 } } },
        });
        expect(receivedInputs).toEqual([{ view_id: 'remote-17', args: ['a'] }]);
        expect(await channel.request('close')).toMatchObject({ status: 'done', cleanup: { status: 'not-required' } });
    });

    it('handles conditional observe knownSourceEpoch and rejects invalid epoch fields (G4.2)', async () => {
        const Panel = defineViewType({ name: 'Panel', multiplicity: 'single' });
        let author!: AppAuthorContext;
        const channel = connect(createApp({ app_name: 'files', initialize(app) {
            author = app;
            app.defineViewTypes([Panel]);
            expect(app.publish(() => [Panel.frame({ body: 'v1' })]).ok).toBe(true);
        } }));
        channel.receive(hello);
        expect(await channel.request('initialize', initialization)).toMatchObject({ status: 'ready' });
        expect(await channel.request('open')).toMatchObject({ status: 'done', frame: { sourceEpoch: 1 } });
        try {
            expect(await channel.request('observe', { knownSourceEpoch: 1 })).toEqual({
                type: 'reply', id: expect.any(String), ...identity, status: 'unchanged', sourceEpoch: 1,
            });
            expect(await channel.request('observe', { knownSourceEpoch: 99 })).toMatchObject({
                status: 'done', frame: { sourceEpoch: 1 },
            });
            for (const bad of [0, -1, 1.5, '1', true, null]) {
                expect(await channel.request('observe', { knownSourceEpoch: bad as never })).toMatchObject({
                    status: 'failed', issue: { code: 'APP_PROTOCOL_INVALID' },
                });
            }
            expect(author.publish(() => [Panel.frame({ body: 'v2' })]).ok).toBe(true);
            expect(await channel.request('observe', { knownSourceEpoch: 1 })).toMatchObject({
                status: 'done', frame: { sourceEpoch: 2 },
            });
            expect(await channel.request('observe', { knownSourceEpoch: 2 })).toEqual({
                type: 'reply', id: expect.any(String), ...identity, status: 'unchanged', sourceEpoch: 2,
            });
        } finally {
            await channel.request('close');
        }
    });
});
