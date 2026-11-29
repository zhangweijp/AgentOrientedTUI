import { createSnapshotCore } from '@aotui/core/host';
import { DEFAULT_PROJECTION_LIMITS, type PreparedAppSnapshotDraft } from '@aotui/core';
import { MessageChannel, Worker } from 'node:worker_threads';
import { EventEmitter, once } from 'node:events';
import { createAppId, createDesktopId } from '../spi/core/id-factory.js';
import { connectNodeWorker } from '../adapters/node-worker-transport.js';
import { expect, it } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AppExecutionBackend, AppExecutionProjection, AppExecutionRequest } from '../spi/runtime/execution-backend.js';

const {createRuntime}:typeof import('../index.js')=await import(new URL('../../dist/index.js',import.meta.url).href);
const sdk=new URL('../../../sdk/dist/index.js',import.meta.url).href;
const raw=fileURLToPath(new URL('./fixtures/neutral-raw.py',import.meta.url));
type Table={name:string;multiplicity:'single'|'multiple'}[];
function backend(types:Table):AppExecutionBackend{
    return {start(launch,emit){
        return {send(r){
            if(r.kind==='initialize')emit({kind:'reply',id:r.id,status:'ready'});
            if(r.kind==='open'){
                const result=launch.acceptProjection({sourceEpoch:1,producerSeq:1,healthySince:1,views:[],refs:[],tools:[],viewTypes:types},'authoritative',r.id);
                if(result.status==='accepted')emit({kind:'reply',id:r.id,status:'done',publication:result.publication});
                else emit({kind:'reply',id:r.id,status:'failed',issue:result.issue});
            }
            if(r.kind==='observe'&&r.known)emit({kind:'projectionCurrent',id:r.id,publication:r.known});
            if(r.kind==='stop'||r.kind==='close')emit({kind:'reply',id:r.id,status:'done',cleanup:{state:r.kind==='stop'?'stopped':'completed',issues:[]}});
        },terminate(){emit({kind:'exited'});}};
    }};
}

const count=(n:number):Table=>Array.from({length:n},(_,i)=>({name:'T'+i,multiplicity:'single'}));
const bytesTable:Table=[{name:'AsciiName',multiplicity:'single'}];
const bytes=Buffer.byteLength(JSON.stringify(bytesTable),'utf8');

it.each(['node','custom','raw'] as const)('same effective ViewType count and metadata canonical budget on actual %s execution',async kind=>{
    const dir=await mkdtemp(join(tmpdir(),'aotui-neutral-seal-'));
    try{
        for(const vector of [
            {label:'count-exact',types:count(1000),accepted:true},
            {label:'count-over',types:count(1001),accepted:false},
            {label:'bytes-exact',types:bytesTable,limit:bytes,accepted:true},
            {label:'bytes-over',types:bytesTable,limit:bytes-1,accepted:false},
        ]){
            const runtime=createRuntime({executionBackends:{custom:backend(vector.types)},worker:{timeoutMs:3000}});
            try{
                const desktop=await runtime.createDesktop();
                const options=vector.limit?{projectionLimits:{metadata:{maxCanonicalBytes:vector.limit}}}:{};
                let opening:Promise<import('../index.js').RunningApp>;
                if(kind==='node'){
                    const path=join(dir,'seal.mjs');
                    await writeFile(path,`import {createApp,defineViewType} from ${JSON.stringify(sdk)};
export default createApp({app_name:'seal',viewTypes:${JSON.stringify(vector.types)}.map(t=>defineViewType({...t,region:'dynamic'})),initialize(a){a.publish(()=>[]);}});`);
                    opening=desktop.installDynamicWorkerApp(path,{name:'seal',...options});
                }else{
                    await desktop.registerPendingApp({installationId:'seal',name:'seal',...(kind==='custom'?{backend:'custom'}:{command:['python3','-u',raw,'seal'],config:{types:vector.types}}),...options});
                    opening=desktop.openApp('seal');
                }
                if(vector.accepted){
                    const app=await opening;
                    expect(await app.preview(),vector.label).toMatchObject({status:'previewed',views:[]});
                }else{
                    const error=await opening.catch(e=>e);
                    expect(error,vector.label).toMatchObject({code:'INSTALL_FAILED',cause:{code:'SNAPSHOT_CAPACITY',cause:{path:'$.viewTypes'}}});
                    expect(error.closeReport.resourcesReleased).toBe(true);
                }
            }finally{await runtime.beginClose().completion;}
        }
    }finally{await rm(dir,{recursive:true,force:true});}
},30000);

