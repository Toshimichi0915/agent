CREATE INDEX data_source_chunks_ds_ready ON data_source_chunks(data_source_id, embedding_model) WHERE embedding IS NOT NULL;
CREATE INDEX data_source_attachments_doc ON data_source_attachments(data_source_id, doc_id);
CREATE INDEX sessions_ws_updated ON sessions(workspace_id, updated DESC, id DESC);
UPDATE data_source_documents SET metadata = json_remove(json_set(metadata, '$.source_url', json_extract(metadata, '$.url')), '$.url')
WHERE data_source_id IN (SELECT id FROM data_sources WHERE kind = 'github') AND json_extract(metadata, '$.url') IS NOT NULL;
