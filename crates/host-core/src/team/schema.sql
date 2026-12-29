-- Team schema version 1 (docs/design/bot-team/02-architecture.md §3).
-- The team versions itself in `team_meta`; `user_version` belongs to upstream.

CREATE TABLE team_bots (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  role            TEXT NOT NULL DEFAULT '',
  color           TEXT,
  avatar          TEXT,
  instructions    TEXT NOT NULL DEFAULT '',
  is_main         INTEGER NOT NULL DEFAULT 0,
  is_private      INTEGER NOT NULL DEFAULT 0,
  provider_id     TEXT,
  model_id        TEXT,
  thinking_level  TEXT,
  permission_mode TEXT NOT NULL DEFAULT 'ask',
  project_id      INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  sort_section    TEXT,
  sort_index      INTEGER NOT NULL DEFAULT 0,
  revision        INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  deleted_at      INTEGER
);
CREATE UNIQUE INDEX idx_team_bots_name ON team_bots(name COLLATE NOCASE)
  WHERE deleted_at IS NULL;

-- Empty until group chats land. Created now because `team_parts.group_id`
-- references it and SQLite cannot add a foreign key later.
CREATE TABLE team_groups (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  notice        TEXT NOT NULL DEFAULT '',
  admin_bot_id  TEXT REFERENCES team_bots(id),
  reply_mode    TEXT NOT NULL DEFAULT 'admin' CHECK (reply_mode IN ('admin','round')),
  project_id    INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  permission_override TEXT,
  revision      INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  deleted_at    INTEGER
);

CREATE TABLE team_parts (
  session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  bot_id      TEXT NOT NULL REFERENCES team_bots(id),
  group_id    TEXT REFERENCES team_groups(id),
  part_index  INTEGER NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('active','archived')),
  handoff     TEXT,
  created_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_team_parts_active
  ON team_parts(bot_id, IFNULL(group_id, '')) WHERE state = 'active';
CREATE INDEX idx_team_parts_bot ON team_parts(bot_id);

CREATE TABLE team_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
