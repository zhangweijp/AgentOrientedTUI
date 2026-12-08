import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {cacheDir,sha,loadData,category} from './dataset.mjs';

export const evaluatorRevision='9e0b455f4ef0e2ab8f2e582289761153549043fc';
export const judgeModel='gpt-4o-2024-08-06';
export const officialFiles={
  'evaluate_qa.py':'ecce9c4c79dc89d99534ac17b383a5cbb5b9f0c69ee98adaf0684742e3d95251',
  'print_qa_metrics.py':'e9283933a0cefb7a0ded7365e436ae3d1be5aac41853325e6155d83bf07607f0',
  'requirements-lite.txt':'d9d66e3c70fa859855f0fb47f3b3ee39b881d599e27f9b10ba725c7796a9d14b'
};
export const evaluatorDir=join(cacheDir,'evaluator');
export async function verifyEvaluator(){
  for(const [name,digest] of Object.entries(officialFiles)){
    assert.equal(sha(await readFile(join(evaluatorDir,name))),digest,'Official evaluator file fingerprint mismatch: '+name);
  }
}
export function parseLines(raw){
  return raw.split(/\r?\n/).filter(line=>line.trim()).map(line=>JSON.parse(line));
}
export function checkHypotheses(rows,cases){
  const expected=new Map(cases.filter(c=>c.status==='COMPLETED').map(c=>[c.question_id,c.answer]));
  assert.equal(rows.length,expected.size,'Export must contain every completed case exactly once and no incomplete cases');
  const seen=new Set();
  for(const row of rows){
    assert.deepEqual(Object.keys(row).sort(),['hypothesis','question_id']);
    assert(typeof row.hypothesis==='string'&&row.hypothesis.trim()&&!seen.has(row.question_id));
    assert(expected.has(row.question_id)&&expected.get(row.question_id)===row.hypothesis,'Hypothesis does not match recorded answer');
    seen.add(row.question_id);
  }
  return expected;
}
export function checkLabels(rows,expected){
  const labels=new Map();
  for(const row of rows){
    assert(!labels.has(row.question_id),'Duplicate evaluator label');
    assert(expected.has(row.question_id)&&expected.get(row.question_id)===row.hypothesis,'Evaluator label does not match hypothesis');
    assert.equal(row.autoeval_label?.model,judgeModel,'Unexpected evaluation model; use the pinned official judge');
    assert(typeof row.autoeval_label.label==='boolean','Malformed autoeval_label');
    labels.set(row.question_id,row.autoeval_label.label);
  }
  return labels;
}
export async function loadEvaluation(runPath){
  const path=resolve(runPath),folder=dirname(path);
  const record=JSON.parse(await readFile(path,'utf8'));
  assert.equal(record.mode,'LIVE','Scripted smoke outputs are never model benchmark results');
  assert.equal(record.protocol,'lme-session-consolidation-v1');
  const data=await loadData(record.variant);
  assert.equal(record.datasetSha256,data.sha256,'Run and official reference dataset differ');
  assert.equal(record.datasetRevision,data.revision);
  const ref=new Map(data.rows.map(r=>[r.question_id,r]));
  const planned=record.plan.entries;
  assert(planned.length===record.plan.cases&&record.plan.groups.every(g=>['A','B','C','D'].includes(g)));
  const keys=new Set();
  for(const e of planned){
    const r=ref.get(e.question_id);assert(r&&e.category===category(r),'Invalid planned official question');
    const k=e.group+'\0'+e.question_id;assert(!keys.has(k));keys.add(k);
  }
  const seen=new Set();
  for(const c of record.cases){
    const k=c.group+'\0'+c.question_id;
    assert(keys.has(k)&&!seen.has(k),'Unexpected or duplicate recorded case');
    assert.equal(c.category,category(ref.get(c.question_id)));
    seen.add(k);
  }
  const hypotheses={};
  for(const g of record.plan.groups){
    const hypFile=join(folder,g+'.hypotheses.jsonl');
    const expected=checkHypotheses(parseLines(await readFile(hypFile,'utf8')),record.cases.filter(c=>c.group===g));
    hypotheses[g]={file:hypFile,expected};
  }
  return {record,data,ref,folder,hypotheses};
}
const quote=s=>"'"+String(s).replace(/'/g,"'\\''")+"'";
async function main(){
  const {values}=parseArgs({options:{run:{type:'string'},group:{type:'string'},python:{type:'string',default:'python3'}},strict:true});
  assert(values.run,'Usage: node evaluate.mjs --run /path/results.json [--group C,D] [--python /path/venv/bin/python]');
  const loaded=await loadEvaluation(values.run);
  await verifyEvaluator();
  const groups=values.group?values.group.split(','):loaded.record.plan.groups;
  assert(groups.length&&new Set(groups).size===groups.length&&groups.every(g=>Object.hasOwn(loaded.hypotheses,g)));
  const commands=groups.map(g=>{
    const h=loaded.hypotheses[g],output=h.file+'.eval-results-gpt-4o';
    return {group:g,completedHypotheses:h.expected.size,plannedQuestions:loaded.record.plan.entries.filter(e=>e.group===g).length,
      input:h.file,output,command:h.expected.size?[values.python,join(evaluatorDir,'evaluate_qa.py'),'gpt-4o',h.file,loaded.data.path].map(quote).join(' '):null,
      officialMetricsCommand:h.expected.size?[values.python,join(evaluatorDir,'print_qa_metrics.py'),output,loaded.data.path].map(quote).join(' '):null};
  });
  const plan={mode:'OFFLINE_EVALUATION_PLAN_NO_MODEL_CALLS',evaluatorRevision,judgeModel,referenceSha256:loaded.data.sha256,commands,
    note:'Run the printed official evaluation command yourself with a separate OPENAI_API_KEY and the official Python dependencies. It uses paid model requests and upstream retry behavior. No keys are read by this adapter; no judge is invoked here. Official metrics over incomplete outputs are conditional on submitted hypotheses; use report.mjs for coverage-aware results.'};
  await writeFile(join(loaded.folder,'evaluation-plan.json'),JSON.stringify(plan,null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify(plan,null,2));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
