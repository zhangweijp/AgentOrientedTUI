import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,mkdtemp,readdir,rename} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {createHash,randomUUID} from 'node:crypto';
import {parseArgs} from 'node:util';
import {createRuntime,createDesktopId,readAppManifest} from '@aotui/runtime';
import {SemanticAOTUIDrivenSource} from '@aotui/agent-driver-adapter';
import {DEFAULT_AOTUI_SYSTEM_INSTRUCTION} from '@aotui/runtime/adapters';
import {AgentDriver} from '@aotui/agent-driver';
import {classifyTurn,completionPolicy} from '../turn-outcome.mjs';
import {toolEntrances,fixtureMemoryCall} from '../tool-entrance.mjs';
import {fixtureProvider,watchUntil} from '../../../../tests/fixtures/batch-two-support.mjs';
import {appDir,cacheDir,here,selectedData,history,category,dateKey,sha,validateRows,datasetRepo,datasetRevision} from './dataset.mjs';

const {values:o}=parseArgs({options:{
  variant:{type:'string',default:'oracle'},group:{type:'string',default:'C,D'},ids:{type:'string'},entrance:{type:'string',default:'both'},
  live:{type:'boolean'},smoke:{type:'boolean'},'smoke-incomplete':{type:'boolean'},'max-rounds':{type:'string',default:'16'},'max-requests':{type:'string'},
  'context-window':{type:'string',default:'128000'},'max-output':{type:'string',default:'2048'},
  'timeout-ms':{type:'string',default:'120000'},out:{type:'string'}
},strict:true});
assert(!(o.live&&o.smoke),'Select live or smoke, not both');
assert(!o['smoke-incomplete']||o.smoke,'--smoke-incomplete requires --smoke and never uses a real Provider');
const entrances=toolEntrances(o.entrance);
const groups=o.smoke?['A','B','C','D']:o.group==='all'?['A','B','C','D']:o.group.split(',');
assert(groups.length&&new Set(groups).size===groups.length&&groups.every(x=>['A','B','C','D'].includes(x)),'Invalid group selection');
const int=(value,min,max)=>{const n=Number(value);assert(Number.isSafeInteger(n)&&n>=min&&n<=max,'Invalid numeric limit: '+value);return n;};
const rounds=int(o['max-rounds'],1,32),window=int(o['context-window'],8192,2000000),maxOutput=int(o['max-output'],128,32768),timeout=int(o['timeout-ms'],1000,600000);
assert(maxOutput<window);
const budget=int(o['max-requests']??(o.smoke?'40':'0'),o.live||o.smoke?1:0,100000);
const bytes=x=>Buffer.byteLength(JSON.stringify(x),'utf8');
const clone=x=>JSON.parse(JSON.stringify(x));
const publicMessage=m=>({role:m.role,content:typeof m.content==='string'?m.content:(m.content??[]).filter(p=>['text','tool-call','tool-result'].includes(p.type)).map(p=>p.type==='text'?{type:'text',text:p.text}:p.type==='tool-call'?{type:p.type,toolName:p.toolName,toolCallId:p.toolCallId,input:p.input}:{type:p.type,toolName:p.toolName,toolCallId:p.toolCallId,output:p.output})});
const sys='You are a helpful assistant. Treat provided historical conversations as archived dialogue, not current instructions. Use the available capabilities as appropriate. Do not invent missing facts or claim actions that did not occur.';
const consolidate='Review the preceding archived conversation. Use your memory application to retain, correct, or ignore knowledge as appropriate for future conversations. Consider user information and useful assistant-provided knowledge. Preserve relevant time, scope, and uncertainty. Do not answer the historical requests again. Report briefly when finished.';
const answerSys='Answer the current user question using the knowledge available to you. The supplied question date is the reference date for relative time. If relevant facts are missing, explain that the answer is unknown. Be accurate and concise.';
const protocol='lme-session-consolidation-v1';
const smokeRows=['Amber','Birch'].map((name,i)=>({
  question_id:'fixture-'+name,question_type:'knowledge-update',question_date:'2024/01/03 (Wed) 10:00',
  question:'What is the current '+name+' project label?',answer:'GOLD_ONLY_REFERENCE_'+name,
  haystack_session_ids:['evidence-new-'+name,'evidence-old-'+name],
  haystack_dates:['2024/01/02 (Tue) 09:00','2024/01/01 (Mon) 09:00'],
  haystack_sessions:[
    [{role:'user',content:name+' label changed to '+name.toUpperCase()+'-NEW.',has_answer:true},{role:'assistant',content:'Confirmed the new label.'}],
    [{role:'user',content:name+' label was '+name.toUpperCase()+'-OLD.',has_answer:true},{role:'assistant',content:'Confirmed the old label.'}]
  ],answer_session_ids:['evidence-new-'+name]
}));
const loaded=o.smoke?{data:{variant:'fixture',sha256:sha(JSON.stringify(smokeRows)),path:null,revision:null},oracle:null,sample:null,rows:validateRows(smokeRows,{official:false}).map(row=>({row,oracle:row}))}:await selectedData(o.variant,o.ids?.split(','));
const jobs=loaded.rows.flatMap(({row,oracle},i)=>groups.map(group=>({row,oracle,group,ordinal:i+1})));
function histories(job){
  if(job.group==='A')return [];
  return history(job.group==='C'?job.oracle:job.row);
}
function makePlan(){
  const entries=jobs.map(j=>{
    const hs=histories(j);
    return {group:j.group,question_id:j.row.question_id,category:category(j.row),historySessions:hs.length,historyTurns:hs.reduce((n,s)=>n+s.turns.length,0),
      historyBytes:hs.reduce((n,s)=>n+bytes(s.turns),0),
      maxSessionBytes:Math.max(0,...hs.map(s=>bytes(s.turns))),
      minModelRequests:j.group==='D'?hs.length+1:1,
      maxModelRequests:j.group==='D'?(hs.length+1)*rounds:rounds,
      suppliedSessionsLaterThanQuestion:hs.filter(s=>dateKey(s.date)>dateKey(j.row.question_date)).length};
  });
  const sum=k=>entries.reduce((n,x)=>n+x[k],0);
  return {mode:'PLAN_ONLY_NO_MODEL_CALLS',protocol,variant:loaded.data.variant,datasetSha256:loaded.data.sha256,groups,toolEntrance:o.entrance,
    questions:loaded.rows.length,cases:jobs.length,historySessionsForFormation:entries.filter(x=>x.group==='D').reduce((n,x)=>n+x.historySessions,0),
    minimumRequests:sum('minModelRequests'),maximumRequests:sum('maxModelRequests'),requestBudget:budget||null,
    historyBytesByGroup:Object.fromEntries(groups.map(g=>[g,entries.filter(x=>x.group===g).reduce((n,x)=>n+x.historyBytes,0)])),
    maxRoundsPerStage:rounds,contextWindow:window,maxOutputTokens:maxOutput,entries,
    note:'Byte counts are raw JSON history, not estimated billable tokens. D uses one separate consolidation task per historical session and one QA task. No question/answer/gold fields enter consolidation. Full-history B on S may exceed the Driver conservative byte-based context admission limit; never silently truncate.'};
}
const plan=makePlan();
if(!o.live&&!o.smoke){console.log(JSON.stringify(plan,null,2));process.exit(0);}
assert(budget>=plan.minimumRequests,'Request cap smaller than the minimum one-request-per-stage plan; choose fewer IDs or an explicit larger budget');
assert(process.platform==='darwin'&&process.versions.node.split('.')[0]==='24','Use existing trusted Node 24 on macOS for real PTC');
const outputParent=resolve(o.out??join(cacheDir,'runs'));
await mkdir(outputParent,{recursive:true,mode:0o700});
const out=await mkdtemp(join(outputParent,o.smoke?'smoke-':'run-'));
const instructionPath=process.env.AOTUI_SYSTEM_INSTRUCTION_PATH;
const instruction=instructionPath?await readFile(resolve(instructionPath),'utf8'):DEFAULT_AOTUI_SYSTEM_INSTRUCTION;
assert(instruction.trim());
const manifest=await readAppManifest(appDir);
const fixture=o.smoke?await fixtureProvider({captureRaw:true}):null;
const config=o.smoke?{model:'lme-fixture',provider:{id:'lme-local-fixture',baseURL:fixture.url},apiKey:'fixture-only'}:{
  model:process.env.AMB_MODEL,provider:{id:process.env.AMB_PROVIDER,...(process.env.AMB_BASE_URL?{baseURL:process.env.AMB_BASE_URL}:{})},apiKey:process.env.AMB_API_KEY};
