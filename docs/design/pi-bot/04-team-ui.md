# 04 — Team UI (v0.3.0)

- Status: Implemented (plugin v0.3.0), after a code-grounded review of
  the draft (section 9)
- Depends on: [02-contracts.md](02-contracts.md) (v0.2.0),
  [03-lifecycle.md](03-lifecycle.md) (v0.2.0)
- Target plugin version: `0.3.0`

This step closes the team panel (`views/team.html`) and the panel channels
in `examples/plugins/pi-bot/main.js` on top of the v0.2.0 contracts. It is
deliberately thin: no host, IPC, Plugin SDK, or spec changes, and no new
plugin permissions. It also carries one result-semantics fix for
`bot_list` (section 4.10), because the panel work exposed that the v0.2.0
`available: false` signal is not reliable, and aligns `bot_remove` with the
panel on refusing working bots (section 4.4).

## 1. Goal

Make the existing session-scoped team panel honest and usable for the
v0.2.0 lifecycle:

1. Show degraded-store states as a distinct panel state, not a raw error.
2. Show the stored permission mode of each bot session read-only, so the
   Auto-mode inheritance warning from step 03 is visible where the user
   looks.
3. Show a missing-session state and let the user clean up the stale record
   from the panel.
4. Let the user remove a bot from the team in the panel (session kept),
   with an inline confirmation, and never while the bot is working.
5. Keep the roster complete for the full team cap (16 bots) without paging.
6. Keep panel copy localized (en / zh-CN) and state clearly that hard
   session deletion is permanent and tool-only.
7. Record the decisions on completion notices, `syncSessionTitle`, and
   orphaned teams so they stop being open questions.
8. Make `bot_list` report `available: false` only when the host confirms
   the bot session is gone (section 4.10).

## 2. Non-goals

- No event-driven roster. The panel bridge exposes no session-list or
  collaboration event (`session:turnEnded`, `session:activated`,
  `visibilitychange` only), so refresh stays polling plus those events.
- No panel-side session deletion. `session/delete` is dangerous and shows a
  native consent dialog on every call; the panel does not add a second
  path to it. Deletion stays on `bot_remove { deleteSession: true }`.
- No language picker. Panel language follows the app locale.
- No persona re-injection, compaction handling, model/thinking edits on
  `bot_update`, distribution, or real-app acceptance (steps 05–07).
- No change to the inputs of the eight agent tools. Tool behaviour changes
  are limited to the `bot_list` availability fix (4.10) and the
  `bot_remove` working check (4.4).

## 3. Assumptions and constraints

- `pi.desktop.invoke({ operation: "session/list", args: [] })` is a
  `desktop.control` read operation (no consent) and returns
  `{ sessions: [{ id, title, permissionMode, ... }] }`. The host
  `SessionSummary` carries `permissionMode` (default `"inherit"`).
  `list_sessions` returns every non-deleted session ordered by
  `updated_at`, with no page cap.
- `session/list` results are filtered to the plugin's activation scope
  (`pluginActiveInProject`, `scopeDesktopSessionResult` in
  `plugin-runtime.ts`). Bot sessions are spawned from the lead session
  and share its project, so they are in scope. If a bot session is absent
  from the list, the panel omits the mode label instead of failing.
- Collaboration `spawn` copies the lead's **stored** permission mode into
  the bot session once, at creation (03 §8). Later changes to the lead's
  mode do not propagate; changes the user makes in the bot session itself
  do. The stored value is therefore the bot session's own current mode,
  which is what the panel shows.
- `session/collaboration/list` (used by `bot_list`) is **not** a complete
  index: the host returns at most `MAX_DISCOVERABLE_SESSIONS` (100) of the
  most recently updated sessions, and skips sessions whose tool policy is
  not Agent (`projections.rs::list_scan`). `session/collaboration/status`
  reads one session by id and fails `NOT_FOUND: session <id>` only when
  the session row is missing or soft-deleted (`repository::title`).
- The panel bridge has no `session.list`/`session.get` channel; the plugin
  main process reads the list through `desktop.control` and joins it into
  the roster response.