it('resends the staged declarations after a real Worker first frame exceeds receiver capacity', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aotui-seal-retry-'));
    const path = join(dir, 'seal.mjs');
    const { port1, port2 } = new MessageChannel();
    const appId = createAppId('seal'), instanceId = 'retry-run';
    const core = createSnapshotCore({ appId, instanceId, maxCurrentBytes: 1024 });
    let worker: Worker | undefined;
    try {
        await writeFile(path, `
import { createApp, createView, defineViewType } from ${JSON.stringify(sdk)};
import { parentPort, workerData } from 'node:worker_threads';
const File = defineViewType({ name:'File', multiplicity:'single', region:'dynamic' });
const page = createView(File);
export default createApp({ app_name:'seal', viewTypes:[File], initialize({publish}) {
    const show = body => publish(() => [page.frame({body})]);
    show('x'.repeat(3000));
    workerData.once('message', () => {
        const repaired = show('repaired');
        workerData.once('message', duplicate => parentPort.postMessage(duplicate));
        workerData.postMessage(repaired.ok);
    });
} });
`);
        worker = new Worker(new URL('../../dist/worker-runtime/index.js', import.meta.url), {workerData:port2,transferList:[port2]});
        let delivered: PreparedAppSnapshotDraft | undefined;
        const wire: boolean[] = [], offered: boolean[] = [], results: string[] = [];
        worker.on('message', msg => { if (msg.type === 'SNAPSHOT_PREPARED') wire.push(Object.hasOwn(msg, 'viewTypes')); });
        const replies = new EventEmitter(), kinds = new Map<string, AppExecutionRequest['kind']>();
        const link = connectNodeWorker(worker, { appId, instanceId, desktopId:createDesktopId('review'), name:'seal',
            installationId:'seal', modulePath:pathToFileURL(path).href, projectionLimits:DEFAULT_PROJECTION_LIMITS,
            timeoutMs:3000, toolsEnabled:true },
            event => { if ('id' in event && event.id) replies.emit(event.id,event); }, (intake,mode) => {
                if (!('draft' in intake)) throw Error(intake.rejected.message);
                delivered = intake.draft;
                offered.push(intake.viewTypes !== undefined);
                const r = core.committer.accept(intake.draft, mode, intake.viewTypes);
                results.push(r.status === 'rejected' ? r.issue.code : r.status);
                return r.status === 'rejected' ? r : {status:'accepted',publication:core.currentPublication()!};
            }, id => kinds.get(id), 'seal');
        async function request(kind: 'initialize'|'open'|'observe'|'close') {
            const id = 'q' + kinds.size;
            kinds.set(id,kind);
            const response = once(replies,id,{signal:AbortSignal.timeout(5000)});
            link.transport.send({kind,id});
            return (await response)[0];
        }
        expect(await request('initialize')).toMatchObject({status:'ready'});
        await request('open');
        expect(results).toEqual(['SNAPSHOT_CAPACITY']);
        expect(core.store.readLatest(appId).status).toBe('degraded');
        const repaired = once(port1,'message',{signal:AbortSignal.timeout(5000)});
        port1.postMessage('shrink'); expect(await repaired).toEqual([true]);
        expect(await request('observe')).toMatchObject({status:'done'});
        expect(await request('observe')).toMatchObject({status:'done'});
        expect(wire).toEqual([true,false,false]);
        expect(offered).toEqual([true,true,false]);
        expect(results).toEqual(['SNAPSHOT_CAPACITY','published','unchanged']);
        expect(core.store.readLatest(appId)).toMatchObject({status:'ready',snapshot:{revision:1,views:[{content:{value:'repaired'}}]}});
        // A configured SDK sends the table only once. Deliberately repeat it on the actual Worker channel.
        if (!delivered) throw Error('Expected the last Worker frame');
        kinds.set('duplicate','observe');
        const duplicate = once(replies,'duplicate',{signal:AbortSignal.timeout(5000)});
        port1.postMessage({type:'SNAPSHOT_PREPARED',requestId:'duplicate',viewTypes:[{name:'File',multiplicity:'single'}],
            draft:{...delivered,producerSeq:delivered.producerSeq + 1}});
        expect((await duplicate)[0]).toMatchObject({status:'failed',issue:{code:'SNAPSHOT_INVALID',path:'$.viewTypes'}});
        expect(wire).toEqual([true,false,false,true]);
        expect(offered).toEqual([true,true,false,true]);
        expect(core.store.readLatest(appId)).toMatchObject({status:'degraded',lastGood:{revision:1}});
        expect(await request('close')).toMatchObject({status:'done'});
    } finally {
        port1.close();
        if (worker) await worker.terminate();
        core.lifecycle.dispose();
        await rm(dir,{recursive:true,force:true});
    }
});

it('honors first acceptance, later candidate rejection and authoritative repair over external JSONL', async () => {
    const runtime = createRuntime({worker:{timeoutMs:4000}});
    try {
        const desktop = await runtime.createDesktop();
        await desktop.registerPendingApp({installationId:'seal',name:'seal',command:['python3','-u',raw,'seal-retry']});
        const app = await desktop.openApp('seal');
        expect(await app.preview()).toMatchObject({status:'previewed',views:[{type:'Later',content:{value:'repaired'}}]});
    } finally { expect((await runtime.beginClose().completion).resourcesReleased).toBe(true); }
});
