/** Additive tables understood by Codex and safely ignored by older readers of the common store. */
import type { DatabaseSync } from "node:sqlite";

function questionEventTable(name: "question_event" | "question_event_next"): string {
	return `
CREATE TABLE IF NOT EXISTS ${name} (
  position INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE CHECK(length(id)=36),
  question_id TEXT NOT NULL REFERENCES question(id) ON DELETE CASCADE,
  question_revision INTEGER NOT NULL DEFAULT 0 CHECK(question_revision BETWEEN 0 AND 9007199254740991),
  kind TEXT NOT NULL CONSTRAINT question_event_kind_v2 CHECK(kind IN ('follow_up','reply','validate','reopen','cancel')),
  body TEXT CHECK(length(body) BETWEEN 1 AND 4000),
  option INTEGER,
  reply_to TEXT,
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  read_at INTEGER CHECK(read_at>=created_at),
  UNIQUE(question_id,id),
  FOREIGN KEY(question_id,option) REFERENCES question_option(question_id,position),
  FOREIGN KEY(question_id,reply_to) REFERENCES ${name}(question_id,id),
  CHECK(
    (kind='follow_up' AND body IS NOT NULL AND option IS NULL AND reply_to IS NULL)
    OR (kind='reply' AND body IS NOT NULL AND option IS NULL AND reply_to IS NOT NULL AND read_at IS NULL)
    OR (kind='validate' AND (option IS NOT NULL OR body IS NOT NULL) AND reply_to IS NULL)
    OR (kind IN ('reopen','cancel') AND body IS NULL AND option IS NULL AND reply_to IS NULL)
  )
) STRICT;
`;
}

/** Preserves legacy event replay for receipts written before the compatibility marker. */
export const QUESTION_CHAT_PROMPT_LEGACY_COLUMN = "legacy INTEGER NOT NULL DEFAULT 0 CHECK(legacy IN (0,1))";

/** Fingerprints for the active human turn, shared by both hosts. */
export const QUESTION_CHAT_PROMPT_SCHEMA = `CREATE TABLE IF NOT EXISTS question_chat_prompt (
  scope TEXT NOT NULL REFERENCES board(scope) ON DELETE CASCADE,
  turn_id TEXT NOT NULL CHECK(length(CAST(turn_id AS BLOB)) BETWEEN 1 AND 256),
  digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
  ${QUESTION_CHAT_PROMPT_LEGACY_COLUMN},
  PRIMARY KEY(scope,turn_id,digest)
) STRICT;`;

