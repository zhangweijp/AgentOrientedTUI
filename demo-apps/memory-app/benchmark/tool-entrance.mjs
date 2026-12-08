import assert from 'node:assert/strict';
import {modelCall} from '../../../tests/fixtures/batch-two-support.mjs';

// Select the existing Runtime business entrances once per Source. Both remains the default.
export function toolEntrances(mode='both'){
  assert(['native','ptc','both'].includes(mode),'--entrance must be native, ptc, or both');
  return mode==='both'?['native','ptc']:[mode];
}

// Only used by synthetic smoke scripts. The live model chooses its own tools.
// Fixtures select whole collections or individual objects as top-level arguments.
export function fixtureMemoryCall(mode,id,tool,args,slots=[]){
  const name='memory-'+tool;
  if(mode!=='ptc')return modelCall(id,name,{args,refSlots:slots});
  const imports=[];
  const fields=Object.entries(args).map(([key,value])=>{
    if(!slots.includes(key))return JSON.stringify(key)+':'+JSON.stringify(value);
    assert(typeof value==='string'&&/^memory\.[A-Za-z_][A-Za-z_0-9]*\.[A-Za-z_][A-Za-z_0-9]*(?:\[\d+\])?$/.test(value),'Unsupported synthetic fixture Ref');
    imports.push(value);
    return JSON.stringify(key)+':refs.'+value;
  });
  assert.equal(imports.length,slots.length,'Unexpected synthetic fixture slot');
  return modelCall(id,'run_code',{imports,code:'inspect(await tools['+JSON.stringify(name)+']({args:{'+fields.join(',')+'}}));'});
}
