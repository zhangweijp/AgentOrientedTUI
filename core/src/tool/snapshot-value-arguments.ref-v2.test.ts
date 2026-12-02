import { describe, expect, it } from 'vitest';
import type { AppID } from '../app/identity.js';
import { createSnapshotCore } from '../snapshot/store.js';
import { SNAPSHOT_SCHEMA_VERSION } from '../snapshot/types.js';
import { refKey } from '../snapshot/snapshot-support.js';
import { compileToolParameters } from './tool-parameters.js';
import { prepareViewTypeParameters, refSelectionKey } from './snapshot-value-arguments.js';
function fixture(declareName = true, requiredName = 'File') {
    const compiled = compileToolParameters({ type: 'object', properties: {
        file: { 'x-aotui-ref-kind': requiredName, 'x-aotui-ref-value': { type: 'object' } },
        choice: { type: 'string', enum: ['ok'] },
    }, required: ['file'], additionalProperties: true });
    if (!compiled.ok) throw Error('fixture');
    const { contract } = compiled;
    const core = createSnapshotCore({ appId: 'app', instanceId: 'run' });const id = JSON.stringify(['app', 'File', 'read']);let seq = 0;
    const publish = (label: string) => core.committer.accept({ schemaVersion: SNAPSHOT_SCHEMA_VERSION, appId: 'app', instanceId: 'run', sourceEpoch: ++seq, capturedAt: seq,
        views: [{ toolIds: [id], canClose: false, id: 'aa', viewInstanceId: 'm:1', type: 'File', name: 'File', body: 'File' }],
        refs: { [refKey('aa', 'm:1', 'id')]: { valueSchema: { type: 'object' }, scope: 'protected', id: 'id', ownerViewId: 'aa', ownerViewInstanceId: 'm:1',
            ...(declareName ? { refType: 'File' } : {}), target: { kind: 'snapshot-value' as const, payload: { label } } } },
        tools: { [id]: { multiplicity: 'single', id, name: 'read', viewType: 'File',  description: 'Read', inputSchema: contract.schema } } }, core.store.inspect().currentSnapshots ? undefined : [{ name: 'File', multiplicity: 'single', contextual: false, hasClose: false, id: 'aa', tools: [{ name: 'read', description: 'Read', inputSchema: contract.schema }] }]);
    const source = publish('A');
    if (source.status !== 'published') throw Error('fixture');
    const grant = { viewId: 'aa', viewInstanceId: 'm:1', refId: 'id' };
    const sources = new Map([['app', { snapshot: source.snapshot, snapshotId: 'original-sample',
        refs: new Map([[refSelectionKey(grant.viewId, grant.refId), grant]]) }]]);
    return { core, publish, contract, prepare(receiver = { appId: source.snapshot.appId, instanceId: 'run', viewId: 'aa', viewInstanceId: 'm:1' }) {
        return prepareViewTypeParameters(sources, receiver, contract, { file: 'app.aa.id', choice: 'ok' }, [{ param: 'file' }]);
    } };
}
describe('R09/R10 original Ref preparation with newly admitted profile', () => {
    it('uses the frozen sample after a newer publication and Store disposal', () => {
        const f = fixture();
        try { f.publish('B'); }
        finally { f.core.lifecycle.dispose(); }
        expect(f.core.store.inspect()).toMatchObject({ state: 'disposed', activeHolds: 0 });
        const p = f.prepare();
        if (p.status !== 'prepared') throw Error(p.issue.message);
        expect(p.effectiveArgs).toEqual({ file: { label: 'A' }, choice: 'ok' });
        expect(p.refSources[0]).toMatchObject({ snapshotId: 'original-sample', instanceId: 'run', viewInstanceId: 'm:1' });
        expect(f.contract.validateResolvedInput(p.effectiveArgs).ok).toBe(true);
    });
    it.each([{ appId: 'app', instanceId: 'new-run' }, { appId: 'other', instanceId: 'run' }])('keeps protected access in the original App instance %#', identity => {
        const f = fixture();
        try {
            expect(f.prepare({ ...identity, appId: identity.appId as AppID, viewId: 'aa', viewInstanceId: 'm:1' })).toMatchObject({
                status: 'rejected', issue: { code: 'TOOL_PERMISSION_DENIED' },
            });
            expect(f.core.store.inspect().activeHolds).toBe(0);
        } finally { f.core.lifecycle.dispose(); }
    });
    it.each(['object', 'string', 'unknown'])('requires an explicit nominal name for %s', name => {
        const f = fixture(false, name);
        try {
            expect(f.prepare()).toMatchObject({ status: 'rejected', issue: { code: 'REF_TYPE_MISMATCH', path: '$.file' } });
        } finally { f.core.lifecycle.dispose(); }
    });
});
