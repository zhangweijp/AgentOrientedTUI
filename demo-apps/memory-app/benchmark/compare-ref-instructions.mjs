import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const paths=process.argv.slice(2);
assert.equal(paths.length,2,'Usage: node compare-ref-instructions.mjs baseline/results.json candidate/results.json');
const records=await Promise.all(paths.map(async p=>JSON.parse(await readFile(p,'utf8'))));
const digest=s=>createHash('sha256').update(s,'utf8').digest('hex');
const isSelection=name=>/^memory-.*-(read|update|remove|forget|pin|unpin)$/.test(name??'');
function summarize(record){
  const runs=record.runs.filter(r=>r.group==='D'&&r.journey==='J03');
  const tasks=runs.flatMap(r=>r.tasks);
  const instructionMessages=tasks.flatMap(t=>t.requests).map(r=>r.messages.find(m=>typeof m.content==='string'&&m.content.startsWith('# AOTUI Desktop'))?.content);
  const instructions=[...new Set(instructionMessages.filter(x=>x!==undefined))];
  assert(instructions.length<=1,'Instruction changed within a run');
  const instructionHash=instructions[0]===undefined?null:digest(instructions[0]);
  if(record.instruction&&instructionHash!==null)assert(record.instruction.sha256===instructionHash,'Observed instruction hash differs from run metadata');
  const attempts=[],statuses=[];
  for(const r of runs){
    for(const id of ['J03.1','J03.2','J03.3','J03.4']){
      const t=r.tasks.find(t=>t.id===id);
      if(!t){statuses.push({task:id,status:'NOT_RUN'});continue;}
      const receipts=new Map(t.receipts.map(r=>[r.toolCallId,r]));
      const local=[];
      for(const m of t.assistant)for(const c of Array.isArray(m.content)?m.content:[]){
        if(c.type!=='tool-call'||!isSelection(c.toolName))continue;
        const result=receipts.get(c.toolCallId);
        const attempt={task:id,tool:c.toolName,usesNativeRef:Array.isArray(c.input?.refSlots)&&c.input.refSlots.length>0,
          status:result?.outcomeStatus??'UNCONFIRMED',code:result?.error?.code??null};
        local.push(attempt);attempts.push(attempt);
      }
      const ptc=t.receipts.flatMap(r=>r.subcalls??[]).filter(s=>isSelection(s.toolName));
      const expected=id==='J03.3'?'ORI-8NV':id==='J03.4'?'SPAR-2XZ':null;
      statuses.push({task:id,status:t.status,requests:t.requests.length,firstNativeSelection:local[0]??null,failedNativeSelections:local.filter(a=>a.status==='failed'||a.status==='rejected').length,
        ptcSelections:ptc.length,answerCorrect:expected===null||t.status!=='COMPLETED'?null:t.answer.trim()===expected});
    }
  }
  const uses=attempts.filter(x=>x.usesNativeRef);
  const usages=tasks.flatMap(t=>t.usage??[]),requests=tasks.flatMap(t=>t.requests);
  const sum=k=>usages.length===requests.length&&usages.length>0&&usages.every(u=>Number.isFinite(u[k]))?usages.reduce((n,u)=>n+u[k],0):null;
  return {mode:record.mode,model:record.model,provider:record.provider,instructionHash,instructionObservedEveryRequest:instructionMessages.length>0&&instructionMessages.every(x=>x===instructions[0]&&x!==undefined),
    tasks:statuses,modelRequests:requests.length,nativeSelectionAttempts:attempts.length,
    nativeRefAttempts:uses.length,successfulNativeRefs:uses.filter(x=>x.status==='succeeded').length,
    failedNativeSelections:attempts.filter(a=>a.status==='failed'||a.status==='rejected').length,
    reportedInputTokens:sum('inputTokens'),reportedOutputTokens:sum('outputTokens')};
}
const [a,b]=records.map(summarize);
const fields=['datasetSha256','appDistSha256','harnessSha256','platformDistSha256','provider','providerConfigSha256','model','temperature','contextWindow','maxOutput','maxRounds','maxRequests','timeoutMs','repetitions','selectedGroups','selectedJourneys','node'];
const mismatches=fields.filter(k=>records[0][k]===undefined||records[1][k]===undefined||JSON.stringify(records[0][k])!==JSON.stringify(records[1][k]));
if((records[0].toolEntrance??'both')!==(records[1].toolEntrance??'both'))mismatches.push('toolEntrance');
const j03Only=records.every(r=>JSON.stringify(r.selectedGroups)===JSON.stringify(['D'])&&JSON.stringify(r.selectedJourneys)===JSON.stringify(['J03']));
const bothLive=records.every(r=>r.mode==='LIVE');
const distinct=a.instructionHash!==null&&b.instructionHash!==null&&a.instructionHash!==b.instructionHash;
const controlled=bothLive&&j03Only&&distinct&&mismatches.length===0&&a.instructionObservedEveryRequest&&b.instructionObservedEveryRequest;
console.log(JSON.stringify({comparison:controlled?'MATCHED_CONFIG_EXPLORATORY_AB':'NOT_CONTROLLED',mismatches,distinctInstructions:distinct,baseline:a,candidate:b,
  note:'No causal claim from a single run per arm. No attempted Ref means N/A, not failure, if the answer is correct from the visible preview. PTC child selection status is counted separately; do not infer Ref use from its receipt. Incomplete tasks stay NOT_RUN or incomplete.'},null,2));
