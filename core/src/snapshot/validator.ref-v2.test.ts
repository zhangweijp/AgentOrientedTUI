import { describe, expect, it } from 'vitest';
import { createSnapshotCore, parseRefAddress } from '../host.js';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator } from '../producer.js';
import { compileToolParameters } from '../tool/tool-parameters.js';
import { refKey } from './snapshot-support.js';
import { SNAPSHOT_SCHEMA_VERSION } from './types.js';
const c = compileToolParameters({ type: 'object', properties: { file: { 'x-aotui-ref-kind': 'File', 'x-aotui-ref-value': { type: 'object' } } }, required: ['file'], additionalProperties: true });if (!c.ok) throw Error('fixture');
describe('R01 qualified Ref Snapshot admission', () => {
    it.each(['valid', 'unknown-marker', 'malformed-profile', 'mutating'])('checks %s before publication', kind => {
        const core = createSnapshotCore({ appId: 'app', instanceId: 'run' });const id = JSON.stringify(['app', 'File', 'read']);
        const schema: any = JSON.parse(JSON.stringify(c.contract.schema));if (kind === 'unknown-marker') schema['x-aotui-parameter-contract'] = 'UNKNOWN';if (kind === 'malformed-profile') delete schema.additionalProperties;
        const result = core.committer.accept({ schemaVersion: SNAPSHOT_SCHEMA_VERSION, appId: 'app', instanceId: 'run', sourceEpoch: 1, capturedAt: 1,
            views: [{ toolIds: [id], canClose: false, id: 'aa', viewInstanceId: 'm:1', type: 'File', name: 'File', body: 'File' }], refs: {},
            tools: { [id]: { multiplicity: 'single', id, name: 'read', viewType: 'File',  description: 'Read', inputSchema: schema } } }, [{ name: 'File', multiplicity: 'single', contextual: false, hasClose: true, id: 'aa', tools: [{ name: 'read', description: 'Read', inputSchema: c.contract.schema }] }]);
        expect(result.status).toBe(kind === 'valid' || kind === 'mutating' ? 'published' : 'rejected');
    });

    it.each(['2fa', 'items[0]', 'items.value', '姓名', '$note'])('rejects a non-identifier Ref ID %s at the snapshot boundary', id => {
        const core = createSnapshotCore({ appId: 'app', instanceId: 'run' });
        try {
            const key = refKey('aa', 'm:1', id);
            const result = core.committer.accept({ schemaVersion: SNAPSHOT_SCHEMA_VERSION, appId: 'app', instanceId: 'run',
                sourceEpoch: 1, capturedAt: 1, tools: {},
                views: [{ toolIds: [], canClose: false, id: 'aa', viewInstanceId: 'm:1', type: 'File', name: 'File',
                    body: 'File' }],
                refs: { [key]: { id, ownerViewId: 'aa', ownerViewInstanceId: 'm:1', refType: 'string', scope: 'public',
                    target: { kind: 'snapshot-value', payload: 'value' }, valueSchema: { type: 'string' } } },
            }, [{ name: 'File', multiplicity: 'single', contextual: false, hasClose: true, id: 'aa', tools: [] }]);
            expect(result).toMatchObject({ status: 'rejected',
                issue: { code: 'SNAPSHOT_INVALID', path: '$.refs[' + JSON.stringify(key) + '].id' } });
        } finally { core.lifecycle.dispose(); }
    });
});

