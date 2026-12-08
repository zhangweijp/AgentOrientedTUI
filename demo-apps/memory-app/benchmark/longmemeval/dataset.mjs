import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const here=dirname(fileURLToPath(import.meta.url));
export const appDir=resolve(here,'../..');
export const cacheDir=join(appDir,'.tmp','longmemeval');
export const datasetRepo='xiaowu0162/longmemeval-cleaned';
export const datasetRevision='98d7416c24c778c2fee6e6f3006e7a073259d48f';
export const oracleSha256='821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c';
export const pilotSeed='aotui-longmemeval-pilot-2026-12-07';
export const pilotPerClass=2;
export const names={oracle:'longmemeval_oracle.json',s:'longmemeval_s_cleaned.json'};
export const categories=['single-session-user','single-session-assistant','single-session-preference','multi-session','temporal-reasoning','knowledge-update','abstention'];
export const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export const category=row=>row.question_id.endsWith('_abs')?'abstention':row.question_type;
export const dataPath=variant=>join(cacheDir,'data',names[variant]);
export const samplePath=join(cacheDir,'sample-oracle-14.json');

// Official wall-clock date: no timezone is supplied. Do not convert it to a real UTC instant.
export function dateKey(value){
  assert(typeof value==='string','Expected a history timestamp string');
  const m=/^(\d{4})\/(\d{2})\/(\d{2}) \([A-Za-z]{3}\) (\d{2}):(\d{2})$/.exec(value);
  assert(m,'Unexpected official timestamp format: '+value);
  return m.slice(1).join('');
}
export function history(row){
  return row.haystack_sessions.map((turns,i)=>({
    date:row.haystack_dates[i],index:i,sessionId:row.haystack_session_ids[i],
    // Deliberate allow-list: never pass has_answer, question ID/type, gold or session IDs to model.
    turns:turns.map(t=>({role:t.role,content:t.content}))
  })).sort((a,b)=>dateKey(a.date).localeCompare(dateKey(b.date))||a.index-b.index);
}
export function validateRows(rows,{official=true}={}){
  assert(Array.isArray(rows)&&rows.length===(official?500:rows.length)&&rows.length>0,'Expected official 500-question JSON array (or nonempty synthetic fixture)');
  const ids=new Set();
  for(const row of rows){
    assert(typeof row.question_id==='string'&&!ids.has(row.question_id));ids.add(row.question_id);
    assert(categories.includes(category(row))&&categories.slice(0,6).includes(row.question_type),'Unknown question type');
    assert(typeof row.question==='string'&&row.question.trim()&&Object.hasOwn(row,'answer'));
    dateKey(row.question_date);
    assert(Array.isArray(row.haystack_sessions)&&Array.isArray(row.haystack_dates)&&Array.isArray(row.haystack_session_ids)&&Array.isArray(row.answer_session_ids));
    assert(row.haystack_sessions.length===row.haystack_dates.length&&row.haystack_sessions.length===row.haystack_session_ids.length,'Unaligned history metadata');
    for(const date of row.haystack_dates)dateKey(date);
    for(const turns of row.haystack_sessions){
      assert(Array.isArray(turns)&&turns.length>0,'Empty history session');
      for(const t of turns)assert(['user','assistant'].includes(t.role)&&typeof t.content==='string','Invalid historical role/content');
    }
  }
  return rows;
}
export async function loadData(variant){
  assert(Object.hasOwn(names,variant),'Only oracle and s are supported');
  const path=dataPath(variant),bytes=await readFile(path);
  const digest=sha(bytes);
  if(variant==='oracle')assert.equal(digest,oracleSha256,'Oracle file does not match the pinned official bytes');
  const rows=validateRows(JSON.parse(bytes));
  return {variant,path,rows,sha256:digest,bytes:bytes.length,revision:datasetRevision};
}
// Hash-ranking is deterministic across JS versions and independent of input row order.
export function stratify(rows,seed=pilotSeed,perClass=pilotPerClass){
  return categories.flatMap(type=>{
    const group=rows.filter(x=>category(x)===type)
      .map(x=>({id:x.question_id,rank:sha(seed+'\0'+x.question_id)}))
      .sort((a,b)=>a.rank.localeCompare(b.rank)||a.id.localeCompare(b.id));
    assert(group.length>=perClass,'Not enough questions in '+type);
    return group.slice(0,perClass).map(x=>({question_id:x.id,category:type}));
  });
}
export async function writeSample(data){
  assert.equal(data.variant,'oracle');
  const sample={protocol:'lme-session-consolidation-v1',datasetRepo,datasetRevision,oracleSha256:data.sha256,seed:pilotSeed,perClass:pilotPerClass,questions:stratify(data.rows)};
  await mkdir(dirname(samplePath),{recursive:true,mode:0o700});
  try {
    const previous=JSON.parse(await readFile(samplePath,'utf8'));
    assert.deepEqual(previous,sample,'Sample already exists with a different fingerprint. Do not silently resample.');
  }catch(e){
    if(e.code!=='ENOENT')throw e;
    await writeFile(samplePath,JSON.stringify(sample,null,2)+'\n',{mode:0o600,flag:'wx'});
  }
  return sample;
}
export async function selectedData(variant,ids){
  const oracle=await loadData('oracle');
  const sample=JSON.parse(await readFile(samplePath,'utf8'));
  assert.equal(sample.oracleSha256,oracle.sha256,'Sample was made from a different Oracle dataset');
  assert.equal(sample.datasetRevision,datasetRevision);
  assert.equal(sample.seed,pilotSeed);assert.equal(sample.perClass,pilotPerClass);
  assert.deepEqual(sample.questions,stratify(oracle.rows),'Sample is not the frozen hash-ranked selection');
  const chosen=ids?.length?ids:sample.questions.map(x=>x.question_id);
  assert(new Set(chosen).size===chosen.length&&chosen.every(id=>sample.questions.some(x=>x.question_id===id)),'Select unique IDs from the frozen pilot sample');
  const data=variant==='oracle'?oracle:await loadData(variant);
  for(const item of new Map([['oracle',oracle],[data.variant,data]]).values()){
    const expected={repo:datasetRepo,revision:datasetRevision,file:names[item.variant],sha256:item.sha256,bytes:item.bytes};
    assert.deepEqual(JSON.parse(await readFile(item.path+'.provenance.json','utf8')),expected,'Dataset provenance mismatch; rerun prepare without changing the raw data');
  }
  const o=new Map(oracle.rows.map(x=>[x.question_id,x])),v=new Map(data.rows.map(x=>[x.question_id,x]));
  const rows=chosen.map(id=>{
    const row=v.get(id),reference=o.get(id);
    assert(row&&reference,'Same question ID must exist in both official variants');
    assert.equal(row.question,reference.question);assert.equal(row.question_date,reference.question_date);
    assert.deepEqual(row.answer,reference.answer);
    return {row,oracle:reference};
  });
  return {data,oracle,sample,rows};
}
