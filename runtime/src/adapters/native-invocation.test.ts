import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createAppId } from '../spi/core/id-factory.js';
import { routeBusinessInvocation } from './native-invocation.js';

const { nativeRefEncoding } = JSON.parse(readFileSync(new URL('../../examples/stdio-v8-vectors.json', import.meta.url), 'utf8')) as {
    nativeRefEncoding: Array<{
        name: string;
        multiplicity?: 'single' | 'multiple';
        viewId?: string;
        wire: { view_id?: string; args: Record<string, unknown> };
        args: Record<string, unknown>;
        refSlots?: Array<{ param: string; index?: number }>;
    }>;
};

it.each(nativeRefEncoding)('decodes Native wire envelope for $name', ({ multiplicity = 'single', viewId = 'page', wire, args, refSlots }) => {
    const appId = createAppId('notes');
    const route = { appId, instanceId: 'instance', toolId: 'edit', multiplicity, views: new Set([viewId]) };
    expect(routeBusinessInvocation(route, wire, 'call', { kind: 'native' })).toEqual({ status: 'ready', invocation: {
        kind: 'tool', appId, toolId: 'edit', viewId, invocationId: 'call', args, ...(refSlots ? { refSlots } : {}),
    } });
    expect(routeBusinessInvocation(route, wire, 'call', { kind: 'ptc' })).toEqual({ status: 'ready', invocation: {
        kind: 'tool', appId, toolId: 'edit', viewId, invocationId: 'call', args: wire.args,
    } });
});

it('rejects outer Ref routing, legacy flat arguments, extra outer fields, and single-instance view_id', () => {
    const appId = createAppId('notes');
    const single = { appId, instanceId: 'instance', toolId: 'edit', multiplicity: 'single' as const, views: new Set(['page']) };
    const multiple = { appId, instanceId: 'instance', toolId: 'edit', multiplicity: 'multiple' as const, views: new Set(['fd_2']) };

    expect(routeBusinessInvocation(multiple, { view_id: '$ref.notes.fd_2.id', args: {} }, 'c1', { kind: 'native' }))
        .toMatchObject({ status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS', path: '$.view_id' } });
    expect(routeBusinessInvocation(multiple, { view_id: 'fd_2', text: 'flat' }, 'c2', { kind: 'native' }))
        .toMatchObject({ status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS', path: '$.text' } });
    expect(routeBusinessInvocation(multiple, { view_id: 'fd_2' }, 'c3', { kind: 'native' }))
        .toMatchObject({ status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS', path: '$.args' } });
    expect(routeBusinessInvocation(single, { view_id: 'page', args: {} }, 'c4', { kind: 'native' }))
        .toMatchObject({ status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS', path: '$.view_id' } });
    expect(routeBusinessInvocation(single, { text: 'flat' }, 'c5', { kind: 'native' }))
        .toMatchObject({ status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS', path: '$.text' } });
    expect(routeBusinessInvocation(single, { args: ['not-object'] }, 'c6', { kind: 'native' }))
        .toMatchObject({ status: 'rejected', issue: { code: 'TOOL_INVALID_ARGS', path: '$.args' } });
    expect(routeBusinessInvocation(multiple, { view_id: 'fd_2', args: { view_id: 'remote-17', args: ['a'] } }, 'c7', { kind: 'native' }))
        .toEqual({ status: 'ready', invocation: {
            kind: 'tool', appId, toolId: 'edit', viewId: 'fd_2', invocationId: 'c7',
            args: { view_id: 'remote-17', args: ['a'] },
        } });
});
