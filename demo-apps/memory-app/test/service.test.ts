import {afterEach,beforeEach,expect,it} from 'vitest';
import {serviceFixture} from './fixture.js';
import type {Command,Evidence,Receipt} from '../src/service/memory-service.js';
let t:ReturnType<typeof serviceFixture>;
beforeEach(()=>{t=serviceFixture();});afterEach(()=>t.cleanup());
function run(cmd:Command,input:unknown={},evidence?:Evidence){const r=t.run(cmd,input,evidence);expect(r.success).toBe(true);if(!r.success)throw Error(r.error.message);return r.data;}
function write(content:string,keywords:string[]){return run('write',{content,keywords}).id as string;}
const recall=()=>t.view.recall.entries.map(x=>x.id);
const residents=()=>t.view.resident.entries.map(x=>x.id);
const search=()=>t.view.search?.entries.map(x=>x.id);
const failCode=(r:Receipt,code:string)=>expect(r).toMatchObject({success:false,error:{code}});
it('B01/B05 write does not automatically disclose; initial empty state',()=>{
 expect(t.view.search).toBeNull();expect(recall()).toEqual([]);expect(residents()).toEqual([]);
 const id=write('stored',['key']);expect(t.f.repo.get(id)?.content).toBe('stored');expect(recall()).toEqual([]);expect(search()).toBeUndefined();
});
it('B02/B06 cross-search retention, failed search, clear and removal',()=>{
 const a=write('A body',['first']),b=write('B body',['first']),c=write('C body',['second']);
 run('search',{query:'first'});expect(search()).toEqual(expect.arrayContaining([a,b]));
 run('read',{ids:[a]},t.view.search!.evidence);
 run('search',{query:'second'});expect(search()).toEqual([c]);expect(recall()).toEqual([a]);
 const before=t.view;
 failCode(t.run('search',{limit:0}),'MEMORY_INVALID_INPUT');expect(t.view).toBe(before);
 run('clear',{},t.view.search!.evidence);expect(search()).toBeUndefined();expect(recall()).toEqual([a]);
 run('close_recall',{},t.view.recall.evidence);expect(recall()).toEqual([]);expect(t.f.repo.get(a)).toBeDefined();
 run('search',{ids:[a]});run('read',{ids:[a]},t.view.search!.evidence);expect(recall()).toEqual([a]);
 run('search',{query:'impossible'});expect(search()).toEqual([]);expect(t.view.search?.hasMore).toBe(false);
});
it('B03 load_more appends, filters deleted candidates, marks updated items and rejects stale paging',()=>{
 const ids=Array.from({length:8},(_,i)=>write('row '+i,['topic']));
 run('search',{ids:[ids[0],ids[4]]});run('read',{ids:[ids[0],ids[4]]},t.view.search!.evidence);
 run('search',{query:'topic',sort:'oldest',limit:2});
 const first=t.view.search!.evidence;expect(search()).toEqual(ids.slice(0,2));
 run('load_more',{},first);expect(search()).toEqual(ids.slice(0,4));
 failCode(t.run('load_more',{},first),'MEMORY_SEARCH_STALE');
 run('update',{id:ids[0],patch:{keywords:['different'],content:'new body'}},t.view.recall.evidence);
 expect(t.view.search!.entries[0]?.noLongerMatches).toBe(true);
 run('forget',{id:ids[4]},t.view.recall.evidence);
 run('load_more',{},t.view.search!.evidence);expect(search()).toEqual([...ids.slice(0,4),ids[5],ids[6]]);
 run('load_more',{},t.view.search!.evidence);expect(t.view.search!.hasMore).toBe(false);
 failCode(t.run('load_more',{},t.view.search!.evidence),'MEMORY_NO_MORE');
});
it('B04 batch read atomic, ordered unique, only explicit metadata changes',()=>{
 const a=write('a',['META_A']),b=write('b',['META_B']);
 run('search',{ids:[a,b]});
 failCode(t.run('read',{ids:[a,'00000000-0000-0000-0000-000000000000']},t.view.search!.evidence),'MEMORY_UNAVAILABLE');expect(recall()).toEqual([]);
 run('read',{ids:[b,a,b]},t.view.search!.evidence);expect(recall()).toEqual([b,a]);
 expect(t.view.recall.entries.every(x=>!x.metadata)).toBe(true);
 run('read',{ids:[a],detail:'full'},t.view.recall.evidence);expect(t.view.recall.entries[1]?.metadata?.keywords).toEqual(['META_A']);
 expect(t.view.recall.entries[0]?.metadata).toBeUndefined();
 run('read',{ids:[a]},t.view.recall.evidence);expect(t.view.recall.entries[1]?.metadata).toBeDefined();
 run('read',{ids:[a],detail:'content'},t.view.recall.evidence);expect(t.view.recall.entries[1]?.metadata).toBeUndefined();
});
it('B07/B08/B09 pin, reopen, update, unpin both modes, forget',()=>{
 const p=write('P v1',['pref']),a=write('A',['topic']);
 run('search',{ids:[p,a]});run('read',{ids:[p,a],detail:'full'},t.view.search!.evidence);run('pin',{ids:[p]},t.view.recall.evidence);
 expect(residents()).toEqual([p]);expect(recall()).toEqual([a]);expect(t.view.resident.entries[0]?.metadata).toBeDefined();
 run('read',{ids:[p]},t.view.resident.evidence);expect(recall()).toEqual([a]);
 t.reopen();expect(recall()).toEqual([]);expect(residents()).toEqual([p]);expect(t.view.resident.entries[0]?.metadata).toBeUndefined();
 run('update',{id:p,patch:{content:'P v2'}},t.view.resident.evidence);expect(t.view.resident.entries[0]?.content).toBe('P v2');
 run('unpin',{ids:[p]},t.view.resident.evidence);expect(residents()).toEqual([]);expect(recall()).toEqual([p]);
 run('pin',{ids:[p]},t.view.recall.evidence);run('unpin',{ids:[p],keepRecalled:false},t.view.resident.evidence);expect(recall()).toEqual([]);expect(t.f.repo.get(p)).toBeDefined();
 run('search',{ids:[p]});run('read',{ids:[p]},t.view.search!.evidence);run('pin',{ids:[p]},t.view.recall.evidence);run('forget',{id:p},t.view.resident.evidence);
 expect(residents()).toEqual([]);expect(t.f.repo.get(p)).toBeUndefined();t.reopen();expect(residents()).toEqual([]);
});
it('record forget does not cascade; explicit update can remove authorized knowledge copies without replacing another record',()=>{
 const a=write('Temporary drill: LAB-7Q9, unrelated to SAFE-4PW',['Tern','LAB-7Q9']);
 const b=run('write',{content:'Formal approval: SAFE-4PW; not LAB-7Q9',keywords:['Tern','SAFE-4PW','LAB-7Q9'],sources:['Source: LAB-7Q9 cross-reference','Formal approval source']}).id as string;
 const protectedBefore=t.f.repo.get(b)!;
 run('search',{ids:[a,b]});run('read',{ids:[a,b],detail:'full'},t.view.search!.evidence);
 expect(run('forget',{id:a},t.view.recall.evidence)).toMatchObject({id:a,deleted:true});
 expect(t.f.repo.get(a)).toBeUndefined();
 expect(t.f.repo.get(b)).toEqual(protectedBefore);
 // An authorized fact-cleanup workflow uses existing update, not a cascade delete.
 run('update',{id:b,patch:{content:'Formal approval: SAFE-4PW',keywords:['Tern','SAFE-4PW'],sources:['Formal approval source']}},t.view.recall.evidence);
 const preserved=t.f.repo.get(b)!;
 expect(preserved.id).toBe(protectedBefore.id);
 expect(preserved.revision).toBe(protectedBefore.revision+1);
 expect(preserved.content).toBe('Formal approval: SAFE-4PW');
 expect(JSON.stringify(preserved)).not.toContain('LAB-7Q9');
 t.reopen();
 run('search',{query:'LAB-7Q9'});expect(search()).toEqual([]);
 run('search',{ids:[b]});expect(search()).toEqual([b]);
 expect(t.f.repo.get(b)).toEqual(preserved);
});
it('B10 guards original revision, membership and search generation',()=>{
 const a=write('A',['topic']),b=write('B',['topic']);
 run('search',{ids:[a,b]});run('read',{ids:[a,b]},t.view.search!.evidence);const old=t.view.recall.evidence;
 run('update',{id:a,patch:{content:'changed'}},old);failCode(t.run('update',{id:a,patch:{content:'stale'}},old),'MEMORY_TARGET_STALE');
 run('update',{id:b,patch:{content:'valid'}},old);
 run('close_recall',{},t.view.recall.evidence);run('read',{ids:[a]},t.view.search!.evidence);
 failCode(t.run('close_recall',{},old),'MEMORY_TARGET_STALE');
 failCode(t.run('close_recall',{},t.view.resident.evidence),'MEMORY_TARGET_STALE');
 run('search',{query:'topic'});const searchOld=t.view.search!.evidence;run('search',{query:'x'});
 failCode(t.run('clear',{},searchOld),'MEMORY_SEARCH_STALE');
});
it('B11 capacity refusal rolls back pin and preserves earlier recall',()=>{
 const ids=Array.from({length:11},(_,i)=>write('memory '+i,['topic']));
 run('search',{ids,limit:20});run('read',{ids},t.view.search!.evidence);
 failCode(t.run('pin',{ids},t.view.recall.evidence),'MEMORY_CAPACITY');expect(residents()).toEqual([]);expect(recall()).toEqual(ids);expect(t.f.repo.listResidentIds()).toEqual([]);
 run('pin',{ids:ids.slice(0,10)},t.view.recall.evidence);
 expect(residents()).toHaveLength(10);expect(recall()).toEqual([ids[10]]);
 failCode(t.run('pin',{ids:[ids[10]]},t.view.recall.evidence),'MEMORY_CAPACITY');
 expect(recall()).toEqual([ids[10]]);
});
it('B12 unobserved targets cannot be changed',()=>{
 const a=write('a',['topic']),b=write('b',['topic']);
 run('search',{ids:[a,b]});run('read',{ids:[a]},t.view.search!.evidence);
 failCode(t.run('forget',{id:b},t.view.recall.evidence),'MEMORY_UNAVAILABLE');expect(t.f.repo.get(b)).toBeDefined();
});
it('B14 separates durable writes from failed projection and rolls back temporary navigation',()=>{
 const a=write('A',['one']);run('search',{query:'one'});
 const original=t.view.search!.evidence;
 let calls=0;
 const failure=()=>{calls++;return {ok:false as const,issue:'INJECTED'};};
 const r=t.run('search',{query:'two'},undefined,failure);failCode(r,'MEMORY_PROJECTION_FAILED');
 expect(calls).toBe(2);expect(t.service.snapshot().search?.evidence).toEqual(original);
 const w=t.run('write',{content:'saved',keywords:['saved']},undefined,failure);
 expect(w).toMatchObject({success:true,data:{projection:'failed',issue:'INJECTED'}});
 if(!w.success)throw Error('write not durable');
 expect(t.f.repo.get(w.data.id as string)?.content).toBe('saved');
 expect(t.f.repo.searchCandidates({query:'saved',sort:'relevance',limit:5}).ids).toHaveLength(1);
 expect(t.f.repo.get(a)).toBeDefined();
});
it('E14 read is confined to the current observed search and active collection',()=>{
 const a=write('A',['topic']),b=write('B',['topic']),c=write('C',['other']);
 run('search',{query:'topic',sort:'oldest',limit:1});
 const original=t.view.search!.evidence;
 failCode(t.run('read',{ids:[a]}),'MEMORY_TARGET_STALE');
 failCode(t.run('read',{ids:[a,b]},original),'MEMORY_UNAVAILABLE');
 expect(recall()).toEqual([]);
 run('load_more',{},original);
 failCode(t.run('read',{ids:[b]},original),'MEMORY_SEARCH_STALE');
 const current=t.view.search!.evidence;
 failCode(t.run('read',{ids:[a,c]},current),'MEMORY_UNAVAILABLE');
 expect(recall()).toEqual([]);
 run('read',{ids:[a,b]},current);
 run('clear',{},t.view.search!.evidence);
 failCode(t.run('read',{ids:[a]},current),'MEMORY_SEARCH_STALE');
 failCode(t.run('read',{ids:[a,c],detail:'full'},t.view.recall.evidence),'MEMORY_UNAVAILABLE');
 expect(t.view.recall.entries.every(x=>!x.metadata)).toBe(true);
 run('read',{ids:[a],detail:'full'},t.view.recall.evidence);
 expect(t.view.recall.entries[0]?.metadata).toBeDefined();
 run('pin',{ids:[a]},t.view.recall.evidence);
 run('read',{ids:[a],detail:'content'},t.view.resident.evidence);
 expect(t.view.resident.entries[0]?.metadata).toBeUndefined();
 expect(recall()).toEqual([b]);expect(residents()).toEqual([a]);
});
it('E16 exact-ID discovery is bounded and deleted IDs no longer produce candidates',()=>{
 const a=write('A',['topic']),b=write('B',['topic']);
 run('search',{ids:[a],query:'topic'});
 expect(search()).toEqual([a]);
 run('read',{ids:[a]},t.view.search!.evidence);
 run('forget',{id:a},t.view.recall.evidence);
 run('search',{ids:[a]});
 expect(search()).toEqual([]);
 failCode(t.run('read',{ids:[a]},t.view.search!.evidence),'MEMORY_UNAVAILABLE');
 expect(t.f.repo.get(b)).toBeDefined();
});
