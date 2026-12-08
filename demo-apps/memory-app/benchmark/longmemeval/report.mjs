import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {categories} from './dataset.mjs';
import {loadEvaluation,checkLabels,parseLines,judgeModel,evaluatorRevision} from './evaluate.mjs';

const fraction=(a,b)=>b?a/b:null;
export function coverage(planned,completed,labels){
  const judged=planned.filter(id=>labels.has(id));
  const n=judged.filter(id=>labels.get(id)).length;
  return {planned:planned.length,completed:planned.filter(id=>completed.has(id)).length,judged:judged.length,correct:n,
    completionRate:fraction(planned.filter(id=>completed.has(id)).length,planned.length),
    judgeCoverage:fraction(judged.length,planned.length),
    accuracy:planned.length>0&&judged.length===planned.length?fraction(n,planned.length):null,
    observedJudgedAccuracy:fraction(n,judged.length),
    conservativeCorrectOverPlanned:fraction(n,planned.length)};
}
function costs(stages){
  const totals=k=>stages.length>0&&stages.every(s=>Number.isFinite(s[k]))?stages.reduce((n,s)=>n+s[k],0):null;
  const requests=stages.reduce((n,s)=>n+s.requests,0);
  return {stages:stages.length,requests,inputTokens:totals('inputTokens'),outputTokens:totals('outputTokens'),totalTokens:totals('totalTokens'),
    cacheReadTokens:totals('cacheReadTokens'),cacheWriteTokens:totals('cacheWriteTokens'),noCacheTokens:totals('noCacheTokens'),reasoningTokens:totals('reasoningTokens'),textTokens:totals('textTokens'),
    elapsedMs:totals('elapsedMs'),nativeCalls:totals('nativeCalls'),consoleCalls:totals('consoleCalls'),ptcSubcalls:totals('ptcSubcalls'),ptcSubcallsWithError:totals('ptcSubcallsWithError'),failedReceipts:totals('failedReceipts'),
    meanProjectionBytes:requests&&stages.every(s=>s.requests===0||Number.isFinite(s.meanProjectionBytes))?stages.reduce((n,s)=>n+(s.meanProjectionBytes??0)*s.requests,0)/requests:null};
}
function selfTest(){
  const planned=['one','two','three'];
  const partial=coverage(planned,new Set(['one','two']),new Map([['one',true],['two',false]]));
  assert.equal(partial.accuracy,null);assert.equal(partial.observedJudgedAccuracy,.5);assert.equal(partial.conservativeCorrectOverPlanned,1/3);
  assert.equal(coverage(planned,new Set(planned),new Map([['one',true],['two',false],['three',true]])).accuracy,2/3);
  const expected=new Map([['one','answer']]);
  const label={question_id:'one',hypothesis:'answer',autoeval_label:{model:judgeModel,label:true}};
  assert.deepEqual(checkLabels([label],expected),new Map([['one',true]]));
  assert.throws(()=>checkLabels([label,label],expected));
  assert.throws(()=>checkLabels([{...label,hypothesis:'different'}],expected));
  assert.throws(()=>checkLabels([{...label,autoeval_label:{model:'other',label:true}}],expected));
  assert.throws(()=>checkLabels([{...label,autoeval_label:{model:judgeModel,label:'yes'}}],expected));
  assert.equal(costs([{requests:1,inputTokens:null}]).inputTokens,null);
  console.log('PASS: incomplete results are not accuracy; judge identity, hypothesis and duplicate checks; missing usage is null.');
}
const {values}=parseArgs({options:{run:{type:'string'},'self-test':{type:'boolean'}},strict:true});
if(values['self-test']){selfTest();process.exit(0);}
assert(values.run,'Usage: node report.mjs --run /path/results.json');
const {record,folder,hypotheses}=await loadEvaluation(values.run);
const groups={};
for(const g of record.plan.groups){
  const entries=record.plan.entries.filter(e=>e.group===g),cases=record.cases.filter(c=>c.group===g);
  const h=hypotheses[g];
  const judgeFile=h.file+'.eval-results-gpt-4o';
  let labels=new Map(),judgePresent=false;
  try{labels=checkLabels(parseLines(await readFile(judgeFile,'utf8')),h.expected);judgePresent=true;}
  catch(e){if(e.code!=='ENOENT')throw e;}
  const ids=entries.map(e=>e.question_id),completed=new Set(h.expected.keys());
  const stages=cases.flatMap(c=>c.stages);
  groups[g]={...coverage(ids,completed,labels),judgePresent,judgeFile:judgePresent?judgeFile:null,
    byCategory:Object.fromEntries(categories.map(c=>[c,coverage(entries.filter(e=>e.category===c).map(e=>e.question_id),completed,labels)])),
    formationCosts:costs(stages.filter(s=>s.stage==='formation')),answerCosts:costs(stages.filter(s=>s.stage==='answer')),totalCosts:costs(stages),
    cases:entries.map(e=>{
      const c=cases.find(c=>c.question_id===e.question_id);
      return {question_id:e.question_id,category:e.category,status:c?.status??'NOT_RUN',correct:labels.has(e.question_id)?labels.get(e.question_id):null,
        evidenceDir:c?.dir??null,stageFailure:c?.stages.find(s=>s.status!=='COMPLETED')??null,
        diagnostic:'Inspect recorded formation snapshots and adopted requests before attributing an incorrect answer to formation, retrieval, interaction or reasoning.'};
    })};
}
const completeGroups=Object.values(groups).every(g=>g.accuracy!==null);
const sameIds=record.plan.groups.every(g=>JSON.stringify(record.plan.entries.filter(e=>e.group===g).map(e=>e.question_id).sort())===JSON.stringify(record.plan.entries.filter(e=>e.group===record.plan.groups[0]).map(e=>e.question_id).sort()));
const report={protocol:record.protocol,toolEntrance:record.toolEntrance??'both',completionPolicy:record.completionPolicy??'legacy-no-finish-observer',variant:record.variant,datasetSha256:record.datasetSha256,model:record.model,provider:record.provider,
  contextWindow:record.contextWindow,maxOutput:record.maxOutput,maxRounds:record.maxRounds,maxRequests:record.maxRequests,
  judgeModel,evaluatorRevision,runComplete:record.complete,groups,
  pairedComparisonEligible:completeGroups&&sameIds&&record.plan.groups.length>1,
  officialFullBenchmark:false,
  note:'Frozen stratified pilot, not official full-suite leaderboard. Accuracy is null until all planned cases are judged. ObservedJudgedAccuracy is conditional on judged outputs; conservativeCorrectOverPlanned counts all missing/ungraded cases as not yet correct, not an official accuracy. No Recall@K without matched gold session identities; failure categories require evidence review.'};
await writeFile(join(folder,'report.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify(report,null,2));
