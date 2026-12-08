import { normalize, limits, invalid, type EffectiveSearchOptions, type TimeField } from '../model.js';
const segmenter = new Intl.Segmenter('zh', {granularity:'word'});
export const segment = (s: string): string[] => Array.from(segmenter.segment(normalize(s))).filter(x=>x.isWordLike).map(x=>x.segment);
export const indexText = (s: string) => segment(s).join(' ');
export const indexProfile = 'v1:nfkc-lower-segment-zh-unicode61:icu-' + process.versions.icu;
export function queryPlan(query: string) {
  const full = normalize(query);
  const terms = [...new Set(segment(query))];
  const cues = [...new Set([full,...full.split(' '),...terms].filter(Boolean))];
  if(cues.length > limits.cues || terms.length > limits.cues) invalid('Too many query terms; narrow the query.');
  return { full, terms, cues, match: terms.map(t=>'"'+t.replace(/"/g,'""')+'"').join(' OR ') };
}
const columns: Record<TimeField,string> = {createdAt:'created_at',updatedAt:'updated_at',occurredAt:'occurred_at'};
export function searchFilter(options: EffectiveSearchOptions): {sql:string; params:(string|number)[]} {
  const time = options.time, conditions:string[]=[], params:(string|number)[]=[];
  if(options.ids !== undefined) { conditions.push('m.id IN ('+options.ids.map(()=>'?').join(',')+')');params.push(...options.ids); }
  if(time?.from !== undefined) {conditions.push('m.'+columns[time.field]+' >= ?');params.push(time.from);}
  if(time?.to !== undefined) {conditions.push('m.'+columns[time.field]+' < ?');params.push(time.to);}
  return {sql:conditions.length ? ' AND '+conditions.join(' AND ') : '',params};
}
export function timeOrder(options: EffectiveSearchOptions): string {
  const col='m.'+columns[options.time?.field??'createdAt'];
  return '('+col+' IS NULL) ASC, '+col+(options.sort==='oldest'?' ASC':' DESC')+', m.id ASC';
}
export function matchedKeywords(keys:readonly string[],query:string): string[] {
  const p=queryPlan(query); if(!p.cues.length)return [];
  const set=new Set(p.cues);
  return keys.filter(k=>set.has(normalize(k))||segment(k).some(t=>set.has(t))).slice(0,3);
}
export function fuse(exact:readonly string[],fts:readonly string[]): string[] {
  const scores=new Map<string,number>();
  exact.forEach((id,i)=>scores.set(id,2/(61+i)));
  fts.forEach((id,i)=>scores.set(id,(scores.get(id)??0)+1/(61+i)));
  return [...scores.keys()].sort((a,b)=>scores.get(b)!-scores.get(a)!||(a<b?-1:a>b?1:0));
}
