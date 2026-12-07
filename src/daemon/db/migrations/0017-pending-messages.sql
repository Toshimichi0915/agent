CREATE TABLE pending_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  attachment_ids TEXT NOT NULL DEFAULT '[]',
  returned INTEGER NOT NULL DEFAULT 0 CHECK (returned IN (0, 1)),
  created TEXT NOT NULL
);
CREATE INDEX pending_messages_session ON pending_messages(session_id);
CREATE TRIGGER sessions_return_pending AFTER UPDATE OF status ON sessions WHEN NEW.status = 'waiting' BEGIN
  UPDATE pending_messages SET returned = 1 WHERE session_id = NEW.id;
END;
