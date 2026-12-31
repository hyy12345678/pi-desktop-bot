-- Team schema version 2: bot-to-bot work (docs/design/bot-team/02-architecture.md
-- §3.1, §7). One row per work item; the execution truth (status, result, error,
-- timestamps) lives in the collaboration message it points to, so a host
-- restart cannot leave the two disagreeing.

CREATE TABLE IF NOT EXISTS team_work (
  id            TEXT PRIMARY KEY,
  parent_work_id TEXT REFERENCES team_work(id),
  from_bot_id   TEXT REFERENCES team_bots(id),  -- NULL = the user
  to_bot_id     TEXT NOT NULL REFERENCES team_bots(id),
  group_id      TEXT REFERENCES team_groups(id),
  collaboration_message_id TEXT UNIQUE,         -- session_collaboration_messages.id
  request_id    TEXT,                           -- caller idempotency
  follow_up_to  TEXT REFERENCES team_work(id),
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','running','waiting','completed','failed','cancelled')),
  result TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  UNIQUE (from_bot_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_team_work_target ON team_work(to_bot_id, state);
CREATE INDEX IF NOT EXISTS idx_team_work_source ON team_work(from_bot_id, created_at);
CREATE INDEX IF NOT EXISTS idx_team_work_parent ON team_work(parent_work_id);
