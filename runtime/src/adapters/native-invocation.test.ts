import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createAppId } from '../spi/core/id-factory.js';
import { routeBusinessInvocation } from './native-invocation.js';

const { nativeRefEncoding } = JSON.parse(readFileSync(new URL('../../examples/stdio-v6-vectors.json', import.meta.url), 'utf8'));

it.each(nativeRefEncoding)('decodes Native wire input for $name', ({ wire, args, refSlots }) => {
    const appId = createAppId('notes');
    const route = { appId, instanceId: 'instance', toolId: 'edit', multiplicity: 'single' as const, views: new Set(['page']) };
    expect(routeBusinessInvocation(route, wire, 'call', { kind: 'native' })).toEqual({ status: 'ready', invocation: {
        kind: 'tool', appId, toolId: 'edit', invocationId: 'call', args, ...(refSlots ? { refSlots } : {}),
    } });
    expect(routeBusinessInvocation(route, wire, 'call', { kind: 'ptc' })).toEqual({ status: 'ready', invocation: {
        kind: 'tool', appId, toolId: 'edit', invocationId: 'call', args: wire,
    } });
});
