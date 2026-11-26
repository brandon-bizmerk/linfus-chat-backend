-- Bizmerk IA knowledge base ("entrenar al bot"): documents an admin uploads, split into searchable chunks.
-- visibility 'team' = only non-guests, and only in conversations without guests; 'all' = guests too.
CREATE TABLE IF NOT EXISTS ai_knowledge (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  file_name   TEXT NOT NULL DEFAULT '',
  visibility  TEXT NOT NULL DEFAULT 'team' CHECK (visibility IN ('team', 'all')),
  chars       BIGINT NOT NULL DEFAULT 0,
  created_by  TEXT,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_knowledge_chunks (
  doc_id TEXT NOT NULL REFERENCES ai_knowledge(id) ON DELETE CASCADE,
  idx    BIGINT NOT NULL,
  text   TEXT NOT NULL,
  fts    tsvector GENERATED ALWAYS AS (to_tsvector('simple', bz_fts(text))) STORED,
  PRIMARY KEY (doc_id, idx)
);
CREATE INDEX IF NOT EXISTS ai_knowledge_chunks_fts ON ai_knowledge_chunks USING GIN (fts);
