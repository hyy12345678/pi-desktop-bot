# PI Bot Team — Design Track Progress

- Branch: `feat/pi-bot-plugin`
- Worktree: `C:\workspace\PI-Desktop-worktrees\pi-bot-plugin`
- Base: `origin/main` (`c727cbef3`)
- Phase: design track + step 03 implementation
- Last updated: end of step 03 implementation

## Step status

| Step | Document | Status | Notes |
| --- | --- | --- | --- |
| 01 | [01-overall-design-analysis.md](01-overall-design-analysis.md) | Done (Draft for review) | Positioning, architecture, data ownership, risks, roadmap, open decisions |
| 02 | [02-contracts.md](02-contracts.md) | Done (Draft for review, synced to v0.2.0) | Tool schemas, limits, result shapes, error mapping, panel channels, idempotency/delivery, store format, host mapping, known drift |
| 03 | [03-lifecycle.md](03-lifecycle.md) | Implemented + verified (v0.2.0) | `bot_update`, `bot_remove`, deleted-session reconciliation, store versioning/downgrade protection, Auto-mode creation policy |
| 04 | `04-team-ui.md` | Not started | Event-driven roster, inherited-mode display, i18n, completion notices |
| 05 | `05-persona-memory.md` | Not started | Persona durability after compaction; Session Expert evaluation |
| 06 | `06-distribution.md` | Not started | Packaging/installation story and discoverability |
| 07 | `07-validation.md` | Not started | Real-app acceptance scenarios, evidence reuse, release checklist |

## Implementation baseline

- Plugin: `examples/plugins/pi-bot/` — `manifest.json` (v0.2.0, id
  `local.pi-bot`, eight agent tools), `main.js`, `skills/pi-bot.md`,
  `views/team.html`, `README.md`.
- Tests: `apps/desktop/test/plugin-pi-bot.test.mjs` (42 tests).
- Registration: `examples/plugins/README.md` pi-bot section.
- Working tree is uncommitted on this branch; commit/push waits for explicit
  user request.

## Validation evidence and reuse rule

| Check | Result | When |
| --- | --- | --- |
| `node --test apps/desktop/test/plugin-pi-bot.test.mjs` | 21/21 passing | Implementation step (before design docs) |
| `node --test apps/desktop/test/plugin-pi-bot.test.mjs` | 42/42 passing | Step 03 implementation (v0.2.0) |
| Design docs link/path check | Passing | Steps 01–03 |
| Design docs trailing whitespace scan | Clean | Steps 01–03 (re-run after step 03 sync) |
| `git diff --check` | Passing | Steps 01–03 (tracked files; untracked docs also whitespace-scanned) |

Reuse rule: do not repeat a validation whose code and fixtures are unchanged;
cite the recorded result instead. Add new tests at the lowest level that
fails on regression when behaviour changes. Do not run `verify:ui:*` unless
the user explicitly asks.

## Design decisions recorded so far

- Plugin-first delivery over public plugin APIs; no core, IPC, host, or
  Plugin SDK changes (step 01).
- Teams are scoped to the owning lead session (step 01, step 02).
- Bot sessions are durable sessions owned by the host; the plugin owns only
  the team roster store (step 01, step 02).
- Stable plugin error codes for plugin-owned failures; host codes pass
  through (step 02).
- `pi-bot.open-session` starts `session/open` synchronously to keep the user
  gesture valid (step 02).
- Panel channel ids use lead session for roster and bot session for stop;
  recorded as an asymmetry to keep consistent or migrate together (step 02).
- `bot_update` renames the host session (via `session/rename`) before
  persisting metadata, so a failed rename leaves nothing to retry; best-effort
  compensating rename on persist failure (step 03).
- `bot_remove` keeps the session by default; `deleteSession: true` uses the
  dangerous `session/delete` with `confirm: true` and the host's native
  consent dialog (on every delete; no remembered session grant); running
  sessions are refused with `AGENT_BUSY` (cancel first). Desktop session
  deletion is a permanent hard delete; plugin never uses the trash path
  (step 03).
- Missing/deleted sessions are never auto-pruned from the roster; stale
  records keep their name and quota slot until explicit `bot_remove`. Stored
  records bind only by exact session id (step 03).
