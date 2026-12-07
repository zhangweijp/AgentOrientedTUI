// Execute the exact installed Core/SDK/Runtime artifacts, not source aliases.
import assert from 'node:assert/strict';
import {mkdtemp,copyFile,writeFile,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const [consumerArg,evidenceArg]=process.argv.slice(2);
const consumer=resolve(consumerArg), evidence=resolve(evidenceArg);
assert.equal(process.version,'v24.15.0');
assert.ok(process.env.AOTUI_DATA_DIR);
const folder=await mkdtemp(join(consumer,'frame-profile-'));
for(const f of ['frame-profile-sdk.mjs','frame-profile-raw.mjs','frame-profile-raw.py','frame-profile-command.mjs','frame-profile-metrics.mjs'])
 await copyFile(new URL('./fixtures/'+f,import.meta.url),join(folder,f));
const installed=join(consumer,'node_modules/@aotui');
const {createRuntime}=await import(pathToFileURL(join(installed,'runtime/dist/index.js')).href);
const cases=[];
const facts={status:'RUNNING',node:process.version,consumer,folder,cases};
async function save(){await writeFile(evidence,JSON.stringify(facts,null,2)+'\n');}
const positive=['cjk','static','dense','routes'];
const entries=[
 {kind:'sdk-worker',modulePath:join(folder,'frame-profile-sdk.mjs')},
 {kind:'sdk-command',command:[process.execPath,join(folder,'frame-profile-command.mjs')]},
 {kind:'raw-worker',modulePath:join(folder,'frame-profile-raw.mjs')},
 {kind:'python-command',command:['python3','-u',join(folder,'frame-profile-raw.py'),join(installed,'runtime/examples/python-files.py')]},
];
function registration(entry,mode){const {kind,...launch}=entry;return {installationId:'profile',name:'frame_profile',config:{mode,metricsFile:join(folder,kind+'-'+mode+'.json')},...launch};}
async function withRuntime(entry,mode,exercise){
 const runtime=createRuntime({worker:{timeoutMs:20000}});
 try{
    const desktop=await runtime.createDesktop();
    desktop.registerApp(registration(entry,mode));
    return await exercise(desktop);
 }finally{
    assert.equal((await runtime.beginClose().completion).resourcesReleased,true);
 }
}
async function observe(desktop,app){
 const t=desktop.beginTurn();
 try{
    const result=await t.observe([app]); assert.equal(result.status,'observed');
    const sample=result.apps[0]; assert.equal(sample.status,'observed',JSON.stringify(sample.issue));
    return sample.observation;
 }finally{assert.deepEqual(t.release(),[]);}
}
async function run(entry,mode,exercise){
 try{const actual=await withRuntime(entry,mode,exercise);
    const measured=JSON.parse(await readFile(join(folder,entry.kind+'-'+mode+'.json'),'utf8'));
    if(positive.includes(mode)){
        assert.ok(measured.frame.bytes<=10*1024*1024&&measured.frame.nodes<=200000&&measured.frame.depth<=128);
        assert.ok(measured.viewTypes.bytes<=2*1024*1024&&measured.viewTypes.nodes<=20000&&measured.viewTypes.depth<=32);
        assert.ok(measured.packet.bytes<16*1024*1024);
        if(mode==='cjk')assert.ok(measured.frame.bytes>10*1024*1024-32768);
        if(mode==='dense')assert.ok(measured.frame.nodes>=199500);
        if(mode==='static')assert.ok(measured.viewTypes.bytes>2*1024*1024-32768);
    }
    if(mode==='bad-routes')assert.ok(measured.frame.bytes<1024*1024&&measured.frame.nodes<200000);
    cases.push({transport:entry.kind,mode,passed:true,...actual,wire:measured,resourcesReleased:true});
    console.log('PASS',entry.kind,mode);await save();
 }catch(error){cases.push({transport:entry.kind,mode,passed:false,error:String(error),cause:String(error.cause??'')});await save();throw error;}
}
for(const entry of entries){
 for(const mode of positive){
    await run(entry,mode,async desktop=>{
        const app=await desktop.openApp('profile');
        const sample=await observe(desktop,app);
        const view=sample.views.find(v=>v.type==='Page'),guide=sample.views.find(v=>v.type==='Guide');
        if(mode==='cjk')assert.equal(view.body.length,3_490_000);
        if(mode==='static'){assert.equal(guide.body.length,2*1024*1024-32*1024);assert.equal(view.body.length,2_750_000);}
        if(mode==='dense')assert.equal(view.body,'');
        if(mode==='routes'){
            const routes=sample.views.filter(v=>v.type==='T'.repeat(512));
            assert.equal(routes.length,175);assert.ok(routes.every(v=>v.toolIds.length===100));
        }
        const next=await observe(desktop,app);
        assert.deepEqual(next,sample);
        return {views:sample.views.length,bodyUtf8Bytes:sample.views.reduce((a,v)=>a+Buffer.byteLength(v.body),0),
            enabledBindings:sample.views.reduce((a,v)=>a+v.toolIds.length,0)};
    });
 }
 if(entry.kind.startsWith('sdk')){
    await run(entry,'transaction-recovery',async desktop=>{
        const app=await desktop.openApp('profile');let opening=2, counter=0;
        const results=[];
        for(const mode of ['CE-1a','CE-1b','CE-2','CE-3','CE-7']){
            const turn=desktop.beginTurn();
            try{
                const o=await turn.observe([app]);assert.equal(o.apps[0].status,'observed');
                const sample=o.apps[0].observation, control=sample.views.find(v=>v.id==='control');
                assert.equal(turn.adopt({turn,apps:[{appId:sample.appId,instanceId:sample.instanceId,views:[{viewId:'control',toolIds:control.toolIds}],refs:[],closeViewIds:[]}]}).status,'adopted');
                const invoke=mode=>turn.invoke({kind:'tool',appId:sample.appId,viewId:'control',toolId:control.toolIds[0],invocationId:'case-'+(++counter),args:{mode}});
                const denied=await invoke(mode);assert.equal(denied.status,'completed',JSON.stringify(denied));assert.equal(denied.admitted,true);
                assert.equal(denied.result.success,true);
                const data=denied.result.data;
                assert.equal(data.publishOk,false,JSON.stringify(data));assert.equal(data.definitionRejected,true,JSON.stringify(data));
                assert.equal(data.issue.code,'SNAPSHOT_CAPACITY');assert.match(data.issue.message,/required >=/);
                const fault=await app.preview();assert.equal(fault.status,'rejected',JSON.stringify(fault.issue));assert.equal(fault.issue.code,'SNAPSHOT_CAPACITY');
                const repaired=await invoke('repair');assert.equal(repaired.status,'completed',JSON.stringify(repaired));assert.equal(repaired.result.data.publishOk,true);
                assert.equal(repaired.result.data.repairId,'p_'+(++opening));
                results.push({mode,issue:data.issue,repairedOpening:'m:'+opening});
            }finally{assert.deepEqual(turn.release(),[]);}
            const next=await observe(desktop,app);
            assert.equal(next.views.find(v=>v.body==='ready').viewInstanceId,'m:2');
            assert.equal(next.views.find(v=>v.body==='repaired').viewInstanceId,'m:'+opening);
        }
        return {definitionTransactionRejected:true,results};
    });
 }else{
    for(const mode of ['bad-declarations','bad-frame','bad-dense','bad-routes',...(entry.kind==='python-command'?['bad-raw-line']:[])]){
        await run(entry,mode,async desktop=>{
            let failure;
            try{await desktop.openApp('profile');}catch(error){failure=error;}
            assert.ok(failure,'Expected invalid profile to be rejected');
            assert.equal(failure.code,'INSTALL_FAILED');
            assert.equal(failure.cause.code,mode==='bad-raw-line'?'APP_PROTOCOL_CAPACITY':'SNAPSHOT_CAPACITY');
            assert.equal(failure.closeReport.resourcesReleased,true);
            return {rejected:true,issue:{code:failure.cause.code,message:failure.cause.message,path:failure.cause.path}};
        });
    }
 }
}
facts.status='ALL_VERIFIED';await save();console.log('ALL_VERIFIED',cases.length);
