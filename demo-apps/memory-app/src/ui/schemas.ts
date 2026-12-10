import { limits } from '../model.js';

const id={type:'string',minLength:1,maxLength:64} as const;
const ids={type:'array',items:id,minItems:1,maxItems:limits.batch} as const;
const timestamp={type:'integer',description:'Unix timestamp in milliseconds since 1970-01-01T00:00:00Z. Use a JSON integer, not Unix seconds or an ISO date string.',minimum:-8640000000000000,maximum:8640000000000000} as const;
const text={type:'string',minLength:1,maxLength:limits.content} as const;
const keywords={type:'array',items:{type:'string',minLength:1,maxLength:limits.keyword},minItems:1,maxItems:limits.keywords} as const;
const sources={type:'array',items:{type:'string',minLength:1,maxLength:limits.source},maxItems:limits.sources} as const;
const nullValue={type:'null'} as const;
// One truthful, minimal model-facing object; only currently disclosed fields are published.
export const PublishedMemorySchema={
  title:'Memory',type:'object',properties:{
    id,preview:{type:'string',maxLength:limits.preview},content:text,
    occurredAt:timestamp,createdAt:timestamp,updatedAt:timestamp,keywords,sources
  },required:['id'],additionalProperties:false
} as const;
export const PublishedMemoryListSchema={type:'array',items:PublishedMemorySchema,maxItems:limits.candidates} as const;
const memories={type:'array',items:PublishedMemorySchema,minItems:1,maxItems:limits.batch} as const;
export const SearchSchema={
  type:'object',properties:{
    ids,query:{type:'string',maxLength:limits.query},
    time:{type:'object',properties:{field:{type:'string',enum:['createdAt','updatedAt','occurredAt']},from:timestamp,to:timestamp},required:['field'],additionalProperties:false},
    sort:{type:'string',enum:['relevance','newest','oldest']},
    limit:{type:'integer',minimum:1,maximum:limits.maxPage}
  },additionalProperties:false
} as const;
export const ReadSchema={type:'object',properties:{memories,detail:{type:'string',enum:['content','full']}},required:['memories'],additionalProperties:false} as const;
export const WriteSchema={type:'object',properties:{content:text,keywords,occurredAt:timestamp,sources},required:['content','keywords'],additionalProperties:false} as const;
export const UpdateSchema={type:'object',properties:{memory:PublishedMemorySchema,patch:{type:'object',properties:{
  content:text,keywords,occurredAt:{anyOf:[timestamp,nullValue]},sources:{anyOf:[sources,nullValue]}
},additionalProperties:false}},required:['memory','patch'],additionalProperties:false} as const;
export const MemorySelectionSchema={type:'object',properties:{memory:PublishedMemorySchema},required:['memory'],additionalProperties:false} as const;
export const MemoriesSelectionSchema={type:'object',properties:{memories},required:['memories'],additionalProperties:false} as const;
export const UnpinSchema={type:'object',properties:{memories,keepRecalled:{type:'boolean',description:'Controls what happens to unpinned memories in active context (stored records are never deleted). Defaults to true: moves them into RecalledMemories so they remain visible for the current task. Set to false only to drop them from active context immediately without moving them to RecalledMemories.'}},required:['memories'],additionalProperties:false} as const;