- Store versioning rule (step 03, implemented): newer store →
  `readonly-newer` (`BOT_STORE_UNSUPPORTED_VERSION`, file untouched);
  unreadable or unexpected load failure → `unavailable`
  (`BOT_STORE_UNREADABLE`, file untouched); older positive version → refused
  the same way because no migration chain exists while `STORE_VERSION` is 1;
  invalid JSON/malformed root → existing backup-and-clear. Degraded modes
  hold no team and refuse all eight tools and all panel channels; `persist()`
  re-checks the mode. Future format bumps require version bump, migration
  chain, and fixtures (step 03).
- `persist()` snapshots state at write time inside the serialized chain so a
  rolled-back mutation cannot be persisted by a later write (step 03,
  implemented).
- `LIMITS.title` is 80 to match host `MAX_SESSION_TITLE_CHARS`; the plugin
  truncates `name · role` itself (step 03, implemented).
- `bot_remove` with `deleteSession: true` shows the host consent dialog every
  time: `session/delete` is not in the host's rememberable-consent list
  (`offerSession: false`). Skill and README say so (step 03, implemented).
- Per-bot mutation lock (`mutatingBots`): `bot_update` and `bot_remove` fail
  with `BOT_BUSY` while another mutation is in flight for the same bot or the
  same name is being reserved by a create (step 03, implemented).
- Auto-mode creation: no plugin-side block or confirmation in v0.2; skill,
  tool descriptions, and README warn about inheritance, panel surfaces it
  read-only (step 03, step 04).

## Open decisions (from step 01, still open)

1. Distribution: reference plugin vs installable deliverable (step 06).
2. Cross-session team library (deferred until per-session model validated).
3. ~~Auto-mode creation policy (step 03)~~ — resolved in
   [03-lifecycle.md](03-lifecycle.md) §8 (no hard enforcement in v0.2).
4. Persona durability under compaction (step 05).

## New open items from step 03

- Whether `bot_update` should also change `modelKey` / `thinkingLevel`.
- Whether `bot_update` should notify the bot about a new role/persona
  (persona re-injection is step 05).
- Whether `bot_remove` with `deleteSession: false` should refuse or
  auto-cancel while the bot is running.
- Explicit maintenance flow for teams orphaned by deletion of the lead
  session (step 04/06).
- Whether `syncSessionTitle` should default to `false` to respect manual
  session titles.

## New open items from step 02

- Caller-supplied create idempotency key vs orphan recovery (candidate for
  step 03).
- Roster paging for 13–16 bots (candidate for step 04).
- `delivery` missing from shared TS types and the plugin API spec type block
  while Electron accepts it for `send`: documentation drift to fix when the
  spec is next touched.
- `initialTask` completion feedback: keep polling or enable notification once
  the UI can show completion state.

## Next action

Step 03 is implemented and documented. Next: review the diff and commit (on
the user's go-ahead), then draft `04-team-ui.md` (panel: degraded-store
display, roster refresh, inherited-mode display, confirmation copy for hard
session deletion, i18n). Then step 05 (persona durability and compaction).

Residual gaps recorded for step 03, not blocking closure:
- `version < STORE_VERSION` migration chain not implemented (no older
  released format while `STORE_VERSION` is 1); such a store is refused
  read-only with the file untouched.
- Write-time snapshot concurrency property has no deterministic test (no fs
  gate hook in the fixture); covered by code review and persist rollback
  tests.
- Real host consent dialog for `session/delete` and `session/open` gesture
  handling are covered by host/Electron tests and the step 07 acceptance
  run, not by the plugin tests.

## Change log

- Step 01: created design index and overall design analysis.
- Step 02: added contracts document (derived from `main.js`, `manifest.json`,
  `team.html`, tests, and host/Electron sources) and this progress file.
- Step 03: added lifecycle/reconciliation/store-versioning design; resolved
  Auto-mode creation decision in 01; linked roadmap entry.
- Step 03 implementation: added `bot_update` and `bot_remove` (manifest
  v0.2.0), store degraded modes and write-time persist snapshot, title cap
  80, skill/README/plugins-index updates, 42/42 tests passing, synced
  02-contracts and 03-lifecycle.