describe('complete Ref root addresses at publication', () => {
    const identity = { appId: 'files' + 'a'.repeat(900), instanceId: 'run' };
    const viewId = 'file' + 'v'.repeat(900);
    const viewType = { name: 'File', id: viewId, multiplicity: 'single', contextual: false, hasClose: true, tools: [] } as const;
    const prefix = '$ref.' + identity.appId + '.' + viewId + '.';
    const refIdAt = (bytes: number) => 'r'.repeat(bytes - prefix.length);
    const value = { name: 'test.txt' };
    const pageRef = (id: string) => ({ id, scope: 'public' as const, valueSchema: { type: 'object' }, value });

    it('keeps legal roots and rejects an unaddressable Ref before replacing an opening', () => {
        const core = createSnapshotCore(identity);
        const registry = createViewOwnedTools(identity.appId, identity.instanceId);
        const producer = new SemanticProjectionCoordinator({ identity: () => identity });
        const noRefsId = 'n'.repeat(4096);
        const original = {}, replacement = {};
        const file = (owner: object, bytes: number) => ({ owner, type: 'File', body: 'File',
            refs: [pageRef('summary'), pageRef(refIdAt(bytes))] });
        try {
            registry.defineViewTypes([
                { name: 'File', id: viewId, multiplicity: 'single', contextual: false, tools: [] },
                { name: 'Overview', id: noRefsId, multiplicity: 'single', contextual: false, tools: [] },
            ]);
            for (const bytes of [4095, 4096]) {
                const refId = refIdAt(bytes);
                const root = prefix + refId;
                expect(Buffer.byteLength(root, 'utf8')).toBe(bytes);
                expect(commitAppFrame(producer, registry, () => ({ views: [file(original, bytes)] }))).toMatchObject({ ok: true });
                const sample = producer.publishTo(core.committer, bytes === 4095 ? registry.viewTypes() : undefined);
                if (sample.status !== 'published') throw new Error('Expected a published Ref');
                expect(parseRefAddress(root)).toEqual({ appId: identity.appId, viewId, refId, path: [] });
                expect(sample.snapshot.refs[refKey(viewId, 'm:1', refId)]?.target.payload).toEqual(value);
            }
            expect(parseRefAddress(prefix + refIdAt(4096) + '.name')).toBeUndefined();

            const failed = commitAppFrame(producer, registry, () => ({ views: [file(replacement, 4097)] }));
            if (failed.ok) throw new Error('Expected the producer to reject a 4097-byte root');
            const path = '$.refs[' + JSON.stringify(refKey(viewId, 'm:2', refIdAt(4097))) + '].id';
            expect(failed.issue).toMatchObject({ code: 'SNAPSHOT_INVALID', path,
                message: expect.stringContaining('Ref entry 2 in $.refs') });
            expect(registry.getView(viewId)?.viewInstanceId).toBe('m:1');
            expect(producer.publishTo(core.committer)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });

            const overview = { owner: {}, type: 'Overview', body: 'No refs', refs: [] };
            expect(commitAppFrame(producer, registry, () => ({ views: [file(replacement, 4096), overview] })))
                .toMatchObject({ ok: true });
            const recovered = producer.publishTo(core.committer);
            if (recovered.status !== 'published') throw new Error('Expected a recovered publication');
            expect(recovered.snapshot.views.map(view => [view.id, view.viewInstanceId])).toEqual([[viewId, 'm:2'], [noRefsId, 'm:3']]);
        } finally {
            producer.close(); registry.dispose(); core.lifecycle.dispose();
        }
    });

    it('rejects a forged longer root before replacing a frozen receiver snapshot', () => {
        const core = createSnapshotCore(identity);
        function draft(bytes: number, sourceEpoch: number, viewInstanceId: string) {
            const refs = Object.fromEntries(['summary', refIdAt(bytes)].map(id => {
                const { value, ...ref } = pageRef(id);
                return [refKey(viewId, viewInstanceId, id), {
                    ...ref, ownerViewId: viewId, ownerViewInstanceId: viewInstanceId,
                    target: { kind: 'snapshot-value', payload: value },
                }];
            }));
            return { ...identity, schemaVersion: SNAPSHOT_SCHEMA_VERSION, sourceEpoch,
                capturedAt: sourceEpoch, refs, tools: {},
                views: [{ id: viewId, viewInstanceId, type: 'File', name: 'File', body: 'File', canClose: false, toolIds: [] }],
            };
        }
        try {
            const initial = core.committer.accept(draft(4096, 1, 'm:1'), [viewType]);
            if (initial.status !== 'published') throw new Error('Expected the original snapshot');
            const retained = core.store.acquire(initial.snapshot.id);
            if (retained.status !== 'acquired') throw new Error('Expected a retained snapshot');
            try {
                expect(core.committer.accept(draft(4097, 2, 'm:2'))).toMatchObject({ status: 'rejected', issue: {
                    code: 'SNAPSHOT_INVALID', path: expect.stringMatching(/^\$\.refs\[/),
                    message: expect.stringContaining('Ref entry 2 in $.refs'),
                } });
                expect(core.store.readLatest(identity.appId)).toMatchObject({ status: 'degraded' });
                const recovered = core.committer.accept(draft(4095, 3, 'm:2'));
                if (recovered.status !== 'published') throw new Error('Expected a corrected receiver sample');
                expect(recovered.snapshot.views[0]?.viewInstanceId).toBe('m:2');
                expect(recovered.snapshot.revision).toBe(initial.snapshot.revision + 1);
                expect(retained.hold.snapshot.refs[refKey(viewId, 'm:1', refIdAt(4096))].target.payload).toEqual(value);
            } finally { retained.hold.release(); }
        } finally { core.lifecycle.dispose(); }
    });
});
