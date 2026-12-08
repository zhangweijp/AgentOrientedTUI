import { createApp, defineViewType, type ViewFrame, type ToolResult } from '@aotui/sdk';
import { resolveMemoryConfig } from './storage/config.js';
import { MemoryRepository } from './storage/repository.js';
import { MemoryService, type Command, type Evidence, type SearchEvidence, type CollectionEvidence, type RenderSnapshot, type Publication } from './service/memory-service.js';
import { HOME_BODY, renderCollection, renderSearch, measureProjection, publishedMemories } from './ui/presentation.js';
import { SearchSchema, ReadSchema, WriteSchema, UpdateSchema, MemorySelectionSchema, MemoriesSelectionSchema, UnpinSchema, PublishedMemoryListSchema } from './ui/schemas.js';

export default createApp({
  app_name:'memory',
  initialize(app){
    let repo:MemoryRepository|undefined;
    app.registerLifecycle({close(){repo?.close();repo=undefined;}});
    repo=new MemoryRepository(resolveMemoryConfig(app.launchConfig, app.desktopId));
    const service=new MemoryService(repo,measureProjection);
    const run=(cmd:Command,input:unknown,evidence?:Evidence):ToolResult=>service.execute(cmd,input,evidence,publish);
    const selectedIds=(memories:readonly {readonly id:string}[])=>memories.map(m=>m.id);
    function read(input:{readonly memories:readonly {readonly id:string}[];readonly detail?:'content'|'full'},context:Evidence){
      return run('read',{ids:selectedIds(input.memories),...(input.detail===undefined?{}:{detail:input.detail})},context);
    }
    const Home=defineViewType({
      name:'MemoryHome',id:'home',multiplicity:'single',
      tools:{
        search:{description:'Find stored memories by keyword, exact IDs, or time (Unix epoch milliseconds). Query terms use OR; ID and time filters apply together. Replaces search results only. Narrow noisy queries.',inputSchema:SearchSchema,execute:({input})=>run('search',input)},
        write:{description:'Create a persistent memory with content, retrieval keywords, optional occurrence time (Unix epoch milliseconds) and sources. Returns its ID; does not recall or pin.',inputSchema:WriteSchema,execute:({input})=>run('write',input)}
      }
    });
    const Search=defineViewType<SearchEvidence>()({
      name:'SearchResults',id:'search',multiplicity:'single',
      tools:{
        read:{description:'Recall selected candidates from the current Search Results. New memories enter Recall; already active memories stay in their current collection. Set detail=full to reveal extra metadata or detail=content to hide it. Omitting detail preserves existing disclosure and defaults new recalls to content.',inputSchema:ReadSchema,enabled:({context})=>context.loadedCount>0,execute:({input,context})=>read(input,context)},
        load_more:{description:'Append the next available candidates to the current search. Preserves previously loaded candidates. Available only while more candidates remain.',enabled:({context})=>context.hasMore,execute:({input,context})=>run('load_more',input,context)},
        clear:{description:'Release the current search results. Does not remove recalled, resident, or stored memories.',execute:({input,context})=>run('clear',input,context)}
      }
    });
    const readDescription='Change the disclosure depth of selected memories in this collection. Set detail=full to reveal extra metadata or detail=content to hide it. Omitting detail preserves current disclosure. Does not add memories or change membership or storage.';
    const updateDescription='Modify the specified fields of a memory selected from this View. Unspecified fields remain unchanged; the new content replaces the previous visible version. Occurrence time is Unix epoch milliseconds. Use null to remove optional occurrence time or sources.';
    const forgetDescription='Permanently delete a memory selected from this View, including its stored record and associated memberships. This deletes only the selected record; it does not remove copies of the same knowledge in other records or independent conversation history, and is not temporary release.';
    const Resident=defineViewType<CollectionEvidence>()({
      name:'ResidentMemories',id:'resident',multiplicity:'single',
      tools:{
        read:{description:readDescription,inputSchema:ReadSchema,execute:({input,context})=>read(input,context)},
        update:{description:updateDescription,inputSchema:UpdateSchema,execute:({input,context})=>run('update',{id:input.memory.id,patch:input.patch},context)},
        unpin:{description:'Remove selected memories from persistent resident membership. By default, move them into Recall and preserve their current disclosure depth. Set keepRecalled=false to release their active content instead. The stored records remain.',inputSchema:UnpinSchema,execute:({input,context})=>run('unpin',{ids:selectedIds(input.memories),...(input.keepRecalled===undefined?{}:{keepRecalled:input.keepRecalled})},context)},
        forget:{description:forgetDescription,inputSchema:MemorySelectionSchema,execute:({input,context})=>run('forget',{id:input.memory.id},context)}
      }
    });
    const Recall=defineViewType<CollectionEvidence>()({
      name:'RecalledMemories',id:'recall',multiplicity:'single',
      tools:{
        read:{description:readDescription,inputSchema:ReadSchema,execute:({input,context})=>read(input,context)},
        update:{description:updateDescription,inputSchema:UpdateSchema,execute:({input,context})=>run('update',{id:input.memory.id,patch:input.patch},context)},
        remove:{description:'Release selected members of the current Recall collection without deleting them from storage. Select only memories in this View. The Recall View and its tools disappear when empty.',inputSchema:MemoriesSelectionSchema,execute:({input,context})=>run('remove',{ids:selectedIds(input.memories)},context)},
        forget:{description:forgetDescription,inputSchema:MemorySelectionSchema,execute:({input,context})=>run('forget',{id:input.memory.id},context)},
        pin:{description:'Move selected recalled memories into persistent resident membership. Preserves their current disclosure depth.',inputSchema:MemoriesSelectionSchema,execute:({input,context})=>run('pin',{ids:selectedIds(input.memories)},context)}
      }
    });
    app.defineViewTypes([Home,Resident,Search,Recall]);
    function publish(s:RenderSnapshot):Publication{
      const result=app.publish(()=>{
        const frames:ViewFrame[]=[Home.frame({body:HOME_BODY})];
        if(s.resident.entries.length)frames.push(Resident.frame(({ref})=>{
          const residentMemo=ref('residentMemo',publishedMemories(s.resident.entries),{schema:PublishedMemoryListSchema});
          return {body:renderCollection('resident',s.resident.entries,residentMemo.link),context:s.resident.evidence};
        }));
        if(s.search){
          const q=s.search;
          frames.push(Search.frame(({ref})=>{
            const results=ref('results',publishedMemories(q.entries),{schema:PublishedMemoryListSchema});
            return {key:q.evidence.generation,body:renderSearch(q,results.link),context:q.evidence};
          }));
        }
        if(s.recall.entries.length)frames.push(Recall.frame(({ref})=>{
          const recalledMemo=ref('recalledMemo',publishedMemories(s.recall.entries),{schema:PublishedMemoryListSchema});
          return {body:renderCollection('recall',s.recall.entries,recalledMemo.link),context:s.recall.evidence};
        }));
        return frames;
      });
      return result.ok?{ok:true}:{ok:false,issue:result.issue.code};
    }
    const first=publish(service.snapshot());
    if(!first.ok)throw new Error('Unable to publish initial memory frame: '+first.issue);
  }
});
