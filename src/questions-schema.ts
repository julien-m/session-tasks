/** Additive tables understood by Codex and safely ignored by older readers of the common store. */
export const QUESTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS question_panel_view (
  scope TEXT NOT NULL PRIMARY KEY REFERENCES board(scope) ON DELETE CASCADE,
  filter TEXT NOT NULL CHECK(filter IN ('all','pending','validated'))
) STRICT;
CREATE TABLE IF NOT EXISTS question_chat_prompt (
  scope TEXT NOT NULL PRIMARY KEY REFERENCES board(scope) ON DELETE CASCADE,
  turn_id TEXT NOT NULL CHECK(length(CAST(turn_id AS BLOB)) BETWEEN 1 AND 256),
  digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*')
) STRICT;
CREATE TABLE IF NOT EXISTS question (
  position INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE CHECK(length(id)=36),
  scope TEXT NOT NULL REFERENCES board(scope) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 500),
  context TEXT CHECK(length(context) BETWEEN 1 AND 4000),
  recommended_option INTEGER CHECK(recommended_option BETWEEN 1 AND 12),
  reason TEXT CHECK(length(reason) BETWEEN 1 AND 4000),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  CHECK((recommended_option IS NULL) = (reason IS NULL)),
  FOREIGN KEY(id,recommended_option) REFERENCES question_option(question_id,position)
    DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX IF NOT EXISTS question_scope_position ON question(scope,position);
CREATE TABLE IF NOT EXISTS question_option (
  question_id TEXT NOT NULL REFERENCES question(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK(position BETWEEN 1 AND 12),
  label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 500),
  description TEXT CHECK(length(description) BETWEEN 1 AND 4000),
  PRIMARY KEY(question_id,position)
) STRICT;
CREATE TABLE IF NOT EXISTS question_event (
  position INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE CHECK(length(id)=36),
  question_id TEXT NOT NULL REFERENCES question(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('follow_up','reply','validate','reopen')),
  body TEXT CHECK(length(body) BETWEEN 1 AND 4000),
  option INTEGER,
  reply_to TEXT,
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  read_at INTEGER CHECK(read_at>=created_at),
  UNIQUE(question_id,id),
  FOREIGN KEY(question_id,option) REFERENCES question_option(question_id,position),
  FOREIGN KEY(question_id,reply_to) REFERENCES question_event(question_id,id),
  CHECK(
    (kind='follow_up' AND body IS NOT NULL AND option IS NULL AND reply_to IS NULL)
    OR (kind='reply' AND body IS NOT NULL AND option IS NULL AND reply_to IS NOT NULL AND read_at IS NULL)
    OR (kind='validate' AND (option IS NOT NULL OR body IS NOT NULL) AND reply_to IS NULL)
    OR (kind='reopen' AND body IS NULL AND option IS NULL AND reply_to IS NULL)
  )
) STRICT;
CREATE INDEX IF NOT EXISTS question_event_history ON question_event(question_id,position);
CREATE UNIQUE INDEX IF NOT EXISTS question_reply_once ON question_event(question_id,reply_to) WHERE reply_to IS NOT NULL;
CREATE INDEX IF NOT EXISTS question_lifecycle ON question_event(question_id,position)
  WHERE kind IN ('validate','reopen');
CREATE INDEX IF NOT EXISTS question_event_pending ON question_event(question_id,position)
  WHERE read_at IS NULL AND kind IN ('follow_up','validate','reopen');
CREATE VIEW IF NOT EXISTS question_summary AS
SELECT q.*, coalesce(e.position,0) AS lifecycle,
       coalesce(e.kind='validate',0) AS validated
FROM question q
LEFT JOIN question_event e ON e.position=(
  SELECT position FROM question_event
  WHERE question_id=q.id AND kind IN ('validate','reopen')
  ORDER BY position DESC LIMIT 1
);
`;
