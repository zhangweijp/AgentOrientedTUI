import { randomUUID } from 'node:crypto';
import { MemoryError, fail, invalid, limits, object, inputMemory, inputPatch, searchOptions, disclosure, memoryId, memoryIds, type Disclosure, type MemoryRecord, type EffectiveSearchOptions, type TimeField } from '../model.js';
import { MemoryRepository } from '../storage/repository.js';

export type SearchEvidence={generation:string;pageVersion:number;hasMore:boolean;loadedCount:number};
export type ItemEvidence={id:string;membership:number;revision:number;detail:Disclosure};
export type CollectionEvidence={area:'resident'|'recall';items:readonly ItemEvidence[]};
export type Evidence=SearchEvidence|CollectionEvidence;
type ActiveItem={id:string;detail:Disclosure;membership:number};
type SearchState={generation:string;pageVersion:number;options:EffectiveSearchOptions;candidates:readonly string[];cursor:number;loadedIds:string[];truncated:boolean};
type SessionState={search:SearchState|null;recalled:ActiveItem[];resident:ActiveItem[];nextMembership:number};
export type ActiveView={id:string;content:string;occurredAt?:number;metadata?:{keywords:readonly string[];createdAt:number;updatedAt:number;sources?:readonly string[]}};
export type CandidateView={id:string;preview:string;clipped:boolean;matchedKeywords:readonly string[];relevantTime?:{field:TimeField;value?:number};resident:boolean;recalled:boolean;noLongerMatches:boolean};
export type RenderSnapshot={
  resident:{entries:readonly ActiveView[];evidence:CollectionEvidence};
  recall:{entries:readonly ActiveView[];evidence:CollectionEvidence};
  search:null|{options:EffectiveSearchOptions;entries:readonly CandidateView[];hasMore:boolean;truncated:boolean;evidence:SearchEvidence};
};
export type Command='search'|'load_more'|'clear'|'read'|'write'|'update'|'close_recall'|'forget'|'pin'|'unpin';
type Data=Record<string,string|number|boolean|string[]>;
export type Receipt={success:true;data:Data}|{success:false;error:{code:string;message:string};data?:Data};
export type Publication={ok:true}|{ok:false;issue:string};
type Publish=(snapshot:RenderSnapshot)=>Publication;
const durable=new Set<Command>(['write','update','forget','pin','unpin']);
const bytes=(x:unknown)=>Buffer.byteLength(JSON.stringify(x));
export class MemoryService {
  private state:SessionState={search:null,recalled:[],resident:[],nextMembership:1};
  constructor(private readonly repo:MemoryRepository,private readonly measure:(snapshot:RenderSnapshot)=>number=(s)=>bytes(s)) {
    for(const id of repo.listResidentIds())this.state.resident.push(this.item(this.state,id,'content'));
    this.checkBudget(this.snapshot());
  }
  private item(s:SessionState,id:string,detail:Disclosure):ActiveItem {
    if(!Number.isSafeInteger(s.nextMembership+1))fail('MEMORY_CAPACITY','Session membership limit reached.');
    return {id,detail,membership:s.nextMembership++};
  }
  private get(id:string):MemoryRecord {
    const row=this.repo.get(id);if(!row)fail('MEMORY_UNAVAILABLE','Memory is unavailable.');return row;
  }
  private nextAvailable(search:SearchState):boolean{
    return search.candidates.slice(search.cursor).some(id=>this.repo.matches(id,search.options));
  }
  private append(search:SearchState):number {
    let count=0;
    while(search.cursor<search.candidates.length&&count<search.options.limit){
      const id=search.candidates[search.cursor++]!;
      if(!search.loadedIds.includes(id)&&this.repo.matches(id,search.options)){
        search.loadedIds.push(id);count++;
      }
    }
    return count;
  }
  private collection(s:SessionState,area:'resident'|'recall'){
    const active=area==='resident'?s.resident:s.recalled;
    const entries:ActiveView[]=[],items:ItemEvidence[]=[];
    for(const item of active){
      const m=this.get(item.id);
      entries.push({id:m.id,content:m.content,...(m.occurredAt===undefined?{}:{occurredAt:m.occurredAt}),...(item.detail==='full'?{metadata:{keywords:m.keywords,createdAt:m.createdAt,updatedAt:m.updatedAt,...(m.sources===undefined?{}:{sources:m.sources})}}:{})});
      items.push({id:m.id,membership:item.membership,revision:m.revision,detail:item.detail});
    }
    return {entries,evidence:{area,items}};
  }
  snapshot(s:SessionState=this.state):RenderSnapshot{
    const resident=this.collection(s,'resident'),recall=this.collection(s,'recall');
    if(!s.search)return {resident,recall,search:null};
    const q=s.search,entries:CandidateView[]=[];
    for(const id of q.loadedIds){
      const m=this.get(id),chars=Array.from(m.content),field=q.options.time?.field??(q.options.sort!=='relevance'?'createdAt':undefined);
      entries.push({id,preview:chars.slice(0,limits.preview).join(''),clipped:chars.length>limits.preview,matchedKeywords:this.repo.matchedKeywords(m,q.options),...(field===undefined?{}:{relevantTime:{field,...(m[field]===undefined?{}:{value:m[field]})}}),resident:s.resident.some(x=>x.id===id),recalled:s.recalled.some(x=>x.id===id),noLongerMatches:!this.repo.matches(id,q.options)});
    }
    const hasMore=this.nextAvailable(q);
    return {resident,recall,search:{entries,options:q.options,hasMore,truncated:q.truncated,evidence:{generation:q.generation,pageVersion:q.pageVersion,hasMore,loadedCount:q.loadedIds.length}}};
  }
  private checkBudget(s:RenderSnapshot){
    const base=s.resident.entries.map(({metadata,...m})=>m);
    if(base.length>limits.resident||bytes(base)>limits.residentBytes||bytes(s.resident.entries)>limits.residentFullBytes)fail('MEMORY_CAPACITY','Resident capacity exceeded; unpin or reduce disclosure first.');
    if(s.recall.entries.length>limits.recall||bytes(s.recall.entries)>limits.recallBytes)fail('MEMORY_CAPACITY','Recall capacity exceeded; close RecalledMemories or reduce disclosure first.');
    if(this.measure(s)>limits.frameBytes)fail('MEMORY_CAPACITY','Memory projection capacity exceeded; clear results or release memories first.');
  }
  private searchEvidence(s:SessionState,evidence:Evidence|undefined):SearchState{
    if(!s.search||!evidence||!('generation'in evidence)||evidence.generation!==s.search.generation||evidence.pageVersion!==s.search.pageVersion)fail('MEMORY_SEARCH_STALE','Observe the current search before proceeding.');
    return s.search;
  }
  private target(s:SessionState,evidence:Evidence|undefined,id:string,area:'resident'|'recall'|undefined,version=true,allowAbsent=false):ActiveItem|undefined{
    if(!evidence||!('area'in evidence)||(area!==undefined&&area!==evidence.area))fail('MEMORY_TARGET_STALE','Use the currently adopted memory view.');
    const original=evidence.items.find(x=>x.id===id);
    if(!original)fail('MEMORY_UNAVAILABLE','Memory is unavailable in this observation.');
    const own=evidence.area==='resident'?s.resident:s.recalled,other=evidence.area==='resident'?s.recalled:s.resident;
    const item=own.find(x=>x.id===id);
    if(!item){
      if(allowAbsent&&!other.some(x=>x.id===id))return undefined;
      fail('MEMORY_TARGET_STALE','Memory membership changed; observe the current view.');
    }
    if(item.membership!==original.membership||(version&&this.get(id).revision!==original.revision))fail('MEMORY_TARGET_STALE','Memory changed; observe the current view.');
    return item;
  }
  private changedSearch(s:SessionState,id:string,deleted=false){
    if(s.search?.candidates.includes(id)){
      s.search.pageVersion++;
      if(deleted)s.search.loadedIds=s.search.loadedIds.filter(x=>x!==id);
    }
  }
  private apply(s:SessionState,cmd:Command,input:unknown,evidence:Evidence|undefined):Data{
    switch(cmd){
      case 'search':{
        const options=searchOptions(input),c=this.repo.searchCandidates(options);
        s.search={generation:randomUUID(),pageVersion:1,options:c.options,candidates:c.ids,cursor:0,loadedIds:[],truncated:c.truncated};
        this.append(s.search);
        return {loadedCount:s.search.loadedIds.length,hasMore:this.nextAvailable(s.search),truncated:c.truncated};
      }
      case 'load_more':{
        object(input,[]);const q=this.searchEvidence(s,evidence);
        if(!this.nextAvailable(q))fail('MEMORY_NO_MORE','No more candidates in this search; narrow the query if results were capped.');
        const count=this.append(q);q.pageVersion++;
        return {addedCount:count,loadedCount:q.loadedIds.length,hasMore:this.nextAvailable(q),truncated:q.truncated};
      }
      case 'clear':{
        object(input,[]);this.searchEvidence(s,evidence);s.search=null;return {cleared:true};
      }
      case 'read':{
        const o=object(input,['ids','detail']),ids=memoryIds(o.ids),depth=disclosure(o.detail);
        if(!evidence)fail('MEMORY_TARGET_STALE','Select memories from the current view.');
        if('generation' in evidence){
          const search=this.searchEvidence(s,evidence);
          if(ids.some(id=>!search.loadedIds.includes(id)))fail('MEMORY_UNAVAILABLE','Select loaded candidates from the current search.');
          ids.forEach(id=>this.get(id));
        }else{
          ids.forEach(id=>this.target(s,evidence,id,evidence.area));
        }
        const addedIds:string[]=[],changedIds:string[]=[],unchangedIds:string[]=[];
        for(const id of ids){
          const active=s.resident.find(x=>x.id===id)??s.recalled.find(x=>x.id===id);
          if(active){if(depth!==undefined&&active.detail!==depth){active.detail=depth;changedIds.push(id);}else unchangedIds.push(id);}
          else{s.recalled.push(this.item(s,id,depth??'content'));addedIds.push(id);}
        }
        return {addedIds,changedIds,unchangedIds};
      }
      case 'write':{
        const m=this.repo.insert(inputMemory(input));return {id:m.id,created:true};
      }
      case 'update':{
        const o=object(input,['id','patch']),id=memoryId(o.id),patch=inputPatch(o.patch);
        this.target(s,evidence,id,undefined);
        const old=this.get(id),next=this.repo.update(id,old.revision,patch);
        if(old.revision!==next.revision)this.changedSearch(s,id);
        return {id,changed:old.revision!==next.revision};
      }
      case 'close_recall':{
        object(input,[]);
        if(!evidence||!('area'in evidence)||evidence.area!=='recall')fail('MEMORY_TARGET_STALE','Use the currently adopted memory view.');
        const observed=new Map(evidence.items.map(item=>[item.id,item.membership]));
        if(s.recalled.some(item=>observed.get(item.id)!==item.membership))fail('MEMORY_TARGET_STALE','Recalled memories changed; observe the current view before closing.');
        const releasedIds=s.recalled.map(x=>x.id);
        s.recalled=[];return {releasedIds,storageChanged:false};
      }
      case 'forget':{
        const id=memoryId(object(input,['id']).id);
        this.target(s,evidence,id,undefined);
        this.repo.delete(id,this.get(id).revision);s.recalled=s.recalled.filter(x=>x.id!==id);s.resident=s.resident.filter(x=>x.id!==id);this.changedSearch(s,id,true);
        return {id,deleted:true};
      }
      case 'pin':{
        const ids=memoryIds(object(input,['ids']).ids);
        const items=ids.map(id=>this.target(s,evidence,id,'recall')!);
        this.repo.addResident(ids);
        s.recalled=s.recalled.filter(x=>!ids.includes(x.id));
        for(const item of items)s.resident.push(this.item(s,item.id,item.detail));
        return {pinnedIds:ids};
      }
      case 'unpin':{
        const o=object(input,['ids','keepRecalled']),ids=memoryIds(o.ids);
        if(o.keepRecalled!==undefined&&typeof o.keepRecalled!=='boolean')invalid('keepRecalled must be boolean.');
        const keep=o.keepRecalled!==false,items=ids.map(id=>this.target(s,evidence,id,'resident')!);
        this.repo.removeResident(ids);s.resident=s.resident.filter(x=>!ids.includes(x.id));
        if(keep)for(const item of items)s.recalled.push(this.item(s,item.id,item.detail));
        return {unpinnedIds:ids,keptRecalled:keep};
      }
    }
  }
  private safePublish(publish:Publish,snapshot:RenderSnapshot):Publication{
    try{return publish(snapshot);}catch{return {ok:false,issue:'PUBLICATION_THROWN'};}
  }
  private prepare(cmd:Command,input:unknown,evidence:Evidence|undefined){
    const next=structuredClone(this.state);
    const receipt=this.apply(next,cmd,input,evidence);
    const ids=this.repo.listResidentIds();
    if(ids.length!==next.resident.length||ids.some((id,i)=>next.resident[i]?.id!==id))throw new Error('Resident membership mismatch.');
    const snapshot=this.snapshot(next);this.checkBudget(snapshot);
    return {next,receipt,snapshot};
  }
  execute(cmd:Command,input:unknown,evidence:Evidence|undefined,publish:Publish):Receipt{
    const isDurable=durable.has(cmd);
    let prepared:ReturnType<MemoryService['prepare']>;
    try{
      prepared=isDurable?this.repo.transaction(()=>this.prepare(cmd,input,evidence)):this.prepare(cmd,input,evidence);
    }catch(e){
      if(e instanceof MemoryError)return {success:false,error:{code:e.code,message:e.message}};
      // Unexpected SQLite/transport failures can be uncertain. Let Runtime classify
      // the thrown operation as unknown rather than reporting a false rollback.
      throw new Error('Memory operation could not be confirmed.');
    }
    if(isDurable)this.state=prepared.next;
    const result=this.safePublish(publish,prepared.snapshot);
    if(result.ok){if(!isDurable)this.state=prepared.next;return {success:true,data:prepared.receipt};}
    let recovered:Publication;
    try{recovered=this.safePublish(publish,this.snapshot());}
    catch{recovered={ok:false,issue:'RECOVERY_SNAPSHOT_FAILED'};}
    const data:Data={projection:recovered.ok?'recovered':'failed',issue:result.issue};
    if(isDurable)return {success:true,data:{...prepared.receipt,...data}};
    return {success:false,error:{code:'MEMORY_PROJECTION_FAILED',message:'The requested disclosure was not installed. Observe the current state.'},data};
  }
}
