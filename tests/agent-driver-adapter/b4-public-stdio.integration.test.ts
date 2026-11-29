import { expect, it } from 'vitest';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

it('stdio major 3 adopts original sources and runs without a Presenter',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'b4-stdio-'));
    const sdk=pathToFileURL(resolve('sdk/dist/index.js')).href;
    await writeFile(join(dir,'app.mjs'),`
import {createApp,createView,defineViewType,ref} from ${JSON.stringify(sdk)};
const D=defineViewType()({name:'Detail',multiplicity:'single',region:'dynamic',tools:{
 read:{description:'Read',inputSchema:{type:'object',properties:{}},execute:()=>({success:true})},
 bad:{description:'Unsupported',inputSchema:{type:'object',properties:{choice:{type:'array',items:{type:'string'},anyOf:[{const:['fast']}]}},required:['choice']},execute:()=>{throw Error('not granted')}}
},onClose:{execute:({context})=>({success:true,data:{calls:context.close()}})}});
const page=createView(D,{id:'detail',region:'dynamic'});
export default createApp({app_name:'narrow',viewTypes:[D],initialize({publish,launchConfig}){
 const schema={type:'string'};
 const refs=[ref('data','value',{scope:'public',refType:'Text',schema}),ref('limited','protected',{scope:'protected',schema})];
 if(launchConfig?.large) for(const key of ['left','right']) refs.push(ref(key,key[0].repeat(70000),{scope:'public',schema}));
 let calls=0;publish(()=>[page.frame({body:'Original body',context:{close:()=>++calls},refs})]);
}});
`);
    await writeFile(join(dir,'aoapp.json'),JSON.stringify({app_name:'narrow',version:'1',toolAuthoringProtocol:'view-type-tools-v9',appLifecycleSupport:'app-lifecycle-v3',entry:{main:'./app.mjs'}}));
    const child=spawn(process.execPath,[resolve('runtime/dist/stdio.js')],{stdio:['pipe','pipe','pipe']});
    const exited=new Promise<number|null>(done=>child.once('exit',done));
    const waiting=new Map<number,(reply:Record<string,unknown>)=>void>();let id=0;
    const stderr:string[]=[];child.stderr.on('data',v=>stderr.push(String(v)));
    createInterface({input:child.stdout}).on('line',line=>{const r=JSON.parse(line);waiting.get(r.id)?.(r);waiting.delete(r.id);});
    const request=(method:string,params:Record<string,unknown>={})=>new Promise<any>(done=>{
        const requestId=++id;waiting.set(requestId,done);child.stdin.write(JSON.stringify({id:requestId,method,params})+'\n');
    });
    const call=async(method:string,params:Record<string,unknown>={})=>{const r=await request(method,params);if(r.error)throw Error(JSON.stringify(r.error));return r.result;};
    try{
        expect(await request('initialize',{protocol:'aotui-stdio',majorVersion:2}))
            .toMatchObject({error:{code:'PROTOCOL_UNSUPPORTED',path:'$.majorVersion'}});
        await call('initialize',{protocol:'aotui-stdio',majorVersion:3});
        // Real Node OPEN failures traverse the same public stdio mapping. This is
        // an independent Node probe, not the A3 raw/TS/stdio joint acceptance.
        for (const [index, path, message] of [[0, 'open.resource', '界'.repeat(2049)], [1, 'a'.repeat(513), 'short message']] as const) {
            const badFolder=join(dir,'startup-'+index);await mkdir(badFolder);
            await writeFile(join(badFolder,'app.mjs'),`
import {createApp} from ${JSON.stringify(sdk)};
export default createApp({app_name:'startup',viewTypes:[],initialize({registerLifecycle}){
 registerLifecycle({close(){throw Error('cleanup failed')}});
 throw Object.assign(Error(${JSON.stringify(message)}),{code:'PROTOCOL_UNSUPPORTED',path:${JSON.stringify(path)}});
}});
`);
            await writeFile(join(badFolder,'aoapp.json'),JSON.stringify({app_name:'startup',version:'1',toolAuthoringProtocol:'view-type-tools-v9',appLifecycleSupport:'app-lifecycle-v3',entry:{main:'./app.mjs'}}));
            const installationId='startup-'+index;
            await call('registerApp',{installationId,localPath:badFolder});
            const failed=await request('openApp',{installationId});
            expect(failed).not.toHaveProperty('result');
            expect(failed.error).toMatchObject({code:'INSTALL_FAILED',startup:{phase:'OPEN',code:'PROTOCOL_UNSUPPORTED',truncated:true},
                closeReport:{state:'settled',worker:'exited',resourcesReleased:true,hasFailures:true,appCleanupReport:{state:'failed',issues:['APP_CLEANUP_FAILED']}}});
            if(index===0) {
                expect(failed.error.startup.path).toBe(path);
                expect(failed.error.startup.message).toBe(message.slice(0,2048));
            } else {
                expect(failed.error.startup).not.toHaveProperty('path');
                expect(failed.error.startup.message).toBe(message);
            }
            expect(Buffer.byteLength(JSON.stringify({startup:failed.error.startup,closeReport:failed.error.closeReport,
                ...(failed.error.cleanupIssue?{cleanupIssue:failed.error.cleanupIssue}:{})}))).toBeLessThanOrEqual(16*1024);
        }
        await call('registerApp',{installationId:'narrow',localPath:dir});
        const app=await call('openApp',{installationId:'narrow'});
        const begin=async()=>(await call('beginCandidateScope')).scopeId;
        const observe=(scopeId:string)=>call('observe',{scopeId,app:app.app});
        const discard=(scopeId:string)=>call('discardScope',{scopeId});
        let scopeId=await begin();
        expect(await request('observe',{scopeId,app:app.app,options:{}})).toMatchObject({error:{code:'OBSERVATION_INVALID'}});
        const first=await observe(scopeId);
        expect(first.status).toBe('prepared');
        const bad=first.observation.tools.find(t=>t.name==='bad').id;
        const read=first.observation.tools.find(t=>t.name==='read').id;
        const observationId=first.observation.observationId;
        const mount=first.observation.views[0];
        const targetMount={viewId:mount.id,viewInstanceId:mount.viewInstanceId};
        const windows={activeViews:[targetMount],closeViews:[]};
        const change={candidate:first.candidate,windows,toolIds:[read]};
        for(const invalid of [{candidate:first.candidate},{candidate:first.candidate,windows:{closeViews:[]}}])
            expect(await call('adoptTurn',{scopeId,apps:[invalid]})).toMatchObject({status:'rejected',issue:{code:'OBSERVATION_INVALID'}});
        const foreign=await begin();
        expect(await call('adoptTurn',{scopeId:foreign,apps:[change]})).toMatchObject({status:'rejected',issue:{code:'CANDIDATE_UNAVAILABLE'}});
        await discard(foreign);
        expect(await call('adoptTurn',{scopeId,apps:[{...change,toolIds:null}]}))
            .toMatchObject({status:'rejected',issue:{code:'OBSERVATION_INVALID',path:'$.toolIds'}});
        expect(await call('adoptTurn',{scopeId,apps:[{...change,windows:{activeViews:[]}}]}))
            .toMatchObject({status:'rejected',issue:{code:'OBSERVATION_INVALID'}});
        const direct=await call('adoptTurn',{scopeId,apps:[change]});
        expect(direct.status).toBe('adopted');
        const invoke=(turn:string,toolId:string,invocationId:string,input:unknown,extra={})=>
            call('invoke',{turn,observationId,toolId,invocationId,input,...extra});
        expect(await invoke(direct.turn,read,'read',{})).toMatchObject({kind:'receipt',receipt:{outcome:{status:'succeeded'}}});
        expect(await invoke(direct.turn,read,'bad-view',{}, {viewId:null})).toMatchObject({kind:'refused',code:'INVOCATION_INVALID'});
        expect(await invoke(direct.turn,bad,'bad',{choice:['fast']})).toMatchObject({kind:'refused',code:'TOOL_UNAVAILABLE'});
        expect(await call('adoptTurn',{scopeId,apps:[{...change,toolIds:[]}]}))
            .toMatchObject({status:'rejected',issue:{code:'OBSERVATION_INVALID'}});
        expect(await call('readPublicRefs',{turn:direct.turn})).toMatchObject({status:'ready',refs:[{value:'value'}]});
        const reused=await call('adoptTurn',{scopeId,apps:[{candidate:first.candidate,windows}]});
        expect(reused.status).toBe('adopted');
        expect(await invoke(reused.turn,bad,'still-filtered',{choice:['fast']})).toMatchObject({kind:'refused',code:'TOOL_UNAVAILABLE'});

        const plan={scopeId,apps:[{candidate:first.candidate,views:[{viewInstanceId:mount.viewInstanceId,kind:'body'}],closeMounts:[]}],
            catalog:['narrow'],capabilities:['open','close','closeView','inspectRef']};
        const strict=await call('presentTurn',{...plan,strict:true});
        const normal=await call('presentTurn',plan);
        expect(normal).toMatchObject({status:'ready',apps:[change],issues:[{issue:{toolId:bad}}]});
        expect(normal).not.toHaveProperty('presentation');
        expect(normal.tools.find(tool=>tool.toolId===read)).toMatchObject({observationId,multiplicity:'single'});
        expect(strict.tools).toEqual(normal.tools);
        const adopted=await call('adoptTurn',{scopeId,apps:normal.apps});
        expect(adopted.status).toBe('adopted');
        expect(await request('invoke',{turn:reused.turn,observationId,toolId:read,invocationId:'old',input:{}}))
            .toMatchObject({error:{code:'TURN_NOT_ACTIVE'}});
        await discard(scopeId);
        expect(await invoke(adopted.turn,bad,'bad-after-presenter',{choice:['fast']})).toMatchObject({kind:'refused',code:'TOOL_UNAVAILABLE'});
        expect(await invoke(adopted.turn,read,'read-after-discard',{})).toMatchObject({kind:'receipt',receipt:{outcome:{status:'succeeded'}}});
        expect(await request('invokeNative',{turn:adopted.turn,name:'narrow-Detail-read',invocationId:'legacy',input:{}}))
            .toMatchObject({error:{code:'METHOD_NOT_FOUND'}});
        expect(await call('readPublicRefs',{turn:adopted.turn,addresses:[]})).toEqual({status:'ready',refs:[]});
        expect(await call('readPublicRefs',{turn:adopted.turn,addresses:null})).toMatchObject({status:'rejected'});
        const address='$ref.narrow.detail.data';
        expect(await call('readPublicRefs',{turn:adopted.turn,addresses:[address,address]}))
            .toMatchObject({status:'ready',refs:[{value:'value'}]});
        const limited='$ref.narrow.detail.limited';
        expect(await call('readPublicRefs',{turn:adopted.turn,addresses:[limited]}))
            .toMatchObject({status:'rejected',issue:{code:'REF_VALUE_PRIVATE'}});
        expect(await call('inspectRef',{turn:adopted.turn,address:limited,mode:'schema'}))
            .toMatchObject({status:'ready',schema:{type:'string'}});
        expect(await call('inspectRef',{turn:adopted.turn,address,mode:'value'})).toMatchObject({status:'ready',value:'value'});
        for(const input of [{address:'bad',mode:'value'},{address,mode:'value',extra:true},{address,mode:null}])
            expect(await request('inspectRef',{turn:adopted.turn,...input})).toMatchObject({error:{code:'INVALID_SYSTEM_INPUT'}});
        expect(await call('closeView',{turn:adopted.turn,invocationId:'no-grant',target:{appId:app.appId,instanceId:app.instanceId,...targetMount}}))
            .toMatchObject({kind:'refused',code:'VIEW_CLOSE_NOT_GRANTED'});
        await call('revokeWindowAccess',{turn:adopted.turn,app:app.app,...targetMount});
        expect(await call('readPublicRefs',{turn:adopted.turn})).toMatchObject({status:'rejected',issue:{code:'REF_NOT_VISIBLE'}});
        await call('releaseTurn',{turn:adopted.turn});

        scopeId=await begin();
        const close=await observe(scopeId);
        const short=await call('adoptTurn',{scopeId,apps:[{candidate:close.candidate,windows:{activeViews:[],closeViews:[targetMount]},toolIds:[]}]});
        expect(short.status).toBe('adopted');
        await discard(scopeId);
        const target={appId:app.appId,instanceId:app.instanceId,viewId:mount.id,viewInstanceId:mount.viewInstanceId};
        const input={turn:short.turn,target,invocationId:'short-close'};
        try{
            const result=await call('closeView',input);
            expect(result).toMatchObject({kind:'receipt',receipt:{outcome:{status:'succeeded',value:{success:true,data:{calls:1}}}},locator:{observationId:close.observation.observationId}});
            expect(await call('closeView',input)).toEqual(result);
            expect(await call('preview',{app:app.app})).toMatchObject({status:'previewed',views:[{id:mount.id,viewInstanceId:mount.viewInstanceId}]});
            expect(await call('inspectRef',{turn:short.turn,address:'$ref.narrow.detail.data',mode:'value'})).toMatchObject({status:'rejected'});
        }finally{await call('releaseTurn',{turn:short.turn});}
        expect(await request('closeApp',{app:app.app,appId:app.appId,instanceId:app.instanceId})).toMatchObject({error:{code:'INVALID_REQUEST'}});
        expect(await call('closeApp',{appId:app.appId,instanceId:app.instanceId})).toMatchObject({resourcesReleased:true});
        const replacement=await call('openApp',{installationId:'narrow'});
        expect(replacement.instanceId).not.toBe(app.instanceId);
        expect(await request('closeApp',{appId:app.appId,instanceId:app.instanceId})).toMatchObject({error:{code:'APP_INSTANCE_MISMATCH'}});
        expect(await call('preview',{app:replacement.app})).toMatchObject({status:'previewed'});

        await call('registerApp',{installationId:'large',localPath:dir,config:{large:true}});
        const large=await call('openApp',{installationId:'large'});
        scopeId=await begin();
        const sample=await call('observe',{scopeId,app:large.app});
        const detail=sample.observation.views[0];
        const largeTurn=await call('adoptTurn',{scopeId,apps:[{candidate:sample.candidate,
            windows:{activeViews:[{viewId:detail.id,viewInstanceId:detail.viewInstanceId}]},toolIds:[]}]});
        await discard(scopeId);
        const left='$ref.'+large.appId+'.detail.left',right='$ref.'+large.appId+'.detail.right';
        const deduplicated=await call('readPublicRefs',{turn:largeTurn.turn,addresses:[left,left]});
        expect(deduplicated.status).toBe('ready');
        expect(deduplicated.refs).toHaveLength(1);
        expect(deduplicated.refs[0].value).toHaveLength(70000);
        for (const params of [{}, {addresses:[left,right]}]) {
            const over=await call('readPublicRefs',{turn:largeTurn.turn,...params});
            expect(over).toMatchObject({status:'rejected',issue:{code:'REF_READ_CAPACITY'}});
            expect(over).not.toHaveProperty('refs');
        }
        expect(await call('shutdown')).toMatchObject({resourcesReleased:true});
        expect(await exited).toBe(0);
    }finally{child.stdin.end();if(child.exitCode===null)child.kill();await exited;await rm(dir,{recursive:true,force:true});}
},15000);