export const QUESTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS question_panel_view (
  scope TEXT NOT NULL PRIMARY KEY REFERENCES board(scope) ON DELETE CASCADE,
  filter TEXT NOT NULL CHECK(filter IN ('all','pending','validated'))
) STRICT;
${QUESTION_CHAT_PROMPT_SCHEMA}
CREATE TABLE IF NOT EXISTS question_chat_batch (
  scope TEXT NOT NULL REFERENCES board(scope) ON DELETE CASCADE,
  turn_id TEXT NOT NULL CHECK(length(CAST(turn_id AS BLOB)) BETWEEN 1 AND 256),
  digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
  PRIMARY KEY(scope,turn_id,digest)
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
${questionEventTable("question_event")}
-- Delivery attempts are independent of the owning chat's acknowledgement (question_event.read_at).
CREATE TABLE IF NOT EXISTS question_signal (
  event_id TEXT PRIMARY KEY NOT NULL REFERENCES question_event(id) ON DELETE CASCADE,
  retry_at INTEGER NOT NULL DEFAULT 0 CHECK(retry_at>=0),
  sent INTEGER NOT NULL DEFAULT 0 CHECK(sent IN (0,1))
) STRICT;
CREATE INDEX IF NOT EXISTS question_signal_due ON question_signal(retry_at,event_id) WHERE sent=0;
CREATE INDEX IF NOT EXISTS question_event_history ON question_event(question_id,position);
CREATE UNIQUE INDEX IF NOT EXISTS question_reply_once ON question_event(question_id,reply_to) WHERE reply_to IS NOT NULL;
CREATE INDEX IF NOT EXISTS question_lifecycle ON question_event(question_id,position)
  WHERE kind IN ('validate','reopen','cancel');
CREATE INDEX IF NOT EXISTS question_event_pending ON question_event(question_id,position)
  WHERE read_at IS NULL AND kind IN ('follow_up','validate','reopen','cancel');
CREATE VIEW IF NOT EXISTS question_status AS
SELECT q.*, coalesce(e.position,0) AS lifecycle,
       coalesce(e.kind='validate',0) AS validated,
       CASE e.kind WHEN 'validate' THEN 'validated' WHEN 'cancel' THEN 'cancelled' ELSE 'pending' END AS status
FROM question q
LEFT JOIN question_event e ON e.position=(
  SELECT position FROM question_event
  WHERE question_id=q.id AND kind IN ('validate','reopen','cancel')
  ORDER BY position DESC LIMIT 1
);
-- Every management change is a compare-and-swap revision. Only content edits need a snapshot.
CREATE TABLE IF NOT EXISTS question_change (
  question_id TEXT NOT NULL REFERENCES question(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  kind TEXT NOT NULL CHECK(kind IN ('edit','archive','restore')),
  archived INTEGER NOT NULL CHECK(archived IN (0,1)),
  previous TEXT,
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  CHECK((kind='edit' AND archived=0 AND previous IS NOT NULL AND json_valid(previous))
    OR (kind='archive' AND archived=1 AND previous IS NULL)
    OR (kind='restore' AND archived=0 AND previous IS NULL)),
  PRIMARY KEY(question_id,revision)
) STRICT;
CREATE VIEW IF NOT EXISTS managed_question AS
SELECT q.*, coalesce(c.revision,0) AS revision, coalesce(c.archived,0) AS archived
FROM question_status q
LEFT JOIN question_change c ON c.question_id=q.id AND c.revision=(
  SELECT max(revision) FROM question_change WHERE question_id=q.id
);
CREATE VIEW IF NOT EXISTS question_summary AS
SELECT * FROM question_status WHERE status <> 'cancelled';
-- Keep the new settings additive so older hosts can still use their original filters.
CREATE TABLE IF NOT EXISTS question_auto_settings (
  scope TEXT NOT NULL PRIMARY KEY REFERENCES board(scope) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  auto_filter INTEGER NOT NULL DEFAULT 0 CHECK(auto_filter IN (0,1))
) STRICT;
CREATE TABLE IF NOT EXISTS question_auto_deferred (
  question_id TEXT NOT NULL PRIMARY KEY REFERENCES question(id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS question_auto_candidate (
  question_id TEXT NOT NULL PRIMARY KEY REFERENCES question(id) ON DELETE CASCADE,
  category TEXT CHECK(category IN ('label','wording','visual_order')),
  reason TEXT CHECK(length(reason) BETWEEN 1 AND 500 AND instr(reason,char(0))=0),
  CHECK((category IS NULL) = (reason IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS question_auto_validation (
  question_id TEXT NOT NULL PRIMARY KEY REFERENCES question(id) ON DELETE CASCADE,
  due_at INTEGER NOT NULL CHECK(due_at BETWEEN 0 AND 9007199254740991),
  category TEXT NOT NULL CHECK(category IN ('label','wording','visual_order')),
  reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 500 AND instr(reason,char(0))=0),
  event_id TEXT UNIQUE,
  FOREIGN KEY(question_id,event_id) REFERENCES question_event(question_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS question_auto_due ON question_auto_validation(due_at,question_id)
  WHERE event_id IS NULL;
CREATE TABLE IF NOT EXISTS question_auto_validation_hold (
  scope TEXT NOT NULL PRIMARY KEY REFERENCES board(scope) ON DELETE CASCADE,
  turn_id TEXT NOT NULL CHECK(length(CAST(turn_id AS BLOB)) BETWEEN 1 AND 256),
  started_at INTEGER NOT NULL CHECK(started_at BETWEEN 0 AND 9007199254740991)
) STRICT;
CREATE VIEW IF NOT EXISTS scheduled_question_validation AS
SELECT a.question_id, a.due_at, a.reason, q.scope, q.recommended_option
FROM question_auto_validation a
JOIN managed_question q ON q.id=a.question_id
JOIN question_auto_settings s ON s.scope=q.scope AND s.enabled=1
WHERE a.event_id IS NULL AND q.lifecycle=0 AND q.revision=0 AND q.archived=0
  AND q.recommended_option IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM question_event e WHERE e.question_id=q.id AND e.kind='follow_up'
  );
`;

/** Updates the Questions event constraint without changing the shared board schema version. */
export function migrateQuestionCancellations(database: DatabaseSync): void {
	const needsMigration = () => {
		const row = database
			.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='question_event'")
			.get();
		return typeof row?.sql === "string" && !row.sql.includes("question_event_kind_v2");
	};
	if (!needsMigration()) return;
	database.exec("BEGIN IMMEDIATE");
	try {
		if (needsMigration()) {
			// Self-referencing discussion replies must survive the old table's removal as one unit.
			database.exec(`
				PRAGMA defer_foreign_keys=ON;
				${questionEventTable("question_event_next")}
				INSERT INTO question_event_next (position,id,question_id,kind,body,option,reply_to,created_at,read_at)
					SELECT position,id,question_id,kind,body,option,reply_to,created_at,read_at FROM question_event;
				DROP VIEW IF EXISTS question_summary;
				DROP VIEW IF EXISTS scheduled_question_validation;
				DROP TABLE question_event;
				ALTER TABLE question_event_next RENAME TO question_event;
				${QUESTION_SCHEMA}
			`);
		}
		database.exec("COMMIT");
	} catch (error) {
		database.exec("ROLLBACK");
		throw error;
	}
}

/** Old processes may still submit without a revision after an upgrade. Reject stale or archived writes in SQLite. */
export function guardQuestionEventRevisions(database: DatabaseSync): void {
	const needsRevision = () =>
		!database
			.prepare("PRAGMA table_info(question_event)")
			.all()
			.some(({ name }) => name === "question_revision");
	if (needsRevision()) {
		database.exec("BEGIN IMMEDIATE");
		try {
			if (needsRevision())
				database.exec(`ALTER TABLE question_event ADD COLUMN question_revision
				INTEGER NOT NULL DEFAULT 0 CHECK(question_revision BETWEEN 0 AND 9007199254740991)`);
			database.exec("COMMIT");
		} catch (error) {
			database.exec("ROLLBACK");
			throw error;
		}
	}
	database.exec(`CREATE TRIGGER IF NOT EXISTS question_event_require_revision
		BEFORE INSERT ON question_event WHEN EXISTS (
			SELECT 1 FROM managed_question q WHERE q.id=NEW.question_id
			AND (q.archived=1 OR q.revision<>NEW.question_revision)
		)
		BEGIN
			SELECT RAISE(ABORT,'stale question revision');
		END;`);
}