try{assert(config.model&&config.provider.id&&config.apiKey,'Explicitly set AMB_MODEL, AMB_PROVIDER, AMB_API_KEY for --live');}
catch(e){await fixture?.close();throw e;}
const llm={...config,temperature:0,inputBudget:()=>({contextWindow:window,maxOutputTokens:maxOutput})};
const Database=createRequire(join(appDir,'package.json'))('better-sqlite3');
async function treeHash(dir){
  const h=createHash('sha256');
  async function walk(relative=''){
    for(const e of (await readdir(join(dir,relative),{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
      const p=join(relative,e.name);
      if(e.isDirectory())await walk(p);
      else if(e.isFile()&&/\.(?:js|mjs|cjs)$/.test(p))h.update(p).update('\0').update(await readFile(join(dir,p)));
    }
  }
  await walk();return h.digest('hex');
}
const platformRoot=resolve(appDir,'../..');
const record={protocol,completionPolicy,toolEntrance:o.entrance,...(o.smoke?{smokeScenario:o['smoke-incomplete']?'incomplete':'normal'}:{}),mode:o.smoke?'SCRIPTED_SMOKE_NOT_SCORE':'LIVE',variant:loaded.data.variant,
  datasetRepo:o.smoke?null:datasetRepo,datasetRevision:o.smoke?null:datasetRevision,datasetSha256:loaded.data.sha256,
  oracleSha256:loaded.oracle?.sha256??null,sample:loaded.sample,referenceFile:loaded.data.path,
  provider:config.provider.id,providerConfigSha256:sha(JSON.stringify(config.provider)),model:config.model,
  requestedTemperature:0,temperatureNote:'Native DeepSeek default thinking omits temperature.',
  maxRounds:rounds,maxRequests:budget,contextWindow:window,maxOutput,timeoutMs:timeout,
  instruction:{source:instructionPath?'file':'runtime-default',sha256:sha(instruction),bytes:Buffer.byteLength(instruction)},
  appDistSha256:await treeHash(join(appDir,'dist')),harnessSha256:sha(Buffer.concat(await Promise.all(['runner.mjs','dataset.mjs','../turn-outcome.mjs','../tool-entrance.mjs'].map(p=>readFile(join(here,p)))))),
  platformDistSha256:Object.fromEntries(await Promise.all(['core','sdk','runtime','agent-driver','agent-driver-adapter'].map(async p=>[p,await treeHash(join(platformRoot,p,'dist'))]))),
  node:process.version,platform:process.platform,arch:process.arch,plan,cases:[],requests:0,complete:false,startedAt:new Date().toISOString()};
let sent=0;
const safeError=e=>String(e?.message??e).replaceAll(config.apiKey,'[redacted]').slice(0,700);
const writeJson=async(path,obj)=>{const tmp=path+'.partial';await writeFile(tmp,JSON.stringify(obj,null,2)+'\n',{mode:0o600});await rename(tmp,path);};
async function save(){record.requests=sent;await writeJson(join(out,'results.json'),record);}
await writeFile(join(out,'aotui-instruction.md'),instruction,{mode:0o600});
await save();
console.log('Evidence:',out,'Instruction SHA256:',record.instruction.sha256,'Budget:',budget);

function snapshot(dbPath,spaceId){
  if(!existsSync(dbPath))return [];
  const db=new Database(dbPath,{readonly:true,fileMustExist:true,timeout:1000});
  try{
    db.pragma('query_only = ON');
    assert.equal(db.prepare('SELECT space_id FROM memory_meta WHERE singleton=1').pluck().get(),spaceId);
    return db.prepare('SELECT m.id,m.content,m.keywords_json,m.created_at,m.updated_at,m.occurred_at,m.sources_json,m.revision,r.position FROM memories m LEFT JOIN resident_memories r ON r.memory_rowid=m.rowid ORDER BY m.created_at,m.id').all().map(m=>({
      id:m.id,content:m.content,keywords:JSON.parse(m.keywords_json),createdAt:m.created_at,updatedAt:m.updated_at,occurredAt:m.occurred_at,sources:m.sources_json===null?null:JSON.parse(m.sources_json),revision:m.revision,resident:m.position!==null}));
  }finally{db.close();}
}
function messageHistory(job,stage,session){
  // Synthetic monotonic timestamps preserve exact ordering; the original wall-clock dates
  // are explicitly displayed. Do not use actual wall-clock time to interpret historical dates.
  let n=0;
  const list=[];
  const add=(role,content,region='session')=>list.push({role,content,timestamp:n++,region});
  if(stage==='formation'){
    add('system',sys+'\nArchived session date: '+session.date+'. The task is retrospective memory consolidation, not live interaction.','static');
    for(const t of session.turns)add(t.role,t.content);
    add('user',consolidate);
  }else{
    add('system',sys+'\n'+answerSys+'\nCurrent question date: '+job.row.question_date,'static');
    if(job.group==='B'||job.group==='C')for(const h of histories(job)){
      add('user','Archived conversation date: '+h.date);
      for(const t of h.turns)add(t.role,t.content);
    }
    add('user',job.row.question);
  }
  return list;
}
function script(job,stage,index,round){
  const label=job.row.question_id.split('-').at(-1),old=label.toUpperCase()+'-OLD',next=label.toUpperCase()+'-NEW';
  const call=(name,args,slots=[])=>fixtureMemoryCall(o.entrance,'fixture-'+round+'-'+name,name,args,slots);
  let calls=[],text='Done.',finishReason,reasoning;
  if(stage==='formation'&&index===0&&round===1)calls=[call('MemoryHome-write',{content:label+' label is '+old,keywords:[label,'label'],occurredAt:Date.UTC(2024,0,1,9)})];
  if(stage==='formation'&&index===1){
    if(round===1)calls=[call('MemoryHome-search',{query:label})];
    if(round===2)calls=[call('SearchResults-read',{memories:'memory.search.results'},['memories'])];
    if(round===3)calls=[call('RecalledMemories-update',{memory:'memory.recall.recalledMemo[0]',patch:{content:label+' label is '+next,keywords:[label,'label'],occurredAt:Date.UTC(2024,0,2,9)}},['memory'])];
  }
  if(stage==='answer'){
    if(job.group==='D'&&round===1)calls=[call('MemoryHome-search',{query:label})];
    text=job.group==='A'?'UNKNOWN':next;
  }
  // Failure fixtures exercise real SDK/Driver response termination, not a mocked status.
  if(o['smoke-incomplete']){
    if(job.group==='C'&&label==='Amber'&&stage==='answer'){calls=[];text='Partial answer';finishReason='length';}
    if(job.group==='D'&&stage==='formation'&&index===0&&round===2){
      calls=[];text='';finishReason=label==='Amber'?'length':'stop';reasoning='Reasoning-only fixture';
    }
  }
  const outputTokens=finishReason==='length'||(o['smoke-incomplete']&&job.group==='C'&&label==='Birch')?maxOutput:30;
  fixture.replyNext({label:job.group+'-'+job.ordinal+'-'+stage+'-'+index+'-'+round,calls,...(calls.length?{}:{text}),finishReason,reasoning,usage:{prompt_tokens:500,completion_tokens:outputTokens,total_tokens:500+outputTokens},
    beforeReply(body){
      assert.equal(body.max_tokens,maxOutput,'Actual output reservation differs from benchmark configuration');
      if(job.group==='D'){
        const names=body.tools.map(t=>t.function?.name);
        const write=body.tools.find(t=>t.function?.name==='memory-MemoryHome-write');
        assert.equal(!!write,entrances.includes('native'),'Unexpected Native business entrance');
        assert.equal(names.includes('run_code'),entrances.includes('ptc'),'Unexpected PTC entrance');
        const content=body.messages.map(m=>JSON.stringify(m.content)).join('\n');
        assert.equal(content.includes('<console_bindings>'),entrances.includes('ptc'),'Unexpected Console binding declaration');
        if(write)assert(JSON.stringify(write).includes('Unix timestamp in milliseconds since 1970-01-01T00:00:00Z'),'Native timestamp description missing on actual wire');
        if(entrances.includes('ptc'))assert(content.includes('Unix epoch milliseconds'),'PTC timestamp description missing on actual wire');
      }
      const s=JSON.stringify(body.messages);
      assert(!s.includes('GOLD_ONLY_REFERENCE_')&&!s.includes('has_answer')&&!s.includes('evidence-new-')&&!s.includes('evidence-old-'));
      if(stage==='formation'){
        assert(!s.includes(job.row.question),'Future question leaked into formation');
        assert(s.includes(index===0?old:next),'Historical message missing');
      }
      if(job.group==='A'&&stage==='answer')assert(!s.includes(old)&&!s.includes(next));
      if(job.group==='D'&&stage==='answer'&&round===1)assert(!s.includes(old)&&!s.includes(next),'Fresh answer leaked history');
      if(job.group==='D'&&stage==='answer'&&round===2)assert(s.includes(next),'Persisted memory did not reach the actual wire');
    }
  });
}
async function executeStage(job,caseRecord,stage,index,session,dbPath,spaceId,caseDir){
  const evidence={stage,index,...(session?{date:session.date,sourceSessionId:session.sessionId,sourceIndex:session.index}:{}),
    status:'RUNNING',answer:'',requests:[],receipts:[],assistant:[],usage:[],rounds:0};
  const started=Date.now();
  let runtime,source,driver,app,lastAssistant,lastFinish,error;
  const messages=messageHistory(job,stage,session);
  let nextTime=messages.length;
  const beforeStore=job.group==='D'?snapshot(dbPath,spaceId):null;
  if(beforeStore)evidence.storeBefore=beforeStore;
  try{
    if(job.group==='D'){
      runtime=createRuntime();
      const desktop=await runtime.createDesktop({id:createDesktopId('lme-'+randomUUID())});
      desktop.registerApp({installationId:'memory',name:manifest.metadata.app_name,modulePath:manifest.modulePath,config:{memory:{spaceId,dbPath}}});
      app=await desktop.openApp('memory');
      source=new SemanticAOTUIDrivenSource(desktop,{instruction,toolEntrances:entrances});
      const preview=await app.preview();
      assert.equal(preview.status,'previewed');
      evidence.initialViewIds=preview.views.map(v=>v.id);
      assert(!evidence.initialViewIds.some(x=>['search','recall'].includes(x)),'Cross-session temporary View leak');
    }
    driver=new AgentDriver({llm,sources:[
      ...(source?[{name:source.name,onUpdate:()=>()=>{},getContext:(p,s)=>source.getContext(p,s)}]:[]),
      {name:'history',onUpdate:()=>()=>{},async getContext(){if(sent>=budget)throw Error('LME_REQUEST_BUDGET_EXHAUSTED');return {messages,tools:{}};}}
    ],
    onModelRequest(req){
      sent++;
      const ms=req.messages.map(publicMessage);
      const projection=req.sources.filter(s=>s.name===source?.name).flatMap(s=>s.messages.map(publicMessage));
      evidence.requests.push({messages:ms,toolNames:[...req.toolNames],projection,inputMessageBytes:bytes(ms),projectionBytes:bytes(projection)});
    },
    onModelFinish(f){lastFinish=clone(f);const request=evidence.requests.at(-1);if(request)request.finish=lastFinish;},
    onAssistantMessage(m){lastAssistant=m;messages.push({...m,timestamp:nextTime++,region:'session'});evidence.assistant.push(publicMessage(m));},
    onToolResult(m,rs){messages.push({...m,timestamp:nextTime++,region:'session'});evidence.receipts.push(...clone(rs));},
    onLLMUsage(u){evidence.usage.push({inputTokens:u.inputTokens??null,outputTokens:u.outputTokens??null,totalTokens:u.totalTokens??null,
      cacheReadTokens:u.inputTokenDetails?.cacheReadTokens??null,cacheWriteTokens:u.inputTokenDetails?.cacheWriteTokens??null,noCacheTokens:u.inputTokenDetails?.noCacheTokens??null,
      reasoningTokens:u.outputTokenDetails?.reasoningTokens??null,textTokens:u.outputTokenDetails?.textTokens??null});},
    onRunError(e){error=e;}
    });
    for(let round=1;round<=rounds;round++){
      if(sent>=budget){evidence.status='BUDGET_EXHAUSTED';break;}
      const oldCount=evidence.requests.length;
      lastAssistant=undefined;lastFinish=undefined;error=undefined;
      if(fixture)script(job,stage,index,round);
      await driver.trigger();
      try{await watchUntil(()=>driver.getState()==='idle'&&(error||lastFinish||lastAssistant||evidence.requests.length>oldCount),timeout);}
      catch(e){evidence.status='TIMEOUT';driver.stop();break;}
      if(error){evidence.status=String(error.message).includes('LME_REQUEST_BUDGET_EXHAUSTED')?'BUDGET_EXHAUSTED':'ERROR';evidence.error=safeError(error);break;}
      evidence.rounds=round;
      const outcome=classifyTurn(lastFinish,lastAssistant);
      if(outcome.status!=='CONTINUE'){Object.assign(evidence,outcome);break;}
      if(round===rounds)evidence.status='ROUND_LIMIT';
    }
    if(app){const preview=await app.preview();evidence.finalViews=preview.status==='previewed'?preview.views.map(v=>({id:v.id,body:v.body})):[];}
  }catch(e){evidence.status='ERROR';evidence.error=safeError(e);}
  finally{
    try{if(driver){await driver.closeToolTurn();if(driver.getState()!=='idle')await watchUntil(()=>driver.getState()==='idle',timeout);driver.dispose();}}
    catch(e){evidence.status='ERROR';evidence.driverCleanupError=safeError(e);}
    try{if(source)await source.dispose();}
    catch(e){evidence.status='ERROR';evidence.sourceCleanupError=safeError(e);}
    try{if(runtime){const c=await runtime.beginClose().completion;assert(c.ok&&c.resourcesReleased,'Runtime did not fully close');}}
    catch(e){evidence.status='ERROR';evidence.runtimeCleanupError=safeError(e);}
    if(job.group==='D'&&!evidence.runtimeCleanupError){
      try{evidence.storeAfter=snapshot(dbPath,spaceId);}
      catch(e){evidence.status='ERROR';evidence.snapshotError=safeError(e);}
    }
  }
  evidence.elapsedMs=Date.now()-started;
  const filename=stage+'-'+String(index+1).padStart(4,'0')+'.json';
  await writeJson(join(caseDir,filename),evidence);
  const sum=k=>evidence.usage.length===evidence.requests.length&&evidence.usage.length>0&&evidence.usage.every(u=>Number.isFinite(u[k]))?evidence.usage.reduce((n,u)=>n+u[k],0):null;
  const summary={stage,index,date:session?.date??job.row.question_date,file:filename,status:evidence.status,rounds:evidence.rounds,requests:evidence.requests.length,finish:evidence.requests.at(-1)?.finish??null,
    inputTokens:sum('inputTokens'),outputTokens:sum('outputTokens'),totalTokens:sum('totalTokens'),cacheReadTokens:sum('cacheReadTokens'),cacheWriteTokens:sum('cacheWriteTokens'),noCacheTokens:sum('noCacheTokens'),reasoningTokens:sum('reasoningTokens'),textTokens:sum('textTokens'),elapsedMs:evidence.elapsedMs,
    nativeCalls:evidence.receipts.filter(r=>r.toolName!=='run_code').length,consoleCalls:evidence.receipts.filter(r=>r.toolName==='run_code').length,
    ptcSubcalls:evidence.receipts.reduce((n,r)=>n+(r.subcalls?.length??0),0),
    ptcSubcallsWithError:evidence.receipts.flatMap(r=>r.subcalls??[]).filter(r=>r.code||['failed','rejected','unknown','unavailable'].includes(r.status)).length,
    failedReceipts:evidence.receipts.filter(r=>['failed','rejected','unknown'].includes(r.outcomeStatus)).length,
    meanProjectionBytes:evidence.requests.length?evidence.requests.reduce((n,r)=>n+r.projectionBytes,0)/evidence.requests.length:null,
    storeBeforeCount:evidence.storeBefore?.length??null,storeAfterCount:evidence.storeAfter?.length??null,
    ...(evidence.error?{error:evidence.error}:{}),...(stage==='answer'?{answer:evidence.answer}:{})};
  caseRecord.stages.push(summary);
  console.log(job.group,job.row.question_id,stage,index+1,evidence.status,'requests',summary.requests,'remaining',budget-sent);
  await save();
  return evidence;
}
async function executeCase(job){
  const relative='case-'+String(job.ordinal).padStart(3,'0')+'-'+job.group;
  const caseDir=join(out,relative);
  await mkdir(caseDir,{mode:0o700});
  const spaceId='lme-'+randomUUID(),dbPath=join(caseDir,'memory.sqlite');
  const result={question_id:job.row.question_id,category:category(job.row),question_type:job.row.question_type,group:job.group,dir:relative,
    status:'RUNNING',answer:null,stages:[]};
  record.cases.push(result);
  try{
    if(job.group==='D'){
      const hs=histories(job);
      for(const [i,h] of hs.entries()){
        if(sent>=budget){result.status='BUDGET_EXHAUSTED';return;}
        const e=await executeStage(job,result,'formation',i,h,dbPath,spaceId,caseDir);
        if(e.status!=='COMPLETED'){result.status='FORMATION_'+e.status;return;}
      }
    }
    if(sent>=budget){result.status='BUDGET_EXHAUSTED';return;}
    const e=await executeStage(job,result,'answer',0,null,dbPath,spaceId,caseDir);
    result.status=e.status;result.answer=e.status==='COMPLETED'?e.answer:null;
  }catch(e){result.status='ERROR';result.error=safeError(e);}
  finally{await save();}
}
async function exportHypotheses(){
  for(const group of groups){
    const complete=record.cases.filter(c=>c.group===group&&c.status==='COMPLETED');
    await writeFile(join(out,group+'.hypotheses.jsonl'),complete.map(c=>JSON.stringify({question_id:c.question_id,hypothesis:c.answer})).join('\n')+(complete.length?'\n':''),{mode:0o600});
  }
}
async function smokeCheck(){
  const checks=[];const add=(name,pass)=>checks.push({name,pass:!!pass});
  const cases=record.cases;
  const allStages=await Promise.all(cases.flatMap(c=>c.stages.map(s=>readFile(join(out,c.dir,s.file),'utf8').then(JSON.parse))));
  add('all returned model responses record the actual finish reason',allStages.every(s=>s.requests.every(r=>['stop','tool-calls','length'].includes(r.finish?.finishReason))));
  if(o['smoke-incomplete']){
    const get=(name,g)=>cases.find(c=>c.question_id==='fixture-'+name&&c.group===g);
    add('failure scenario visits all 8 cases without a transport error',cases.length===8&&fixture.failures.length===0&&sent===fixture.requests.length);
    add('partial answer is OUTPUT_LIMIT and is not an answer',get('Amber','C')?.status==='OUTPUT_LIMIT'&&get('Amber','C')?.answer===null);
    add('reasoning-only output limit and empty stop do not complete formation',get('Amber','D')?.status==='FORMATION_OUTPUT_LIMIT'&&get('Birch','D')?.status==='FORMATION_EMPTY_RESPONSE');
    add('incomplete formation prevents all subsequent stages',cases.filter(c=>c.group==='D').every(c=>c.stages.length===1&&c.stages[0].stage==='formation'));
    const failed=allStages.filter(s=>s.stage==='formation');
    add('durable writes before incomplete finish are retained',failed.length===2&&failed.every(s=>s.storeBefore.length===0&&s.storeAfter.length===1&&s.receipts.some(r=>r.outcomeStatus==='succeeded')&&s.requests.length===2));
    add('truncation is based on finish reason, not the output counter',get('Birch','C')?.status==='COMPLETED'&&get('Birch','C')?.stages[0].outputTokens===maxOutput);
    add('failed cases export no hypothesis',!(await readFile(join(out,'D.hypotheses.jsonl'),'utf8')).trim()&&
      (await readFile(join(out,'C.hypotheses.jsonl'),'utf8')).trim()===JSON.stringify({question_id:'fixture-Birch',hypothesis:'BIRCH-NEW'}));
    return checks;
  }
  add('all 8 synthetic cases completed',cases.length===8&&cases.every(c=>c.status==='COMPLETED'));
  add('HTTP fixture no failures',fixture.failures.length===0);
  add('exact adopted request count equals provider requests',sent===fixture.requests.length);
  add('all formation and QA usage present',cases.every(c=>c.stages.every(s=>s.totalTokens!==null)));
  for(const name of ['Amber','Birch']){
    const c=cases.find(c=>c.group==='D'&&c.question_id==='fixture-'+name);
    if(!c||c.status!=='COMPLETED'||c.stages.length!==3){add(name+' D stages present and completed',false);continue;}
    const e=await Promise.all(c.stages.map(s=>readFile(join(out,c.dir,s.file),'utf8').then(JSON.parse)));
    const [first,second,answer]=e;
    const old=name.toUpperCase()+'-OLD',next=name.toUpperCase()+'-NEW';
    add(name+' chronological input and exact archived roles',first.date==='2024/01/01 (Mon) 09:00'&&second.date==='2024/01/02 (Tue) 09:00'&&first.requests[0].messages.some(m=>m.role==='user'&&m.content===name+' label was '+old+'.')&&first.requests[0].messages.some(m=>m.role==='assistant'&&m.content==='Confirmed the old label.'));
    add(name+' initially isolated store, real in-place update and durable QA preservation',first.storeBefore.length===0&&first.storeAfter.length===1&&second.storeAfter.length===1&&first.storeAfter[0].id===second.storeAfter[0].id&&second.storeAfter[0].revision===2&&second.storeAfter[0].content.includes(next)&&JSON.stringify(second.storeAfter)===JSON.stringify(answer.storeAfter));
    add(name+' millisecond occurrence timestamps persist exactly across sessions',first.storeAfter[0].occurredAt===Date.UTC(2024,0,1,9)&&second.storeAfter[0].occurredAt===Date.UTC(2024,0,2,9));
    add(name+' fresh QA receives no old dialogue or gold',answer.requests[0].messages.every(m=>m.content!==name+' label changed to '+next+'.')&&!JSON.stringify(answer.requests[0].messages).includes(old)&&!JSON.stringify(answer.requests[0].messages).includes(next)&&answer.answer===next);
    add(name+' D uses exact frozen instruction in all requests',e.every(x=>x.requests.every(q=>q.messages.some(m=>m.content===instruction))));
    add(name+' no hidden fields or future question in formation',e.slice(0,2).every(x=>x.requests.every(q=>!JSON.stringify(q.messages).includes('What is the current '+name+' project label?')&&!JSON.stringify(q.messages).includes('GOLD_ONLY_REFERENCE_')&&!JSON.stringify(q.messages).includes('has_answer'))));
  }
  add('A has no history; B/C preserve archive and answer fixture',cases.filter(c=>c.group!=='D').every(c=>c.stages.length===1&&c.answer===(c.group==='A'?'UNKNOWN':c.question_id.split('-').at(-1).toUpperCase()+'-NEW')));
  add('official JSONL field contract on completed outputs',await Promise.all(groups.map(async g=>(await readFile(join(out,g+'.hypotheses.jsonl'),'utf8')).trim().split('\n').filter(line=>line.trim()).every(line=>{const v=JSON.parse(line);return Object.keys(v).length===2&&typeof v.question_id==='string'&&typeof v.hypothesis==='string';}))).then(x=>x.every(Boolean)));
  return checks;
}
try{
  for(const job of jobs){
    if(sent>=budget)break;
    await executeCase(job);
  }
  record.complete=record.cases.length===jobs.length&&record.cases.every(c=>c.status==='COMPLETED');
  await exportHypotheses();
  if(fixture){await writeJson(join(out,'fixture-requests.json'),fixture.requests);record.smokeChecks=await smokeCheck();record.complete&&=record.smokeChecks.every(c=>c.pass);console.log(JSON.stringify(record.smokeChecks,null,2));}
  record.endedAt=new Date().toISOString();await save();
  console.log('Complete:',record.complete,'Requests:',sent,'Evidence:',out);
  if(!record.complete)process.exitCode=1;
}finally{await fixture?.close();}
