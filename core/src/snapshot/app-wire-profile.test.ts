import { describe, expect, it, vi } from 'vitest';
import { AppProducer } from '../projection/coordinator.js';
import { appWireFrame, APP_WIRE_FRAME_LIMITS, APP_WIRE_VIEW_TYPES_LIMITS, checkAppWireProfile } from './app-wire-profile.js';
import { checkWireJson, JsonCopyLimitError, measureWireJson } from './json.js';
import { createSnapshotCore } from './store.js';

const mib = 1024 * 1024;
const schema = { type: 'object', properties: {}, additionalProperties: false } as const;
const page = (body: string, key = 'original') => ({ type: 'Page', body, key, refs: [] });
const definitions = [{ name: 'Page', multiplicity: 'multiple' as const, idPrefix: 'page', contextual: false, tools: [] }];

describe('default App wire profile, separate from local capture and storage', () => {
    it.each([['frame', APP_WIRE_FRAME_LIMITS], ['draft', APP_WIRE_FRAME_LIMITS], ['viewTypes', APP_WIRE_VIEW_TYPES_LIMITS]] as const)(
        'checks exact encoded bytes, nodes and depth independently for %s', (role, limits) => {
            const b = limits.maxCanonicalBytes;
            expect(() => checkAppWireProfile('x'.repeat(b - 2), role)).not.toThrow();
            expect(() => checkAppWireProfile('x'.repeat(b - 1), role)).toThrow(expect.objectContaining({
                code: 'SNAPSHOT_CAPACITY', message: expect.stringContaining('limit ' + b + ' UTF-8 bytes'),
            }));
            const dense = Array.from({ length: limits.maxNodes - 1 }, () => null);
            expect(() => checkAppWireProfile(dense, role)).not.toThrow();
            dense.push(null);
            expect(() => checkAppWireProfile(dense, role)).toThrow(expect.objectContaining({
                code: 'SNAPSHOT_CAPACITY', message: expect.stringContaining('limit ' + limits.maxNodes + ' nodes'),
            }));
            let nested: unknown = null;
            for (let i = 0; i < limits.maxDepth; i++) nested = [nested];
            expect(() => checkAppWireProfile(nested, role)).not.toThrow();
            expect(() => checkAppWireProfile([nested], role)).toThrow(expect.objectContaining({
                code: 'SNAPSHOT_CAPACITY', message: expect.stringContaining('limit ' + limits.maxDepth + ' levels'),
            }));
        });

    it('stops the UTF-8 scan at the first exceeded boundary, without examining later data', () => {
        const value = '汉'.repeat(1000);
        const original = String.prototype.charCodeAt;
        let units = 0, visited = false;
        const spy = vi.spyOn(String.prototype, 'charCodeAt').mockImplementation(function (this: string, index: number) {
            if (String(this) === value) units++;
            return original.call(this, index);
        });
        const later = new Proxy({}, { ownKeys() { visited = true; return []; } });
        try {
            expect(() => checkWireJson([value, later], { maxDepth: 16, maxNodes: 100, maxCanonicalBytes: 1200, capacityLabel: 'test frame' }))
                .toThrow(expect.objectContaining({ limit: 'bytes', message: expect.stringContaining('required >= 1201') }));
        } finally { spy.mockRestore(); }
        expect(units).toBeGreaterThan(0);
        expect(units).toBeLessThan(value.length);
        expect(visited).toBe(false);
        expect(() => checkWireJson('abcd', { maxDepth: 4, maxNodes: 4, maxCanonicalBytes: 5 }))
            .toThrow(new JsonCopyLimitError('bytes', '$', 'Encoded JSON exceeds the byte limit'));
    });

    it('preserves CE-6 local Core publication (21,000,000 wire body bytes) and refuses it for a wire-bound producer', () => {
        const identity = { appId: 'local_core', instanceId: 'run' };
        const local = new AppProducer(identity.appId, identity.instanceId);
        const wire = new AppProducer(identity.appId, identity.instanceId, { wireProfile: true });
        const core = createSnapshotCore(identity);
        const body = '汉'.repeat(7_000_000);
        try {
            local.defineViewTypes(definitions); wire.defineViewTypes(definitions);
            expect(local.commit(() => ({ views: [page(body)] })).ok).toBe(true);
            expect(local.publishTo(core.committer, { includeViewTypes: true }).status).toBe('published');
            expect(core.store.inspect().currentBytes).toBeLessThan(64 * mib);
            expect(wire.commit(() => ({ views: [page(body)] }))).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY' } });
            expect(wire.token().epoch).toBe(1);
            expect(wire.commit(() => ({ views: [page('ready')] }))).toMatchObject({ ok: true });
            expect(wire.nextPublication()).toMatchObject({ draft: { sourceEpoch: 2, views: [{ id: 'page_1', viewInstanceId: 'm:1' }] } });
        } finally { local.close(); wire.close(); core.lifecycle.dispose(); }
    }, 15000);

    it('checks CE-7 expanded routes before installing prospective openings, including repeated aliases', () => {
        const type = 'T'.repeat(512);
        const p = new AppProducer('route_app', 'run', { wireProfile: true });
        const core = createSnapshotCore({ appId: 'route_app', instanceId: 'run' });
        const tools = Array.from({ length: 100 }, (_, i) => ({ name: 't' + i, description: 'Read', inputSchema: schema, execute: () => ({ success: true as const }) }));
        const build = (count: number) => () => ({ views: Array.from({ length: count }, (_, i) => ({ type, key: String(i), body: 'b', refs: [] })) });
        try {
            p.defineViewTypes([{ name: type, multiplicity: 'multiple', idPrefix: 'p', contextual: false, tools }]);
            expect(p.commit(build(175)).ok).toBe(true);
            const first = p.nextPublication({ includeViewTypes: true });
            if (!('draft' in first)) throw Error(first.failure.issue.message);
            expect(measureWireJson(first.draft, APP_WIRE_FRAME_LIMITS)).toBeGreaterThan(8 * mib);
            expect(measureWireJson(appWireFrame(first.draft), APP_WIRE_FRAME_LIMITS)).toBeLessThan(mib);
            expect(p.publishTo(core.committer, { includeViewTypes: true }).status).toBe('published');
            const rejected = p.commit(build(800));
            expect(rejected).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY', message: expect.stringContaining('App wire draft') } });
            expect(p.token().epoch).toBe(2);
            expect(p.commit(build(176)).ok).toBe(true);
            expect(p.nextPublication()).toMatchObject({ draft: { sourceEpoch: 3 } });
            expect(p.readViewId(type, '175')).toBe('p_176');
            expect(p.publishTo(core.committer).status).toBe('published');
        } finally { p.close(); core.lifecycle.dispose(); }
    }, 15000);

    it('rejects the complete declaration transaction and can register a different legal table afterwards', () => {
        const p = new AppProducer('app', 'run', { wireProfile: true });
        try {
            expect(() => p.defineViewTypes([{ name: 'TooLarge', staticText: 'x'.repeat(4 * mib) }, ...definitions]))
                .toThrow(expect.objectContaining({ code: 'SNAPSHOT_CAPACITY', message: expect.stringContaining('limit 2097152 UTF-8 bytes') }));
            expect(p.token().epoch).toBe(0);
            expect(p.commit(() => ({ views: [{ type: 'TooLarge' }] })).ok).toBe(false);
            p.defineViewTypes([{ name: 'Guide', staticText: 'x'.repeat(2 * mib - 4096) }, ...definitions]);
            expect(p.commit(() => ({ views: [{ type: 'Guide' }, page('ready')] })).ok).toBe(true);
            expect(p.nextPublication({ includeViewTypes: true })).toMatchObject({
                draft: { sourceEpoch: 2, views: [{ viewInstanceId: 'm:1' }, { viewInstanceId: 'm:2' }] },
                viewTypes: [{ name: 'Guide' }, { name: 'Page' }],
            });
        } finally { p.close(); }
    });

    it('does not expose private Context keys, values or path suffixes on profile rejection', () => {
        const p = new AppProducer('app', 'run', { wireProfile: true });
        p.defineViewTypes([{ name: 'Page', multiplicity: 'single', contextual: true, tools: [] }]);
        const secret = 'PRIVATE_CONTEXT_VALUE';
        const key = 'PRIVATE_CONTEXT_KEY';
        try {
            const r = p.commit(() => ({ views: [{ type: 'Page', body: '', refs: [], context: { [key]: secret + '汉'.repeat(4_000_000) } }] }));
            expect(r).toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_CAPACITY', path: '$.viewContexts',
                message: expect.stringContaining('limit 10485760 UTF-8 bytes') } });
            expect(JSON.stringify(r)).not.toContain(key);
            expect(JSON.stringify(r)).not.toContain(secret);
            expect(p.token().epoch).toBe(1);
        } finally { p.close(); }
    });
});
