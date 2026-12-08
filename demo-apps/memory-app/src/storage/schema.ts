export const ddl = `
CREATE TABLE memory_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),space_id TEXT NOT NULL,index_profile TEXT NOT NULL);
CREATE TABLE memories(
 rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, content TEXT NOT NULL CHECK(length(content)>0),
 keywords_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL CHECK(updated_at>=created_at),
 occurred_at INTEGER, sources_json TEXT, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1)
);
CREATE INDEX memory_created ON memories(created_at,id);
CREATE INDEX memory_updated ON memories(updated_at,id);
CREATE INDEX memory_occurred ON memories(occurred_at,id);
CREATE TABLE resident_memories(memory_rowid INTEGER PRIMARY KEY REFERENCES memories(rowid) ON DELETE CASCADE,position INTEGER NOT NULL UNIQUE CHECK(position>=1));
CREATE TABLE memory_keywords(keyword TEXT NOT NULL,memory_rowid INTEGER NOT NULL REFERENCES memories(rowid) ON DELETE CASCADE,PRIMARY KEY(keyword,memory_rowid));
CREATE INDEX memory_keywords_by_row ON memory_keywords(memory_rowid);
CREATE VIRTUAL TABLE memory_fts USING fts5(content,keywords,tokenize='unicode61');
`;
