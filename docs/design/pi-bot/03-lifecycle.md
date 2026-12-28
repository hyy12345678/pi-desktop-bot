# PI Bot Team — Lifecycle, Reconciliation, and Store Versioning

- Status: Implemented (plugin v0.2.0); `bot_remove` working check and
  `bot_list` availability amended in v0.3.0 (see
  [04-team-ui.md](04-team-ui.md) §4.4, §4.10)
- Scope: design and implementation of the v0.2 plugin increment —
  `bot_update`, `bot_remove`, deleted-session reconciliation, store versioning
  and downgrade protection, and the Auto-mode creation policy decision
- Implementation baseline:
  [`examples/plugins/pi-bot/main.js`](../../../examples/plugins/pi-bot/main.js)
  and [`manifest.json`](../../../examples/plugins/pi-bot/manifest.json) at
  v0.2.0 (branch `feat/pi-bot-plugin`); tests in
  [`apps/desktop/test/plugin-pi-bot.test.mjs`](../../../apps/desktop/test/plugin-pi-bot.test.mjs)
- Contract baseline: [02-contracts.md](02-contracts.md), synced to
  implementation v0.3.0.
- Related design index: [README.md](README.md)
- Previous step: [02-contracts.md](02-contracts.md)

## 1. Summary

v0.1.0 can create, message, observe, and cancel bots, but a bot can never be
renamed, re-scoped, or removed from its team. A bot session deleted by the
user leaves a permanent stale record, and any store file whose `version` is
not `1` is moved aside and cleared — so an older build opening a newer
store destroys the team instead of refusing to read it.

This step designs:

1. **`bot_update`** — edit `name`, `role`, and `persona`; optionally mirror
   the new identity into the bot session's title.
2. **`bot_remove`** — remove a bot from the team roster, optionally deleting
   its host session through the existing host-confirmed dangerous operation.
3. **Reconciliation** — how stored records and missing host sessions are
   treated (explicitly cleaned up, never auto-deleted).
4. **Store versioning** — forward-version protection (read-only degraded
   mode), unreadable-file protection, and the migration policy for future
   format bumps.
5. **Auto-mode creation policy** — a resolved decision for open question #3
   of [01-overall-design-analysis.md](01-overall-design-analysis.md).

Everything stays inside the plugin: no core, IPC, Host Core, or Plugin SDK
change, and no new permission (`desktop.control` already covers
`session/rename` and `session/delete`).

## 2. Goals and non-goals

Goals:

- Let the lead edit a bot's team identity without touching its session or
  conversation history.
- Let the lead remove a bot from the team, and optionally delete the bot's
  session with the user's explicit host-side confirmation.
- Never lose or silently rewrite data when the store file is unreadable or
  was written by a newer plugin version.
- Make reconciliation deterministic and reviewable: missing sessions are
  visible, not auto-pruned.
- Keep all new failure modes mapped to stable plugin codes and
  self-explanatory messages.

Non-goals:

- Changing bot `modelKey` / `thinkingLevel` after creation (open question).
- Re-sending or re-injecting persona into a running bot session (step 05).
- Panel UI for update/remove, i18n, or event-driven roster refresh (step 04).
- Automatic garbage collection of teams whose lead session was deleted.
- Changing host, IPC, SDK, or spec contracts.

## 3. Host facts the design relies on

Verified against the current sources on this branch:

- **`session/rename`** (`write` risk, operation catalog entry
  `apps/desktop/electron/main/mcp-control.ts`, IPC handler
  `apps/desktop/electron/main/ipc/session-ipc.ts`): arguments are
  `[id, title]`; calls `host.call("session.rename", { id, title })`. The host
  validates the title (trimmed, non-empty, at most 80 characters), sets
  `title_source = manual`, and returns `{ ok: boolean }`. A missing session
  is **not** an error: it returns `{ ok: false }`. `native-pi:` sessions are
  rejected with `INVALID_ARGUMENT`. No native consent dialog is involved.
- **`session/delete`** (`dangerous` risk, same catalog): argument is
  `[id]`, and `pi.desktop.invoke` requires `confirm: true` at the top level
  of the invoke input (`{ operation, args, confirm: true }`). The plugin
  runtime then requires a user decision from the host's native consent
  service. For `session/delete` the consent service offers only a one-time
  approval (`offerSession` is `false`: only `agent/askTool/resolve` can be
  remembered for the app session), so the dialog appears on every delete
  unless the host changes that list; a decline or a host that cannot show a
  dialog rejects with `PERMISSION_DENIED` (`user declined session/delete` or
  `session/delete needs a user confirmation this host cannot show`). The
  Electron handler refuses a running session
  with `AGENT_BUSY` (`Cannot delete a running session`) and rejects
  `native-pi:` sessions with `INVALID_ARGUMENT`. The host `session.delete`
  RPC is a hard delete: the session row is removed and transcript files are
  deleted. It returns `{ ok: boolean }`; `{ ok: false }` means no such
  session row (already gone).
