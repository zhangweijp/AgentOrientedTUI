import {spawnSync} from 'node:child_process';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import Database from 'better-sqlite3';
import { fixture } from './fixture.js';
import { inputMemory,inputPatch,searchOptions } from '../src/model.js';
import { indexProfile } from '../src/storage/search.js';
let f:ReturnType<typeof fixture>;
beforeEach(()=>{f=fixture();});
afterEach(()=>f.cleanup());
const add=(content='用户偏好 PostgreSQL',keywords=['PostgreSQL','用户偏好'])=>f.insert({content,keywords});
const find=(query:string)=>f.repo.searchCandidates(searchOptions({query})).ids;
describe('SQLite persistence',()=>{
  it('S01 initializes metadata and rejects mismatched space',()=>{
    f.closeRepo();
    const db=new Database(f.config.dbPath);
    expect(db.pragma('user_version',{simple:true})).toBe(1);
    expect(db.prepare('SELECT space_id,index_profile FROM memory_meta').get()).toEqual({space_id:'test',index_profile:indexProfile});
    db.close();
    expect(()=>new (f.repo.constructor as typeof import('../src/storage/repository.js').MemoryRepository)({...f.config,spaceId:'other'})).toThrow(/space does not match/);
    f.reopen();
  });
  it('S02 retains exact content, source, stable ID, timestamps and batch order across reopen',()=>{
    const a=f.insert({content:' 原文 \n😀',keywords:['A'],sources:['source'],occurredAt:-1});
    const b=add();
    f.reopen();
    expect(f.repo.get(a.id)).toEqual(a);
    expect(f.repo.getMany([b.id,a.id]).map(m=>m.id)).toEqual([b.id,a.id]);
    expect(f.repo.get('missing')).toBeUndefined();
  });
  it('S03 updates only supplied fields, clears optional fields and rejects stale revisions',()=>{
    const m=f.insert({content:'旧内容',keywords:['oldcueunique'],occurredAt:10,sources:['s']});
    const n=f.repo.transaction(()=>f.repo.update(m.id,m.revision,{keywords:['newcueunique']}));
    expect(n.content).toBe(m.content);expect(n.sources).toEqual(['s']);
    expect(n.createdAt).toBe(m.createdAt);expect(n.revision).toBe(2);
    expect(find('newcueunique')).toContain(m.id);expect(find('oldcueunique')).not.toContain(m.id);
    expect(()=>f.repo.transaction(()=>f.repo.update(m.id,1,{content:'bad'}))).toThrow(/current memory/);
    expect(f.repo.transaction(()=>f.repo.update(m.id,2,{keywords:['newcueunique']}))).toEqual(n);
    const next=f.repo.transaction(()=>f.repo.update(m.id,2,{occurredAt:null,sources:null}));
    expect(next.occurredAt).toBeUndefined();expect(next.sources).toBeUndefined();
  });
  it('S04 deletes original, all indexes and resident relation; no resurrection after reopen',()=>{
    const a=add(),b=add('unrelated',['other']);
    f.repo.transaction(()=>{f.repo.addResident([a.id]);f.repo.delete(a.id,a.revision);});
    expect(find('PostgreSQL')).toEqual([]);
    f.closeRepo();const db=new Database(f.config.dbPath);
    for(const table of ['memories','memory_keywords','memory_fts'])expect((db.prepare('SELECT count(*) AS n FROM '+table).get() as {n:number}).n).toBe(1);
    expect(db.prepare('SELECT * FROM resident_memories').all()).toEqual([]);
    expect(db.pragma('foreign_key_check')).toEqual([]);db.close();
    f.reopen();expect(f.repo.get(a.id)).toBeUndefined();expect(f.repo.get(b.id)).toEqual(b);
  });
  it('S05 preserves resident ordering, deduplication and memory versions',()=>{
    const a=add(),b=add();f.repo.transaction(()=>f.repo.addResident([b.id,a.id,b.id]));
    expect(f.repo.listResidentIds()).toEqual([b.id,a.id]);
    f.repo.transaction(()=>f.repo.removeResident([b.id]));f.reopen();
    expect(f.repo.listResidentIds()).toEqual([a.id]);expect(f.repo.get(a.id)).toEqual(a);expect(f.repo.get(b.id)).toEqual(b);
  });
  it.each(['insert','update','delete','pin','unpin'] as const)('S06 rollback after %s',action=>{
    const a=add();if(action==='unpin')f.repo.transaction(()=>f.repo.addResident([a.id]));
    const before=f.repo.listResidentIds();
    expect(()=>f.repo.transaction(()=>{
      if(action==='insert')f.repo.insert({content:'new',keywords:['rollback-token']});
      if(action==='update')f.repo.update(a.id,a.revision,{keywords:['rollback-token']});
      if(action==='delete')f.repo.delete(a.id,a.revision);
      if(action==='pin')f.repo.addResident([a.id]);
      if(action==='unpin')f.repo.removeResident([a.id]);
      throw new Error('injected');
    })).toThrow('injected');
    expect(f.repo.get(a.id)).toEqual(a);expect(find('PostgreSQL')).toEqual([a.id]);expect(find('rollback-token')).toEqual([]);expect(f.repo.listResidentIds()).toEqual(before);
  });
  it('S07 rebuilds derived indexes after profile change',()=>{
    const a=add(),b=add('第二条',['second']);
    f.repo.transaction(()=>f.repo.addResident([b.id,a.id]));f.closeRepo();
    const db=new Database(f.config.dbPath);
    db.exec("UPDATE memory_meta SET index_profile='old'; DELETE FROM memory_keywords; DELETE FROM memory_fts;");db.close();
    f.reopen();
    expect(find('PostgreSQL')).toEqual([a.id]);expect(find('second')).toEqual([b.id]);expect(f.repo.get(a.id)).toEqual(a);expect(f.repo.listResidentIds()).toEqual([b.id,a.id]);
  });
  it('S08 rejects invalid input and normalizes duplicate cues without changing raw content',()=>{
    expect(()=>inputMemory({content:'  ',keywords:['x']})).toThrow();
    expect(()=>inputMemory({content:'\ud800',keywords:['x']})).toThrow();
    expect(()=>inputMemory({content:'x'.repeat(2001),keywords:['x']})).toThrow();
    expect(()=>inputPatch({createdAt:10})).toThrow();
    expect(()=>inputPatch({})).toThrow();
    expect(inputMemory({content:' raw ',keywords:['ＰＧ','pg','Pg']})).toEqual({content:' raw ',keywords:['ＰＧ']});
  });
  it('E04 rejects another live connection and releases lock on close',()=>{
    expect(()=>new (f.repo.constructor as typeof import('../src/storage/repository.js').MemoryRepository)(f.config)).toThrow(/live owner/);
    f.reopen();expect(f.repo.listResidentIds()).toEqual([]);
  },5000);

  it('E04b excludes a different OS process and releases ownership on process exit',()=>{
    const a=add();
    const moduleUrl=new URL('../dist/storage/repository.js',import.meta.url).href;
    const child=`import {MemoryRepository} from ${JSON.stringify(moduleUrl)};
      try {const r=new MemoryRepository(JSON.parse(process.argv[1]));
        console.log(r.get(process.argv[2])?.content ?? 'missing');
        process.exit(0);
      }catch(e){console.log(e.code);process.exit(3);}`;
    const run=()=>spawnSync(process.execPath,['--input-type=module','-e',child,JSON.stringify(f.config),a.id],{encoding:'utf8',timeout:10000});
    const busy=run();expect(busy.status).toBe(3);expect(busy.stdout.trim()).toBe('MEMORY_SPACE_BUSY');
    f.closeRepo();const free=run();expect(free.status).toBe(0);expect(free.stdout.trim()).toBe(a.content);
    f.reopen();expect(f.repo.get(a.id)).toEqual(a);
  },15000);
});