- Plugin views localize themselves with an inline dictionary and the app
  locale (`app.getAppearance().locale`, `appearance:changed`); there is no
  host i18n catalog for plugin views. The current `STRINGS` keys are `en`
  and `zh`; any `zh*` locale selects `zh`.
- `MAX_BOTS_PER_OWNER` is 16; the roster currently caps at 12.
- A team record binds to its session only by exact id (03 §6.2). There is
  no "adopt an existing session" path, so once a record is removed the
  kept session cannot rejoin the team, and the persona stored only in the
  record is gone.

## 4. Design

### 4.1 Panel states

The panel renders one of these states, in this order:

| State | Trigger | Rendering |
| --- | --- | --- |
| Stale session | `BOT_STALE_SESSION` | Existing localized stale text; no cards |
| Store degraded | `BOT_STORE_UNSUPPORTED_VERSION` or `BOT_STORE_UNREADABLE` | Localized "team data unavailable" title + code-specific hint; no cards; refresh still available |
| Loading | first roster request in flight | Existing loading text |
| Empty | `ok: true`, `total: 0` | Existing empty state with the `bot_create` hint |
| Ready | `ok: true`, `total > 0` | Cards (4.3) |
| Other failure | any other `ok: false` | Existing generic failure text with the response message |

Degraded-store copy:

- `BOT_STORE_UNSUPPORTED_VERSION`: "This team file was written by a newer
  version of the plugin. The file was left untouched; update the plugin to
  read it." / "团队文件由更新版本的插件写入。文件未被改动，请更新插件后再读取。"
- `BOT_STORE_UNREADABLE`: "The team file could not be read. The file was
  left untouched; check the plugin data directory or restore a backup." /
  "无法读取团队文件。文件未被改动，请检查插件数据目录或恢复备份。"

The panel does not offer repair actions for degraded stores; the file is
untouched by design (03 §7.2).

### 4.2 Roster refresh

Keep the current mechanism:

- 15-second polling while the page is visible;
- debounced refresh on `session:turnEnded` (400 ms), `session:activated`
  (250 ms), and `visibilitychange` (100 ms);
- debounced refresh (400 ms) after stop, as today, and after a successful
  remove (new). Open does not refresh: it changes the active session,
  and `session:activated` already schedules one;
- `refreshSeq` discards stale in-flight responses; `pagehide` clears the
  polling and debounce timers (bridge and document listeners are left to
  page teardown, as today).

No new host event is added. Event-driven roster updates remain a future
host/plugin-API change, not part of this step.

### 4.3 Roster entry additions

`pi-bot.roster` response changes (synced into 02 §7.1):

- Cap `MAX_ROSTER_ENTRIES` from 12 to 16, equal to `MAX_BOTS_PER_OWNER`, so
  the panel always shows the whole team. `total` stays in the response.
- Each entry gains `permissionMode: string | null`: the stored
  `permissionMode` of the bot session, matched by `session.id` in the
  `session/list` result, or `null` when the session is absent or the list
  call fails. A failed `session/list` never fails the roster.
- `session/list` returns every non-deleted session in scope with full
  summaries (section 3), so its cost grows with the user's total session
  count, not the team size. The main process caches the
  `sessionId → permissionMode` map for 60 seconds and reuses it across
  15-second polls. A roster request with `{ refresh: true }` (sent only by
  the manual Refresh button) bypasses the cache. A failed list call is not
  cached.
- Entry shape:

```json
{
  "bot": { "...": "public bot fields" },
  "status": { "...": "host summary" },
  "permissionMode": "inherit"
}
```

Panel rendering: a small muted label on each card, read-only. The copy
reuses the app's own session permission labels (`chat.permission*` in
`packages/i18n`, mapped in `apps/desktop/src/lib/permission-mode-labels.ts`)
so the panel and the session UI use the same words:

| Stored value | en | zh-CN | App key |
| --- | --- | --- | --- |
| `inherit` | Default | 跟随默认 | `chat.permissionInherit` |
| `ask` | Ask every time | 每次询问 | `chat.permissionAsk` |
| `accept-edits` | Accept edits | 允许编辑 | `chat.permissionAcceptEdits` |
| `auto` | Auto | 全自动 | `chat.permissionAuto` |
| other / `null` | (omit label) | (omit label) | — |

