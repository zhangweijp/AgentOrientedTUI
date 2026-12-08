import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,rename,stat,chmod} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {dirname,join} from 'node:path';
import {parseArgs} from 'node:util';
import {cacheDir,names,datasetRepo,datasetRevision,dataPath,loadData,writeSample,history,categories,category,sha,oracleSha256} from './dataset.mjs';

import {evaluatorRevision,evaluatorDir,officialFiles,verifyEvaluator} from './evaluate.mjs';
const {values}=parseArgs({options:{variant:{type:'string',default:'oracle'},download:{type:'boolean'},'download-evaluator':{type:'boolean'}},strict:true});
assert(Object.hasOwn(names,values.variant),'Use --variant oracle or s');
async function prepare(variant){
  const path=dataPath(variant);
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  try{assert((await stat(path)).isFile());}
  catch(e){
    if(e.code!=='ENOENT')throw e;
    assert(values.download,'Dataset missing. Run prepare.mjs --download to fetch the pinned public dataset.');
    const url='https://huggingface.co/datasets/'+datasetRepo+'/resolve/'+datasetRevision+'/'+names[variant];
    // A slow link interrupted the initial download twice. Keep the partial file and
    // resume with curl, which is already present on the supported macOS host.
    const partial=path+'.partial';
    await new Promise((resolve,reject)=>{
      const child=spawn('curl',['-fL','-C','-','--connect-timeout','15','--max-time',variant==='oracle'?'300':'3600','--silent','--show-error',url,'-o',partial],{stdio:'inherit'});
      child.once('error',reject);
      child.once('close',code=>code===0?resolve():reject(Error('Public dataset download interrupted; rerun --download to resume the partial file (curl '+code+')')));
    });
    const {validateRows}=await import('./dataset.mjs');
    const raw=await readFile(partial);
    if(variant==='oracle')assert.equal(sha(raw),oracleSha256,'Downloaded Oracle does not match pinned SHA-256; inspect/remove the partial file before retrying');
    validateRows(JSON.parse(raw));
    await chmod(partial,0o600);
    await rename(partial,path);
  }
  const data=await loadData(variant);
  const provenance={repo:datasetRepo,revision:datasetRevision,file:names[variant],sha256:data.sha256,bytes:data.bytes};
  const sidecar=path+'.provenance.json';
  try{assert.deepEqual(JSON.parse(await readFile(sidecar,'utf8')),provenance,'Dataset fingerprint mismatch');}
  catch(e){if(e.code!=='ENOENT')throw e;await writeFile(sidecar,JSON.stringify(provenance,null,2)+'\n',{mode:0o600,flag:'wx'});}
  return data;
}
if(values['download-evaluator']){
  await mkdir(evaluatorDir,{recursive:true,mode:0o700});
  for(const [name,digest] of Object.entries(officialFiles)){
    const path=join(evaluatorDir,name);
    try{assert.equal(sha(await readFile(path)),digest,'Existing evaluator file mismatch: '+name);}
    catch(e){
      if(e.code!=='ENOENT')throw e;
      const relative=name.endsWith('.py')?'src/evaluation/'+name:name;
      const url='https://raw.githubusercontent.com/xiaowu0162/LongMemEval/'+evaluatorRevision+'/'+relative;
      const partial=path+'.partial';
      await new Promise((resolve,reject)=>{
        const child=spawn('curl',['-fsSL','--connect-timeout','15','--max-time','90',url,'-o',partial],{stdio:'inherit'});
        child.once('error',reject);child.once('close',code=>code===0?resolve():reject(Error('Evaluator download failed: '+name)));
      });
      assert.equal(sha(await readFile(partial)),digest,'Official evaluator SHA-256 mismatch: '+name);
      await chmod(partial,0o600);await rename(partial,path);
    }
  }
  await verifyEvaluator();
  await writeFile(join(evaluatorDir,'provenance.json'),JSON.stringify({repo:'xiaowu0162/LongMemEval',revision:evaluatorRevision,files:officialFiles},null,2)+'\n',{mode:0o600});
}
const oracle=await prepare('oracle');
const sample=await writeSample(oracle);
const data=values.variant==='oracle'?oracle:await prepare('s');
const rows=sample.questions.map(q=>data.rows.find(x=>x.question_id===q.question_id));
assert(rows.every(Boolean),'Oracle pilot IDs missing from requested variant');
const sessions=rows.flatMap(history);
const report={dataset:data.variant,revision:datasetRevision,sha256:data.sha256,bytes:data.bytes,rows:data.rows.length,
  population:Object.fromEntries(categories.map(c=>[c,data.rows.filter(x=>category(x)===c).length])),
  sample:sample.questions,selectedSessions:sessions.length,selectedTurns:sessions.reduce((n,s)=>n+s.turns.length,0),
  selectedHistoryBytes:sessions.reduce((n,s)=>n+Buffer.byteLength(JSON.stringify(s.turns)),0),
  note:'No model calls. Dates are sorted by official wall-clock timestamps with original index tie-break; all supplied sessions are retained, even if a supplied timestamp is later than the question. No answers are printed.'};
await writeFile(join(cacheDir,'prepare-'+values.variant+'.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify(report,null,2));
