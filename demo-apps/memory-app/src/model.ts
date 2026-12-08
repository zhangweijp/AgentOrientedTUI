export type MemoryId = string;
export type Timestamp = number;
export type Disclosure = 'content' | 'full';
export type TimeField = 'createdAt' | 'updatedAt' | 'occurredAt';
export type Sort = 'relevance' | 'newest' | 'oldest';
export type MemoryInput = { content: string; keywords: readonly string[]; occurredAt?: Timestamp; sources?: readonly string[] };
export type Memory = MemoryInput & { id: MemoryId; createdAt: Timestamp; updatedAt: Timestamp };
export type MemoryRecord = Memory & { revision: number };
export type MemoryPatch = { content?: string; keywords?: readonly string[]; occurredAt?: Timestamp | null; sources?: readonly string[] | null };
export type SearchOptions = { ids?: readonly MemoryId[]; query?: string; time?: { field: TimeField; from?: Timestamp; to?: Timestamp }; sort?: Sort; limit?: number };
export type EffectiveSearchOptions = SearchOptions & { query: string; sort: Sort; limit: number };
export type CandidateSet = { ids: readonly MemoryId[]; truncated: boolean; options: EffectiveSearchOptions };
export type MemoryLaunchConfig = { spaceId: string; dbPath: string };
export const limits = { content: 2000, contentBytes: 8192, keywords: 24, keyword: 80, sources: 8, source: 256, query: 256, cues: 64, page: 5, maxPage: 20, candidates: 50, batch: 20, recall: 20, recallBytes: 24*1024, resident: 10, residentBytes: 4096, residentFullBytes: 8192, frameBytes: 65536, preview: 160 } as const;
export type ErrorCode = 'MEMORY_INVALID_INPUT' | 'MEMORY_UNAVAILABLE' | 'MEMORY_TARGET_STALE' | 'MEMORY_SEARCH_STALE' | 'MEMORY_NO_MORE' | 'MEMORY_CAPACITY' | 'MEMORY_SPACE_BUSY' | 'MEMORY_STORAGE_ERROR' | 'MEMORY_PROJECTION_FAILED';
export class MemoryError extends Error {
  constructor(readonly code: ErrorCode, message: string) { super(message); this.name = 'MemoryError'; }
}
export function fail(code: ErrorCode, message: string): never { throw new MemoryError(code, message); }
export function invalid(message: string): never { return fail('MEMORY_INVALID_INPUT', message); }
export const normalize = (s: string) => s.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
export function object(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) invalid('Unexpected or missing input object.');
  return value as Record<string, unknown>;
}
function text(value: unknown, max: number, empty = false): string {
  if (typeof value !== 'string' || (!empty && !value.trim()) || Array.from(value).length > max || /[\u0000\uD800-\uDFFF]/u.test(value)) invalid('Invalid text or text exceeds its limit.');
  return value;
}
export function memoryId(value: unknown): MemoryId {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) invalid('Expected a memory UUID.');
  return value;
}
export function memoryIds(value: unknown): MemoryId[] {
  if (!Array.isArray(value) || !value.length || value.length > limits.batch) invalid('Expected 1–20 memory IDs.');
  return [...new Set(value.map(memoryId))];
}
function timestamp(value: unknown): Timestamp {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Math.abs(value) > 8640000000000000) invalid('Expected UTC milliseconds in the supported date range.');
  return value;
}
function content(value: unknown): string {
  const s = text(value, limits.content);
  if (Buffer.byteLength(s) > limits.contentBytes) invalid('Content exceeds its UTF-8 limit.');
  return s;
}
function strings(value: unknown, count: number, length: number, nonempty: boolean): string[] {
  if (!Array.isArray(value) || value.length > count || (nonempty && value.length === 0)) invalid('Invalid list size.');
  return value.map(x => text(x, length));
}
function keywords(value: unknown): string[] {
  const seen = new Set<string>();
  return strings(value, limits.keywords, limits.keyword, true).filter(k => {
    const key = normalize(k);
    if (!key) invalid('Empty normalized keyword.');
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}
export function inputMemory(value: unknown): MemoryInput {
  const o = object(value, ['content','keywords','occurredAt','sources']);
  return { content: content(o.content), keywords: keywords(o.keywords),
    ...(o.occurredAt === undefined ? {} : { occurredAt: timestamp(o.occurredAt) }),
    ...(o.sources === undefined ? {} : { sources: strings(o.sources, limits.sources, limits.source, false) }) };
}
export function inputPatch(value: unknown): MemoryPatch {
  const o = object(value, ['content','keywords','occurredAt','sources']);
  if (!Object.keys(o).length) invalid('Provide at least one field to update.');
  return {
    ...(o.content === undefined ? {} : { content: content(o.content) }),
    ...(o.keywords === undefined ? {} : { keywords: keywords(o.keywords) }),
    ...(o.occurredAt === undefined ? {} : { occurredAt: o.occurredAt === null ? null : timestamp(o.occurredAt) }),
    ...(o.sources === undefined ? {} : { sources: o.sources === null ? null : strings(o.sources, limits.sources, limits.source, false) })
  };
}
export function searchOptions(value: unknown): EffectiveSearchOptions {
  const o = object(value, ['ids','query','time','sort','limit']);
  const ids = o.ids === undefined ? undefined : memoryIds(o.ids);
  const query = o.query === undefined ? '' : text(o.query, limits.query, true).trim();
  let time: SearchOptions['time'];
  if (o.time !== undefined) {
    const t = object(o.time, ['field','from','to']);
    if (t.field !== 'createdAt' && t.field !== 'updatedAt' && t.field !== 'occurredAt') invalid('Unknown time field.');
    const from = t.from === undefined ? undefined : timestamp(t.from), to = t.to === undefined ? undefined : timestamp(t.to);
    if (from !== undefined && to !== undefined && from >= to) invalid('Time range must have from < to.');
    time = { field: t.field, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) };
  }
  const rawSort = o.sort === undefined ? (query ? 'relevance' : 'newest') : o.sort;
  if (rawSort !== 'relevance' && rawSort !== 'newest' && rawSort !== 'oldest') invalid('Unknown sort.');
  const sort: Sort = !query && rawSort === 'relevance' ? 'newest' : rawSort;
  const limit = o.limit === undefined ? limits.page : o.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > limits.maxPage) invalid('Limit must be 1–20.');
  return { query, sort, limit, ...(ids === undefined ? {} : {ids}), ...(time === undefined ? {} : {time}) };
}
export function disclosure(value: unknown): Disclosure | undefined {
  if (value !== undefined && value !== 'content' && value !== 'full') invalid('Invalid disclosure depth.');
  return value;
}
export function parseConfig(value: unknown): MemoryLaunchConfig {
  const o = object(value,['spaceId','dbPath']);
  return { spaceId: text(o.spaceId, 256), dbPath: text(o.dbPath, 4096) };
}
