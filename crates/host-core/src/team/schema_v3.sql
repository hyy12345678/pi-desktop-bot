-- Team schema version 3: workspace semantics (docs/design/bot-team/02-architecture.md
-- §7). The creator records who built a bot, so a Main Bot's workspace access
-- set (own folder + the current folders of bots it created) derives from live
-- data instead of name conventions. The column is NULL for the lead and for
-- bots the user created directly.
--
-- The ALTER lives in migrations.rs behind a pragma check: SQLite has no
-- "ADD COLUMN IF NOT EXISTS", and a crash before the version stamp commits
-- must be able to re-run this step.

CREATE INDEX IF NOT EXISTS idx_team_bots_creator ON team_bots(created_by_bot_id);

-- Rows that predate the column have no recorded creator. The lead built the
-- team in practice, so live non-lead bots adopt it; without a recorded lead
-- the backfill leaves them NULL (no access is granted either way).
UPDATE team_bots
   SET created_by_bot_id = (SELECT json_extract(value_json, '$')
                             FROM kv WHERE ns = 'team' AND key = 'leadBotId')
 WHERE created_by_bot_id IS NULL
   AND deleted_at IS NULL
   AND id <> (SELECT json_extract(value_json, '$')
              FROM kv WHERE ns = 'team' AND key = 'leadBotId');
