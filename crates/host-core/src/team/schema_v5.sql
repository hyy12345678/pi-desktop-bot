-- Team schema version 5: delegated work can name its working folder.
--
-- `delegate_work`'s optional work_dir (02 §7.3): the delegator attaches a
-- folder from its access set and the worker's delivery turn runs there as
-- its per-turn file root. NULL keeps today's behaviour — the turn runs in
-- the worker's own folder.

ALTER TABLE team_work ADD COLUMN work_dir TEXT;
