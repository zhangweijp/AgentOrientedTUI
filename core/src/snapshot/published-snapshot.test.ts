import { describe, expect, it, vi } from 'vitest';
import { compileToolParameters } from '../tool/tool-parameters.js';
import { createSnapshotCore, originalViewContext } from './store.js';
import { refKey } from './snapshot-support.js';
import { validatePreparedSnapshot } from './validate-snapshot.js';
import { SNAPSHOT_SCHEMA_VERSION } from './types.js';

const fixtureJsonSchema = { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }, { type: 'object' }, { type: 'array', items: {} }] };


const appId = 'editor', instanceId = 'run-1', viewId = 'file_1', viewInstanceId = 'm:1';
const viewType = 'FileDetail';
const typeId = JSON.stringify([appId, viewType, 'edit_file']);
const refId = JSON.stringify([appId, viewType, 'read_ref']);
const target = { viewId, viewInstanceId, bindingVersion: 4 };
const ordinary = compileToolParameters({ type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false });
const snapshotValue = compileToolParameters({ type: 'object', properties: { file: { 'x-aotui-ref-kind': 'File', 'x-aotui-ref-value': { type: 'object' } } }, required: ['file'], additionalProperties: false });
if (!ordinary.ok || !snapshotValue.ok) throw new Error('Snapshot fixtures must compile');
const declaredTools = [
    {name:'edit_file', description:'Edit an opened FileView', inputSchema:ordinary.contract.schema},
    {name:'read_ref', description:'Read a captured Ref', inputSchema:snapshotValue.contract.schema},
] as const;
const declarations = [{ name: viewType, multiplicity: 'multiple', contextual: false, hasClose: true, tools: declaredTools }] as const;

function draft() {
    return {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION, appId, instanceId, sourceEpoch: 1, capturedAt: 1,
        views: [{ toolIds:[typeId,refId], canClose:false, id: viewId, viewInstanceId, type: viewType, name: 'file-a', body: '# Current file' }],
        refs: { [refKey(viewId, viewInstanceId, 'file')]: { valueSchema: { type: 'object' }, scope: 'protected', id: 'file', ownerViewId: viewId,
            ownerViewInstanceId: viewInstanceId, refType: 'File', target: { kind: 'snapshot-value' as const, payload: { path: 'a.txt' } } } },
        tools: {
            [typeId]: { multiplicity: 'multiple', id: typeId, name: 'edit_file', viewType,  description: 'Edit an opened FileView',
                inputSchema: ordinary.contract.schema },
            [refId]: { multiplicity: 'multiple', id: refId, name: 'read_ref', viewType,  description: 'Read a captured Ref',
                inputSchema: snapshotValue.contract.schema },
        },
    };
}

