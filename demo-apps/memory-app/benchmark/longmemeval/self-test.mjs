import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {parseArgs} from 'node:util';
import {loadData,selectedData,history,dateKey,stratify,pilotSeed,pilotPerClass} from './dataset.mjs';
import {verifyEvaluator,checkHypotheses,checkLabels,judgeModel,parseLines} from './evaluate.mjs';
import {classifyTurn} from '../turn-outcome.mjs';

const {values}=parseArgs({options:{'smoke-result':{type:'string'}},strict:true});
const stop={finishReason:'stop'}, length={finishReason:'length'}, calls={finishReason:'tool-calls'};
const text=content=>({role:'assistant',content});
assert.deepEqual(classifyTurn(stop,text('Done.')),{status:'COMPLETED',answer:'Done.'});
assert.deepEqual(classifyTurn(stop,text('   ')),{status:'EMPTY_RESPONSE'});
assert.deepEqual(classifyTurn(stop,text([{type:'reasoning',text:'internal'}])),{status:'EMPTY_RESPONSE'});
assert.deepEqual(classifyTurn(stop,undefined),{status:'EMPTY_RESPONSE'});
assert.deepEqual(classifyTurn(length,text('Partial')),{status:'OUTPUT_LIMIT'});
assert.deepEqual(classifyTurn(length,text([{type:'tool-call'}])),{status:'OUTPUT_LIMIT'});
assert.deepEqual(classifyTurn(calls,text([{type:'tool-call'}])),{status:'CONTINUE'});
assert.deepEqual(classifyTurn(calls,text('partial')),{status:'INCOMPLETE_RESPONSE'});
for(const finishReason of ['other','error','content-filter'])assert.deepEqual(classifyTurn({finishReason},text('Partial')),{status:'INCOMPLETE_RESPONSE'});
assert.equal(classifyTurn(undefined,text('Done.')).status,'ERROR');
console.log('PASS: shared benchmark terminal outcome policy (12 cases).');
const data=await loadData('oracle');
const picked=await selectedData('oracle');
assert.equal(picked.rows.length,14);
assert.deepEqual(stratify(data.rows,pilotSeed,pilotPerClass),stratify([...data.rows].reverse(),pilotSeed,pilotPerClass));
for(const row of data.rows){
  const sorted=history(row);
  assert.equal(sorted.length,row.haystack_sessions.length);
  for(let i=0;i<sorted.length;i++){
    const h=sorted[i];
    if(i>0)assert(dateKey(sorted[i-1].date)<=dateKey(h.date));
    assert.equal(h.date,row.haystack_dates[h.index]);
    assert.deepEqual(h.turns,row.haystack_sessions[h.index].map(t=>({role:t.role,content:t.content})));
    for(const t of h.turns)assert.deepEqual(Object.keys(t).sort(),['content','role']);
  }
}
await verifyEvaluator();
const fixtureCases=[{question_id:'one',status:'COMPLETED',answer:'answer'},{question_id:'two',status:'ROUND_LIMIT',answer:null}];
const hypothesis={question_id:'one',hypothesis:'answer'};
const expected=checkHypotheses([hypothesis],fixtureCases);
assert.throws(()=>checkHypotheses([hypothesis,hypothesis],fixtureCases));
assert.throws(()=>checkHypotheses([],fixtureCases));
assert.throws(()=>checkHypotheses([{question_id:'two',hypothesis:'invented'}],fixtureCases));
assert.deepEqual(checkLabels([{...hypothesis,autoeval_label:{model:judgeModel,label:true}}],expected),new Map([['one',true]]));
console.log('PASS: 500 official rows, chronology, original roles and content, gold-field allow-list, frozen 14 IDs, evaluator digests, hypothesis/label contract.');
if(values['smoke-result']){
  const result=JSON.parse(await readFile(values['smoke-result'],'utf8'));
  assert.equal(result.mode,'SCRIPTED_SMOKE_NOT_SCORE');
  assert(result.complete&&result.smokeChecks.every(x=>x.pass));
  const folder=dirname(values['smoke-result']);
  const requests=JSON.parse(await readFile(join(folder,'fixture-requests.json'),'utf8'));
  assert.equal(requests.length,result.requests);
  for(const name of ['Amber','Birch']){
    const ordinal=name==='Amber'?1:2;
    const wanted=[
      {role:'user',content:'Archived conversation date: 2024/01/01 (Mon) 09:00'},
      {role:'user',content:name+' label was '+name.toUpperCase()+'-OLD.'},
      {role:'assistant',content:'Confirmed the old label.'},
      {role:'user',content:'Archived conversation date: 2024/01/02 (Tue) 09:00'},
      {role:'user',content:name+' label changed to '+name.toUpperCase()+'-NEW.'},
      {role:'assistant',content:'Confirmed the new label.'},
      {role:'user',content:'What is the current '+name+' project label?'}
    ];
    for(const group of ['B','C']){
      const m=requests.find(q=>q.label===group+'-'+ordinal+'-answer-0-1').body.messages;
      const matched=m.filter(q=>wanted.some(t=>t.role===q.role&&t.content===q.content)).map(q=>({role:q.role,content:q.content}));
      assert.deepEqual(matched,wanted,'Full-history/oracle wire lost chronology, role or content');
    }
  }
  for(const req of requests){
    const ms=JSON.stringify(req.body.messages);
    assert(!ms.includes('GOLD_ONLY_REFERENCE_')&&!ms.includes('has_answer')&&!ms.includes('evidence-new-')&&!ms.includes('evidence-old-'));
  }
  for(const group of result.plan.groups){
    checkHypotheses(parseLines(await readFile(join(folder,group+'.hypotheses.jsonl'),'utf8')),result.cases.filter(c=>c.group===group));
  }
  console.log('PASS: actual B/C provider wire roles and dates, no gold markers, all group JSONL exports.');
}
