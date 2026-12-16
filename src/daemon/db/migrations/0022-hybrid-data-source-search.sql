ALTER TABLE data_source_documents ADD COLUMN search_hash TEXT;
ALTER TABLE data_source_documents ADD COLUMN chunks_dirty INTEGER NOT NULL DEFAULT 1 CHECK (chunks_dirty IN (0, 1));

CREATE INDEX data_source_documents_ds_ts ON data_source_documents(data_source_id, ts DESC, id DESC);
CREATE INDEX data_source_documents_search_dirty ON data_source_documents(id) WHERE search_hash IS NULL;
CREATE INDEX data_source_documents_chunks_dirty ON data_source_documents(id) WHERE chunks_dirty = 1;

CREATE VIRTUAL TABLE data_source_terms_fts USING fts5(
  title,
  author,
  body,
  content='',
  contentless_delete=1,
  tokenize="unicode61 tokenchars '_%.-'"
);

DROP TRIGGER data_source_documents_ad;
DROP TRIGGER data_source_documents_au;

CREATE TRIGGER data_source_documents_ad AFTER DELETE ON data_source_documents BEGIN
  INSERT INTO data_source_search_fts(data_source_search_fts, rowid, title, author, body) VALUES ('delete', old.id, old.title, old.author, old.body);
  DELETE FROM data_source_terms_fts WHERE rowid = old.id;
END;

CREATE TRIGGER data_source_documents_au AFTER UPDATE OF title, author, body ON data_source_documents
WHEN old.title IS NOT new.title OR old.author IS NOT new.author OR old.body IS NOT new.body BEGIN
  INSERT INTO data_source_search_fts(data_source_search_fts, rowid, title, author, body) VALUES ('delete', old.id, old.title, old.author, old.body);
  INSERT INTO data_source_search_fts(rowid, title, author, body) VALUES (new.id, new.title, new.author, new.body);
END;

CREATE TABLE data_source_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_rowid INTEGER NOT NULL REFERENCES data_source_documents(id) ON DELETE CASCADE,
  data_source_id TEXT NOT NULL REFERENCES data_sources(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  char_start INTEGER NOT NULL CHECK (char_start >= 0),
  char_end INTEGER NOT NULL CHECK (char_end >= char_start),
  line_start INTEGER NOT NULL CHECK (line_start >= 1),
  line_end INTEGER NOT NULL CHECK (line_end >= line_start),
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
  embedding BLOB,
  embedding_model TEXT,
  embed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (embed_attempts BETWEEN 0 AND 5),
  retry_after TEXT,
  embed_error TEXT CHECK (embed_error IS NULL OR (length(trim(embed_error, char(9, 10, 13, 32))) > 0 AND length(CAST(embed_error AS BLOB)) <= 256 AND instr(embed_error, char(0)) = 0)),
  UNIQUE(doc_rowid, chunk_index),
  CHECK (
    (embedding IS NOT NULL AND typeof(embedding) = 'blob' AND embedding_model IS NOT NULL AND length(embedding_model) > 0 AND embed_attempts = 0 AND retry_after IS NULL AND embed_error IS NULL AND length(embedding) BETWEEN 16 AND 16384 AND length(embedding) % 4 = 0)
    OR (embedding IS NULL AND embed_attempts = 0 AND embedding_model IS NULL AND retry_after IS NULL AND embed_error IS NULL)
    OR (embedding IS NULL AND embedding_model IS NOT NULL AND length(embedding_model) > 0 AND embed_error IS NOT NULL AND ((embed_attempts BETWEEN 1 AND 4 AND retry_after IS NOT NULL AND length(retry_after) > 0) OR (embed_attempts = 5 AND retry_after IS NULL)))
  )
);
CREATE INDEX data_source_chunks_pending ON data_source_chunks(retry_after, id DESC) WHERE embedding IS NULL AND embed_attempts < 5;
CREATE INDEX data_source_chunks_failed ON data_source_chunks(data_source_id) WHERE embedding IS NULL AND embed_attempts >= 5;
CREATE INDEX data_source_chunks_dedup ON data_source_chunks(data_source_id, content_sha256, embedding_model);
CREATE INDEX data_source_chunks_ready ON data_source_chunks(doc_rowid, embedding_model) WHERE embedding IS NOT NULL;
