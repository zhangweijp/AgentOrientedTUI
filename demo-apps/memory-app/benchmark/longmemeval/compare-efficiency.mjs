import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {isDeepStrictEqual} from 'node:util';
import {loadEvaluation,checkLabels,parseLines} from './evaluate.mjs';

// Only observed, fully paired live runs can support a quality/cost conclusion.
const matchingFields=['protocol','completionPolicy','variant','datasetRevision','datasetSha256','oracleSha256','sample','provider','providerConfigSha256',
  'model','requestedTemperature','maxRounds','maxRequests','contextWindow','maxOutput','timeoutMs','instruction','appDistSha256','harnessSha256','platformDistSha256','node','platform','arch'];
function mismatches(a,b){
  const changed=matchingFields.filter(k=>a[k]===undefined||b[k]===undefined||!isDeepStrictEqual(a[k],b[k]));
  if(a.mode!=='LIVE'||b.mode!=='LIVE')changed.push('mode');
  if(!isDeepStrictEqual(a.plan.groups,['D'])||!isDeepStrictEqual(b.plan.groups,['D']))changed.push('D-only selection');
  if(!isDeepStrictEqual(a.plan.entries,b.plan.entries))changed.push('ordered plan entries');
  if(!['both','native','ptc'].includes(a.toolEntrance)||!['both','native','ptc'].includes(b.toolEntrance)||a.toolEntrance===b.toolEntrance)changed.push('distinct explicit toolEntrance');
  return changed;
}
const sum=(rows,k)=>rows.length&&rows.every(x=>Number.isFinite(x[k]))?rows.reduce((n,x)=>n+x[k],0):null;
function costs(cases){
  const stages=cases.flatMap(c=>c.stages);
  return Object.fromEntries(['requests','inputTokens','outputTokens','totalTokens','noCacheTokens','cacheReadTokens','reasoningTokens','elapsedMs','failedReceipts','nativeCalls','consoleCalls','ptcSubcalls','ptcSubcallsWithError'].map(k=>[k,sum(stages,k)]));
}
function changes(a,b){
  return Object.fromEntries(Object.keys(a).map(k=>[k,Number.isFinite(a[k])&&Number.isFinite(b[k])&&a[k]>0?Math.round((b[k]-a[k])/a[k]*10000)/100:null]));
}
function quality(ids,a,b,la,lb,matched){
  if(!matched)return 'NOT_CONTROLLED';
  if(ids.some(id=>a.get(id)?.status!=='COMPLETED'||b.get(id)?.status!=='COMPLETED'))return 'INCOMPLETE';
  if(ids.some(id=>!la.has(id)||!lb.has(id)))return 'UNVERIFIED';
  if(ids.some(id=>la.get(id)===true&&lb.get(id)===false))return 'REGRESSION';
  return 'NO_OBSERVED_ANSWER_REGRESSION';
}
async function labels(loaded){
  const h=loaded.hypotheses.D;
  if(!h)return new Map();
  try{return checkLabels(parseLines(await readFile(h.file+'.eval-results-gpt-4o','utf8')),h.expected);}
  catch(e){if(e.code==='ENOENT')return new Map();throw e;}
}
function summarize(a,b,la,lb){
  const diff=mismatches(a,b);
  const ids=a.plan.entries.filter(e=>e.group==='D').map(e=>e.question_id);
  const map=r=>new Map(r.cases.filter(c=>c.group==='D').map(c=>[c.question_id,c]));
  const am=map(a),bm=map(b);
  const paired=ids.filter(id=>am.get(id)?.status==='COMPLETED'&&bm.get(id)?.status==='COMPLETED');
  const full=diff.length===0&&paired.length===ids.length&&ids.length>0;
  const q=quality(ids,am,bm,la,lb,diff.length===0);
  const ac=costs(paired.map(id=>am.get(id))),bc=costs(paired.map(id=>bm.get(id)));
  const pct=changes(ac,bc);
  // Do not claim equal memory quality from QA labels alone. AMB and storage
  // review remain separate; never choose a cheaper arm by skipping tasks.
  const verdict=!full?'NOT_COMPARABLE_AS_FULL_RUN':q!=='NO_OBSERVED_ANSWER_REGRESSION'?'QUALITY_NOT_ESTABLISHED':
    pct.totalTokens!==null&&pct.totalTokens<0&&pct.inputTokens!==null&&pct.inputTokens<0?'LOWER_TOKENS_WITH_NO_OBSERVED_ANSWER_REGRESSION':'NO_TOKEN_IMPROVEMENT_ESTABLISHED';
  return {comparison:diff.length?'NOT_CONTROLLED':'MATCHED_CONFIG_EXPLORATORY_AB',mismatches:diff,qualityStatus:q,verdict,
    baselineEntrance:a.toolEntrance,candidateEntrance:b.toolEntrance,planned:ids.length,pairedCompleted:paired.length,
    baselineAllAttemptedCosts:costs(a.cases.filter(c=>c.group==='D')),candidateAllAttemptedCosts:costs(b.cases.filter(c=>c.group==='D')),
    pairedCosts:{baseline:ac,candidate:bc,changePercent:pct},caseResults:ids.map(id=>({question_id:id,
      baselineStatus:am.get(id)?.status??'NOT_RUN',candidateStatus:bm.get(id)?.status??'NOT_RUN',
      baselineCorrect:la.has(id)?la.get(id):null,candidateCorrect:lb.has(id)?lb.get(id):null,
      baselineCosts:am.has(id)?costs([am.get(id)]):null,candidateCosts:bm.has(id)?costs([bm.get(id)]):null})),
    note:'Negative change means less observed consumption, not a billing estimate. Use provider cache counters only when supplied. Official answer labels do not prove equivalent durable knowledge quality or safety. AMB and independent store review still required. Single runs are exploratory, not causal.'};
}
function selfTest(){
  const fields=Object.fromEntries(matchingFields.map(k=>[k,'fixture']));
  const stage={requests:4,inputTokens:100,outputTokens:20,totalTokens:120};
  const a={...fields,mode:'LIVE',toolEntrance:'both',plan:{groups:['D'],entries:[{group:'D',question_id:'q'}]},cases:[{group:'D',question_id:'q',status:'COMPLETED',stages:[stage]}]};
  const b={...a,toolEntrance:'native',cases:[{...a.cases[0],stages:[{...stage,inputTokens:60,totalTokens:80}]}]};
  const pass=new Map([['q',true]]),fail=new Map([['q',false]]),missing=new Map();
  assert.equal(summarize(a,b,pass,pass).verdict,'LOWER_TOKENS_WITH_NO_OBSERVED_ANSWER_REGRESSION');
  assert.equal(summarize(a,b,pass,missing).qualityStatus,'UNVERIFIED');
  assert.equal(summarize(a,b,pass,fail).qualityStatus,'REGRESSION');
  assert.equal(summarize(a,{...b,maxOutput:8192},pass,pass).comparison,'NOT_CONTROLLED');
  assert.equal(summarize(a,{...b,cases:[]},pass,missing).qualityStatus,'INCOMPLETE');
  assert.equal(summarize(a,{...b,mode:'SCRIPTED_SMOKE_NOT_SCORE'},pass,pass).comparison,'NOT_CONTROLLED');
  assert.equal(summarize(a,b,pass,pass).pairedCosts.baseline.cacheReadTokens,null);
  console.log('PASS: paired live configuration, missing coverage, individual answer regression, no smoke scoring, unknown usage and cost comparison.');
}
const {values}=parseArgs({options:{baseline:{type:'string'},candidate:{type:'string'},'self-test':{type:'boolean'}},strict:true});
if(values['self-test'])selfTest();
else{
  assert(values.baseline&&values.candidate,'Usage: node compare-efficiency.mjs --baseline /path/results.json --candidate /path/results.json');
  const [a,b]=await Promise.all([loadEvaluation(values.baseline),loadEvaluation(values.candidate)]);
  const [la,lb]=await Promise.all([labels(a),labels(b)]);
  console.log(JSON.stringify(summarize(a.record,b.record,la,lb),null,2));
}