- **No trash from desktop control**: the soft-delete (`deleted_at`) path
  exists only in the plugin session API (`pi.session.delete` with mode
  `trash`), which requires `session.delete.own` / `session.delete.all`
  permissions the plugin does not and will not request. A bot session
  deleted through the desktop UI is gone permanently.
- **Session identity scope**: `assertDesktopSessionScope` in
  `plugin-runtime.ts` applies only to `session/list`, `session/get`, and
  `session/listMessages`. `session/rename` and `session/delete` are not
  project-scope filtered; ownership comes from the bot record the lead
  already resolved in its own team.
- **`spawn`** copies the parent session's stored permission mode
  (`permission_mode: Some(parent.summary.permission_mode)` in
  `crates/host-core/src/session_collaboration/mod.rs`) and bounds the
  session title to 80 characters
  (`repository::bounded(..., 80)`, `MAX_SESSION_TITLE_CHARS = 80` in
  `crates/host-core/src/sessions.rs`).
- **Plugin APIs do not expose the effective permission mode**:
  `pi.session.getActive()` returns `{ sessionId, projectPath, activeTurn }`;
  collaboration `status` carries no permission mode. `session/list` /
  `session/get` through `desktop.control` expose the stored `permissionMode`
  (which may be `"inherit"`), and `settings/get` exposes the app default,
  but resolving effective mode from those would duplicate host policy
  (`crates/host-core/src/session_collaboration/permissions.rs`).
- **Electron main is not aware of plugin updates**: `sessionRename` only
  updates the host row and its manual title source; no plugin callback is
  fired. Conversely, `sessionDelete` retires runtime state, drops the
  persistence outbox, and fires `onSessionDeleted`.
- **Test fixture**: `apps/desktop/test/plugin-pi-bot.test.mjs` runs the
  plugin in a forked plugin-host process and validates every
  `pi.desktop.invoke` operation against a fixture `OPERATIONS` table. The
  table currently has `session/collaboration/*` and `session/open`; it must
  gain `session/rename` (`write`) and `session/delete` (`dangerous`) when
  the new code lands.

## 4. `bot_update` (risk: medium)

Edits a bot's team-facing identity: `name`, `role`, `persona`.

### 4.1 Inputs

| Field | Requirement |
| --- | --- |
| `bot` | Required; reference rules from 02 §4.3 (id exact, or name case-insensitive, trimmed, 1–200) |
| `name` | Optional; same rules as `bot_create`: trimmed non-empty, raw length ≤ 48, no control characters |
| `role` | Optional; same rules as `bot_create`: trimmed non-empty, raw length ≤ 80, no control characters |
| `persona` | Optional string ≤ 4000; `undefined`/`null` means "not provided"; a provided string is trimmed, and an empty result **clears** the persona (stored as `""`) |
| `syncSessionTitle` | Optional boolean, default `true`; must be a boolean when provided |

Rules:

- At least one of `name`, `role`, `persona` must be provided (not
  `undefined`/`null`); otherwise fail `INVALID_ARGUMENT` (`Provide at least
  one of: name, role, persona`).
- A `persona` value that is already identical after trimming is not a
  change; an empty `persona` on a bot that already has an empty persona is
  not a change.
- Name uniqueness matches `bot_create`: case-insensitive within the same
  lead's team, excluding the bot being updated. A case-only change (for
  example `researcher` → `Researcher`) is accepted as a change.
- The lead-context guard and store state checks run first: a stored bot
  session calling the tool is refused (`PERMISSION_DENIED`), and a degraded
  store is refused (section 7).

### 4.2 Behaviour and ordering

1. `await ensureLoaded()`, resolve the lead context, resolve `bot` within
   the caller's team (`BOT_NOT_FOUND` when unknown), validate inputs.
2. Refuse degraded store modes with the store error code (section 7).
3. Acquire the per-bot mutation lock and the pending-name lock for the new
   name; if another update/remove of this bot is in flight, fail `BOT_BUSY`
   (section 4.4). Locks are released in `finally`.
4. Compute the next values and `changed`. If `changed` is `false`, return
   `{ ok: true, bot, changed: false, titleSynced: false }` with no host
   call, no `updatedAt` change, and no write.
5. If `name` or `role` changed and `syncSessionTitle` is not `false`,
   **rename the host session first**:
   - Call
     `pi.desktop.invoke({ operation: "session/rename", args: [bot.sessionId, title] })`
     with `title = truncateTitle(\`${nextName} · ${nextRole}\`)`
     (same generator as `bot_create`, capped at `LIMITS.title`, now 80).
   - A thrown host error propagates through `hostFailure(error,
     "BOT_RENAME_FAILED", \`Could not rename the session for bot
     "${bot.name}"\`)`, so host codes (for example `INTERNAL`) are
     preserved and the store is left untouched.
   - A response that is not `{ ok: true }` (in practice `{ ok: false }` for
     a missing session) fails `BOT_SESSION_MISSING`: *"The bot's session no
     longer exists; call bot_remove to clean up this team record, or retry
     bot_update with syncSessionTitle:false to update metadata only."*
     The store is left untouched.
   - Otherwise `titleSynced = true`.
