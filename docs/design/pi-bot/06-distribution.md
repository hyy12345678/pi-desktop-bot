# 06 — Distribution, Orphaned Teams, and Create Idempotency (v0.5.0)

- Status: Implemented (plugin v0.5.0); publishing steps that act on
  external services are prepared, not executed (section 4.5)
- Depends on: [02-contracts.md](02-contracts.md),
  [03-lifecycle.md](03-lifecycle.md), [05-persona-memory.md](05-persona-memory.md)
- Target plugin version: `0.5.0`
- Resolves: 01 open decision #1 (distribution), 03 open question 4
  (orphaned teams), 02 open question (create idempotency)

## 1. Goal

1. Decide how pi-bot reaches users and make the package release-ready.
2. Give users an explicit way to clean up teams whose lead session was
   deleted.
3. Let the lead retry `bot_create` without duplicating a bot, and recover a
   bot whose record failed to save.
4. Fix what the release check found: the skill was never offered to the
   agent.

## 2. Non-goals

- Uploading, tagging, or submitting anything to an external service; those
  are publisher actions (section 4.5).
- Data migration between plugin ids (section 7: only unpublished
  development installs exist).
- Automatic background garbage collection.
- A store format change.

## 3. Findings

- **Upstream contribution is not available.** `gh api
  repos/vastsa/PI-Desktop` reports `push: false, maintain: false, admin:
  false` for the publisher account. Under the upstream `AGENTS.md` §15
  temporary rule, a `feat` pull request from an account without write access
  is closed without merging. pi-bot therefore cannot land as an upstream
  example.
- **Official channel.** `docs/plugin-development.md` §9–10: the plugin
  center at plugins.aiuo.net builds from a publisher-owned repository
  (`pi-plugin publish` records repository, ref, commit, and the plugin's
  subdirectory) and mirrors packages to the GitHub distribution repository.
  This fork is a publisher-owned repository and `examples/plugins/pi-bot` is
  a valid subdirectory.
- **The skill was inert.** `pi-plugin check` warned
  `permission.skills-inert`: `contributes.skills` without
  `agent.prompt.inject` is skipped at load
  (`plugin-runtime.ts` `registerSkills`, audit `plugin.skills.skipped`).
  v0.1.0–v0.4.0 declared the skill without the permission, so the agent
  never received the PI Bot Team skill; all guidance reached the lead only
  through tool descriptions. The plugin tests never asserted the skill was
  registered.
- **`engines.piDesktop: ">=0.1.0"` was not true.** pi-bot needs session
  collaboration (`b5e3c133d`, 2026-09), scoped `session/list`
  (`4afca6934`, 2026-11), and, for persona durability, session context
  (`25e60da0d`, first in v0.25.1-beta.2; feature-detected). The host does
  not enforce `engines` at load; the catalog uses it.
- **Orphaned teams are unreachable.** Tools and panel channels are keyed by
  the lead session; once the lead is deleted no call can address its team.
  `session/collaboration/status` on the lead id returns host `NOT_FOUND`
  for a hard-deleted or trashed session (`repository::title` filters
  `deleted_at`), and no restore path exists in host-core for either.
- **Create was not idempotent.** The plugin derived the host spawn key from
  a random bot id, so a retried `bot_create` always spawned a new session,
  and a create whose save failed left a session no tool could re-adopt.
  The host already replays a spawn for a repeated
  `(pluginId, sourceSessionId, idempotencyKey)` when the content matches
  (`session_collaboration::spawn`).

## 4. Design

### 4.1 Skill activation

Add `agent.prompt.inject` (high, "Deny by default / strong confirmation" in
the permissions matrix). If the user declines it, the plugin still loads
and works; only the skill is skipped, as before. The README states what the
skill contains.

### 4.2 Compatibility metadata

`engines.piDesktop` becomes `">=0.25.2-beta.2"`, the oldest host the
plugin was tested on (`c727cbef3`). Older hosts with session collaboration
may work but are not claimed.

### 4.3 Orphaned-team cleanup command

- Registered in `onLoad` through `pi.commands.register` (no extra
  permission): id `pi-bot.cleanupOrphanedTeams`, title "PI Bot: Clean up
  teams of deleted lead sessions" (zh: "PI Bot：清理已删除主会话的团队"),
  localized from `pi.app.getLocale()` at load. Unregistered on unload.
- Run:
  1. Refuse when the store is degraded (toast, nothing removed).
  2. For each distinct `ownerSessionId`, read
     `session/collaboration/status` in batches of 8. Host `NOT_FOUND`
     marks the team orphaned; success or any other failure keeps it
     (`unknown` teams are counted as skipped).
  3. Skip an orphaned team with an in-flight create or any bot under a
     mutation lock (counted as skipped). Lock the rest.
  4. Remove all their records and persist once; on failure put every
     removed record back and report the error.
  5. Toast the result: removed bots and teams, skipped teams, or "nothing
     found". Bot sessions are never deleted or changed.
- Why a command and not automatic pruning: 03 §6.2 keeps read paths free of
  store mutations, and a user-run action is explicit about what it removes.
  The confirmation that a lead is gone comes from the host, never from
  absence in a scoped list.

### 4.4 Create idempotency

- `bot_create` accepts optional `idempotencyKey` (≤ 200 characters, no
  control characters).