The strings are copied into the panel's inline dictionary (plugin views
cannot read the host catalog). A label prefix such as "Permissions:" /
"权限：" keeps the bare word "Default" unambiguous.

The label shows the bot session's stored mode only (section 3: copied
from the lead at creation, then owned by the bot session). It does not
claim the effective mode and does not change it. `inherit` means the bot
follows the app default at check time, not the lead's current mode.
`bot_list` does not gain `permissionMode` in this step.

### 4.4 Panel remove and deletion copy

New panel channel `pi-bot.remove` (synced into 02 §7):

- Payload: `{ sessionId, ownerSessionId }`, the same shape as
  `pi-bot.open-session`: `sessionId` is the **bot's** session id;
  `ownerSessionId` is the lead session id the panel belongs to (its
  `piSessionId`). `pi-bot.stop` keeps its v0.2.0 one-field payload.
- Behaviour:
  1. Trim and require both fields; otherwise `INVALID_ARGUMENT`.
  2. Ensure the store is loaded.
  3. Read the active session. If it is not `ownerSessionId` (including
     when it cannot be read), fail `BOT_STALE_SESSION`, the same rule as
     `pi-bot.roster`. A removal is a write, so it must not run from a
     panel whose session is no longer active.
  4. If the store is degraded, fail with the recorded issue code.
  5. Find the stored bot whose `sessionId` matches and whose
     `ownerSessionId` equals `ownerSessionId`; otherwise `BOT_NOT_FOUND`.
  6. Take the per-bot mutation lock; fail `BOT_BUSY` if it is held.
  7. Read `session/collaboration/status` for the bot session:
     - `running`, `queued`, or `waiting_permission`: fail with the new
       plugin-owned code `BOT_RUNNING` ("Stop the bot before removing it
       from the team."). It is a plugin decision, so it gets a plugin
       code (02 §6.1) instead of reusing the host's `AGENT_BUSY`. A detached
       running bot would keep working, and its completion notice would
       still wake the lead for a bot the lead can no longer address.
     - host `NOT_FOUND`: continue (the stale-record cleanup case, 4.5).
     - any other status: continue.
     - any other failure: return it (`errorCode(error) ||
       "BOT_STATUS_FAILED"`) and keep the record.
  8. Remove the record and persist with rollback on failure
     (`BOT_PERSIST_FAILED`). Release the lock in `finally`.
- Result: `{ ok: true, removed: <public bot>, sessionOutcome: "kept" }`.
- No consent and no session mutation: the bot session is kept. The only
  host call is the read in step 7.
- Shared helper: extract the "splice record, persist, restore at the same
  index on failure" block of `handleRemove` into one helper. The helper
  does not take the lock; both `bot_remove` and `pi-bot.remove` take
  `lockBot` first and release it in `finally`, so the lock is never
  re-entered.
- `bot_remove` runs the same working check before any deletion or record
  removal, with or without `deleteSession`. This resolves the step 03 open
  item: a lead and a user get the same answer for a working bot, and the
  host's `AGENT_BUSY` on `session/delete` stays as a second layer. Remove
  never auto-cancels; cancelling is a separate decision.

Panel interaction:

- Remove is a two-step inline action, without a native dialog: the first
  click turns the button into "Confirm remove" for 5 seconds, and a second
  click within that window sends `pi-bot.remove`, and focus stays on the
  button. Arming another card, open, stop, the timeout, or a refresh that
  no longer lists the bot or shows it working resets it. Ordinary polls do
  not reset it, so the 15-second timer cannot swallow the second click.
  The confirmation exists
  because removal is not undoable from the plugin (section 3): the
  persona and the team link are lost even though the session is kept.
- Remove is disabled while the card's last known status is `running`,
  `queued`, or `waiting_permission` (step 7 enforces the same rule on the
  main side, because the card may be stale).

Panel copy:

- Remove button label: "Remove" / "移除".
- Confirm label: "Confirm remove" / "确认移除".
- Success notice: "Removed from the team. The bot session is kept as a
  normal session." / "已从团队移除，Bot 会话保留为普通会话。"
- Busy failure: "Stop the bot before removing it." / "请先停止该 Bot
  再移除。"
- The panel does not offer session deletion. The skill, README, and
  `bot_remove` tool description state that `deleteSession: true` deletes
  the session permanently, cannot be undone, and shows the host consent
  dialog on every call. The panel's remove notice repeats that the session
  is kept, so the two paths are not confused.

### 4.5 Missing-session state and cleanup

When a roster entry has `status: null` and `error.code === "NOT_FOUND"`
(the host no longer has the bot session):

- The card shows a localized "Session unavailable" badge instead of the
  status badge.
- Open and Stop are disabled; Remove stays enabled (with the same inline
  confirmation) and cleans up the stale record (4.4). The step 7 status
  read in `pi-bot.remove` sees `NOT_FOUND` and proceeds.
- The record keeps its name and quota slot until removed (03 §6.2).
- Any other per-bot status error keeps the existing "Live status
  unavailable" line; it is not treated as a missing session.

### 4.6 i18n

- Keep the inline `STRINGS` dictionary in `views/team.html` with its
  existing `en` and `zh` entries (any `zh*` locale selects `zh`; zh-TW
  readers get Simplified Chinese, as today); add keys for the
  degraded-store states, permission-mode labels, missing-session badge,
  remove and confirm buttons, remove notice, and busy failure.
- Language selection: `navigator.language` until `app.getAppearance()`
  resolves, then the app locale; update on `appearance:changed`. No
  `localStorage` language key and no picker.
- Fix the 02 panel-behaviour drift (now 02 §7.5): remove the claim that the
  panel stores a language choice in `localStorage` under `pi-bot:lang`.

### 4.7 Completion feedback

Decision: keep `bot_create` spawn at `notifyOnCompletion: false`, including
when `initialTask` is given. The lead observes completion through
`bot_status` / `bot_result` and the panel; `bot_send` keeps its default
(`notifyOnCompletion = kind === "task"`). Rationale: a bootstrap task is
fire-and-forget; waking the lead for it would add an unsolicited turn and
change the v0.2.0 `bot_create` contract. Revisit only if real usage shows
the lead polling too much.

### 4.8 `syncSessionTitle` default

Keep `true`. `bot_update` keeps the host session title in sync with
`name · role` by default; `syncSessionTitle: false` remains the escape
hatch for manually renamed sessions.

### 4.9 Orphaned teams

A team is scoped to its lead session. If the lead session is deleted, the
panel cannot be opened for it and the stored records are unreachable from
the UI. No maintenance flow is added in this step. Step 06 added the
cleanup command ([06-distribution.md](06-distribution.md) §4.3).

### 4.10 `bot_list` availability fix

Problem (v0.2.0 defect, found in this review): `bot_list` joins the team
with `session/collaboration/list` and sets `available = live !== null`.
That list returns at most 100 of the most recently updated sessions and
skips sessions whose tool policy is not Agent (section 3). A live bot
that has been idle while the user worked in 100 other sessions, or whose
session was switched to a non-Agent mode, is reported `available: false`.
The skill tells the lead that `available: false` means the session was
deleted and to clean it up with `bot_remove`, so the lead can remove a
live bot and lose its persona and team link.

Fix (no host change, no new permission):

1. Keep the single `session/collaboration/list` call and the join for
   bots it returns (`available: true`, `live` as today).
2. For each team bot the list does not return (at most 16), call
   `session/collaboration/status` concurrently:
   - success: `available: true`; `live` is built from the status summary
     (`title`, `status`, and `modelKey` / `providerName` / `modelName`
     when present; `updatedAt` is omitted because the summary has none);
   - host `NOT_FOUND`: `available: false`, `live: null`;
   - any other failure: `available: null`, `live: null`, plus
     `liveError: { code, message }`. Unknown is never reported as gone.
3. `bot_list` still never mutates the store (03 §6.2).

Contract impact: `available` widens from `boolean` to
`boolean | null`, and `liveError` is a new optional field. Inputs are
unchanged. The skill and the `bot_list` description change from
"`available: false` means deleted" to "`available: false` means the host
confirmed the session is gone; `null` means it could not be checked, so
retry before removing".

## 5. Contract deltas to sync into 02-contracts.md

- §5.2: `available` semantics and `liveError` per 4.10; correct the
  v0.2.0 note that `live: null` means "deleted".
- §6.1: add plugin-owned `BOT_RUNNING` (panel remove refused while the bot
  works).
- §7.1: roster cap 12 → 16; entry gains `permissionMode`; `total` stays;
  payload gains optional `refresh: boolean` (bypasses the mode cache).
- §7: add `pi-bot.remove` channel (payload, behaviour, result).
- §7.4 → §7.5 (renumbered after adding `pi-bot.remove` as §7.4): remove
  the `localStorage` `pi-bot:lang` claim; describe the inline
  dictionary and app-locale selection; correct "debounces a refresh after
  actions" to "after stop and remove".
- §11: close the roster-paging, degraded-store-display, and
  `initialTask`-notification open questions with the decisions above;
  update item 4 (deleted sessions) for 4.10.

## 6. Implementation plan (files)

- `examples/plugins/pi-bot/main.js`: `MAX_ROSTER_ENTRIES` 16; roster
  `permissionMode` join via `session/list`; `pi-bot.remove` handler with
  the running check; shared remove-record helper (lock taken by callers);
  `onPanelInvoke` route; `bot_list` status fallback (4.10) and its tool
  description.
- `examples/plugins/pi-bot/views/team.html`: degraded-store state,
  permission-mode label, missing-session badge, two-step Remove with
  running-state disable, notices, new strings.
- `examples/plugins/pi-bot/manifest.json`: version `0.3.0`.
- `examples/plugins/pi-bot/skills/pi-bot.md`: rewrite the
  `available: false` guidance per 4.10 (required, not optional).
- `examples/plugins/pi-bot/README.md`: panel remove and deletion copy if
  wording needs alignment.
- `apps/desktop/test/plugin-pi-bot.test.mjs`: tests for the new behaviour.
- `docs/design/pi-bot/02-contracts.md`: sync per section 5 (done).
- `docs/design/pi-bot/03-lifecycle.md`: availability history in §6.1, the
  `bot_remove` working check in §5, and the resolved open questions
  (done).

## 7. Tests

Add to `apps/desktop/test/plugin-pi-bot.test.mjs`:

- Roster returns `permissionMode` from `session/list` and `null` when the
  list call fails or the session is absent.
- Roster reuses the cached mode map for a second poll (one `session/list`
  call), re-reads it on `{ refresh: true }`, when a bot created after the
  cached read is missing from it, and after a failed list call (which
  yields `null` labels without failing the roster).
- Roster returns all 16 bots (cap raised) with `total: 16`.
- `pi-bot.remove` removes the record, keeps the session (no
  `session/delete` call, no consent), returns `sessionOutcome: "kept"`;
  a following roster no longer lists the bot (user path).
- `pi-bot.remove` rejects stale session (active session differs from
  `ownerSessionId`), degraded store, unknown bot, other team's bot, busy
  bot (`BOT_BUSY`), and a running / queued / waiting bot (`BOT_RUNNING`).
- `pi-bot.remove` proceeds when the bot status read fails `NOT_FOUND`,
  and keeps the record when it fails with another code.
- `pi-bot.remove` persist failure restores the record at its index.
- `bot_list`: a bot missing from the collaboration list but readable by
  status is `available: true` with `live` from the status summary; host
  `NOT_FOUND` gives `available: false`; another status failure gives
  `available: null` with `liveError`.
- `bot_remove` refuses `running` / `queued` / `waiting_permission` with
  `BOT_RUNNING` for both `deleteSession` values without calling
  `session/delete` or asking consent; a status failure keeps the record.
- Missing-session panel cleanup: roster shows `NOT_FOUND` and a `null`
  mode, and `pi-bot.remove` removes the record without consent.
- Degraded store still fails roster with the issue code (existing tests
  cover the channel; keep them green).

Panel HTML is not unit-tested in this repo. For this step a throwaway
jsdom script (not committed, no new dependency in the repo) loaded the real
`views/team.html` against a fake bridge; see section 9. The step 07
real-app acceptance run covers it inside Electron.

## 8. Risks and open questions

- `session/list` is project-scope filtered; a bot session outside the
  plugin's activation scope would show no mode label. Bot sessions share
  the lead's project, so this is expected to be rare.
- `session/list` has no page cap, so a user with many sessions pays for
  the full list. The 60-second cache (4.3) bounds that to about one call
  per minute per open panel. `session/get` per bot is not an alternative:
  it reads the transcript. A label can lag a mode change by up to 60
  seconds, or until the user presses Refresh.
- Panel remove cannot be undone from the plugin: a new `bot_create` makes
  a new session and cannot re-adopt the kept one, and the persona is lost.
  The two-step inline confirmation (4.4) is the mitigation. A future
  "re-adopt session" path would need its own design.
- The working check and the record removal are not atomic: a bot that
  starts working in between (one local IPC round trip) can still detach.
  `session/delete` keeps the host's `AGENT_BUSY` refusal for the delete
  path.
- The `bot_list` fallback (4.10) adds up to 16 status reads per call when
  bots fall outside the collaboration discovery window. Each read drains
  the collaboration queue first; this is bounded by the team cap.
- Decided: `bot_list` does not expose `permissionMode`. The lead already
  learns the inheritance rule from the skill and tool descriptions, and an
  extra `session/list` per tool call would add cost without changing what
  the lead may do.
- Decided: the panel does not offer session deletion. It would be a second
  path to a permanent hard delete next to a one-click button; the tool path
  with the host consent dialog stays the only one.
- The 60-second cache expiry itself is not exercised by tests (the plugin
  process has no injectable clock); the hit, bypass, new-bot, and failure
  paths are.

## 9. Verification status

- Implemented in `main.js`, `views/team.html`, `manifest.json` (0.3.0),
  `skills/pi-bot.md`, the plugin README, and `examples/plugins/README.md`.
  Contract deltas synced into [02-contracts.md](02-contracts.md); 03
  amended for the working check and availability history.
- `node --test apps/desktop/test/plugin-pi-bot.test.mjs`: **47/47
  passing**: the 42 existing tests, with assertions updated where the
  contract changed (roster cap, `bot_list` fallback, remove working check)
  and the degraded-store tests extended to `pi-bot.remove`, plus 5 new
  tests for the section 7 behaviours.
- Panel DOM check (throwaway jsdom script against the real page, fake
  bridge): passed for en/zh permission labels, missing-session badge with
  Open/Stop disabled and Remove enabled, Remove disabled while working,
  two-step confirm with focus, confirmation and focus kept across a
  background refresh, reset by arming another card, 5-second
  timeout, `pi-bot.remove` payload, `BOT_RUNNING` notice, success notice,
  Refresh sending `refresh: true`, degraded-store and stale states.
- `node --check main.js`, manifest JSON parse, and `git diff --check`
  clean.
- Real host-core: `node scripts/e2e-pi-bot.mjs` 9/9 passing (spawn mode
  copy, real `session/list` labels, working-bot refusal on both paths,
  `bot_list` beyond the 100-session window, real `NOT_FOUND` for a deleted
  session, panel remove of missing and live bots, stale panel); see
  PROGRESS.md.
- Also closed the 02 `delivery` drift: `delivery?: "queue" | "immediate"`
  added to `SessionCollaborationSendRequest` (`packages/shared`) and to the
  plugin API spec `SendInput`; `tsc --noEmit` for `packages/shared` clean.
- Review revision (code-grounded, against `c727cbef3` sources): verified
  `session/list` shape and scope filter (`plugin-runtime.ts`), no page
  cap (`sessions.rs::list_sessions`), spawn copying the stored mode
  (`session_collaboration/mod.rs`), the 100-session / Agent-only
  collaboration list (`projections.rs`), `NOT_FOUND` mapping
  (`rpc/mod.rs::session_collaboration_rpc_err`), and the app permission
  labels (`chat.permission*`). Changes: permission label copy aligned
  with the app; `session/list` cache; `pi-bot.remove` payload rule,
  stale-session check, lock ownership, running-bot refusal
  (`BOT_RUNNING`), and two-step confirmation; refresh wording corrected
  to current `team.html`; `STRINGS` keys corrected to `en` / `zh`; new
  4.10 `bot_list` availability fix.

## 10. Next step

Step 04 is complete. Steps 05 (persona durability and compaction), 06
(distribution/versioning, orphaned teams, create idempotency), and 07
(real-app acceptance, including the panel inside Electron) follow.
