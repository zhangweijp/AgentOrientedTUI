import { describe, expect, it, vi } from 'vitest';
import { createApp, defineViewType, type AppAuthorContext } from '../index.js';
import type { JsonObject } from '@aotui/core';

const hello = { type: 'hello', protocol: 'aotui-app', major: 5, capabilities: ['attention'], requires: [] };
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
            [{ ...hello, major: 4 }, ['attention'], 'PROTOCOL_UNSUPPORTED'],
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
        expect(await channel.request('observe')).toMatchObject({ status: 'failed' });
        expect(app.publish(() => [Unregistered.frame({ key: 'b', body: 'foreign' })])).toMatchObject({
            ok: false, issue: { code: 'VIEW_TYPE_INVALID' },
        });
        expect(() => app.readViewId(Unregistered, 'b')).toThrow();

        expect(app.publish(() => [initial()[0]!, Detail.frame({ key: 'two', body: 'new detail' })]).ok).toBe(true);
        expect(app.publish(initial).ok).toBe(true);
        expect(app.readViewId(List, 'b')).toBe('row_5');
        expect(saved.ok && saved.viewId(List, 'b')).toBe('row_2');
        expect(saved.ok && saved.viewId(Detail, 'one')).toBe('Detail');
        expect(await channel.request('observe')).toMatchObject({ status: 'done', frame: { sourceEpoch: 4, views: [
            { id: 'row_1', viewInstanceId: 'm:1' }, { id: 'row_5', viewInstanceId: 'm:5' }, { id: 'Detail', viewInstanceId: 'm:6' },
        ] } });
        expect(JSON.stringify(channel.received)).not.toContain('"key"');
        expect(await channel.request('close')).toMatchObject({ status: 'done', cleanup: { status: 'not-required' } });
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
});