6. Apply the next values and `updatedAt = now` in memory, then `persist()`.
   On persist failure: restore the previous fields (`name`, `role`,
   `persona`, `updatedAt`), and if a rename happened attempt a best-effort
   compensating `session/rename` back to the previously derived title
   (`truncateTitle(\`${previousName} · ${previousRole}\`)`). Fail
   `BOT_PERSIST_FAILED`; the message says the team change was not saved and
   whether the session title was restored. Compensation failure is logged
   and stated in the message as well.
7. Return:

```json
{
  "ok": true,
  "bot": { "...": "public bot fields" },
  "changed": true,
  "titleSynced": true
}
```

`titleSynced` is `true` only when this call renamed the host session
successfully. It is `false` when title fields did not change,
`syncSessionTitle` was `false`, or `changed` was `false`.

Why rename first, not persist first: a failed host rename leaves nothing to
compensate and the lead can simply retry the same call (the store is
unchanged, so `changed` is still `true`). Persisting first would either
return a warning on rename failure and never retry the title on a repeated
identical call, or require tracking pending title sync in the store.

Why not rename via `pi.session.rename`: that plugin API is scoped to plugin
sessions (`session.update.own` / `session.update.all`), which would require
a new high-privilege permission. `session/rename` through `desktop.control`
is already authorized and is the same host path the app uses.

Non-effects:

- `bot_update` does not message the bot, does not alter its session
  transcript, compaction summary, permission mode, model, or thinking
  level. A new `role`/`persona` is metadata for the lead and the panel; the
  bot learns about it only if the lead sends it instructions with
  `bot_send`. The tool description and skill say so.
- `bot_update` never changes `createdAt`, `ownerSessionId`, `sessionId`,
  `id`, `lastTaskAt`, or `lastMessageId`, and does not affect list ordering
  (`bot_list` sorts by `createdAt`).
- `bot_update` does not require the bot session to be live when
  `syncSessionTitle: false` or when only `persona` changes.

### 4.3 Idempotency

- Replaying an identical update after a successful call returns
  `changed: false` and performs no host call or write.
- A retry after a failed host rename or failed persist runs the full path
  again because the store still holds the previous values.
- No caller idempotency key is used: the operation is a state assignment,
  not a side-effecting dispatch.

### 4.4 Concurrency and locking

- `creatingNames` (already used by `bot_create`) is extended to also hold
  the target name of an in-flight update. A concurrent `bot_create` or
  `bot_update` for the same owner and lowercased name fails
  `BOT_NAME_TAKEN`.
