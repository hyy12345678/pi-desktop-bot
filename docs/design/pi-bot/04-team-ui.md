# 04 — Team UI (v0.3.0)

- Status: design draft for review (not implemented)
- Depends on: [02-contracts.md](02-contracts.md) (v0.2.0),
  [03-lifecycle.md](03-lifecycle.md) (v0.2.0)
- Target plugin version: `0.3.0`

This step closes the team panel (`views/team.html`) and the panel channels
in `examples/plugins/pi-bot/main.js` on top of the v0.2.0 contracts. It is
deliberately thin: no host, IPC, Plugin SDK, or spec changes, and no new
plugin permissions.

## 1. Goal

Make the existing session-scoped team panel honest and usable for the
v0.2.0 lifecycle:

1. Show degraded-store states as a distinct panel state, not a raw error.
2. Show the stored permission mode of each bot session read-only, so the
   Auto-mode inheritance warning from step 03 is visible where the user
   looks.
3. Show a missing-session state and let the user clean up the stale record
   from the panel.
4. Let the user remove a bot from the team in the panel (session kept).
5. Keep the roster complete for the full team cap (16 bots) without paging.
6. Keep panel copy localized (en / zh-CN) and state clearly that hard
   session deletion is permanent and tool-only.
7. Record the decisions on completion notices, `syncSessionTitle`, and
   orphaned teams so they stop being open questions.

## 2. Non-goals

- No event-driven roster. The panel bridge exposes no session-list or
  collaboration event (`session:turnEnded`, `session:activated`,
  `visibilitychange` only), so refresh stays polling plus those events.
- No panel-side session deletion. `session/delete` is dangerous and shows a
  native consent dialog on every call; the panel does not add a second
  confirmation layer. Deletion stays on `bot_remove { deleteSession: true }`.
- No language picker. Panel language follows the app locale.
- No persona re-injection, compaction handling, model/thinking edits on
  `bot_update`, distribution, or real-app acceptance (steps 05–07).
- No change to the eight agent tool contracts.

## 3. Assumptions and constraints

- `pi.desktop.invoke({ operation: "session/list", args: [] })` is a
  `desktop.control` read operation (no consent) and returns
  `{ sessions: [{ id, title, permissionMode, ... }] }`. The host
  `SessionSummary` carries `permissionMode` (default `"inherit"`).
- `session/list` results are filtered to the plugin's activation scope
  (`pluginActiveInProject`). Bot sessions are spawned from the lead session
  and share its project, so they are in scope. If a bot session is absent
  from the list, the panel omits the mode label instead of failing.
- The panel bridge has no `session.list`/`session.get` channel; the plugin
  main process reads the list through `desktop.control` and joins it into
  the roster response.
- Plugin views localize themselves with an inline dictionary and the app
  locale (`app.getAppearance().locale`, `appearance:changed`); there is no
  host i18n catalog for plugin views.
- `MAX_BOTS_PER_OWNER` is 16; the roster currently caps at 12.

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
- refresh after open, stop, and remove actions;
- `refreshSeq` discards stale in-flight responses; `pagehide` clears timers
  and listeners.

No new host event is added. Event-driven roster updates remain a future
host/plugin-API change, not part of this step.

### 4.3 Roster entry additions

`pi-bot.roster` response changes (synced into 02 §7.1):

- Cap `MAX_ROSTER_ENTRIES` from 12 to 16, equal to `MAX_BOTS_PER_OWNER`, so
  the panel always shows the whole team. `total` stays in the response.
- Each entry gains `permissionMode: string | null` — the stored
  `permissionMode` of the bot session from one `session/list` call per
  roster refresh, or `null` when the session is missing or the list call
  fails. A failed `session/list` never fails the roster.
- Entry shape:

```json
{
  "bot": { "...": "public bot fields" },
  "status": { "...": "host summary" },
  "permissionMode": "inherit"
}
```

Panel rendering: a small muted label on each card, read-only:

| Stored value | en | zh-CN |
| --- | --- | --- |
| `inherit` | Follows app default | 跟随应用默认 |
| `ask` | Ask | 每次询问 |
| `accept-edits` | Accept edits | 自动接受编辑 |
| `auto` | Auto | 自动 |
| other / `null` | (omit label) | (omit label) |

The label shows the stored mode only; it does not claim the effective mode
and does not change it. The tool `bot_list` contract is unchanged.

### 4.4 Panel remove and deletion copy

New panel channel `pi-bot.remove` (synced into 02 §7):

- Payload: `{ sessionId, ownerSessionId }` — `sessionId` is the **bot's**
  session id (same convention as `pi-bot.stop`); `ownerSessionId` is the
  lead session id.