- With a key, the bot id is `bot-` + the first 12 hex digits of
  `sha256(ownerSessionId + NUL + key)`; the host spawn key stays
  `pi-bot:create:<id>`.
  - A stored record with that id and the same name, role, persona, and
    (when given) model key and thinking level → `{ ok: true, bot,
    replayed: true }`, no host call, no `firstDispatch`.
  - The same id with different settings → plugin-owned
    `BOT_IDEMPOTENCY_CONFLICT`.
  - No stored record → a normal create; when the host already has that
    spawn (lost response, failed save, or a bot removed with its session
    kept), it replays the original session and the plugin records it. A
    different task text for the same key makes the host reject with its own
    `IDEMPOTENCY_CONFLICT`; a deleted original session makes it fail
    `NOT_FOUND`.
- Without a key, behaviour is unchanged (random id, independent creates).
- `BOT_PERSIST_FAILED` on create now says how to recover: retry with the
  same key, or pass a key next time.
- No store change: the id carries the key's identity, so v0.4.0 can read a
  v0.5.0 store unchanged.

### 4.5 Release procedure (publisher actions, not run in this step)

1. Plugin id and license are decided (section 7).
2. `node <devkit>/cli.js check examples/plugins/pi-bot` — no errors; the
   remaining warning lists the four high-risk permissions, which is
   expected.
3. `pi-plugin publish examples/plugins/pi-bot --ref refs/tags/pi-bot-v0.5.0`
   from a clean tree after tagging; it writes the submission JSON and the
   `.piplug` with its SHA-256.
4. Push the tag, attach the `.piplug` to a GitHub release on that commit,
   then create the plugin on plugins.aiuo.net, bind this repository, and
   submit the version.

## 5. Contract deltas (synced into 02-contracts.md)

- §5.1 `bot_create`: `idempotencyKey` input, `replayed` result,
  `BOT_IDEMPOTENCY_CONFLICT`, recovery wording on `BOT_PERSIST_FAILED`.
- §6.1: `BOT_IDEMPOTENCY_CONFLICT`.
- New §7.7: cleanup command contract.
- §11: create idempotency and orphaned teams resolved.

## 6. Tests

`apps/desktop/test/plugin-pi-bot.test.mjs` (fixture now replays spawns by
idempotency key like the host, and records toasts):

- Manifest test asserts `agent.prompt.inject` and that
  `runtime.getSkills()` contains the PI Bot Team skill (fails on v0.4.0).
- Keyed create replays without a host call, conflicts on different
  settings, rejects control characters, is scoped per lead, and leaves
  unkeyed creates independent.
- A keyed create whose save failed recovers the same session on retry; the
  unkeyed failure message points to the key.
- Cleanup removes only host-confirmed orphan teams, keeps unknown ones,
  deletes no session, and reports through a toast; a second run reports
  nothing found.
- Cleanup skips a team with a bot under a mutation lock and restores
  records when the save fails.

`scripts/e2e-pi-bot.mjs` (real host-core): skill registered; keyed create
replays, and after removal the host's spawn ledger replays the same session;
cleanup removes the team of a really deleted lead and keeps its bot session.

## 7. Decisions left to the publisher

- **Plugin id — decided:** `io.github.hyy12345678.pi-bot` (reverse domain
  of the publisher's GitHub Pages host, as `docs/plugin-development.md`
  asks for published plugins). Tools become
  `plugin_io_github_hyy12345678_pi_bot_*` (46 characters at most, under
  the common 64-character tool-name limit). The data directory, grants,
  settings, and host spawn ledger are keyed by the id, so an existing
  `local.pi-bot` development install is a different plugin: its team is not
  visible to the new id. No public release used the old id. The README
  explains the manual copy of `bots.json` for a development install.
  A plugin test now derives every tool name in the skill, README, and panel
  from `manifest.id`, so a future rename cannot leave them stale.
- **License — decided:** LGPL-3.0, the repository's license.
  `examples/plugins/pi-bot/LICENSE` is a copy of the repository `LICENSE`
  and ships in the package. The repository itself carries only the LGPL
  text, not the GPL-3.0 text LGPL-3.0 builds on; adding it is a
  repository-level change outside this plugin.
- **Separate repository.** Publishing from this fork works now. A separate
  repository would decouple plugin releases from fork syncs but needs its
  own test harness against a host build.

## 8. Risks

- Users may decline `agent.prompt.inject`; the plugin keeps working with
  tool descriptions only.
- Two new high-risk permissions since v0.3.0 (`agent.modelContext`,
  `agent.prompt.inject`) appear in the upgrade permission diff.
- A keyed create after `bot_remove` re-attaches the kept session. This is
  the documented meaning of the key (same key, same bot) and the only way
  to undo a removal; creates without a key never re-bind a session.
- The cleanup command runs within the host's 30-second command budget;
  with many teams and a slow host, some reads may time out and be counted
  as skipped.

## 9. Verification status

- `node --test apps/desktop/test/plugin-pi-bot.test.mjs`: 54/54 passing.
- `node scripts/e2e-pi-bot.mjs`: 13/13 passing against a real host-core on
  macOS.
- `pi-plugin check`: OK, `io.github.hyy12345678.pi-bot@0.5.0`, no
  `skills-inert` warning;
  `pi-plugin pack` produced a `.piplug` (not committed).
- `node --check`, manifest JSON parse, `git diff --check`,
  `node scripts/check-architecture.mjs`, `biome lint` clean.

## 10. Next step

Step 07: real-app acceptance inside Electron (panel rendering through the
real bridge, upgrade permission diff, native consent dialog) and one live
compaction with a configured provider, which needs the user's authorization
for the provider and its cost.