- A new `mutatingBots` set (keyed by bot id) serializes update and remove
  for the same bot. A second concurrent call fails `BOT_BUSY` (*"This bot
  is already being updated or removed. Wait for the operation to finish,
  then retry."*). Unlike name creation, these calls may await host I/O, so
  contention is possible and is reported rather than queued.
- Name uniqueness is checked and the locks are acquired synchronously (no
  `await` between check and acquire), so check-then-acquire is atomic in the
  plugin's single-threaded event loop. Two concurrent renames to the same
  target name therefore produce one success and one `BOT_NAME_TAKEN`.
- `bot_send`, `bot_status`, `bot_result`, and `bot_cancel` do not take the
  mutation lock. A `bot_send` racing an update is harmless: it writes only
  `lastMessageId`/`lastTaskAt`/`updatedAt`.
- Serialized persistence: `persist()` must take its snapshot **inside** the
  queued write step rather than at call time. Otherwise an update whose
  write fails and rolls back after a later handler already captured a
  snapshot could let the later write persist the rolled-back values. This
  is a behavior-preserving hardening of the existing write chain and gets a
  regression test (update rollback followed by another successful write).

### 4.5 Failure matrix

| Condition | Code | Store | Host session title |
| --- | --- | --- | --- |
| Unknown `bot`, wrong team | `BOT_NOT_FOUND` | unchanged | unchanged |
| No editable field, invalid field | `INVALID_ARGUMENT` | unchanged | unchanged |
| Name taken / create or update in flight | `BOT_NAME_TAKEN` | unchanged | unchanged |
| Concurrent update/remove of same bot | `BOT_BUSY` | unchanged | unchanged |
| `session/rename` throws (host error) | host code, else `BOT_RENAME_FAILED` | unchanged | unchanged (assumed; host may have failed ambiguously — retry) |
| `session/rename` returns `{ ok: false }` | `BOT_SESSION_MISSING` | unchanged | unchanged |
| `persist()` fails | `BOT_PERSIST_FAILED` | rolled back | restored to derived previous title when rename happened (best effort) |
| Degraded store | `BOT_STORE_UNSUPPORTED_VERSION` / `BOT_STORE_UNREADABLE` | untouched | unchanged |

## 5. `bot_remove` (risk: high)

Removes one bot from the team roster. Session deletion is opt-in and always
goes through the host's user-confirmed dangerous path.

### 5.1 Inputs

| Field | Requirement |
| --- | --- |
| `bot` | Required; reference rules from 02 §4.3 |
| `deleteSession` | Optional boolean, default `false`; must be a boolean when provided |

### 5.2 Behaviour

1. `await ensureLoaded()`, resolve lead context, resolve `bot`, validate
   inputs, and refuse degraded store modes.
2. Acquire `mutatingBots` for `bot.id`; fail `BOT_BUSY` if held.
   - Working check (v0.3.0): read `session/collaboration/status`.
     `running`, `queued`, or `waiting_permission` fails `BOT_RUNNING` and
     keeps the record, with or without `deleteSession`. Host `NOT_FOUND`
     continues (missing-session cleanup); any other failure passes the host
     code through (`BOT_STATUS_FAILED` fallback) and keeps the record. This
     resolves open question 3 in section 12.
3. If `deleteSession === true`, call `pi.desktop.invoke({ operation:
   "session/delete", args: [bot.sessionId], confirm: true })`.
   - The plugin runtime requires the host's native consent dialog
     (`session/delete` cannot be remembered for the app session, so the
     dialog appears every time). The user declining, or a host that cannot
     show a dialog, rejects with `PERMISSION_DENIED`; the record is kept
     and nothing is persisted.
   - A running bot session is refused by Electron with `AGENT_BUSY`
     (`Cannot delete a running session`). Since v0.3.0 the working check in
     step 2 refuses first; `AGENT_BUSY` remains a second layer for a bot that starts
     working after the status read. The record is kept; the tool
     description tells the lead to `bot_cancel` first and retry. Remove does
     **not** cancel the bot automatically.
   - `native-pi:`/`INVALID_ARGUMENT` and other thrown errors go through
     `hostFailure(error, "BOT_DELETE_FAILED", ...)`; the record is kept.
   - `{ ok: true }` records `sessionOutcome = "deleted"`.
   - `{ ok: false }` means the host had no such session row (already
     deleted): record `sessionOutcome = "already-missing"` and continue.
   - Any other response shape fails `BOT_DELETE_FAILED`
     (`The host did not confirm deleting the bot session`); the record is
     kept.
4. Remove the record from `state.bots` (remember its index), then
   `persist()`. On persist failure restore the record at its previous index
   and fail `BOT_PERSIST_FAILED`; when the session was deleted by this call,
   the message says the session is already gone but the team record could
   not be removed and will reappear after restart; repeating `bot_remove`
   clears it (the second call takes the `already-missing` path).
5. Return:

```json
{
  "ok": true,
  "removed": { "...": "public bot fields, including id and sessionId" },
  "sessionOutcome": "kept | deleted | already-missing"
}
```

| Requested `deleteSession` | Host result | `sessionOutcome` |
| --- | --- | --- |
| `false` / omitted | not called | `kept` (the plugin did not delete the session; it may or may not still exist) |
| `true` | `{ ok: true }` | `deleted` |
| `true` | `{ ok: false }` | `already-missing` |

### 5.3 Consequences of removal

- The bot's name becomes available for `bot_create` and one roster slot is
  freed (the 16-bot limit counts stored records).
- `bot_list`, the team panel, and the other tools no longer resolve the
  bot. The bot id is never reused.
- With `deleteSession: false` the host session and its transcript remain in
  the app as an ordinary session the user can open. Since v0.3.0 a working
  bot cannot be removed (working check in step 2), so no detached bot keeps running for a
  lead that can no longer address it.
- Removal is not undoable: records bind only by exact session id and no
  tool re-adopts a session, so the persona and team link are lost.
- A detached bot session is not a lead: the host refuses worker spawning
  based on the persisted collaboration link, not on plugin state
  (`PERMISSION_DENIED: workers may message existing sessions but cannot
  create further workers`). The plugin's lead-context guard is a second
  layer, not the only one.
- `bot_remove` is permitted for a bot whose session is already missing
  (the common cleanup case). With `deleteSession: false` its only host call
  is the read-only status check, which reports `NOT_FOUND`.

### 5.4 Concurrency

- `bot_remove` takes the same `mutatingBots` lock as `bot_update`, so a
  rename can never race a removal of the same bot.
- It does not take a name lock: uniqueness checks against stored records
  see the bot until the persist succeeds, so a concurrent create with the
  same name fails `BOT_NAME_TAKEN` and can be retried after the removal
  finishes. Failing safe is acceptable here.
- A `bot_send` in flight during a removal may still deliver its message;
  the remove then persists a roster without the bot. Since persistence
  snapshots at write time (section 4.4), the removed record stays removed.

## 6. Deleted-session reconciliation

### 6.1 Lifecycle states

A team record and its host session are independent:

| Record | Host session | `bot_list` entry | Tool calls targeting the bot | Cleanup |
| --- | --- | --- | --- | --- |
| present | live | `available: true`, `live` joined from host list | work normally | `bot_remove` |
| present | missing (hard-deleted in app, or trashed by another plugin) | `available: false`, `live: null` | host error passes through (`NOT_FOUND: session ...`), except `bot_remove` and `bot_update` with `syncSessionTitle: false` | `bot_remove` (only the read-only status check) |
| present | missing, `deleteSession: true` | n/a | `bot_remove` removes record, `sessionOutcome: "already-missing"` | done |
| absent | live (detached session) | not listed | not resolvable by any tool | `bot_remove` is idempotent only by failing `BOT_NOT_FOUND`; use `session/delete` in the app to remove the session |
| present | live, but outside the collaboration discovery window (not among the 100 most recently updated sessions, or tool policy not Agent) | `available: true`, `live` from the status summary (v0.2.0 reported `false`) | `bot_status` succeeds; others work normally, except that a non-Agent session refuses `bot_send` with host `PERMISSION_DENIED` | none needed; do **not** remove |

History: v0.2.0 derived `available` from `session/collaboration/list`
alone, which is capped at `MAX_DISCOVERABLE_SESSIONS` (100) and skips
non-Agent sessions, so the last row was reported like the "missing" row.
Since v0.3.0 `bot_list` reads `session/collaboration/status` for every bot
the list omits and reports `available: true` for that row, `false` only on
host `NOT_FOUND`, and `null` with `liveError` when the read fails otherwise
([04-team-ui.md](04-team-ui.md) §4.10).

### 6.2 Policy: explicit cleanup, no automatic deletion

- No read path (`bot_list`, panel roster) ever mutates the store. Absence
  from the collaboration list is not enough evidence to delete a record:
  the session may be hidden temporarily, or the user may still want the
  record as a marker.
- Stale records keep their name and count toward `MAX_BOTS_PER_OWNER` until
  `bot_remove` is called. This is deliberate: the roster is the lead's
  memory of the team, and quota/name rules stay simple. When a create
  fails with `BOT_LIMIT_REACHED`, the lead should list the team, spot
  `available: false` entries, and remove them.
- Tool descriptions and the skill tell the lead: `available: false` means
  the host confirmed the session is gone; use `bot_remove` to clean up and
  do not expect `send`, `status`, `result`, or `cancel` to work.
  `available: null` means unknown; retry instead of removing.
- If the lead session itself is deleted, its bots' records become orphaned
  (no lead session id will ever call tools for that team again). The store
  keeps them; no automatic or background garbage collection exists in v0.2.
  Removing orphan teams requires explicit maintenance (open question).
- Session ids are never re-bound to another record. A new bot created after
  a cleanup gets a new id and a new session even if the name is reused.

### 6.3 Panel interaction (implemented in step 04)

The panel roster returns `status: null` with an error entry when a bot's
session is missing. Since v0.3.0 the panel renders that as "Session
unavailable" and offers Remove (`pi-bot.remove`, session kept); see
[04-team-ui.md](04-team-ui.md) §4.4–§4.5.

## 7. Store versioning, migration, and downgrade protection

### 7.1 Problems in v0.1.0

`loadState` treats every root that is not exactly
`{ version: 1, bots: [...] }` as corrupt: it renames `bots.json` to
`bots.json.corrupt-<timestamp>` and starts empty. Two cases are wrong:

1. **Forward version** — a store written by a future plugin build
   (`version: 2`) opened by this build is moved aside and silently cleared.
   Upgrading/downgrading the app would look like data loss.
2. **Unreadable file** (non-`ENOENT` read error, or an unexpected load
   failure) — the team starts empty and writable, so the next successful
   mutation overwrites a store that may still contain the real team.

### 7.2 Store modes

The plugin tracks a store mode alongside `state`:

| File state on load | Mode | Behaviour |
| --- | --- | --- |
| Missing (`ENOENT`) | `ready` | Empty team, writable (unchanged) |
| Readable, valid `{ version: STORE_VERSION, bots: [...] }` | `ready` | Normal load and sanitization |
| Readable, valid, positive integer version `< STORE_VERSION` | `unavailable` | No migration chain exists yet (no older released format): file untouched, empty team, all team operations refused with `BOT_STORE_UNREADABLE` |
| Readable, valid, integer version `> STORE_VERSION` | `readonly-newer` | File is left exactly where it is; no backup rename, no write. Team is unavailable |
| Readable, invalid JSON / non-object root / non-array `bots` / missing, non-integer, or below-1 version | `corrupt` | Existing recovery: rename to `.corrupt-<timestamp>` (best effort), empty writable team |
| Read error other than `ENOENT`, or an unexpected load failure | `unavailable` | File untouched, empty team, all team operations refused; log once |

`STORE_VERSION` is `1` today. `version` below `1` (0 or negative) or not an
integer has never existed and is treated as corrupt. The policy in 7.3 is
the rule for the first real format bump; until then, an older positive
version is refused with `BOT_STORE_UNREADABLE` (file untouched) rather than
migrated. `version` in the
`BOT_STORE_UNSUPPORTED_VERSION` message names both the found and the
supported version and states that the file was left unchanged; the
`BOT_STORE_UNREADABLE` message says the store is not available and to
reload the plugin after checking file access.

In both degraded modes (`readonly-newer`, `unavailable`) `ensureLoaded`
still resolves; every agent tool (`bot_create`, `bot_update`, `bot_remove`,
`bot_send`, `bot_status`, `bot_result`, `bot_cancel`, `bot_list`) fails
with the store error code, and every panel channel returns
`{ ok: false, code, message }`. Returning an empty team instead would
mislead the lead into duplicate creates and hide the user's data. No write
path (`persist`) runs in a degraded mode; it rejects defensively even if a
handler missed the check.

New error codes:

- `BOT_STORE_UNSUPPORTED_VERSION` — *"The bot team store was written by a
  newer version of the PI Bot plugin (store version {n}; this build reads
  version {STORE_VERSION}). Update PI-Desktop or the plugin before changing
  the team. The store file was left unchanged."*
- `BOT_STORE_UNREADABLE` — *"The bot team store is not available; reload the
  plugin and check file access before changing the team."* (used for read
  errors, unexpected load failures, and an older positive store version,
  which also reports *"The bot team store uses an unsupported older format
  (store version {n}). The store file was left unchanged."*)

### 7.3 Migration policy for future bumps

Not implemented yet (no older released format exists while
`STORE_VERSION` is 1); this is the required policy when the first bump
lands.

- Bump `STORE_VERSION` whenever a persisted change would be dropped or
  rejected by an older build — including adding a new optional field that
  older `sanitizeRecord` would discard on its next write. Silent
  field-dropping across builds is not allowed.
- A bump ships with a pure migration step per older version (`vN` → `vN+1`)
  and fixture tests for every supported starting version; loading applies
  steps in order until the current version.
- Migration runs before any handler can mutate state. The migrated document
  is written back with the standard atomic temp-file + rename write; if
  that write fails, the original file is intact and the plugin fails the
  load (logged) rather than serving a half-migrated state.
- Unknown extra fields inside a record are ignored (as today) and dropped
  on the next write; `sanitizeRecord` defaults, record id/sessionId
  de-duplication (first occurrence wins), and field-level dropping stay
  unchanged.

### 7.4 Persistence write-chain hardening

As noted in section 4.4, `persist()` snapshots `state` when the queued
write actually runs, not when it is requested. Writes stay serialized, each
uses a unique temp name and rename, and unload still waits for the chain.
This keeps a failed rollback from being persisted by a later write. No
format change. Implemented in v0.2.0; the property is covered by code
review and persist rollback tests, not by a deterministic concurrency test
(no fs gate hook in the plugin test fixture).

### 7.5 Compatibility scenarios

| Scenario | Expected |
| --- | --- |
| Old build opens v1 data | unchanged behavior (already today) |
| New build opens v1 data | normal load; no migration, no rewrite |
| New build writes v1 data | identical format; no fields added by step 03 |
| Old build opens data written by a future v2 build | outside this build's control; the future build must bump version so this build refuses read-only (once this protection ships) |
| This build (with protection) opens a v2 store | read-only degraded mode, file untouched, clear error |
| Restart after a partially completed create | create rollback or persisted record as today; no new partial states |
| Restart after a failed removal persist | record reappears (consistent with the error the caller received); retry removes it |
| User deletes a bot session in the app | record stays, `available: false` (host-confirmed `NOT_FOUND`), panel shows "Session unavailable"; explicit `bot_remove` or panel Remove cleans up |

## 8. Auto-mode creation policy (resolves 01 open decision #3)

Observed behaviour:

- `spawn` copies the parent session's stored permission mode
  (`permission_mode: Some(parent.summary.permission_mode)`). If the lead's
  stored mode is `"auto"`, the bot is `"auto"`. If it is `"inherit"`, the
  bot stores `"inherit"`, and at check time the host resolves it to the app
  default (`defaultPermissionMode`, or `"ask"` if unset or invalid). So an
  Auto-capable lead can create a bot that executes restricted actions
  without per-action prompts; the plugin's `bot_create` does not change
  that.
- `bot_create`'s own tool risk (`medium`) governs approval of the create
  call in the lead's turn; it does not cap the created bot's permissions.

Options considered:

1. **Hard block or extra confirmation in the plugin** — rejected for v0.2.
   The plugin cannot read the effective permission mode through its
   permitted APIs. Reconstructing it from `session/list` (stored mode) plus
   `settings/get` (app default) would create a second, drifting copy of
   host policy (turn ceilings, custom modes, future changes), and the
   collaboration `spawn` operation has no permission-mode argument. The
   only host primitive that sets a session's permission mode
   (`session/configure`) is a separate `dangerous` desktop operation that
   requires its own native consent dialog and changes the bot's
   authorization model; using it silently inside `bot_create` would be a
   product decision far beyond a rename/remove step, and would still need
   the user's consent inside the create flow.
2. **Read-only informational surfacing** — adopted. The skill, the
   `bot_create` description, and the plugin README state that bots inherit
   the lead session's permission mode, including Auto, and that the lead
   should create bots deliberately in an Auto session. Step 04 (team UI)
   surfaces the mode the host reports (stored value; showing `"inherit"`
   as "follows app default") in the roster without claiming it is an
   enforcement boundary.
3. **Contract change** — deferred. If stricter protection is wanted later,
   the clean options are a host/spec addition of effective permission mode
   or a permission cap on collaboration `spawn`, so the policy stays in
   one authoritative place.

Decision: no programmatic block, no new permission, no confirmation in
step 03. Document and surface the inheritance risk; revisit only with a
host-side capability.

## 9. Contract additions and changes relative to 02

02 is synced to v0.2.0; the implementation changed it as follows:

- Two agent tools in `manifest.json`, `TOOL_SPECS`, `TOOL_NAMES` (eight
  tools total; `onUnload` unregisters all eight):
  - `bot_update` (risk `medium`), inputs as section 4.1;
  - `bot_remove` (risk `high`), inputs as section 5.1.
  - Tool descriptions state: update does not message the bot; remove keeps
    the session by default, `deleteSession: true` needs the user's
    confirmation dialog and is refused with `AGENT_BUSY` while the bot is
    running (cancel first); bots inherit the lead's permission mode.
- New error codes:
  - `BOT_BUSY`
  - `BOT_SESSION_MISSING`
  - `BOT_RENAME_FAILED`
  - `BOT_DELETE_FAILED`
  - `BOT_STORE_UNSUPPORTED_VERSION`
  - `BOT_STORE_UNREADABLE`
- Result shapes: `bot_update` `{ ok, bot, changed, titleSynced }`;
  `bot_remove` `{ ok, removed, sessionOutcome }`.
- `LIMITS.title` changes from `120` to `80` to match
  `MAX_SESSION_TITLE_CHARS`, so the plugin's ellipsis, not the host's hard
  cut, decides how a long title reads (also affects `bot_create` titles).
- Store load behaviour: forward-version and unreadable files become
  degraded read-only/unavailable modes with errors instead of being renamed
  or served as an empty writable team (section 7). Invalid JSON and
  malformed roots keep the existing backup-and-clear rule.
- Persist snapshots at write time (section 7.4).
- No change to permissions (`["agent.tool.register", "desktop.control",
  "ui.view"]`), no change to existing tool inputs or result shapes other
  than the title cap.

## 10. Host operation mapping (additions to 02 §10)

| Plugin entry point | Host operation | Payload sent | Result handling |
| --- | --- | --- | --- |
| `bot_update` (title fields changed, sync enabled) | `session/rename` | `[bot.sessionId, title]` (write risk, no native dialog) | `{ ok: true }` → `titleSynced: true`; `{ ok: false }` → `BOT_SESSION_MISSING`; thrown → host code / `BOT_RENAME_FAILED` |
| `bot_remove` with `deleteSession: true` | `session/delete` | `[bot.sessionId]` with top-level `confirm: true` (dangerous; host consent dialog every time, no session-wide grant) | `{ ok: true }` → `deleted`; `{ ok: false }` → `already-missing`; thrown (`PERMISSION_DENIED`, `AGENT_BUSY`, ...) → host code / `BOT_DELETE_FAILED`, record kept |
| `bot_remove` (default) | `session/collaboration/status` (v0.3.0 working check) | `{ sessionId }` | working → `BOT_RUNNING`; `NOT_FOUND` → continue; then remove record only |

Note: the desktop `session/delete` path is a hard delete
(`sessions.rs::delete_session` runs `DELETE FROM sessions`, and the
transcript files go with it). It is not recoverable from a trash; the tool
description, skill, and README say so, and the panel never deletes.

## 11. Risks

- **Manual title overwrite**: `bot_update` with title sync uses the derived
  `name · role` title and replaces any manual title the user gave the
  session (`title_source` becomes manual either way). `syncSessionTitle:
  false` avoids it; the skill says so. Best-effort rollback after a persist
  failure restores the previously derived title, not an unknown manual one.
- **Ambiguous host rename failure**: if `session/rename` throws after the
  host applied the rename (network-less local IPC, so unlikely), the store
  keeps the old identity and a retry renames again; the session title may
  already read the new value. Acceptable and logged.
- **Error-code projection**: the agent sees `BOT_SESSION_MISSING`,
  `BOT_BUSY`, and store codes only in the message text, because only
  `PERMISSION_DENIED` and `TOOL_ABORTED` keep their code in the tool result
  (02 §6.3). Messages must remain actionable on their own.
- **Detached bot sessions**: since v0.3.0 removal refuses a working bot
  (`BOT_RUNNING`). A bot that starts working between the status read and
  the record removal can still detach; the window is one local IPC round
  trip.
- **No GC for orphan teams**: stale records keep names and quota until an
  explicit cleanup; the 16-bot cap can be hit by stale records.
- **Old builds and v2 stores**: the protection only exists in builds that
  include this step; any earlier build (including v0.1.0) still renames an
  unknown version away. The plugin is unreleased at this point, so no
  installed base is affected; the format rule must land with the first
  format bump at the latest.

## 12. Open questions

1. Should `bot_update` accept `modelKey` / `thinkingLevel` changes? That
   would require host session configuration and has cost/permission
   implications; left out until a user need is demonstrated.
2. ~~Should `bot_update` notify the bot about a new role/persona?~~
   Resolved in step 05: it stays metadata-only; the session-context
   reminder carries the new identity from the bot's next context window,
   and the lead uses `bot_send` for an immediate change
   ([05-persona-memory.md](05-persona-memory.md) §6.3).
3. ~~Should `bot_remove` with `deleteSession: false` refuse while the bot
   is running, or auto-cancel first?~~ Resolved in v0.3.0: refuse with
   `BOT_RUNNING` on both paths (working check in section 5.2 step 2); never auto-cancel, because
   cancelling is a separate user/lead decision.
4. ~~Should there be an explicit maintenance flow for orphaned teams?~~
   Resolved in step 06: the user-run command "PI Bot: Clean up teams of
   deleted lead sessions" removes records of teams whose lead the host
   confirms is gone ([06-distribution.md](06-distribution.md) §4.3).
5. ~~Should `bot_update`'s title sync default be `false`?~~ Resolved in
   04 §4.8: keep `true`.

Carried from 02: caller-supplied create idempotency key — resolved in
step 06 (`bot_create` `idempotencyKey`). Roster paging and `initialTask` completion notification were
resolved in step 04.

## 13. Planned verification (implemented)

Lowest-level tests that would fail on regression, added to
`apps/desktop/test/plugin-pi-bot.test.mjs`:

- Manifest/tool registration: eight tools, risk levels, schema sync with
  `TOOL_SPECS`.
- `bot_update`: changes name/role/persona and persists across reload; no-op
  returns `changed: false` without writing; clears persona; rejects empty
  update; rejects control characters and over-limit values; name
  uniqueness (including case-only change allowed); title sync success
  (`session/rename` called with 80-capped `name · role`), `{ ok: false }` →
  `BOT_SESSION_MISSING`, thrown host error passes through,
  `syncSessionTitle: false` skips the call; `BOT_BUSY` on concurrent
  mutation; persist failure rolls back and returns `BOT_PERSIST_FAILED`
  (with compensating rename); persist snapshot-at-write-time regression.
- `bot_remove`: default removes record and keeps session; frees name and
  quota slot; `deleteSession: true` calls `session/delete` with
  `confirm: true` and reports `deleted` / `already-missing`; user denial
  (`PERMISSION_DENIED`) keeps record; `AGENT_BUSY` keeps record; persist
  failure restores record and retry clears it; stale record removal without
  host call.
- Reconciliation: `bot_list` shows `available: false` for missing session
  and never mutates the store; status/send on missing session relay the
  host `NOT_FOUND`; `BOT_NOT_FOUND` for removed bots.
- Store modes: version `2` file is not renamed or rewritten and tools
  return `BOT_STORE_UNSUPPORTED_VERSION`; unreadable fixture path returns
  `BOT_STORE_UNREADABLE`; invalid JSON still backs up and clears; sanitize
  and dedup unchanged.
- Fixture host: add `session/rename` (`write`) and `session/delete`
  (`dangerous`) to `OPERATIONS`, with handlers that simulate `{ ok: false
  }`, consent denial, and `AGENT_BUSY`.

## 14. Verification status

- Code baseline: plugin v0.2.0 (eight agent tools, manifest 0.2.0), tests in
  `apps/desktop/test/plugin-pi-bot.test.mjs`.
- Run after implementation:
  `node --test apps/desktop/test/plugin-pi-bot.test.mjs` — **42/42 passing**
  (the prior suite updated for the v0.2 contracts plus the new lifecycle,
  reconciliation, and degraded-store tests covering the list in
  section 13).
- Fixture additions: `session/rename` (`write`) and `session/delete`
  (`dangerous`) operations with recorded calls, and a consent spy wired into
  `PluginRuntime` `confirmDesktopControl`.
- Verification of this document: relative links checked to exist, no
  trailing whitespace, `git diff --check` clean on tracked files.
- Residual risk:
  - This design depends on host behaviour verified by reading source
    (rename/delete return shapes, consent dialog with `offerSession: false`,
    `AGENT_BUSY` on a running session); the plugin tests stub the host and
    consent boundary, and the real dialog flow is covered by host/Electron
    tests and the step 07 real-app acceptance run.
  - The write-time snapshot concurrency property (7.4) is not covered by a
    deterministic test because the fixture has no fs gate hook; persist
    rollback tests cover the surrounding behaviour and the snapshot move is
    small and reviewable.
  - `version < STORE_VERSION` migration is intentionally not implemented
    while `STORE_VERSION` is 1; only the refuse-and-keep-file path exists.
  - The `session/delete` remembered-grant correction above relies on the
    current host consent list; if the host later allows remembering
    `session/delete`, the skill and README wording about a confirmation on
    every delete should be revisited.

## 15. Next step

v0.2.0 is implemented and committed (`c69feacf1`); the v0.3.0 amendments
above are implemented with step 04 and synced into
[02-contracts.md](02-contracts.md). Steps 05 (persona durability and
compaction), 06 (distribution/versioning, orphaned teams), and 07
(real-app acceptance) follow.
