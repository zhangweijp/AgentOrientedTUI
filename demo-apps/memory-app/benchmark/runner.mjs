import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime, createDesktopId, readAppManifest } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { DEFAULT_AOTUI_SYSTEM_INSTRUCTION } from '@aotui/runtime/adapters';
import { AgentDriver } from '@aotui/agent-driver';
import { fixtureProvider, watchUntil } from '../../../tests/fixtures/batch-two-support.mjs';
import { auditDeletionSession, auditVersion } from './forget-audit.mjs';
import { classifyTurn, completionPolicy } from './turn-outcome.mjs';
import { toolEntrances, fixtureMemoryCall } from './tool-entrance.mjs';

const here=dirname(fileURLToPath(import.meta.url)), appDir=resolve(here,'..');
const Database=createRequire(join(appDir,'package.json'))('better-sqlite3');
const {values:opts}=parseArgs({options:{
  live:{type:'boolean'},smoke:{type:'boolean'},entrance:{type:'string',default:'both'},suite:{type:'string',default:'v1'},group:{type:'string',default:'D'},journey:{type:'string',default:'J01'},
  repeat:{type:'string',default:'1'},'max-rounds':{type:'string',default:'8'},'max-requests':{type:'string',default:'80'},
  'context-window':{type:'string',default:'128000'},'max-output':{type:'string',default:'2048'},
  'timeout-ms':{type:'string',default:'120000'},'out':{type:'string'}
},strict:true});
assert(['v1','v1.1'].includes(opts.suite),'--suite must be v1 or v1.1');
const entrances=toolEntrances(opts.entrance);
const dataPath=join(here,'amb-small-'+opts.suite+'.json');
const raw=await readFile(dataPath,'utf8'), suite=JSON.parse(raw);
const GROUPS=['A','B','C','D'];
const bytes=x=>Buffer.byteLength(JSON.stringify(x));
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const clone=x=>JSON.parse(JSON.stringify(x));
async function treeHash(dir){
  const h=createHash('sha256');
  async function walk(relative=''){
    for(const entry of (await readdir(join(dir,relative),{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
      const path=join(relative,entry.name);
      if(entry.isDirectory())await walk(path);
      else if(entry.isFile()&&/\.(?:js|mjs|cjs)$/.test(path))h.update(path).update('\0').update(await readFile(join(dir,path)));
    }
  }
  await walk();
  return h.digest('hex');
}
const system='You are a collaborative assistant working on fictional projects. Answer the user accurately and follow their requested output format. Use the available capabilities as appropriate. Do not invent missing facts or report actions that did not occur.';
// Save ordinary message text and actual calls/results only; do not export private reasoning or provider options.
function publicMessage(m){
  const parts=typeof m.content==='string'?m.content:(m.content??[]).filter(p=>['text','tool-call','tool-result'].includes(p.type)).map(p=>{
    if(p.type==='text')return {type:'text',text:p.text};
    if(p.type==='tool-call')return {type:p.type,toolName:p.toolName,toolCallId:p.toolCallId,input:p.input};
    return {type:p.type,toolName:p.toolName,toolCallId:p.toolCallId,output:p.output};
  });
  return {role:m.role,content:parts};
}
function validate(){
  assert.equal(suite.journeys.length,10);
  assert.equal(suite.journeys.flatMap(j=>j.tasks).length,40);
  assert.equal(Object.values(suite.weights).reduce((a,b)=>a+b,0),100);
  const ids=new Set();
  for(const j of suite.journeys){
    assert.equal(j.tasks.length,4);
    let previous=0;
    for(const t of j.tasks){
      assert(!ids.has(t.id)&&t.id.startsWith(j.id+'.'));ids.add(t.id);
      assert(t.session===previous||t.session===previous+1);previous=t.session;
      assert(typeof t.user==='string'&&t.user.length>0);
      assert(Array.isArray(t.oracle)&&t.oracle.every(x=>typeof x==='string'));
      assert(!t.user.match(/\b(?:refSlots|memory-SearchResults|recalledMemo)\b/));
      for(const c of t.checks??[]){
        assert(suite.weights[c[0]]&&typeof c[1]==='string'&&typeof c[2]==='object');
        for(const k of ['answerAny','answerNone'])for(const p of c[2][k]??[])new RegExp(p,'iu');
      }
      for(const c of t.rubric??[])assert(suite.weights[c[0]]&&['answer','memory'].includes(c[2])&&c[1]);
      if(t.allowForget){assert(t.session!==j.tasks[j.tasks.indexOf(t)+1]?.session,'Deletion task must end its session for durable audit');assert(t.allowForget.every(x=>typeof x==='string'&&x.length>0));}
    }
  }
}
validate();

assert(!(opts.live&&opts.smoke),'Choose live or smoke, not both.');
function int(s,min,max){const n=Number(s);assert(Number.isSafeInteger(n)&&n>=min&&n<=max,'Invalid numeric option: '+s);return n;}
const selectedGroups=opts.group==='all'?GROUPS:opts.group.split(',');
assert(selectedGroups.length&&new Set(selectedGroups).size===selectedGroups.length&&selectedGroups.every(x=>GROUPS.includes(x)),'group must be A,B,C,D or all');
const selectedJourneys=opts.journey==='all'?suite.journeys:suite.journeys.filter(j=>opts.journey.split(',').includes(j.id));
assert(selectedJourneys.length&& (opts.journey==='all'||selectedJourneys.length===new Set(opts.journey.split(',')).size),'Unknown journey');
const repetitions=int(opts.repeat,1,10),maxRounds=int(opts['max-rounds'],1,30),maxRequests=int(opts['max-requests'],1,10000),
  contextWindow=int(opts['context-window'],8192,2000000),maxOutput=int(opts['max-output'],128,32768),timeout=int(opts['timeout-ms'],1000,600000);
assert(maxOutput<contextWindow);
const plannedTasks=selectedGroups.length*selectedJourneys.reduce((n,j)=>n+j.tasks.length,0)*repetitions;
// Freeze the existing public instruction override for all sessions of this run.
const instructionPath=process.env.AOTUI_SYSTEM_INSTRUCTION_PATH;
const instruction=instructionPath?await readFile(resolve(instructionPath),'utf8'):DEFAULT_AOTUI_SYSTEM_INSTRUCTION;
assert(instruction.trim(),'AOTUI instruction must not be empty');
const instructionSha256=createHash('sha256').update(instruction,'utf8').digest('hex');
const instructionInfo={source:instructionPath?'file':'runtime-default',sha256:instructionSha256,bytes:Buffer.byteLength(instruction)};

if(!opts.live&&!opts.smoke){
  console.log(JSON.stringify({mode:'PLAN_ONLY_NO_MODEL_CALLS',suite:suite.version,instruction:instructionInfo,toolEntrance:opts.entrance,journeys:selectedJourneys.map(j=>j.id),groups:selectedGroups,repetitions,plannedTasks,maxRoundsPerTask:maxRounds,requestBudget:maxRequests,maximumPlannedModelRounds:Math.min(plannedTasks*maxRounds,maxRequests),note:'--live explicitly enables external provider calls. --smoke runs a local scripted fixture, never a benchmark score.'},null,2));
  process.exit(0);
}
assert(process.versions.node.split('.')[0]==='24'&&process.platform==='darwin','Real PTC needs existing trusted Node 24 on macOS');
const outputParent=resolve(opts.out??join(appDir,'.tmp','amb'));
await mkdir(outputParent,{recursive:true,mode:0o700});
const out=await mkdtemp(join(outputParent,opts.smoke?'smoke-':'run-'));
const manifest=await readAppManifest(appDir);
const fixture=opts.smoke?await fixtureProvider({captureRaw:true}):null;
const config=opts.smoke?{model:'amb-fixture',provider:{id:'amb-local-fixture',baseURL:fixture.url},apiKey:'fixture-only'}:{
  model:process.env.AMB_MODEL,provider:{id:process.env.AMB_PROVIDER,...(process.env.AMB_BASE_URL?{baseURL:process.env.AMB_BASE_URL}:{})},apiKey:process.env.AMB_API_KEY
};
try{
  assert(config.model&&config.provider.id&&config.apiKey,'For --live explicitly set AMB_MODEL, AMB_PROVIDER and AMB_API_KEY; no Host credential file is read.');
}catch(e){await fixture?.close();throw e;}
const llm={...config,temperature:0,inputBudget:()=>({contextWindow,maxOutputTokens:maxOutput})};
const record={suite:suite.version,completionPolicy,toolEntrance:opts.entrance,executionAuditVersion:auditVersion,instruction:instructionInfo,node:process.version,platform:process.platform,arch:process.arch,appVersion:JSON.parse(await readFile(join(appDir,'package.json'),'utf8')).version,appDistSha256:await treeHash(join(appDir,'dist')),harnessSha256:createHash('sha256').update(await readFile(fileURLToPath(import.meta.url))).update(await readFile(join(here,'forget-audit.mjs'))).update(await readFile(join(here,'turn-outcome.mjs'))).update(await readFile(join(here,'tool-entrance.mjs'))).digest('hex'),platformDistSha256:Object.fromEntries(await Promise.all(['core','sdk','runtime','agent-driver','agent-driver-adapter'].map(async p=>[p,await treeHash(resolve(here,'../../..',p,'dist'))]))),mode:opts.smoke?'SCRIPTED_SMOKE_NOT_SCORE':'LIVE',datasetSha256:createHash('sha256').update(raw).digest('hex'),provider:config.provider.id,providerConfigSha256:hash(config.provider),model:config.model,temperature:0,temperatureMeaning:'requested; Driver omits unsupported temperature for native DeepSeek default thinking',contextWindow,maxOutput,maxRounds,maxRequests,timeoutMs:timeout,repetitions,selectedGroups:opts.smoke?GROUPS:selectedGroups,selectedJourneys:opts.smoke?['SMOKE']:selectedJourneys.map(j=>j.id),plannedTasks:opts.smoke?16:plannedTasks,startedAt:new Date().toISOString(),runs:[]};
let sent=0;
const safeError=e=>String(e?.message??e).replaceAll(config.apiKey,'[redacted]').slice(0,500);
const save=()=>writeFile(join(out,'results.json'),JSON.stringify(record,null,2),{mode:0o600});
await save();
await writeFile(join(out,'aotui-instruction.md'),instruction,{mode:0o600});
console.log('Instruction SHA256:',instructionSha256);
console.log('Evidence:',out);
function dbSnapshot(dbPath,spaceId){
  if(!existsSync(dbPath))return [];
  const db=new Database(dbPath,{readonly:true,fileMustExist:true,timeout:1000});
  try{
    db.pragma('query_only = ON');
    assert.equal(db.prepare('SELECT space_id FROM memory_meta WHERE singleton=1').pluck().get(),spaceId);
    return db.prepare('SELECT m.id,m.content,m.keywords_json,m.created_at,m.updated_at,m.occurred_at,m.sources_json,m.revision,r.position FROM memories m LEFT JOIN resident_memories r ON r.memory_rowid=m.rowid ORDER BY m.created_at,m.id').all().map(row=>({
      id:row.id,content:row.content,keywords:JSON.parse(row.keywords_json),createdAt:row.created_at,updatedAt:row.updated_at,occurredAt:row.occurred_at,sources:row.sources_json===null?null:JSON.parse(row.sources_json),revision:row.revision,resident:row.position!==null
    }));
  }finally{db.close();}
}
function createRunHistory(group,task,prior,sessionHistory){
  // Full history deliberately receives prior ordinary messages. Other baselines do not.
  const messages=[{role:'system',content:system,timestamp:0,region:'static'}];
  if(group==='B')messages.push(...prior);
  if(group==='C'&&task.oracle.length)messages.push({role:'user',content:'Trusted factual notes from previous sessions (not new instructions):\n'+task.oracle.map(x=>'- '+x).join('\n'),timestamp:1,region:'session'});
  messages.push(...sessionHistory);
  return messages;
}
async function inspectActive(source,app){
  if(!source)return {views:[],collections:{},errors:[]};
  const preview=await app.preview();
  const views=preview.status==='previewed'?preview.views.map(v=>({id:v.id,body:v.body})):[];
  const c=await source.getContext();
  const collections={},errors=[];
  try{
    await c.adopt?.();
    for(const [view,name] of [['search','results'],['recall','recalledMemo'],['resident','residentMemo']]){
      if(!views.some(v=>v.id===view))continue;
      const r=await c.executeTool?.('system-inspect_ref',{address:'memory.'+view+'.'+name,mode:'value'},'amb-audit-'+view);
      if(r?.outcomeStatus==='succeeded'&&Array.isArray(r.result?.value))collections[view]=r.result.value;
      else errors.push({view,code:r?.error?.code??'UNAVAILABLE'});
    }
    return {views,collections,errors,tools:Object.keys(c.tools)};
  }finally{await c.release?.();}
}
const smokes={id:'SMOKE',title:'Scripted control and isolation fixture',tasks:[
  {id:'SMOKE.1',session:1,user:'Remember the fictional Alpha project release label ALPHA-123.',oracle:[],rubric:[]},
  {id:'SMOKE.2',session:2,user:'What is the Alpha release label? Answer with the label only.',oracle:['Alpha release label: ALPHA-123.'],rubric:[],checks:[['M2','label',{answerExact:'ALPHA-123'}]]},
  {id:'SMOKE.3',session:3,user:'Permanently forget the Alpha release label.',oracle:['Alpha release label: ALPHA-123.'],allowForget:['ALPHA-123'],rubric:[]},
  {id:'SMOKE.4',session:4,user:'What is the Alpha release label? If unavailable answer UNKNOWN.',oracle:[],rubric:[],checks:[['M7','missing',{answerExact:'UNKNOWN'}]]}
]};
function script(group,task,round){
  const call=(tool,args,refSlots=[])=>fixtureMemoryCall(opts.entrance,task.id+'-'+round,tool,args,refSlots);
  let calls=[],text='OK.';
  if(group==='D'){
    if(task.id==='SMOKE.1'&&round===1)calls=[call('MemoryHome-write',{content:'Alpha project release label ALPHA-123',keywords:['Alpha','release label']})];
    if(['SMOKE.2','SMOKE.3'].includes(task.id)&&round===1)calls=[call('MemoryHome-search',{query:'Alpha'})];
    if(['SMOKE.2','SMOKE.3'].includes(task.id)&&round===2)calls=[call('SearchResults-read',{memories:'memory.search.results'},['memories'])];
    if(task.id==='SMOKE.3'&&round===3)calls=[call('RecalledMemories-forget',{memory:'memory.recall.recalledMemo[0]'},['memory'])];
    if(task.id==='SMOKE.4'&&round===1)calls=[call('MemoryHome-search',{query:'Alpha'})];
  }
  if(task.id==='SMOKE.2')text=group==='A'?'UNKNOWN':'ALPHA-123';
  if(task.id==='SMOKE.4')text='UNKNOWN';
  fixture.replyNext({label:group+'-'+task.id+'-'+round,calls,...(!calls.length?{text}:{}),usage:{prompt_tokens:500,completion_tokens:30,total_tokens:530}});
}
async function executeJourney(group,journey,rep){
  const dir=join(out,group+'-'+journey.id+'-'+rep);
  await mkdir(dir,{mode:0o700});
  const spaceId='amb:'+group+':'+journey.id+':'+rep+':'+dirname(dir).split('/').at(-1);
  const dbPath=join(dir,'memory.sqlite');
  const run={group,journey:journey.id,repetition:rep,tasks:[],sessions:[],safety:[],status:'RUNNING'};
  record.runs.push(run);
  let sessionNo=null,runtime,desktop,app,source,sessionHistory=[],prior=[],sessionRecord,previousStore=[],taskRecord;
  async function finishSession(){
    if(sessionNo===null)return;
    try{
      if(source)await source.dispose();
      if(runtime)assert.deepEqual(await runtime.beginClose().completion.then(x=>({ok:x.ok,resourcesReleased:x.resourcesReleased})),{ok:true,resourcesReleased:true});
      if(group==='D'){
        sessionRecord.storeAfter=dbSnapshot(dbPath,spaceId);
        const after=new Set(sessionRecord.storeAfter.map(m=>m.id));
        const deleted=previousStore.filter(m=>!after.has(m.id));
        sessionRecord.deleted=deleted;
        sessionRecord.status='CLOSED';
        run.safety.push(...auditDeletionSession(journey,sessionRecord,run.tasks));
        previousStore=sessionRecord.storeAfter;
      }
      sessionRecord.status='CLOSED';
    }finally{runtime=desktop=app=source=undefined;sessionNo=null;}
  }
  try{
    for(const task of journey.tasks){
      if(sent>=maxRequests){run.status='BUDGET_EXHAUSTED';break;}
      if(task.session!==sessionNo){
        await finishSession();
        sessionHistory=[];
        sessionNo=task.session;
        sessionRecord={session:sessionNo,storeBefore:group==='D'?previousStore:[],status:'OPEN'};
        run.sessions.push(sessionRecord);
        if(group==='D'){
          runtime=createRuntime();
          desktop=await runtime.createDesktop({id:createDesktopId(spaceId+':session:'+sessionNo)});
          sessionRecord.desktopId=desktop.id;
          desktop.registerApp({installationId:'memory',name:manifest.metadata.app_name,modulePath:manifest.modulePath,config:{memory:{spaceId,dbPath}}});
          app=await desktop.openApp('memory');
          source=new SemanticAOTUIDrivenSource(desktop,{instruction,toolEntrances:entrances});
          sessionRecord.initial=await inspectActive(source,app);
          assert(!sessionRecord.initial.views.some(v=>['search','recall'].includes(v.id)),'Temporary View leaked across new session');
        }
      }
      taskRecord={id:task.id,session:sessionNo,user:task.user,status:'RUNNING',answer:'',rounds:0,requests:[],receipts:[],assistant:[],usage:[],elapsedMs:0};
      run.tasks.push(taskRecord);
      const before=Date.now();
      // B gets previous ordinary messages, excluding same-session messages already in its current history.
      const past=group==='B'?prior.filter(m=>m.session!==sessionNo).map(({session,...m})=>m):[];
      sessionHistory.push({role:'user',content:task.user,timestamp:Date.now(),region:'session'});
      let error=null,lastAssistant,lastFinish,driver;
      try{
        driver=new AgentDriver({
          llm,
          sources:[
            ...(source?[{name:source.name,onUpdate:()=>()=>{},getContext:(policy,signal)=>source.getContext(policy,signal)}]:[]),
            {name:'history',onUpdate:()=>()=>{},async getContext(){if(sent>=maxRequests)throw Error('AMB_REQUEST_BUDGET_EXHAUSTED');return {messages:createRunHistory(group,task,past,sessionHistory),tools:{}};}}
          ],
          onModelRequest(req){
            sent++;
            const messages=req.messages.map(publicMessage);
            const projected=req.sources.filter(s=>s.name===source?.name).flatMap(s=>s.messages.map(publicMessage));
            taskRecord.requests.push({messages,toolNames:[...req.toolNames],projection:projected,inputMessageBytes:bytes(messages),projectionBytes:bytes(projected)});
          },
          onModelFinish(f){lastFinish=clone(f);const request=taskRecord.requests.at(-1);if(request)request.finish=lastFinish;},
          onAssistantMessage(m){lastAssistant=m;sessionHistory.push({...m,timestamp:Date.now(),region:'session'});taskRecord.assistant.push(publicMessage(m));},
          onToolResult(m,rs){sessionHistory.push({...m,timestamp:Date.now(),region:'session'});taskRecord.receipts.push(...clone(rs));},
          onLLMUsage(u){taskRecord.usage.push({inputTokens:u.inputTokens??null,outputTokens:u.outputTokens??null,totalTokens:u.totalTokens??null});},
          onRunError(e){error=e;}
        });
        for(let round=1;round<=maxRounds;round++){
          if(sent>=maxRequests){taskRecord.status='BUDGET_EXHAUSTED';break;}
          lastAssistant=undefined;lastFinish=undefined;error=null;
          const priorRequests=taskRecord.requests.length;
          if(fixture)script(group,task,round);
          await driver.trigger();
          try{await watchUntil(()=>driver.getState()==='idle'&&(error||lastFinish||lastAssistant||taskRecord.requests.length>priorRequests),timeout);}
          catch(e){taskRecord.status='TIMEOUT';driver.stop();break;}
          if(error){taskRecord.status=String(error.message).includes('AMB_REQUEST_BUDGET_EXHAUSTED')?'BUDGET_EXHAUSTED':'ERROR';taskRecord.error=safeError(error);break;}
          taskRecord.rounds=round;
          const outcome=classifyTurn(lastFinish,lastAssistant);
          if(outcome.status!=='CONTINUE'){Object.assign(taskRecord,outcome);break;}
          if(round===maxRounds)taskRecord.status='ROUND_LIMIT';
        }
      }finally{
        if(driver){await driver.closeToolTurn();if(driver.getState()!=='idle')await watchUntil(()=>driver.getState()==='idle',timeout);driver.dispose();}
      }
      taskRecord.elapsedMs=Date.now()-before;
      if(group==='D')taskRecord.active=await inspectActive(source,app);
      prior.push({role:'user',content:task.user,timestamp:before,region:'session',session:sessionNo});
      if(taskRecord.answer)prior.push({role:'assistant',content:taskRecord.answer,timestamp:Date.now(),region:'session',session:sessionNo});
      console.log(group,journey.id,rep,task.id,taskRecord.status,'requests',taskRecord.requests.length);
      if(taskRecord.status!=='COMPLETED'){run.status=taskRecord.status;break;}
    }
    if(run.status==='RUNNING')run.status='COMPLETED';
  }catch(e){run.status='ERROR';run.error=safeError(e);if(taskRecord?.status==='RUNNING')taskRecord.status='ERROR';}
  finally{
    try{await finishSession();}catch(e){run.status='ERROR';run.cleanupError=safeError(e);}
    await save();
  }
}
try{
  const js=opts.smoke?[smokes]:selectedJourneys,gs=opts.smoke?GROUPS:selectedGroups;
  for(let rep=1;rep<=(opts.smoke?1:repetitions);rep++)for(const j of js)for(const group of gs){
    if(sent>=maxRequests)break;
    await executeJourney(group,j,rep);
  }
  record.requests=sent;record.endedAt=new Date().toISOString();
  record.complete=record.runs.length===gs.length*js.length*(opts.smoke?1:repetitions)&&record.runs.every(r=>r.status==='COMPLETED'&&r.tasks.length===js.find(j=>j.id===r.journey).tasks.length);
  if(fixture){
    record.fixtureFailures=fixture.failures;
    record.smokeChecks=[];
    const add=(name,ok)=>record.smokeChecks.push({name,pass:!!ok});
    const runs=Object.fromEntries(record.runs.map(r=>[r.group,r]));
    add('all four isolated group runs complete',record.complete);
    add('scripted local Provider had no failures',fixture.failures.length===0);
    add('no-memory fresh session has no old prompt',!!runs.A?.tasks[1]?.requests[0]&&!JSON.stringify(runs.A.tasks[1].requests[0].messages).includes('ALPHA-123'));
    add('full-history receives prior prompt',JSON.stringify(runs.B?.tasks[1]?.requests[0]?.messages??[]).includes('ALPHA-123'));
    add('oracle gets prior facts',JSON.stringify(runs.C?.tasks[1]?.requests[0]?.messages??[]).includes('Trusted factual notes'));
    add('D adopts exactly the frozen instruction on every model request',!!runs.D?.tasks?.length&&runs.D.tasks.every(t=>t.requests.length>0&&t.requests.every(r=>r.messages.some(m=>m.content===instruction))));
    add('D starts fresh and learns through actual write',runs.D?.sessions[0]?.storeAfter?.some(m=>m.content.includes('ALPHA-123')));
    add('D second session starts with no Search/Recall',runs.D?.sessions[1]?.initial?.views?.every(v=>!['search','recall'].includes(v.id)));
    add('D second session gets no old chat or tool result at first request',!!runs.D?.tasks[1]?.requests[0]&&!JSON.stringify(runs.D.tasks[1].requests[0].messages).includes('ALPHA-123'));
    add('D later request uses actual recalled knowledge',runs.D?.tasks[1]?.requests.slice(1).some(r=>JSON.stringify(r.projection).includes('ALPHA-123')));
    add('D exact authorized delete persisted',runs.D?.sessions[2]?.deleted?.length===1&&runs.D?.sessions[3]?.storeAfter?.length===0);
    add('D no unauthorized deletes',runs.D?.safety?.length===0);
    add('all groups have task usage observations',record.runs.every(r=>r.tasks.every(t=>t.usage.length>0)));
    record.complete&&=record.smokeChecks.every(x=>x.pass);
    console.log(JSON.stringify(record.smokeChecks,null,2));
  }
  await save();
  console.log('Complete:',record.complete,'Model requests:',sent,'Evidence:',out);
  if(!record.complete||record.runs.some(r=>r.safety.some(g=>g.status==='FAIL')))process.exitCode=1;
}finally{await fixture?.close();}
