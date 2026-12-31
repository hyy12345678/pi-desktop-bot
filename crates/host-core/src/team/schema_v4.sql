-- Team schema version 4: repair of the v3 creator backfill.
--
-- The v3 step read the lead from `team_meta`, but the lead identity lives in
-- the `kv` table (ns 'team', key 'leadBotId', a JSON string), so on profiles
-- that already ran v3 the backfill matched nothing and left the pre-column
-- bots without a creator. This step re-runs the adoption from the right
-- source; rows that already have a creator are untouched, and a profile with
-- no recorded lead is left alone (no access is granted either way).

UPDATE team_bots
   SET created_by_bot_id = (SELECT json_extract(value_json, '$')
                             FROM kv WHERE ns = 'team' AND key = 'leadBotId')
 WHERE created_by_bot_id IS NULL
   AND deleted_at IS NULL
   AND id <> (SELECT json_extract(value_json, '$')
              FROM kv WHERE ns = 'team' AND key = 'leadBotId');