describe('Published Snapshot', () => {
    it('encodes changed public content once and preserves the original Context and digest across recovery', () => {
        const core = createSnapshotCore({ appId, instanceId });
        const contextual = [{ ...declarations[0], contextual: true }];
        const input = (epoch: number, version: number, body = '# Current file') => {
            const data = draft();
            data.views[0]!.body = body;
            return { ...data, sourceEpoch: epoch, viewContexts: { [viewId]: { version } } };
        };
        const first = core.committer.accept(input(1, 1), contextual);
        if (first.status !== 'published') throw Error('Expected the first Frame to publish');
        const held = core.store.acquire(first.snapshot.id);
        if (held.status !== 'acquired') throw Error('Expected to retain the original observation');
        const originalEncode = TextEncoder.prototype.encode;
        const encode = vi.spyOn(TextEncoder.prototype, 'encode');
        try {
            expect(core.committer.accept(input(2, 1))).toMatchObject({ status: 'unchanged', snapshot: first.snapshot });
            const changed = core.committer.accept(input(3, 2));
            if (changed.status !== 'published') throw Error('The private Context change must advance the revision');
            expect(changed.snapshot.revision).toEqual(first.snapshot.revision + 1);
            expect(changed.snapshot.contentDigest).toBe(first.snapshot.contentDigest);
            expect(originalViewContext(changed.snapshot, viewId)).toEqual({ version: 2 });
            expect(encode).not.toHaveBeenCalled();

            encode.mockImplementationOnce(() => { throw Error('encoding failed'); });
            expect(core.committer.accept(input(4, 3, 'changed body'))).toMatchObject({
                status: 'rejected', issue: { code: 'SNAPSHOT_SERIALIZATION_ERROR', path: '$' },
            });
            expect(core.store.readLatest(appId).status).toBe('degraded');
            expect(originalViewContext(held.hold.snapshot, viewId)).toEqual({ version: 1 });
            encode.mockImplementation(originalEncode);
            const repaired = core.committer.accept(input(5, 3, 'changed body'));
            if (repaired.status !== 'published') throw Error('Expected recovery from a fresh complete Frame');
            expect(repaired.snapshot.revision).toBe(changed.snapshot.revision + 1);
            expect(repaired.snapshot.contentDigest).not.toBe(changed.snapshot.contentDigest);
            expect(encode).toHaveBeenCalledTimes(2);
        } finally {
            encode.mockRestore();
            held.hold.release();
            core.lifecycle.dispose();
        }
    });

    it('accepts a type Tool with opening identity and a Ref parameter with its real View payload owner', () => {
        const result = validatePreparedSnapshot(draft());
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value.draft.views[0]!.toolIds).toHaveLength(2);
        expect(result.value.draft.tools[typeId]).not.toHaveProperty('targets');
        expect(result.value.draft.tools[refId]).not.toHaveProperty('execution');
    });

    it('rejects a type Tool while its ViewType is absent and rejects arbitrary ordinary target injection', () => {
        const absent = draft(); absent.views = [];
        delete absent.tools[refId]; absent.refs = {};
        expect(validatePreparedSnapshot(absent)).toMatchObject({ ok: false, issue: { path: expect.stringContaining('tools') } });

        const forged = draft() as any;
        forged.tools[typeId].execution = { kind: 'view-instance', targets: [target] };
        expect(validatePreparedSnapshot(forged)).toMatchObject({ ok: false, issue: { path: expect.stringContaining('execution') } });
    });

    it('rejects stale instance ownership and duplicate Tool bindings', () => {
        const stale = draft();
        stale.refs[refKey(viewId, viewInstanceId, 'file')]!.ownerViewInstanceId = 'closed-mount';
        expect(validatePreparedSnapshot(stale)).toMatchObject({ ok: false, issue: { path: expect.stringContaining('refs') } });

        const duplicate = draft();
        duplicate.views[0]!.toolIds[1] = typeId;
        expect(validatePreparedSnapshot(duplicate)).toMatchObject({ ok: false, issue: { path: expect.stringContaining('toolIds') } });
    });

    it.each([
        { content: {format:'semantic-v1',value:'old'} },
        { region:'dynamic' },
        { body: {text:'invalid'} },
    ])('rejects retired or invalid View fields %j', fields => {
        const input = draft();
        expect(validatePreparedSnapshot({ ...input, views: [{ ...input.views[0], ...fields }] }))
            .toMatchObject({ ok: false, issue: { code: 'SNAPSHOT_INVALID' } });
    });

    it('commits only the current Snapshot format and retrieves type-level Tools without an instance target', () => {
        const core = createSnapshotCore({ appId, instanceId });
        const result = core.committer.accept(draft(), declarations);
        if (result.status === 'rejected') throw new Error(JSON.stringify(result.issue));
        expect(result.status).toBe('published');
        if (result.status !== 'published') return;
        expect(result.snapshot.schemaVersion).toBe(10);
        expect(result.snapshot.id).toContain('aotui-app-snapshot:v10:');
        expect(result.snapshot).not.toHaveProperty('healthySince');
        expect(result.snapshot).not.toHaveProperty('producerSeq');
        expect(core.committer.accept({ ...draft(), schemaVersion: 6 })).toMatchObject({ status: 'rejected', issue: { path: '$.schemaVersion' } });
        expect(result.snapshot.tools[typeId]).toMatchObject({ id: typeId, viewType });
        expect(core.committer.accept({ ...draft(), schemaVersion: 4 })).toMatchObject({ status: 'rejected', issue: { path: '$.schemaVersion' } });
        expect(core.committer.accept({ ...draft(), schemaVersion: 2 })).toMatchObject({ status: 'rejected', issue: { path: '$.schemaVersion' } });
        expect(core.committer.accept({ ...draft(), schemaVersion: 1 })).toMatchObject({ status: 'rejected', issue: { path: '$.schemaVersion' } });
        core.lifecycle.dispose();
    });

    it('versions a type Tool visibility change even when View content and schema stay the same', () => {
        const core = createSnapshotCore({ appId, instanceId });
        const first = core.committer.accept(draft(), declarations);
        expect(first.status).toBe('published');
        if (first.status !== 'published') return;
        const held = core.store.acquire(first.snapshot.id); if (held.status !== 'acquired') throw Error('holder');
        const equal = core.committer.accept({ ...draft(), sourceEpoch: 2, capturedAt: 2 });
        expect(equal.status).toBe('unchanged');
        const changed = draft();
        changed.sourceEpoch = 3; changed.capturedAt = 3;
        changed.views[0]!.toolIds = [refId];
        delete changed.tools[typeId];
        const next = core.committer.accept(changed);
        expect(next.status).toBe('published');
        if (next.status === 'published') {
            expect(next.snapshot.revision).toBe(2);
            expect(next.snapshot.contentDigest).not.toBe(first.snapshot.contentDigest);
            expect(core.store.getById(first.snapshot.id)).toMatchObject({ status: 'found',
                snapshot: { tools: { [typeId]: { id: typeId, viewType } } } });
        }
        held.hold.release(); core.lifecycle.dispose();
    });

    it.each([
        ['empty target list', (tool: any) => { tool.execution.targets = []; }],
        ['duplicate target', (tool: any) => { tool.execution.targets.push({ ...tool.execution.targets[0] }); }],
        ['unversioned target', (tool: any) => { tool.execution.targets[0].bindingVersion = 0; }],
        ['wrong View ID', (tool: any) => { tool.execution.targets[0].viewId = 'missing'; }],
        ['wrong View instance', (tool: any) => { tool.execution.targets[0].viewInstanceId = 'closed-mount'; }],
        ['ordinary target field', (tool: any) => { tool.execution.target = { filePath: 'a.txt' }; }],
    ])('rejects malformed instance execution: %s', (_name, mutate) => {
        const value = draft() as any;
        value.tools[refId].execution = { kind: 'view-instance', targets: [{ ...target }] };
        mutate(value.tools[refId]);
        expect(validatePreparedSnapshot(value).ok).toBe(false);
    });

    it('rejects noncanonical Tool IDs and unknown Tool fields before publication', () => {
        const wrongId = draft(); wrongId.tools[typeId]!.id = JSON.stringify(['other-app', 'FileDetail', 'edit_file']);
        expect(validatePreparedSnapshot(wrongId).ok).toBe(false);
        const unknown = draft() as any; unknown.tools[typeId].target = { filePath: 'a.txt' };
        expect(validatePreparedSnapshot(unknown).ok).toBe(false);
    });

    it('allows two ViewTypes to use the same business action name', () => {
        const input = draft(), secondId = JSON.stringify([appId, 'Result', 'edit_file']);
        input.views.push({ ...input.views[0]!, id: 'result_2', viewInstanceId: 'm:2', type: 'Result',
            toolIds: [secondId] });
        input.tools[secondId] = { ...input.tools[typeId]!, id: secondId, viewType: 'Result' };
        expect(validatePreparedSnapshot(input).ok).toBe(true);
    });

    it('validates Ref valueSchema declarations and payloads at snapshot acceptance', () => {
        const key = refKey(viewId, viewInstanceId, 'count');
        const withSchema = (valueSchema: unknown, payload: unknown) => {
            const input = draft();
            input.refs = {
                [key]: { valueSchema: fixtureJsonSchema,
                    scope: 'protected', id: 'count', ownerViewId: viewId, ownerViewInstanceId: viewInstanceId,
                    refType: 'Number', target: { kind: 'snapshot-value', payload: payload as any },
                    ...(valueSchema === undefined ? {} : { valueSchema: valueSchema as any }),
                },
            };
            return validatePreparedSnapshot(input);
        };
        expect(withSchema({}, 42)).toMatchObject({ ok: false, issue: { path: expect.stringContaining('valueSchema') } });
        expect(withSchema({ anyOf: [{ type: 'object' }, {}] }, 42)).toMatchObject({
            ok: false, issue: { code: 'SNAPSHOT_INVALID', path: expect.stringMatching(/\.valueSchema\.anyOf\[1\]$/) },
        });
        expect(withSchema({ type: 'number' }, 'text')).toMatchObject({ ok: false, issue: { path: expect.stringContaining('target.payload') } });
        expect(withSchema({ anyOf: [{ type: 'string' }, { type: 'null' }] }, null).ok).toBe(true);
        expect(withSchema(undefined, 'anything').ok).toBe(true);
        expect(withSchema({ type: 'number' }, 42).ok).toBe(true);
    });
});

