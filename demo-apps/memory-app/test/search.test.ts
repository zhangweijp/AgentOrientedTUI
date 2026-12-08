import { afterEach,beforeEach,expect,it } from 'vitest';
import { fixture } from './fixture.js';
import { searchOptions } from '../src/model.js';
import { queryPlan,fuse } from '../src/storage/search.js';
let f:ReturnType<typeof fixture>;
beforeEach(()=>{f=fixture();});afterEach(()=>f.cleanup());
const q=(options:unknown)=>f.repo.searchCandidates(searchOptions(options));
it('Q01 Chinese short words and mixed language',()=>{
 const a=f.insert({content:'用户偏好使用托管数据库 PostgreSQL',keywords:['数据库','Postgres']});
 for(const query of ['用户','偏好','PostgreSQL','数据库 PostgreSQL'])expect(q({query}).ids).toContain(a.id);
});
it('Q02 exact technology cues, NFKC, aliases',()=>{
 const a=f.insert({content:'技术选型',keywords:['C++','Node.js','foo_bar','Managed Database','ＰＧ']});
 for(const query of ['C++','Node.js','foo_bar','managed database','pg'])expect(q({query}).ids).toContain(a.id);
});
it('Q03 query metacharacters are literal; punctuation does not browse all records',()=>{
 f.insert({content:'ordinary content',keywords:['ordinary']});
 for(const query of ['AND','OR','NEAR','"','*',"' ; DROP TABLE memories; --"])expect(()=>q({query})).not.toThrow();
 expect(q({query:'"'}).ids).toEqual([]);expect(q({}).ids).toHaveLength(1);
 expect(queryPlan('x AND "a"').match).toContain('"and"');
 expect(()=>q({query:'a'.repeat(257)})).toThrow();
});
it('Q04 filters half-open UTC ranges, unknown occurredAt and negative time',()=>{
 const a=f.insert({content:'event',keywords:['event'],occurredAt:-1});
 const b=f.insert({content:'event',keywords:['event'],occurredAt:10});
 const c=f.insert({content:'event',keywords:['event']});
 expect(q({query:'event',time:{field:'occurredAt',from:-1,to:10}}).ids).toEqual([a.id]);
 expect(q({time:{field:'occurredAt',from:10}}).ids).toEqual([b.id]);
 expect(q({time:{field:'occurredAt'},sort:'oldest'}).ids).toEqual([a.id,b.id,c.id]);
 expect(()=>q({time:{field:'createdAt',from:100,to:100}})).toThrow();
});
it('Q05 deterministic time ordering and normalization of empty relevance',()=>{
 const a=f.insert({content:'a',keywords:['topic']});const b=f.insert({content:'b',keywords:['topic']});
 expect(q({sort:'relevance'}).options.sort).toBe('newest');
 expect(q({sort:'oldest'}).ids).toEqual([a.id,b.id]);
 expect(q({query:'topic',sort:'newest'}).ids).toEqual([b.id,a.id]);
});
it('Q06 rank fusion deduplicates and prefers dual hits',()=>{
 expect(fuse(['a','b'],['b','c'])).toEqual(['b','a','c']);
 const a=f.insert({content:'term',keywords:['term']});const b=f.insert({content:'term',keywords:['different']});
 expect(q({query:'term'}).ids).toEqual([a.id,b.id]);
});
it('Q07 time sorting/filtering occurs before truncation',()=>{
 for(let i=0;i<60;i++)f.insert({content:'common',keywords:['common'],occurredAt:i});
 const latest=f.insert({content:'common',keywords:['common'],occurredAt:1000});
 expect(q({query:'common',sort:'newest',time:{field:'occurredAt'}}).ids[0]).toBe(latest.id);
 expect(q({query:'common',time:{field:'occurredAt',from:1000}}).ids).toEqual([latest.id]);
});
it('Q08 returns bounded candidates and independent truncation',()=>{
 expect(q({query:'topic'})).toMatchObject({ids:[],truncated:false});
 for(let i=0;i<51;i++)f.insert({content:'topic '+i,keywords:['topic']});
 const result=q({query:'topic'});
 expect(result.ids).toHaveLength(50);expect(new Set(result.ids).size).toBe(50);expect(result.truncated).toBe(true);
});
it('Q09 matching predicates are not limited to current top-K',()=>{
 const rows=Array.from({length:51},(_,i)=>f.insert({content:'topic '+i,keywords:['topic']}));
 const options=searchOptions({query:'topic'}),ids=q(options).ids;
 const omitted=rows.find(r=>!ids.includes(r.id))!;
 expect(f.repo.matches(omitted.id,options)).toBe(true);
 f.repo.transaction(()=>f.repo.delete(omitted.id,omitted.revision));expect(f.repo.matches(omitted.id,options)).toBe(false);
});
it('Q10 matching cues do not fabricate keywords, SEO updates index without changing content',()=>{
 const a=f.insert({content:'用户希望减少维护成本',keywords:['运维','托管数据库']});
 expect(f.repo.matchedKeywords(a,searchOptions({query:'托管数据库'}))).toEqual(['托管数据库']);
 const b=f.repo.transaction(()=>f.repo.update(a.id,1,{keywords:['serverless','托管数据库']}));
 expect(b.content).toBe(a.content);expect(q({query:'serverless'}).ids).toContain(a.id);
});
it('E16 exact ID filter combines with query and time before candidate limits',()=>{
 const a=f.insert({content:'one',keywords:['topic'],occurredAt:1});
 const b=f.insert({content:'two',keywords:['topic'],occurredAt:2});
 for(let i=0;i<60;i++)f.insert({content:'topic '+i,keywords:['topic'],occurredAt:100+i});
 expect(q({ids:[a.id,b.id,a.id],sort:'oldest'}).ids).toEqual([a.id,b.id]);
 expect(q({ids:[a.id],query:'topic'}).ids).toEqual([a.id]);
 expect(q({ids:[a.id],query:'other'}).ids).toEqual([]);
 expect(q({ids:[a.id,b.id],query:'topic',time:{field:'occurredAt',from:1,to:2}}).ids).toEqual([a.id]);
 expect(f.repo.matches(b.id,searchOptions({ids:[a.id],query:'topic'}))).toBe(false);
 expect(q({ids:['00000000-0000-0000-0000-000000000000']}).ids).toEqual([]);
 expect(()=>q({ids:[]})).toThrow();expect(()=>q({ids:['invalid']})).toThrow();
});