- Behaviour:
  1. Trim and require both fields; otherwise `INVALID_ARGUMENT`.
  2. Ensure the store is loaded.
  3. Read the active session; if none, fail `BOT_STALE_SESSION`.
  4. If the store is degraded, fail with the recorded issue code.
  5. Find the stored bot whose `sessionId` matches and whose
     `ownerSessionId` equals the active session; otherwise `BOT_NOT_FOUND`.
  6. Take the per-bot mutation lock (`BOT_BUSY` if held), remove the record,
     persist with rollback on failure (`BOT_PERSIST_FAILED`).
- Result: `{ ok: true, removed: <public bot>, sessionOutcome: "kept" }`.
- No host call and no consent: the bot session is kept. The shared
  remove-record helper is reused by `bot_remove` after its optional
  `session/delete`.

Panel copy:

- Remove button label: "Remove" / "移除".
- Success notice: "Removed from the team. The bot session is kept." /
  "已从团队移除，Bot 会话保留。"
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
- Open and Stop are disabled; Remove stays enabled and cleans up the stale
  record (4.4).
- The record keeps its name and quota slot until removed (03 §6.3).

### 4.6 i18n

- Keep the inline `STRINGS` dictionary in `views/team.html` with `en` and
  `zh-CN` entries; add keys for the degraded-store states, permission-mode
  labels, missing-session badge, remove button, and remove notice.
- Language selection: `navigator.language` until `app.getAppearance()`
  resolves, then the app locale; update on `appearance:changed`. No
  `localStorage` language key and no picker.
- Fix the 02 §7.4 drift: remove the claim that the panel stores a language
  choice in `localStorage` under `pi-bot:lang`.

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
the UI. No maintenance flow is added in this step; it is deferred to step
06 (distribution/maintenance) and recorded as an open item.

## 5. Contract deltas to sync into 02-contracts.md

- §7.1: roster cap 12 → 16; entry gains `permissionMode`; `total` stays.
- §7: add `pi-bot.remove` channel (payload, behaviour, result).
- §7.4: remove the `localStorage` `pi-bot:lang` claim; describe the inline
  dictionary and app-locale selection.
- §11: close the roster-paging, degraded-store-display, and
  `initialTask`-notification open questions with the decisions above.

## 6. Implementation plan (files)

- `examples/plugins/pi-bot/main.js`: `MAX_ROSTER_ENTRIES` 16; roster
  `permissionMode` join via `session/list`; `pi-bot.remove` handler; shared
  remove-record helper; `onPanelInvoke` route.
- `examples/plugins/pi-bot/views/team.html`: degraded-store state,
  permission-mode label, missing-session badge, Remove button and notice,
  new strings.
- `examples/plugins/pi-bot/manifest.json`: version `0.3.0`.
- `examples/plugins/pi-bot/README.md`, `skills/pi-bot.md`: panel remove and
  deletion copy if wording needs alignment.
- `apps/desktop/test/plugin-pi-bot.test.mjs`: tests for the new behaviour.
- `docs/design/pi-bot/02-contracts.md`: sync per section 5.

## 7. Tests

Add to `apps/desktop/test/plugin-pi-bot.test.mjs`:

- Roster returns `permissionMode` from `session/list` and `null` when the
  list call fails or the session is absent.
- Roster returns all 16 bots (cap raised) with `total: 16`.
- `pi-bot.remove` removes the record, keeps the session (no
  `session/delete` call, no consent), returns `sessionOutcome: "kept"`.
- `pi-bot.remove` rejects stale session, degraded store, unknown bot, and
  busy bot.
- Degraded store still fails roster with the issue code (existing tests
  cover the channel; keep them green).

Panel HTML is not unit-tested in this repo; its rendering is verified by
reading the diff and in the step 07 real-app acceptance run.

## 8. Risks and open questions

- `session/list` is project-scope filtered; a bot session outside the
  plugin's activation scope would show no mode label. Bot sessions share
  the lead's project, so this is expected to be rare.
- `session/list` returns every session in scope on each roster refresh
  (15 s). The list is small; if it grows large, switch to `session/get` per
  bot or cache the join.
- The panel remove path has no confirmation dialog; it only removes the
  team record and keeps the session, so it is reversible by re-creating a
  bot. If users expect a confirm step, add one in a later step.
- Open: should `bot_list` also expose `live.permissionMode`? Not needed for
  the panel; defer.
- Open: should the panel later offer session deletion with explicit copy?
  Deferred; the host consent dialog is the single confirmation today.

## 9. Verification status

- Design only; no code changed in this step yet.
- Relative links checked; `git diff --check` clean on tracked files.
- Existing 42/42 plugin tests remain valid (no code change).

## 10. Next step

Implement the v0.3.0 changes in section 6, sync 02-contracts.md per section
5, run the plugin tests, and update PROGRESS.md. Steps 05 (persona
durability and compaction), 06 (distribution/versioning), and 07 (real-app
acceptance) follow.