describe('the first accepted frame owns the ViewType declarations', () => {
    const identity = { appId, instanceId };
    const fixed = (name: string, id = name) => ({ name, multiplicity:'single' as const, id, contextual: false, hasClose: false, tools: [] });
    const multi = (name: string) => ({ name, multiplicity:'multiple' as const, contextual: false, hasClose: true, tools: [] });
    function frame(sourceEpoch: number, ...views: Array<{type:string; id:string; mount:number}>) {
        return { ...draft(), sourceEpoch, refs:{}, tools:{}, views:views.map(v => ({
            id:v.id,type:v.type,viewInstanceId:'m:'+v.mount,name:v.id,body:'',toolIds:[],canClose:false,
        })) };
    }
    const invalid = (path: string) => ({status:'rejected',issue:{code:'SNAPSHOT_INVALID',path}});
    const file = {type:'File',id:'File',mount:1};
    it('requires an explicit declaration table even for an empty frame', () => {
        const c = createSnapshotCore(identity);
        try {
            expect(c.committer.accept(frame(1))).toMatchObject(invalid('$.viewTypes'));
            expect(c.committer.accept(frame(2), [])).toMatchObject({status:'published'});
            expect(c.committer.accept(frame(3), [])).toMatchObject(invalid('$.viewTypes'));
            expect(c.committer.accept(frame(4,{...file,type:'Unknown'}))).toMatchObject(invalid('$.views[0].type'));
            expect(c.committer.accept(frame(5)).status).toBe('published');
        } finally {c.lifecycle.dispose();}
    });
    it('takes an owned copy of unopened types and preserves the seal through faults and recovery', () => {
        const c = createSnapshotCore(identity);
        const table = [fixed('File'),multi('Later')];
        try {
            expect(c.committer.accept(frame(1,file),table).status).toBe('published');
            (table[0] as any).id = 'changed';
            table.splice(1,1,fixed('Replacement'));
            expect(c.committer.accept(frame(2,file,{...file,mount:2}))).toMatchObject(invalid('$.views[1].id'));
            expect(c.committer.accept(frame(3,file),table)).toMatchObject(invalid('$.viewTypes'));
            expect(c.committer.accept(frame(4,{type:'Replacement',id:'Replacement',mount:2}))).toMatchObject(invalid('$.views[0].type'));
            expect(c.committer.accept(frame(5)).status).toBe('published');
            const later = [{type:'Later',id:'page_2',mount:2},{type:'Later',id:'page_3',mount:3}];
            expect(c.committer.accept(frame(6,...later))).toMatchObject({status:'published',snapshot:{revision:3}});
            expect(c.committer.accept(frame(7,...later),table)).toMatchObject(invalid('$.viewTypes'));
            c.lifecycle.stop();
            expect(c.committer.accept(frame(8),[])).toMatchObject({status:'rejected',issue:{code:'APP_STOPPED'}});
        } finally {c.lifecycle.dispose();}
        const next = createSnapshotCore({...identity,instanceId:'new'});
        try {
            expect(next.committer.accept({...frame(1,{type:'Unknown',id:'Unknown',mount:1}),instanceId:'new'},[fixed('Unknown')]).status).toBe('published');
        } finally {next.lifecycle.dispose();}
    });
    it('commits no table for foreign, unidentifiable, malformed, stale or over-budget first proposals', () => {
        const c = createSnapshotCore({...identity,maxCurrentBytes:1800});
        const table = [fixed('File')];
        try {
            expect(c.committer.accept({...frame(1),instanceId:'other'},[])).toMatchObject({status:'rejected'});
            expect(c.committer.accept({})).toMatchObject({status:'rejected'});
            expect(c.store.readLatest(appId).status).toBe('unready');
            expect(c.committer.accept(frame(1),[...table,...table])).toMatchObject(invalid('$.viewTypes[1].name'));
            const large = frame(2,file); large.views[0]!.body='x'.repeat(4096);
            expect(c.committer.accept(large,table)).toMatchObject({status:'rejected',issue:{code:'SNAPSHOT_CAPACITY'}});
            expect(c.store.readLatest(appId).status).toBe('degraded');
            expect(c.committer.accept(frame(2),[])).toMatchObject({status:'rejected',issue:{code:'SNAPSHOT_CAPACITY'}});
            expect(c.committer.accept(frame(3))).toMatchObject(invalid('$.viewTypes'));
            expect(c.committer.accept(frame(4),[])).toMatchObject({status:'published',snapshot:{revision:1}});
            expect(c.committer.accept(frame(5,file))).toMatchObject(invalid('$.views[0].type'));
        } finally {c.lifecycle.dispose();}
    });
    it('never replaces the seal of an actual inner accept during reentrant input capture', () => {
        const c = createSnapshotCore(identity);
        let nested=false;
        const inner={type:'Inner',id:'Inner',mount:1};
        const outer={type:'Outer',id:'Outer',mount:2};
        const proxy=new Proxy(frame(2,outer),{
            ownKeys(target) {
                if (!nested) {
                    nested=true;
                    expect(c.committer.accept(frame(1,inner),[fixed('Inner')]).status).toBe('published');
                }
                return Reflect.ownKeys(target);
            },
        });
        try {
            expect(c.committer.accept(proxy,[fixed('Outer')])).toMatchObject(invalid('$.viewTypes'));
            expect(c.store.readLatest(appId).status).toBe('degraded');
            expect(c.committer.accept(frame(3,outer))).toMatchObject(invalid('$.views[0].type'));
            expect(c.committer.accept(frame(4,inner))).toMatchObject({status:'published',snapshot:{revision:2,views:[{type:'Inner',id:'Inner'}]}});
        } finally {c.lifecycle.dispose();}
    });
    it('checks Tool multiplicity against the original table at first and subsequent accepts', () => {
        const c=createSnapshotCore(identity);
        const single=[{name:viewType,multiplicity:'single' as const, contextual: false, hasClose: true,id:viewId,tools:declaredTools}];
        const mismatch=invalid('$.tools['+JSON.stringify(typeId)+'].multiplicity');
        try {
            expect(c.committer.accept(draft(),single)).toMatchObject(mismatch);
            const input={...draft(),sourceEpoch:2};
            expect(c.committer.accept(input,declarations).status).toBe('published');
            const next={...input,sourceEpoch:3,tools:{
                ...input.tools,[typeId]:{...input.tools[typeId],multiplicity:'single'},
            }};
            expect(c.committer.accept(next)).toMatchObject(mismatch);
        } finally {c.lifecycle.dispose();}
    });
    it('accepts the last safe multiple opening and rejects overflow and reuse after closing', () => {
        const c = createSnapshotCore(identity);
        const max = Number.MAX_SAFE_INTEGER;
        const page = (mount: number) => ({ type: 'Page', id: 'page_' + mount, mount });
        const invalidMount = invalid('$.views[0].viewInstanceId');
        try {
            expect(c.committer.accept(frame(1, page(max - 1)), [multi('Page')])).toMatchObject({
                status: 'published', snapshot: { views: [{ id: page(max - 1).id, viewInstanceId: 'm:' + (max - 1) }] },
            });
            expect(c.committer.accept(frame(2, { ...page(max), id: page(max - 1).id }))).toMatchObject(invalid('$.views[0].id'));
            const last = c.committer.accept(frame(3, page(max)));
            if (last.status !== 'published') throw new Error('Expected the last safe opening');
            expect(last.snapshot.views[0]).toMatchObject({ id: page(max).id, viewInstanceId: 'm:' + max });
            const retained = c.store.acquire(last.snapshot.id);
            if (retained.status !== 'acquired') throw new Error('Expected to retain the last safe opening');
            try {
                expect(c.committer.accept(frame(4, page(max + 1)))).toMatchObject(invalidMount);
                expect(c.committer.accept(frame(5))).toMatchObject({ status: 'published', snapshot: { views: [] } });
                expect(c.committer.accept(frame(6, page(1)))).toMatchObject(invalidMount);
                expect(c.committer.accept(frame(7, page(max)))).toMatchObject(invalidMount);
                const held = c.store.getById(last.snapshot.id);
                if (held.status !== 'found') throw new Error('Expected the original snapshot to remain readable');
                expect(held.snapshot).toBe(retained.hold.snapshot);
            } finally { retained.hold.release(); }
        } finally { c.lifecycle.dispose(); }
    });
    it('bounds dormant declarations by the real aggregate JSON budget rather than metadata quota', () => {
        const table=[{name:'Dormant',id:'Dormant',staticText:'x'.repeat(10000)}];
        const probe = createSnapshotCore(identity);
        expect(probe.committer.accept(frame(1), table).status).toBe('published');
        const size = probe.store.inspect().currentBytes;
        probe.lifecycle.dispose();
        for (const limit of [size-1,size]) {
            const c=createSnapshotCore({...identity,maxCurrentBytes:limit});
            try {
                const r=c.committer.accept(frame(1),table);
                if(limit===size) expect(r.status).toBe('published');
                else {
                    expect(r).toMatchObject({status:'rejected',issue:{code:'SNAPSHOT_CAPACITY'}});
                    expect(c.committer.accept(frame(2),[]).status).toBe('published');
                }
            } finally {c.lifecycle.dispose();}
        }
    });
    it('continues to charge sealed declarations after the first frame', () => {
        const empty=frame(1),table=[fixed('Visible'),{name:'Unused',id:'Unused',staticText:'x'.repeat(4096)}];
        const probe = createSnapshotCore(identity);
        expect(probe.committer.accept(empty, table).status).toBe('published');
        const size = probe.store.inspect().currentBytes;
        probe.lifecycle.dispose();
        const small=createSnapshotCore({...identity,maxCurrentBytes:size-1});
        try {
            expect(small.committer.accept(empty,table)).toMatchObject({status:'rejected',issue:{code:'SNAPSHOT_CAPACITY'}});
            expect(small.committer.accept(frame(2),[]).status).toBe('published');
        } finally {small.lifecycle.dispose();}
        const exact=createSnapshotCore({...identity,maxCurrentBytes:size});
        try {
            const first = exact.committer.accept(empty, table);
            if (first.status !== 'published') throw Error('Expected a healthy first Frame');
            expect(exact.store.inspect().currentBytes).toBe(size);
            expect(exact.committer.accept(empty).status).toBe('unchanged');
            const changed=frame(2,{type:'Visible',id:'Visible',mount:1});
            expect(exact.committer.accept(changed)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_CAPACITY' } });
            expect(exact.store.readLatest(identity.appId).status).toBe('degraded');
            expect(exact.store.getById(first.snapshot.id)).toMatchObject({ status: 'found', snapshot: first.snapshot });
            expect(exact.store.inspect().currentBytes).toBe(size);
            expect(exact.committer.accept(frame(3))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
        } finally {exact.lifecycle.dispose();}
    });
});
