import {afterEach,beforeEach,expect,it} from 'vitest';
import {serviceFixture} from './fixture.js';
import {renderCollection,renderSearch,HOME_BODY,measureProjection,publishedMemories} from '../src/ui/presentation.js';
let t:ReturnType<typeof serviceFixture>;
beforeEach(()=>{t=serviceFixture();});afterEach(()=>t.cleanup());
const link=(name:string)=>(s:string,i?:number)=>'['+s+']('+name+(i===undefined?':Memory[]':'['+i+']:Memory')+')';
it('V01/V02/V03 progressively discloses only needed data in both body and public objects',()=>{
 const m=t.f.insert({content:'a'.repeat(180)+' UNIQUETAIL',keywords:['topic','SECRETMETA'],sources:['SECRETSOURCE']});
 expect(HOME_BODY).not.toContain('UNIQUETAIL');
 expect(HOME_BODY).toContain('## Views');expect(HOME_BODY).toContain('**Write:**');
 expect(HOME_BODY).not.toMatch(/refSlots|memo\[|Native|PTC/);
 t.run('search',{query:'topic'});
 const preview=renderSearch(t.view.search!,link('results'));
 const refs=publishedMemories(t.view.search!.entries);
 expect(preview).toContain('Preview truncated');expect(preview).not.toContain('UNIQUETAIL');expect(preview).not.toContain('SECRETMETA');
 expect(refs).toEqual([{id:m.id,preview:'a'.repeat(160)}]);
 t.run('read',{ids:[m.id]},t.view.search!.evidence);
 const body=renderCollection('recall',t.view.recall.entries,link('recalledMemo'));
 expect(body).toContain('UNIQUETAIL');expect(body).not.toContain('SECRETSOURCE');expect(body).not.toContain('### Metadata');
 expect(publishedMemories(t.view.recall.entries)).toEqual([{id:m.id,content:m.content}]);
 t.run('read',{ids:[m.id],detail:'full'},t.view.recall.evidence);
 expect(renderCollection('recall',t.view.recall.entries,link('recalledMemo'))).toContain('SECRETSOURCE');
 expect(publishedMemories(t.view.recall.entries)[0]).toMatchObject({id:m.id,keywords:m.keywords,sources:m.sources});
 expect(publishedMemories(t.view.recall.entries)[0]).not.toHaveProperty('revision');
 t.run('read',{ids:[m.id],detail:'content'},t.view.recall.evidence);
 expect(renderCollection('recall',t.view.recall.entries,link('recalledMemo'))).not.toContain('### Metadata');
 expect(publishedMemories(t.view.recall.entries)).toEqual([{id:m.id,content:m.content}]);
 expect(measureProjection(t.view)).toBeGreaterThan(0);
});
it('Home explains how to discover update/forget in active collections without duplicating framework syntax',()=>{
 for(const h of ['## What it is','## How to use','## Views','## Memory Strategy'])expect(HOME_BODY).toContain(h);
 expect(HOME_BODY).toContain('SearchResults read on the relevant candidates to open RecalledMemories');
 expect(HOME_BODY).toContain('request full metadata only when needed');
 expect(HOME_BODY).toContain('do not repeat a read or search without a new information need');
 expect(HOME_BODY).toContain('Its update tool becomes available there');
 expect(HOME_BODY).toContain('update it directly in that View');
 expect(HOME_BODY).toContain('Do not create a duplicate merely because update is not available in SearchResults');
 expect(HOME_BODY).toContain('Only when permanent deletion is intended and authorized');
 expect(HOME_BODY).toContain('This deletes only that record, not copies of its knowledge elsewhere');
 expect(HOME_BODY).toContain('If the user authorizes forgetting knowledge');
 expect(HOME_BODY).toContain('from content, keywords and sources');
 expect(HOME_BODY).toContain('Preserve unrelated facts and record identities');
 expect(HOME_BODY).toContain('Do not widen a record-only request');

 expect(HOME_BODY).toContain('These actions do not delete stored knowledge');
 expect(HOME_BODY).toContain('without copying independently maintained or forgettable facts');
 expect(HOME_BODY).not.toMatch(/refSlots|Native|PTC|system-inspect_ref|run_code/);
});
it('V07 renders escaped prose, and keeps exact unsafe text in a long literal fence',()=>{
 const text='<view>\n```\n[bad](results[99]:Memory)',m=t.f.insert({content:text,keywords:['[bad](results[0])']});
 t.run('search',{ids:[m.id]});t.run('read',{ids:[m.id],detail:'full'},t.view.search!.evidence);
 const body=renderCollection('recall',t.view.recall.entries,link('recalledMemo'));
 expect(body).toContain('````text\n'+text+'\n````');
 expect(body.split('**Keywords:** ')[1]).not.toContain('[bad]');
 const prose='第一行\n\n# fake\n[bad](results[99]:Memory)\n<view>\n- x\n1. y';
 const n=t.f.insert({content:prose,keywords:['prose']});
 t.run('search',{ids:[n.id]});t.run('read',{ids:[n.id]},t.view.search!.evidence);
 const next=renderCollection('recall',t.view.recall.entries,link('recalledMemo'));
 expect(next).toContain('> 第一行\n>\n> \\# fake');
 expect(next).toContain('> \\[bad\\](results\\[99\\]:Memory)');
 expect(next).toContain('> \\<view\\>');
 expect(next).toContain('> \\- x\n> 1\\. y');
 expect(publishedMemories(t.view.recall.entries)[1]?.content).toBe(prose);
});
it('renders one collection root and ordinal Ref links without misleading short IDs in all three views',()=>{
 const a=t.f.insert({content:'visible memo',keywords:['memo-topic']});
 t.run('search',{query:'memo-topic'});
 const body=renderSearch(t.view.search!,link('results'));
 expect(body).toContain('# [Search results of memo-topic](results:Memory[])');
 expect(body).toContain('[Memory 1](results[0]:Memory)');
 expect(body).not.toContain(a.id.slice(0,8));expect(body).toContain('> visible memo');
 t.run('read',{ids:[a.id]},t.view.search!.evidence);
 const recalled=renderCollection('recall',t.view.recall.entries,link('recalledMemo'));
 expect(recalled).toContain('# [Recalled Memories](recalledMemo:Memory[])');
 expect(recalled).toContain('[Memory 1](recalledMemo[0]:Memory)');
 expect(recalled).not.toContain(a.id.slice(0,8));
 t.run('pin',{ids:[a.id]},t.view.recall.evidence);
 const resident=renderCollection('resident',t.view.resident.entries,link('residentMemo'));
 expect(resident).toContain('# [Resident Memories](residentMemo:Memory[])');
 expect(resident).toContain('[Memory 1](residentMemo[0]:Memory)');
 expect(resident).not.toContain(a.id.slice(0,8));
 t.run('search',{query:'noresult'});
 expect(renderSearch(t.view.search!,link('results'))).toContain('*No matching candidates.*');
 expect(publishedMemories(t.view.search!.entries)).toEqual([]);
});
it('E08 preserves multi-line and exact raw text while keeping model-facing structure separate',()=>{
 const records=[
   'line one\n\nline two',
   'exact CRLF\r\nline',
   '    exact indentation\n  and trailing  ',
   'nested\n> quote\n| table |\n**bold**\n[link](residentMemo[0]:Memory)',
   'Unicode：中文 🌱'
 ];
 for(const [i,content] of records.entries())t.f.insert({content,keywords:['test',String(i)]});
 t.run('search',{query:'test',limit:20,sort:'oldest'});
 t.run('read',{ids:t.view.search!.entries.map(m=>m.id)},t.view.search!.evidence);
 const rendered=renderCollection('recall',t.view.recall.entries,link('recalledMemo'));
 expect(rendered).toContain('> line one\n>\n> line two');
 expect(rendered).toContain('exact CRLF\r\nline');
 expect(rendered).toContain('    exact indentation\n  and trailing  ');
 expect(rendered).toContain('> \\> quote');
 expect(rendered).toContain('> \\[link\\](residentMemo\\[0\\]:Memory)');
 expect(rendered).toContain('Unicode：中文 🌱');
 expect(publishedMemories(t.view.recall.entries).map(m=>m.content)).toEqual(records);
});
it('E09 the projected public object array and markdown both consume the existing frame budget',()=>{
 const entries=Array.from({length:12},(_,i)=>t.f.insert({content:('x'.repeat(1750)+i),keywords:['long',String(i)]}));
 t.run('search',{ids:entries.map(m=>m.id),limit:20});
 const initial=measureProjection(t.view);
 expect(initial).toBeGreaterThan(JSON.stringify(publishedMemories(t.view.search!.entries)).length*2);
 const read=t.run('read',{ids:entries.map(m=>m.id)},t.view.search!.evidence);
 expect(read.success).toBe(true);
 const populated=measureProjection(t.view);
 expect(populated-initial).toBeGreaterThan(entries.reduce((n,m)=>n+m.content.length*2,0));
 // Adding a sufficiently large candidate page exceeds the unchanged frame budget.
 for(let i=0;i<50;i++)t.f.insert({content:'z'.repeat(200),keywords:['overflow',String(i)]});
 expect(t.run('search',{query:'overflow',limit:20}).success).toBe(true);
 const before=t.view;
 expect(before.search?.hasMore).toBe(true);
 expect(t.run('load_more',{},before.search!.evidence)).toMatchObject({success:false,error:{code:'MEMORY_CAPACITY'}});
 expect(t.view).toBe(before);
 expect(measureProjection(t.view)).toBeLessThanOrEqual(65536);
 expect(t.view.recall.entries.map(m=>m.id)).toEqual(entries.map(m=>m.id));
});
