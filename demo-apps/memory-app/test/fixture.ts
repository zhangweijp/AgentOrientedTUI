import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryRepository } from '../src/storage/repository.js';
import { MemoryService, type Command, type Evidence, type Publication, type RenderSnapshot } from '../src/service/memory-service.js';
import { measureProjection } from '../src/ui/presentation.js';
import { type MemoryInput } from '../src/model.js';
export function fixture(){
  const folder=mkdtempSync(join(tmpdir(),'aotui-memory-test-'));
  const config={spaceId:'test',dbPath:join(folder,'memory.sqlite')};
  let time=100,repo=new MemoryRepository(config,()=>time++);
  let closed=false;
  const reopen=()=>{if(!closed)repo.close();repo=new MemoryRepository(config,()=>time++);closed=false;return repo;};
  return {
    config,folder,get repo(){return repo;},reopen,
    insert:(input:MemoryInput)=>repo.transaction(()=>repo.insert(input)),
    closeRepo:()=>{if(!closed){repo.close();closed=true;}},
    cleanup:()=>{if(!closed)repo.close();closed=true;rmSync(folder,{recursive:true,force:true});}
  };
}
export function serviceFixture(){
  const f=fixture();let service=new MemoryService(f.repo,measureProjection);
  let view=service.snapshot();
  const publish=(s:RenderSnapshot):Publication=>{view=s;return {ok:true};};
  return {f,get service(){return service;},get view(){return view;},
    run:(cmd:Command,input:unknown={},evidence?:Evidence,override?:typeof publish)=>service.execute(cmd,input,evidence,override??publish),
    reopen:()=>{service=new MemoryService(f.reopen(),measureProjection);view=service.snapshot();},
    cleanup:f.cleanup
  };
}
