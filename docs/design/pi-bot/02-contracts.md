# PI Bot Team — Tool, Error, Panel, and Persistence Contracts

- Status: Draft for review (synced to implementation v0.5.0)
- Scope: the observable contract of `examples/plugins/pi-bot` v0.5.0 — eight
  agent tools, error mapping, team panel channels, idempotency and delivery
  rules, store versioning and degraded modes, and the plugin-local store
- Implementation baseline: `examples/plugins/pi-bot/main.js` and
  [`manifest.json`](../../../examples/plugins/pi-bot/manifest.json) on branch
  `feat/pi-bot-plugin`
- Lifecycle design that added the v0.2 surface:
  [03-lifecycle.md](03-lifecycle.md); team UI design that added the v0.3
  surface: [04-team-ui.md](04-team-ui.md); persona durability design that
  added the v0.4 session context: [05-persona-memory.md](05-persona-memory.md);
  distribution design that added the v0.5 command and create idempotency:
  [06-distribution.md](06-distribution.md)
- Related design index: [README.md](README.md)
- Previous step:
  [01-overall-design-analysis.md](01-overall-design-analysis.md)

## 1. Summary

This document freezes what the `pi-bot` plugin promises to the rest of the
system today, before later steps change anything. It is derived from the
implemented plugin code, the plugin tests, and the host contracts the plugin
calls. Where the plugin only relays host results, this document states which
shape is relayed and where the authoritative contract lives.

The plugin has three contract surfaces:

1. **Agent tools** — `bot_create`, `bot_list`, `bot_update`, `bot_remove`,
   `bot_send`, `bot_status`, `bot_result`, `bot_cancel`.
2. **Team panel channels** — `pi-bot.roster`, `pi-bot.open-session`,
   `pi-bot.stop`, `pi-bot.remove`, invoked through
   `window.pluginBridge.invoke`.
3. **Plugin-local persistence** — `bots.json` under the plugin data directory.
4. **Session context** (v0.4.0) — `onSessionContext`, the persona reminder
   the host replays into each bot session's model context per context
   window (§7.6).
5. **Command** (v0.5.0) — `pi-bot.cleanupOrphanedTeams` (§7.7).

Everything else (session creation, message delivery, permissions, turn
status, session rename/delete) remains owned by PI-Desktop host-core and
Electron, and is reached through `session/collaboration/*`, `session/rename`,
`session/delete`, `session/open`, and the read-only `session/list`.

## 2. Goals and non-goals

Goals:

- Give tool callers and the panel a single reference for input limits,
  defaults, result shapes, and error codes.
- Make the error-handling rule explicit: plugin-owned failures have stable
  plugin codes; host failures keep their host codes.
- Record the panel channel asymmetries and the user-gesture rule for opening
  a bot session.
- Record known limitations and contract drift so later steps can fix them
  deliberately instead of by accident.

Non-goals:

- Designing a store migration chain (forward-version protection only; no
  older released format exists yet).
- Designing event-driven panel updates or completion notices (step 04).
- Changing core, IPC, or plugin SDK contracts.
- Treating this document as an authoritative spec. Product behaviour remains
  authoritative in `docs/spec/`; this is a design-track snapshot that is
  updated whenever the plugin contract changes.

## 3. Contract sources and precedence

| Layer | Source of truth |
| --- | --- |
| Agent tool names, schemas, risk | [`manifest.json`](../../../examples/plugins/pi-bot/manifest.json) and `pi.agent.registerTool` calls in [`main.js`](../../../examples/plugins/pi-bot/main.js) |
| Input validation, limits, defaults | `main.js` handlers (the schema is advisory to the model) |
| Host collaboration semantics | [`03-plugin-api.md`](../../spec/07-plugins/03-plugin-api.md) session collaboration section, [`packages/shared/src/session-collaboration.ts`](../../../packages/shared/src/session-collaboration.ts), [`crates/host-core/src/session_collaboration/mod.rs`](../../../crates/host-core/src/session_collaboration/mod.rs), [`apps/desktop/electron/main/services/session-collaboration.ts`](../../../apps/desktop/electron/main/services/session-collaboration.ts) |
| Panel bridge and `session/open` rules | `03-plugin-api.md` plugin panel section |
| Plugin data directory | [`11-plugin-storage-isolation.md`](../../spec/07-plugins/11-plugin-storage-isolation.md) |
| Observed regression baseline | [`apps/desktop/test/plugin-pi-bot.test.mjs`](../../../apps/desktop/test/plugin-pi-bot.test.mjs) |

When the model ignores the JSON schema and calls a tool with other values,
the handler checks still decide acceptance. The handler limits in section 5
are therefore the binding input limits.

## 4. Conventions

### 4.1 Tool naming and invocation context

- Tools are declared in the manifest with bare names (`bot_create`, ...) and
  registered in `onLoad` with the same bare names.
- The runtime exposes them to the agent under the plugin namespace
  `plugin_io_github_hyy12345678_pi_bot_<tool>` (for example
  `plugin_io_github_hyy12345678_pi_bot_bot_create`; plugin id
  `io.github.hyy12345678.pi-bot` since v0.5.0, `local.pi-bot` before). The
  panel hint uses the namespaced form; a test ties the skill, README, and
  panel names to `pluginToolName(manifest.id, tool)`.
- Tool execution receives a context with the calling session; the plugin
  relies on `ctx.sessionId` to resolve the lead team. The host injects the
  source session, turn, plugin, and invocation identity; tool arguments
  cannot override them.
- `onLoad` loads the store once (`ensureLoaded`) and registers all eight
  tools. `onUnload` unregisters them, waits for pending writes, and resets
  all in-memory state (store state, degraded-store mode and issue, data file
  path, load promise, name locks, pending-create counters, in-flight
  mutation locks). Calls through a stale tool handle after unload reject
  with `NOT_FOUND` (enforced by the runtime removing the registration).

### 4.2 Lead context and team ownership

- Every tool call resolves the lead session as `ctx.sessionId`. A missing or
  empty session id fails with `INVALID_ARGUMENT`
  (`A session context is required to manage the bot team`).
- If the calling session id equals any recorded bot's `sessionId`, the call
  fails with `PERMISSION_DENIED` (`Only the lead session can manage the bot
  team; bot sessions must do the task they are given.`). This is a plugin
  guard on top of the host's worker-creation refusal.
- A team is the set of bot records whose `ownerSessionId` equals the lead
  session id. Other sessions' bots are invisible to all tools and panel
  channels, even if the bot name or id is known.
- The same session id is never recorded as two bots, and a bot always owns
  exactly one session.

### 4.3 Bot references

`bot` arguments on `bot_update`, `bot_remove`, `bot_send`, `bot_status`,
`bot_result`, and `bot_cancel` accept either the bot id or the bot name:

- Resolution is scoped to the caller's team.
- The id is matched exactly first; otherwise the name is matched
  case-insensitively.
- The reference is trimmed before matching; the trimmed string must be
  1–200 characters.
- An unknown reference fails with `BOT_NOT_FOUND`. The message names the
  known team bots (or says the team is empty), and points to `bot_list`.

### 4.4 Text validation rules

Shared by all string inputs:

- `parseRequiredText`: the raw value must be a string whose raw length is
  within the limit and whose trimmed form is non-empty; the trimmed value is
  used. Length is measured before trimming, so a value longer than the limit
  is rejected even if trimming would shorten it.
- `parseOptionalText`: `undefined` and `null` mean "not provided". A provided
  value must be a string within the limit; after trimming, an empty string
  means "not provided".
- Control characters (`U+0000`–`U+001F`, `U+007F`) are rejected in `name` and
  `role`. Other text fields are not checked for control characters.
- `thinkingLevel` must be one of `off`, `minimal`, `low`, `medium`, `high`,
  `xhigh`, `max` — the shared canonical list.
- Lengths are JavaScript UTF-16 code units (for example, one emoji counts as
  two). The host may count differently for its own bounds.

Input limits:

| Field | Limit | Notes |
| --- | --- | --- |
| `name` | 1–48 | Required on create; no control characters; unique per team, case-insensitive |
| `role` | 1–80 | Required on create; no control characters |
| `persona` | ≤ 4000 | Optional on create; stored verbatim after trim; injected into the bootstrap prompt only |
| `initialTask` (create) / `message` (send) | ≤ 32000 | Optional on create, required on send |
| `modelKey` | ≤ 200 | Optional; `provider/model` string |
| `thinkingLevel` | enum | Optional |
| `idempotencyKey` (send) | ≤ 200 | Optional |
| `bot` | 1–200 | Required where accepted |
| `messageId` | ≤ 200 | Optional on result/cancel |
| `turnId` | ≤ 200 | Optional on result |
| Bot store `id` | ≤ 80 | Generated as `bot-` plus 12 hex characters |

`LIMITS.title = 80` applies to the generated and synced session title (see
5.1 and 5.7), matching the host's 80-character session title bound.

Update validation (`bot_update`):

- `name` and `role` use the create rules (`parseOptionalUpdateText`):
  `undefined`/`null` means "not provided"; a provided value must be a
  non-empty string within the limit; the trimmed value is used; control
  characters are rejected.
- `persona` (`parsePersonaUpdate`): `undefined`/`null` means "not provided";
  otherwise it must be a string of at most 4000 characters (empty allowed).
  The trimmed value is used; an empty string clears the persona.
- `syncSessionTitle` / `deleteSession` (`parseBooleanOption`): `undefined`
  uses the default (`true` / `false`); any non-boolean fails with
  `INVALID_ARGUMENT`.

## 5. Agent tool contracts

All eight tools return `{ ok: true, ... }` on success and **reject** on failure
with an `Error` carrying a `code` property (`fail(code, message)`). A tool
never returns `{ ok: false }`.

Failure mapping uses `hostFailure(error, fallbackCode, prefix)`:

- If the caught error exposes a usable host code (`error.code` or
  `error.errorCode`, non-empty and not `UNKNOWN` / `PLUGIN_API_FAILED`), the
  host error is rethrown unchanged, preserving its code and message.
- Otherwise, the plugin throws its own fallback code with
  `${prefix}: ${message}`.

### 5.1 `bot_create` (risk: medium)

Creates one durable bot session through `session/collaboration/spawn` and
records it in the lead team.

Inputs:

| Field | Requirement |
| --- | --- |
| `name` | Required; rules in section 4.4 |
| `role` | Required; rules in section 4.4 |
| `persona` | Optional; defaults to empty string |
| `initialTask` | Optional |
| `modelKey` | Optional; omitted from the spawn payload when absent |
| `thinkingLevel` | Optional; omitted from the spawn payload when absent |
| `idempotencyKey` | Optional (v0.5.0); ≤ 200 characters after trim, no control characters |

Pre-conditions and side-effect ordering:

1. Ensure the store is loaded, then resolve the lead context.
2. Assert the store is ready (`assertStoreReady`): in a degraded mode, fail
   with the recorded issue code (`BOT_STORE_UNSUPPORTED_VERSION` or
   `BOT_STORE_UNREADABLE`) before any other work. All mutating tools check
   this after the lead-context check.
3. Parse and validate all inputs.
3a. With `idempotencyKey`, the local id is `bot-` + the first 12 hex
    digits of `sha256(ownerSessionId + "\0" + key)`. If a stored record has
    that id: same name, role, persona, and (when given) `modelKey` /
    `thinkingLevel` → return `{ ok: true, bot, replayed: true }` with no
    host call and no `firstDispatch`; otherwise fail
    `BOT_IDEMPOTENCY_CONFLICT`.
4. Reject `BOT_NAME_TAKEN` if an existing team bot has the same lowercased
   name or another create for the same lead and name is in flight.
5. Reject `BOT_LIMIT_REACHED` when the team already has 16 bots, counting
   in-flight creates for the same lead.
6. Take the per-name lock and increment the lead's pending-create counter;
   both are released in `finally` on every outcome.
7. Use the keyed id from 3a, or else generate a random local id
   `bot-<12 hex>`, and call `spawn` with:
   - `task`: bootstrap prompt built from name, role, optional persona,
     fixed working rules, and either `Your first task:` content or a
     confirmation-only prompt;
   - `title`: `name` and `role` joined, capped at 80 characters
     (`sessionTitleFor(name, role)`);
   - `notifyOnCompletion`: always `false`;
   - `idempotencyKey`: `pi-bot:create:<local id>`;
   - `modelKey` / `thinkingLevel` only when provided.

   The input caps keep the bootstrap prompt under the host spawn content
   limit (65,536).
8. A `spawn` rejection goes through `hostFailure` with fallback
   `BOT_SPAWN_FAILED` (prefix `Could not create the bot session`). If the
   response lacks a non-empty string `sessionId` or `messageId`, fail with
   `BOT_SPAWN_FAILED` (`The host did not report the created bot session`).
9. Build the record with `ownerSessionId` = lead session,
   `sessionId` = `delivery.sessionId`, `lastMessageId` =
   `delivery.messageId`, `createdAt` = `updatedAt` = now,
   `lastTaskAt` = now only when `initialTask` was provided,
   `modelKey` = `delivery.modelKey` or the requested value,
   `thinkingLevel` = a valid `delivery.thinkingLevel`, else the requested
   value.
10. Append the record and persist. If persistence fails, remove the record
    from memory and fail with `BOT_PERSIST_FAILED`; the message states that
    the session still exists and, with a key, to retry with the same key
    (the host replays the spawn and the retry records the same session), or
    without one, to pass a key next time. The session is **not** deleted.
11. Return:

```json
{
  "ok": true,
  "bot": { "...": "public bot fields" },
  "firstDispatch": {
    "messageId": "string",
    "status": "queued | running | ...",
    "turnId": "string, optional"
  }
}
```

Notes:

- The host owns the created session. It uses the parent session's project
  path, permission mode (including Auto — the plugin adds no block or
  confirmation, see 03-lifecycle §8), and (when `thinkingLevel` is omitted)
  thinking level. An explicit `thinkingLevel` requires a selected model and is
  validated against the model's enabled levels; unsupported values surface
  as `UNSUPPORTED_THINKING_LEVEL` or `MODEL_NOT_CONFIGURED` without clamping.
- Because `notifyOnCompletion` is always `false`, the first dispatch
  (including `initialTask`) does not send a completion callback to the lead.
- The bootstrap text states the full persona; since v0.4.0 the
  session-context reminder (§7.6) restores it after compaction.
- A keyed retry after a lost response or a failed save gets the original
  session back from the host's spawn ledger. A keyed create after
  `bot_remove` re-attaches the kept session (same key, same bot). A changed
  task text for the same key fails with the host's `IDEMPOTENCY_CONFLICT`;
  a deleted original session fails `NOT_FOUND`.

### 5.2 `bot_list` (risk: low)

Inputs: none (`{}`).

Behaviour: calls `session/collaboration/list` with `{}`. A host failure maps
to `BOT_LIST_FAILED` (prefix `Could not list live sessions`). The response
is joined to the caller's team by `sessionId`; sessions not in the team are
ignored and never exposed.

The collaboration list is a bounded discovery window, not an index: the
host returns at most the 100 most recently updated sessions and skips
sessions whose tool policy is not Agent (`MAX_DISCOVERABLE_SESSIONS`,
`projections.rs::list_scan`). For each team bot the list omits (at most
16), the plugin calls `session/collaboration/status` with
`{ sessionId }`, concurrently:

| Status read | `available` | `live` | `liveError` |
| --- | --- | --- | --- |
| succeeds | `true` | built from the status summary (`title`, `status`, model fields when present; no `updatedAt`) | absent |
| host `NOT_FOUND` | `false` | `null` | absent |
| any other failure | `null` | `null` | `{ code: errorCode(error) \|\| "BOT_STATUS_FAILED", message }` |

A per-bot status failure never fails `bot_list`.

Returns:

```json
{
  "ok": true,
  "bots": [
    {
      "id": "bot-...",
      "name": "Researcher",
      "role": "...",
      "persona": "...",
      "sessionId": "...",
      "createdAt": "ISO timestamp",
      "updatedAt": "ISO timestamp",
      "modelKey": "string, optional",
      "thinkingLevel": "string, optional",
      "lastTaskAt": "ISO timestamp, optional",
      "lastMessageId": "string, optional",
      "live": {
        "title": "string",
        "status": "string",
        "updatedAt": "string",
        "modelKey": "string, optional",
        "providerName": "string, optional",
        "modelName": "string, optional"
      },
      "available": true
    }
  ]
}
```

- `bots` is sorted by `createdAt` string ascending and includes every bot in
  the team.
- `live` comes from the collaboration list item (with `updatedAt`) or, for
  bots outside the list, from the status summary (without `updatedAt`);
  only fields present on the source are included.
- `available` is `true | false | null`: `false` only when the host
  confirmed the session is gone, `null` when it could not be checked. It and
  `liveError` are added only by `bot_list` and are not part of `publicBot`.
- History: v0.2.0 set `available = live !== null` from the collaboration
  list alone, so a live bot outside the discovery window was reported
  `available: false` and the skill told the lead to remove it. v0.3.0
  fixed this ([04-team-ui.md](04-team-ui.md) §4.10).
- Host-only fields (`createdBySession`, `createdSessions`, previews,
  project paths, transcripts) are never forwarded.

### 5.3 `bot_send` (risk: medium)

Sends a task or message to one team bot through
`session/collaboration/send`.

Inputs:

| Field | Requirement | Default |
| --- | --- | --- |
| `bot` | Required; bot reference | — |
| `message` | Required; ≤ 32000 after trim | — |
| `kind` | `task` or `message` | `task` |
| `delivery` | `queue` or `immediate` | `queue` |
| `notifyOnCompletion` | Boolean | `true` for `kind: "task"`, `false` for `kind: "message"` |
| `idempotencyKey` | Optional string ≤ 200; empty after trim means omitted | none |

The plugin always sends an explicit `notifyOnCompletion` boolean and always
includes `delivery` in the host payload. Invalid `kind`, `delivery`, or
non-boolean `notifyOnCompletion` fail with `INVALID_ARGUMENT` before any host
call.

Host mapping and failure behaviour:

- A host rejection maps through `hostFailure` with fallback `BOT_SEND_FAILED`
  (prefix `Could not send to bot "<name>"`). Host codes such as
  `IDEMPOTENCY_CONFLICT`, `AGENT_BUSY`, `PERMISSION_DENIED`,
  `INVALID_ARGUMENT`, or `NOT_FOUND` are passed through.
- On failure, no bookkeeping changes: `updatedAt`, `lastMessageId`, and
  `lastTaskAt` stay as they were before the call.
- On success, `updatedAt` becomes now, `lastMessageId` becomes
  `sent.messageId` when non-empty, and `lastTaskAt` becomes now only when
  `kind === "task"`.
- Persistence failure after a successful send does **not** fail the call and
  does **not** roll back the bookkeeping in memory. The result gets a
  `warning` string
  (`The message was sent, but updating the bot team store failed: ...`), and
  the failure is logged.

Returns:

```json
{
  "ok": true,
  "bot": { "...": "public bot fields, updated" },
  "delivery": {
    "messageId": "string",
    "status": "queued | running | ...",
    "turnId": "string, optional"
  },
  "warning": "string, optional, only when persistence failed"
}
```

Delivery and callback semantics:

- `queue` (default) uses the host's normal ordered delivery. `immediate` asks
  the host to promote the message ahead of queued work (Electron service
  handling; see section 9).
- The host rejects sends to the source session itself and refuses optional
  `delivery` on `spawn`.
- For `notifyOnCompletion: true`, the host emits a completion callback to the
  source session at most once after the target turn settles. The callback is
  host-owned; bots sending work to each other cannot create unbounded
  callback chains (callbacks do not trigger new callbacks).

### 5.4 `bot_status` (risk: low)

Inputs: `bot` (required, bot reference).

Calls `session/collaboration/status` with `{ sessionId: bot.sessionId }`
and returns the host summary unchanged:

```json
{ "ok": true, "bot": { "...": "public bot fields" }, "status": { "...": "host SessionCollaborationSummary" } }
```

A host failure maps to `BOT_STATUS_FAILED` (prefix
`Could not read status for bot "<name>"`); host codes pass through. The
plugin adds no polling, caching, or transformation of `status`.

### 5.5 `bot_result` (risk: low)

Inputs: `bot` (required, bot reference), `messageId` (optional, ≤ 200),
`turnId` (optional, ≤ 200). Empty-after-trim optional values are omitted.

Calls `session/collaboration/result` with
`{ sessionId, messageId?, turnId? }` and returns:

```json
{ "ok": true, "bot": { "...": "public bot fields" }, "result": { "...": "host result payload" } }
```

A host failure maps to `BOT_RESULT_FAILED` (prefix
`Could not read result for bot "<name>"`); host codes pass through.

### 5.6 `bot_cancel` (risk: medium)

Inputs: `bot` (required, bot reference), `messageId` (optional, ≤ 200).

Calls `session/collaboration/cancel` with `{ sessionId, messageId? }` and
returns:

```json
{ "ok": true, "bot": { "...": "public bot fields" }, "cancel": { "...": "host cancel payload" } }
```

A host failure maps to `BOT_CANCEL_FAILED` (prefix
`Could not cancel work for bot "<name>"`); host codes pass through. Cancel stops work
but keeps the bot session and the team record; removing the record is
`bot_remove` (5.8).

### 5.7 `bot_update` (risk: medium)

Changes a bot's team identity (`name`, `role`, `persona`) in the store and,
by default, renames its host session title to match. Metadata only: it does
not message the bot and does not change its session, model, or permissions.
Since v0.4.0 the new identity reaches the bot's model context at its next
context window through the session-context reminder (§7.6); the lead uses
`bot_send` when the bot must act on it immediately.

Inputs:

| Field | Requirement | Default |
| --- | --- | --- |
| `bot` | Required; bot reference | — |
| `name` | Optional; `parseOptionalUpdateText`, 1–48 after trim, no control characters | unchanged |
| `role` | Optional; `parseOptionalUpdateText`, 1–80 after trim, no control characters | unchanged |
| `persona` | Optional; `parsePersonaUpdate`, ≤ 4000, empty string clears | unchanged |
| `syncSessionTitle` | Boolean | `true` |

At least one of `name`, `role`, `persona` is required; otherwise fail
`INVALID_ARGUMENT` (`Provide at least one of: name, role, persona`).

Behaviour and side-effect ordering:

1. Ensure loaded, resolve lead context, assert store ready.
2. Parse all inputs, then find the bot (`BOT_NOT_FOUND` if absent).
3. Compute the next values. If nothing changes, return
   `{ ok: true, bot, changed: false, titleSynced: false }` without any host
   call or store write.
4. If the name changes, reject `BOT_NAME_TAKEN` when another bot in the team
   has the same lowercased name or a concurrent create holds it. A
   case-only change of the same bot's name is allowed.
5. Lock the bot (`BOT_BUSY` if an update or remove is already in flight for
   it) and reserve the new lowercased name against concurrent creates; both
   are released in `finally`.
6. If `name` or `role` changed and `syncSessionTitle` is true, call
   `session/rename` with `[bot.sessionId, sessionTitleFor(nextName, nextRole)]`
   (`name · role` capped at 80).
   - A thrown host error maps through `hostFailure` with fallback
     `BOT_RENAME_FAILED` (prefix `Could not rename the session for bot
     "<name>"`); host codes pass through.
   - A response other than `{ ok: true }` fails with
     `BOT_SESSION_MISSING` (`The bot's session no longer exists; call
     bot_remove to clean up this team record, or retry bot_update with
     syncSessionTitle:false to update metadata only.`).
7. Apply the fields in memory, set `updatedAt` to now, and persist.
   - On persist failure, restore the previous fields and `updatedAt`. If a
     rename had succeeded, attempt a best-effort compensating rename back to
     the previous title; the `BOT_PERSIST_FAILED` message states whether the
     title was restored, could not be restored, or was not changed.
8. Return:

```json
{ "ok": true, "bot": { "...": "public bot fields" }, "changed": true, "titleSynced": true }
```

`titleSynced` is true only when a rename call succeeded in this call.
`changed` is false only for the no-op path.

### 5.8 `bot_remove` (risk: high)

Removes a bot from the caller's team roster. By default the host session is
kept; `deleteSession: true` also permanently deletes it through the host's
dangerous `session/delete` operation, which requires the user's confirmation.

Inputs:

| Field | Requirement | Default |
| --- | --- | --- |
| `bot` | Required; bot reference | — |
| `deleteSession` | Boolean | `false` |

Behaviour and side-effect ordering:

1. Ensure loaded, resolve lead context, assert store ready.
2. Parse inputs, then find the bot (`BOT_NOT_FOUND` if absent).
3. Lock the bot (`BOT_BUSY` if an update or remove is already in flight).
4. Check that the bot is not working: call `session/collaboration/status`
   with `{ sessionId }`. `running`, `queued`, or `waiting_permission` fails
   `BOT_RUNNING` (`Bot "<name>" is still working (<status>). Stop it with
   bot_cancel or from the team panel, then remove it.`). Host `NOT_FOUND`
   continues (missing-session cleanup). Any other failure maps through
   `hostFailure` with fallback `BOT_STATUS_FAILED` (prefix `Could not check
   whether bot "<name>" is working`). The record is kept on every failure.
5. When `deleteSession` is true, call `session/delete` with
   `[bot.sessionId]` and `confirm: true`; the host then asks the user (the
   plugin never sets `offerSession`; `session/delete` is not rememberable).
   - A thrown error maps through `hostFailure` with fallback
     `BOT_DELETE_FAILED` (prefix `Could not delete the session for bot
     "<name>"`). Host codes such as `PERMISSION_DENIED` (user declined) or
     `AGENT_BUSY` (session running; call `bot_cancel` first) pass through
     and the record is kept.
   - The outcome is confirmed before removal: `{ ok: true }` → `"deleted"`,
     `{ ok: false }` → `"already-missing"` (session already gone), any other
     response → `BOT_DELETE_FAILED` (`The host did not confirm deleting the
     bot session`). The record is kept on failure.
6. Remove the record from memory and persist (shared `removeRecord`
   helper; the caller holds the lock). On persist failure, re-insert the
   record at its original index and fail with `BOT_PERSIST_FAILED`. If the
   session was already deleted, the message adds that the session is gone
   and repeating `bot_remove` clears the record.
7. Return:

```json
{ "ok": true, "removed": { "...": "public bot fields" }, "sessionOutcome": "kept | deleted | already-missing" }
```

Removing the record frees the bot's name and team slot immediately. A bot
session that is missing from the host does not block removal: the status
read reports `NOT_FOUND` and, without `deleteSession`, no other host call is
made. The host's own `AGENT_BUSY` refusal of `session/delete` remains a
second layer for a bot that starts working after the status read.

Removal cannot be undone by the plugin: records bind to sessions only by
exact id and no tool re-adopts an existing session, so the persona and the
team link are lost even when the session is kept.

### 5.9 Public bot shape

`publicBot(bot)` is the single projection used by every tool result and by
the panel:

```json
{
  "id": "bot-...",
  "name": "...",
  "role": "...",
  "persona": "...",
  "sessionId": "...",
  "createdAt": "ISO timestamp",
  "updatedAt": "ISO timestamp",
  "modelKey": "optional",
  "thinkingLevel": "optional",
  "lastTaskAt": "optional",
  "lastMessageId": "optional"
}
```

`ownerSessionId` is internal and never returned. `bot_list` entries add
`live`, `available`, and optional `liveError`; other tools return the plain
shape.

### 5.10 Store readiness guard on tools

Every tool handler calls `assertStoreReady()` after `requireLeadContext`.
If the store loaded in a degraded mode, the tool rejects with the recorded
issue (`BOT_STORE_UNSUPPORTED_VERSION` or `BOT_STORE_UNREADABLE`) before
validating arguments or calling the host. Degraded modes expose no team: the
plugin never overwrites the file and never works from an empty in-memory
team while the real file exists on disk.

Argument validation order is unchanged: inputs are parsed before the bot
reference is resolved, so an invalid argument for an unknown bot still fails
with `INVALID_ARGUMENT`.

## 6. Error contract

### 6.1 Plugin-owned codes

| Code | Raised when | Applies to |
| --- | --- | --- |
| `INVALID_ARGUMENT` | Missing lead context; malformed, too long, or empty input; invalid enum or boolean; control characters in name/role; `bot_update` with no updatable field | All tools; panel input validation |
| `PERMISSION_DENIED` | Caller session is a recorded bot session | All tools |
| `BOT_NOT_FOUND` | Bot reference not in the caller's team; panel open/stop/remove target mismatch | update, remove, send, status, result, cancel; panel |
| `BOT_NAME_TAKEN` | Name already used in the team, or a concurrent create holds the same name for the same lead | create, update |
| `BOT_BUSY` | An update or remove is already in flight for this bot | update, remove; panel remove |
| `BOT_RUNNING` | The bot's collaboration status is `running`, `queued`, or `waiting_permission` | remove; panel remove |
| `BOT_LIMIT_REACHED` | Team has 16 bots, including in-flight creates | create |
| `BOT_IDEMPOTENCY_CONFLICT` | `idempotencyKey` already created a bot in this team with different settings | create |
| `BOT_SPAWN_FAILED` | Spawn rejected without a usable host code, or host response is malformed | create |
| `BOT_RENAME_FAILED` | `session/rename` failed without a usable host code | update |
| `BOT_SESSION_MISSING` | `session/rename` reported the bot session no longer exists (`ok` not true) | update |
| `BOT_DELETE_FAILED` | `session/delete` failed without a usable host code, or returned an unrecognised response | remove |
| `BOT_PERSIST_FAILED` | Store write failed after the in-memory mutation (record rolled back; for update also the previous title restored when possible) | create, update, remove; panel remove |
| `BOT_STORE_UNSUPPORTED_VERSION` | Store file has a `version` newer than this build (`version > 1`) | All tools; all panel channels |
| `BOT_STORE_UNREADABLE` | Store file could not be read or loaded, or has an unsupported older format | All tools; all panel channels |
| `BOT_LIST_FAILED` | Host list failed without a usable host code | list |
| `BOT_SEND_FAILED` | Host send failed without a usable host code | send |
| `BOT_STATUS_FAILED` | Host status failed without a usable host code | status; remove working check; `bot_list` `liveError` fallback; panel roster entry fallback; panel remove |
| `BOT_RESULT_FAILED` | Host result failed without a usable host code | result |
| `BOT_CANCEL_FAILED` | Host cancel failed without a usable host code | cancel; panel stop fallback |
| `BOT_STALE_SESSION` | Panel's session id is not the active session, or no active session is readable | panel roster, panel stop, panel remove |
| `NOT_FOUND` | Unknown panel channel | panel |
| `BOT_FAILED` | Unexpected panel error without a usable code | panel |

### 6.2 Host codes passed through

The plugin does not redefine host errors. When a host call rejects with a
usable code, that code and message surface unchanged. Codes currently
relevant to the plugin from the host, Electron service, and tests include:

`INVALID_ARGUMENT`, `PERMISSION_DENIED`, `NOT_FOUND`, `MODEL_NOT_CONFIGURED`,
`UNSUPPORTED_THINKING_LEVEL`, `LIMIT_EXCEEDED`, `AGENT_BUSY`,
`IDEMPOTENCY_CONFLICT`, `SESSION_NOT_RUNNING`, `HOST_UNAVAILABLE`,
`NOT_RUNNING`, `CONFIRMATION_REQUIRED`.

For `session/delete`, the host's consent layer returns `PERMISSION_DENIED`
when the user declines, and the session service returns `AGENT_BUSY` for a
running session and `INVALID_ARGUMENT` for a native-pi session.

Exception (v0.5.0): a `spawn` rejected with `MODEL_NOT_CONFIGURED` keeps
the code but `bot_create` replaces the message with the action the user must
take (enable "Available for AI delegation" in a model's Advanced settings,
or fix `modelKey`) and appends the host message. The lead sees only the
message (§6.3), and in a real-app run it otherwise guessed model keys.

The generic codes `UNKNOWN` and `PLUGIN_API_FAILED` are treated as "no
usable host code"; they are replaced by the plugin fallback so the lead gets
an actionable code.

### 6.3 Projection into the agent tool result

Inside the plugin, errors are `Error` objects with a `.code` property. The
Electron runtime executes plugin tools via `tool.execute(...)` and, on a
thrown error, reports a failed tool execution whose `errorCode` preserves
`PERMISSION_DENIED` and `TOOL_ABORTED` and maps every other code to
`TOOL_FAILED`; the error message is carried in the tool error content (see
`apps/desktop/electron/main/runtime/host.ts`).

Consequences:

- The stable plugin and host codes are observable in the plugin's own return
  paths (panel), in tests, and in logs; the lead agent sees the message text
  and, for permission failures, the preserved code.
- Error messages must therefore stay self-explanatory for the lead agent,
  naming the entity and the next action, rather than relying on a code alone.

## 7. Team panel protocol

The panel entry is `views/team.html` (sidebar placement, session scope).
The plugin implements `onPanelInvoke(channel, payload)`. The panel obtains its
team session id from the page URL (`piSessionId`), calls
`window.pluginBridge.invoke(channel, payload)`, and receives either a result
envelope or, if the bridge itself fails, a rejected promise that the page
catches and renders with the generic failure text.

Common envelopes produced by the plugin:

- Success: `{ ok: true, ... }`.
- Failure: `{ ok: false, code, message }` (`panelFail`).

`onPanelInvoke` wraps every channel in `try/catch` and converts exceptions to
`{ ok: false, code: errorCode(error) || "BOT_FAILED", message }`. Unknown
channels return `{ ok: false, code: "NOT_FOUND", message: "Unknown panel
channel: <channel>" }`; this check runs after built-in channels, which the
host handles before `onPanelInvoke`.

### 7.1 `pi-bot.roster`

- Payload: `{ sessionId, refresh? }` — `sessionId` is the **lead/owner**
  session id; `refresh: true` (sent only by the Refresh button) bypasses the
  permission-mode cache.
- Behaviour:
  1. Trim and require `sessionId`; otherwise fail `INVALID_ARGUMENT`
     (`sessionId is required`).
  2. Ensure the store is loaded.
  3. Read the active session via `pi.session.getActive()`. If the active
     session id differs from `sessionId`, fail `BOT_STALE_SESSION`
     (`This team panel belongs to a session that is no longer active.`). If
     the active session cannot be read (invalid response or exception), it
     is treated as `null`, so the panel shows the stale-session state.
  4. If the store is in a degraded mode, fail with the recorded issue code
     (`BOT_STORE_UNSUPPORTED_VERSION` or `BOT_STORE_UNREADABLE`).
  5. Take the team's bots sorted by `createdAt` ascending, capped at 16
     (`MAX_ROSTER_ENTRIES` equals `MAX_BOTS_PER_OWNER`).
  6. Query `status` for each bot concurrently. A per-bot status failure
     does not fail the roster; that entry gets `status: null` and
     `error: { code, message }`. A missing session reports host
     `NOT_FOUND`.
  7. In parallel, read stored permission modes with one
     `session/list` call (`args: []`, read operation, no consent), cached
     in the plugin process for 60 seconds. The cache is bypassed by
     `refresh: true` and by any roster bot created after the cached read
     that is missing from it. A failed read clears the cache and yields
     `null` labels; it never fails the roster. Each entry gets
     `permissionMode`: the bot session's stored mode matched by
     `session.id`, or `null`.
- Result:

```json
{
  "ok": true,
  "sessionId": "lead session id",
  "total": 2,
  "bots": [
    { "bot": { "...": "public bot fields" }, "status": { "...": "host summary" }, "permissionMode": "inherit" },
    { "bot": { "...": "public bot fields" }, "status": null, "error": { "code": "NOT_FOUND", "message": "..." }, "permissionMode": null }
  ]
}
```

- `total` is the full team size. The roster cap equals the team cap, so
  `bots` holds every bot unless a store was edited outside the plugin.
  `bots` order is `createdAt` ascending over the stored strings.
- `permissionMode` is the stored value (`inherit`, `ask`, `accept-edits`,
  `auto`, or a future host value). Spawn copies the lead's stored mode
  once; later changes in the bot session are reflected after the cache
  expires. `inherit` means the app default at check time, not the lead's
  current mode. The label never claims the effective mode.

### 7.2 `pi-bot.open-session`

- Payload: `{ sessionId, ownerSessionId }` — `sessionId` is the **bot's**
  session id; `ownerSessionId` is the lead session id the panel belongs to.
- Behaviour:
  1. Trim and require both fields; otherwise fail `INVALID_ARGUMENT`
     (`sessionId and ownerSessionId are required`).
  2. If the store is in a degraded mode, return
     `Promise.resolve(panelFail(issue.code, issue.message))`.
  3. Find a stored bot record whose `sessionId` and `ownerSessionId` both
     match. Otherwise fail `BOT_NOT_FOUND`
     (`This bot is not part of the given team.`). This lookup reads the
     in-memory store loaded at activation and does not call `ensureLoaded`
     itself.
  4. Synchronously return the promise of
     `pi.desktop.invoke({ operation: "session/open", args: [bot.sessionId] })`.

- Success result is the host `session/open` result passed through unchanged;
  the plugin does not wrap it in its own `{ ok, bot }` shape.
- `session/open` is a reviewed explicit-navigation operation. It requires a
  trusted UI gesture, so the host call must be started synchronously in the
  handler before yielding; asynchronous follow-up navigation only opens in
  the background. The panel invokes this channel directly from the click
  handler.
- If the host rejects the invoke, `onPanelInvoke`'s catch converts it to
  `{ ok: false, code: errorCode(error) || "BOT_FAILED", message }`. The page
  treats a response with `ok === false` as failure and shows the message.
- On success the host restores and focuses the main window and emits one
  selection event.

### 7.3 `pi-bot.stop`

- Payload: `{ sessionId }` — here `sessionId` is the **bot's** session id
  (not the lead session). This asymmetry with `pi-bot.roster` is current
  behaviour and must be kept consistent in future panel code.
- Behaviour:
  1. Trim and require `sessionId`; otherwise fail `INVALID_ARGUMENT`
     (`sessionId is required`).
  2. Ensure the store is loaded.
  3. Read the active session. If none can be read, fail `BOT_STALE_SESSION`
     (`No active session to stop a bot for.`).
  4. If the store is in a degraded mode, fail with the recorded issue code.
  5. Find the stored bot whose `sessionId` matches the payload and whose
     `ownerSessionId` equals the active session. Otherwise fail
     `BOT_NOT_FOUND`
     (`This bot is not part of the active session's team.`).
  6. Call `session/collaboration/cancel` with `{ sessionId: bot.sessionId }`
     (no `messageId`, so the running task is targeted).
- Result: `{ ok: true, cancel: <host cancel payload> }`. A host failure
  returns `{ ok: false, code: errorCode(error) || "BOT_CANCEL_FAILED",
  message }`.
- The bot session and record are kept.

### 7.4 `pi-bot.remove`

- Payload: `{ sessionId, ownerSessionId }`, the same shape as
  `pi-bot.open-session`: `sessionId` is the **bot's** session id,
  `ownerSessionId` the panel's lead session id.
- Behaviour:
  1. Trim and require both fields; otherwise fail `INVALID_ARGUMENT`
     (`sessionId and ownerSessionId are required`).
  2. Ensure the store is loaded.
  3. Read the active session. If it is not `ownerSessionId` (including an
     unreadable active session), fail `BOT_STALE_SESSION` (`This team panel
     belongs to a session that is no longer active.`).
  4. If the store is in a degraded mode, fail with the recorded issue code.
  5. Find the stored bot whose `sessionId` and `ownerSessionId` both match;
     otherwise fail `BOT_NOT_FOUND` (`This bot is not part of the given
     team.`). Steps 1–5 make no host call.
  6. Lock the bot (`BOT_BUSY` if held).
  7. Run the same working check as `bot_remove` (§5.8 step 4): `BOT_RUNNING`
     for a working bot, continue on host `NOT_FOUND`, otherwise pass the
     host code through (`BOT_STATUS_FAILED` fallback).
  8. Remove the record with the shared `removeRecord` helper; on persist
     failure the record is restored and the channel fails
     `BOT_PERSIST_FAILED` (`Could not remove bot "<name>" from the team
     (...)`).
- Result: `{ ok: true, removed: <public bot>, sessionOutcome: "kept" }`.
- The bot session is never deleted or changed and no consent is asked.
  Session deletion stays on `bot_remove { deleteSession: true }`.

### 7.5 Panel behaviour around the contract

- The page refreshes the roster on load and by a 15-second polling timer
  while visible, on `session:turnEnded` (400 ms), `session:activated`
  (250 ms), and `visibilitychange` (100 ms), and 400 ms after stop and
  remove. Open does not refresh by itself; the activation event does. The
  Refresh button sends `refresh: true`. `pagehide` clears the polling,
  debounce, and confirmation timers. Stale in-flight roster responses are
  discarded by a sequence counter.
- States: no `piSessionId` → "not bound"; `BOT_STALE_SESSION` → the
  localized stale-session text; `BOT_STORE_UNSUPPORTED_VERSION` /
  `BOT_STORE_UNREADABLE` → "Team data unavailable" with a code-specific
  hint and no cards; other failures → the response message or the generic
  failure text; then loading, empty, and cards.
- Cards: a missing session (`status: null` and `error.code ===
  "NOT_FOUND"`) shows a "Session unavailable" badge and hint, with Open and
  Stop disabled and Remove enabled. A known `permissionMode` shows a muted
  label using the app's `chat.permission*` copy (Default / Ask every time /
  Accept edits / Auto; 跟随默认 / 每次询问 / 允许编辑 / 全自动); unknown or
  `null` shows no label.
- Remove is two-step: the first click turns the button into "Confirm
  remove" for 5 seconds and focuses it (focus survives re-renders); a
  second click sends `pi-bot.remove`. Arming another card, open, stop, the timeout, or a
  refresh that no longer lists the bot or shows it working cancels the
  confirmation. Remove is disabled while the card's status is `running`,
  `queued`, or `waiting_permission`. `BOT_RUNNING` shows "Stop the bot
  before removing it."; success shows that the session is kept as a normal
  session.
- A `response.ok === false` from open, stop, or remove is shown as a
  notice; any other truthy value is treated as success.
- Language: the inline `STRINGS` dictionary has `en` and `zh` entries; any
  `zh*` locale selects `zh`. The page starts from `navigator.language`,
  then follows `app.getAppearance().locale` and `appearance:changed`. There
  is no `localStorage` language key and no picker.

### 7.6 Session context: `onSessionContext` (v0.4.0)

Not a panel channel; a host hook. Declared by `contributes.sessionContext:
true` and the `agent.modelContext` permission.

- Registration: `onLoad` calls `pi.agent.setSessionContext("pi-bot.persona.v1")`
  when the function exists; a failure is logged and tools keep working.
  The key is constant and never cleared on unload, so restarts reuse saved
  snapshots; its suffix changes only with the reminder's format or scope.
- Input: `{ sessionId, turnId, projectId?, modelKey?, reason }` with
  `reason: "initial" | "after_compaction"`; `{ signal }`.
- Behaviour: `await ensureLoaded()`; return nothing when the store is
  degraded, the signal is aborted, or `sessionId` is not a stored bot's
  session. Otherwise return `{ text }`:
  - a fixed header, `You are "<name>", ...`, `Your role: <role>`;
  - `Standing instructions from the lead:` plus the persona, only when the
    persona is non-empty;
  - the fixed team rules line.
- Bound: at most 4,000 UTF-8 bytes (host cap 4,096). Only the persona is
  truncated, at a code-point boundary, ending with `… [persona truncated;
  the full text is in this session's first message]`.
- Host handling (not plugin-owned): asked once per session context window,
  250 ms deadline, at most eight providers, snapshot persisted and replayed
  on restore, delivered as `<plugin-context source="io.github.hyy12345678.pi-bot"
  trust="untrusted">` on the outgoing user message
  ([05-persona-memory.md](05-persona-memory.md) §4).

### 7.7 Command: `pi-bot.cleanupOrphanedTeams` (v0.5.0)

Registered with `pi.commands.register` in `onLoad` (title localized from
`pi.app.getLocale()`), unregistered in `onUnload`. Running it:

1. Ensures the store is loaded; a degraded store shows a warning toast and
   removes nothing.
2. Reads `session/collaboration/status` for each distinct
   `ownerSessionId`, eight at a time. Host `NOT_FOUND` marks the team
   orphaned; success or any other failure keeps it (counted as skipped).
3. Skips orphaned teams with an in-flight create or a bot under a mutation
   lock (counted as skipped) and locks the rest.
4. Removes their records and persists once; on failure, restores all of
   them and shows an error toast.
5. Shows one toast: removed bots and teams (bot sessions kept), or nothing
   found, plus the skipped count.

No session is deleted or changed. The command is the only path that
removes records the user did not target one by one.

## 8. Store format, recovery, and consistency

Location: `<desktopDataDir>/plugins/data/io.github.hyy12345678.pi-bot/bots.json`
(`local.pi-bot` before v0.5.0; plugin data
directory per the storage isolation spec). Written with `JSON.stringify`
pretty-printed (2 spaces).

Format:

```json
{
  "version": 1,
  "bots": [
    {
      "id": "bot-...",
      "name": "...",
      "role": "...",
      "persona": "...",
      "ownerSessionId": "...",
      "sessionId": "...",
      "createdAt": "...",
      "updatedAt": "...",
      "modelKey": "...",
      "thinkingLevel": "high",
      "lastTaskAt": "...",
      "lastMessageId": "..."
    }
  ]
}
```

Load and recovery rules (v0.2 introduces store modes; the load starts in
`ready`):

- Missing file (`ENOENT`): empty team, `ready`.
- Unreadable file (any other read error) or a failure inside the loader:
  degraded mode `unavailable` with `BOT_STORE_UNREADABLE`; the file is left
  untouched and every tool and panel channel reports the issue.
- Invalid JSON, a non-object root, a non-array `bots`, or a `version` that
  is not a positive integer: the file is renamed to
  `bots.json.corrupt-<timestamp>` (best effort) and the team starts empty in
  `ready` mode.
- `version > STORE_VERSION` (a newer plugin version wrote the file):
  degraded mode `readonly-newer` with `BOT_STORE_UNSUPPORTED_VERSION`, the
  message states which store version was found and which this build reads,
  and the file is left unchanged (no backup, no write).
- `version < STORE_VERSION` with a positive version: no released older
  format exists while `STORE_VERSION` is 1, so the plugin does not migrate:
  degraded mode `unavailable` with `BOT_STORE_UNREADABLE` and the file is
  left unchanged. A format bump adds its pure migration step here first.
- Current version: each record is sanitized independently; an invalid
  record is dropped without invalidating the others. A valid record needs
  bounded non-empty `id` (≤ 80, trimmed), `name` (≤ 48, no control
  characters), `role` (≤ 80, no control characters), and bounded
  `ownerSessionId` / `sessionId` (≤ 200); `persona`, when present, must be
  a string. Strings are trimmed; `persona` is truncated to 4000 characters.
- Optional fields are kept only when valid: `modelKey` (≤ 200, trimmed),
  `thinkingLevel` (canonical enum), `lastTaskAt` (≤ 64), `lastMessageId`
  (≤ 200, trimmed).
- Missing or invalid `createdAt` / `updatedAt` are replaced with the load
  time.
- Records are deduplicated by `id` and by `sessionId`, keeping the first
  occurrence in file order.

Degraded modes:

- `ready` is the only mode that reads the team and writes the file.
- `readonly-newer` and `unavailable` both hold no team in memory (the
  in-memory team is reset to empty), record an issue `{ code, message }`,
  log it once, and block every tool (`assertStoreReady`) and panel channel
  that needs the team. The file is never written, renamed, or backed up in a
  degraded mode.
- `persist()` re-checks the mode inside the write and rejects with the
  recorded issue if it is no longer `ready`.

Write rules:

- All writes are serialized through a promise chain. **The team snapshot is
  taken at write time, inside the serialized chain**, not when `persist()` is
  called, so a later queued write cannot persist state that a failed earlier
  write has already rolled back.
- Each write writes the snapshot to a temp file `bots.json.tmp-<8 hex>` and
  renames it over `bots.json`; a failed write removes its temp file and
  rejects. The chain continues after a failure (`writeChain` is reset to a
  fulfilled promise); the failing write still rejects to its caller.
- The load runs once per activation (`ensureLoaded`); a load failure is
  logged and enters the `unavailable` degraded mode.
- `bot_create`, `bot_update`, and `bot_remove` roll back their in-memory
  change on write failure and fail with `BOT_PERSIST_FAILED`; `bot_update`
  also attempts the compensating title rename (5.7). A failed write after
  `bot_send` keeps the in-memory booking and returns a warning.
- Unload waits for pending writes before clearing state; a write failure
  during unload is swallowed after logging (the failure was already reported
  to the caller that triggered the write).

## 9. Idempotency and delivery semantics

### 9.1 Idempotency

- **Create**: without `idempotencyKey` the plugin generates a fresh local
  id per call, so a retry creates a new bot session. With a key (v0.5.0)
  the local id, and so the host key `pi-bot:create:<id>`, is derived from
  the lead session and the key: a stored record is replayed by the plugin,
  and a missing record (lost response, failed save, removed bot) is
  recovered from the host's spawn ledger (§5.1 step 3a and notes).
- **Send**: the caller may pass `idempotencyKey`. The plugin forwards it
  unchanged when non-empty. Under the same plugin and source session, the
  host returns the existing message for a repeated key with the same target,
  content, kind, and notify flag, and returns `IDEMPOTENCY_CONFLICT` when
  those differ. The host's conflict comparison does not include `delivery`;
  a retry that only changes `delivery` is treated as the same send.
- **Other tools**: status, result, list, cancel, update, and remove are
  reads or direct host actions with no plugin-level deduplication. `update`
  and `remove` are guarded by the per-bot mutation lock (`BOT_BUSY`); a
  retry after the operation finishes re-evaluates the stored state (an
  update with identical values returns `changed: false`, a remove after a
  persisted removal returns `BOT_NOT_FOUND`).

### 9.2 Delivery

- `kind: "task"` is dispatched to the bot session as a task; `kind:
  "message"` is a plain message. Both default to `notifyOnCompletion` true
  for tasks and false for messages.
- `delivery: "queue"` (default) lets the host schedule the message in order.
  `delivery: "immediate"` requests the Electron collaboration service to
  promote the dispatch; per the service, both modes run a busy target at its
  next turn boundary, and an already-started turn or a lost queue race is not
  an error.
- `spawn` never uses `delivery` (the plugin does not send it; the host
  rejects it on spawn). `spawn` always sets `notifyOnCompletion: false`.
- Completion callbacks: a dispatch with `notifyOnCompletion: true` causes
  the host to deliver a host-owned `completion` message to the source
  session at most once after the target turn settles (including an
  `interrupted` callback after restart). Completion messages do not trigger
  further callbacks and do not create new worker sessions.

## 10. Host operation mapping

| Plugin entry point | Host operation | Payload sent | Result handling |
| --- | --- | --- | --- |
| `bot_create` | `session/collaboration/spawn` | `task`, `title`, `notifyOnCompletion: false`, `idempotencyKey`, optional `modelKey`, optional `thinkingLevel` | Requires `sessionId` and `messageId`; reads `status`, `turnId?`, `modelKey?`, `thinkingLevel?`; wraps into `firstDispatch` |
| `bot_list` | `session/collaboration/list`, then `session/collaboration/status` per team bot the list omits | `{}`; `{ sessionId }` | Indexes `sessions` by `sessionId`; exposes a bounded `live` view; status fallback sets `available` `true` / `false` (`NOT_FOUND`) / `null` + `liveError` |
| `bot_send` | `session/collaboration/send` | `sessionId`, `content`, `kind`, `notifyOnCompletion`, `delivery`, optional `idempotencyKey` | Reads `messageId`, `status`, `turnId?` |
| `bot_status` | `session/collaboration/status` | `sessionId` | Returned unchanged as `status` |
| `bot_result` | `session/collaboration/result` | `sessionId`, optional `messageId`, optional `turnId` | Returned unchanged as `result` |
| `bot_cancel` | `session/collaboration/cancel` | `sessionId`, optional `messageId` | Returned unchanged as `cancel` |
| `bot_update` | `session/rename` (only when name/role changed and `syncSessionTitle` is true) | `[bot.sessionId, sessionTitleFor(nextName, nextRole)]` | `{ ok: true }` → `titleSynced: true`; `{ ok: false }` → `BOT_SESSION_MISSING`; other → `BOT_RENAME_FAILED`; thrown error → `hostFailure(error, "BOT_RENAME_FAILED", ...)` |
| `bot_remove` | `session/collaboration/status` (working check), then `session/delete` (only when `deleteSession: true`), with top-level `confirm: true` | `{ sessionId }`; `[bot.sessionId]` | working status → `BOT_RUNNING`; `NOT_FOUND` → continue; then for delete: `{ ok: true }` → `"deleted"`; `{ ok: false }` → `"already-missing"`; other → `BOT_DELETE_FAILED`; thrown error → `hostFailure(error, "BOT_DELETE_FAILED", ...)`; consent decline → `PERMISSION_DENIED`; running bot → `AGENT_BUSY` |
| `pi-bot.roster` | `session/collaboration/status` per bot; `session/list` (cached 60 s) | `sessionId`; `[]` | Per-entry `status` or `error`; `permissionMode` joined by `session.id` or `null` |
| `pi-bot.open-session` | `session/open` | `[bot.sessionId]` | Host result returned directly |
| `pi-bot.stop` | `session/collaboration/cancel` | `sessionId` (no message id) | Returned as `cancel` |
| `pi-bot.remove` | `session/collaboration/status` (working check) | `{ sessionId }` | working status → `BOT_RUNNING`; `NOT_FOUND` → continue; no session mutation |
| `onLoad` | `agent.setSessionContext` (plugin host API) | `"pi-bot.persona.v1"` | `{ ok: true }`; failure logged, tools unaffected |
| `onSessionContext` | host calls `agent.sessionContext` | `{ sessionId, turnId, reason, ... }` | `{ text }` for bot sessions, nothing otherwise (§7.6) |
| `pi-bot.cleanupOrphanedTeams` | `session/collaboration/status` per lead, batches of 8 | `{ sessionId: ownerSessionId }` | `NOT_FOUND` → orphaned; else kept (§7.7) |

Contract notes from the host side:

- The host's `spawn` creates a durable Agent-mode session in the parent
  project, copies the parent's permission mode (including Auto), inherits the parent's
  thinking level when omitted, and refuses creation from a worker session
  (`PERMISSION_DENIED: workers may message existing sessions but cannot
  create further workers`).
- The host validates source permissions, target existence, and the target
  inbox limit (`AGENT_BUSY: target session inbox is full`).
- The Electron collaboration service accepts and validates
  `delivery: "queue" | "immediate"` for `send` and rejects it for `spawn`.
  The shared `SessionCollaborationSendRequest` type and the plugin API spec
  `SendInput` block list it as optional (synced in v0.3.0).
- `session/collaboration/list` returns at most 100 sessions
  (`MAX_DISCOVERABLE_SESSIONS`), most recently updated first, and only
  sessions whose tool policy is Agent. `session/collaboration/status` reads
  any session by id and fails `NOT_FOUND: session <id>` for a missing or
  deleted one (mapped to code `NOT_FOUND` by
  `rpc/mod.rs::session_collaboration_rpc_err`).
- `session/list` is a `desktop.control` read with no page cap; Electron
  filters it to the plugin's activation scope
  (`scopeDesktopSessionResult`). Each item carries `id` and
  `permissionMode`.
- `session/rename` requires `title` of at most 80 characters and returns
  `{ ok: true }` or `{ ok: false }` for a session that no longer exists.
- `session/delete` requires top-level `confirm: true`; the host's consent
  layer (`confirmDesktopControl`) then asks the user, with session consent
  not offered (`offerSession: false`), and a decline returns
  `PERMISSION_DENIED`. A running session is refused with `AGENT_BUSY`; a
  native-pi session is refused with `INVALID_ARGUMENT`; a missing session
  returns `{ ok: false }`.

## 11. Known limitations, drift, and open questions

Limitations and observed behaviour in v0.5:

1. **Initial task completion is silent** (decided, 04 §4.7): `bot_create`
   always spawns with `notifyOnCompletion: false`, so the first dispatch
   never produces a completion callback. The lead uses
   `bot_status`/`bot_result`, the panel, or a follow-up `bot_send`
   (default notify true).
2. **Idempotency is opt-in on create**: a create without `idempotencyKey`
   can still duplicate a bot session when its response is lost (§9.1). A
   crashed remove after `session/delete` succeeded can leave a stored
   record that the next `bot_remove` clears as `already-missing`.
3. **No store migration chain yet**: store version is 1 and no older
   released format exists. A newer store (`version > 1`) is refused in
   `readonly-newer` mode; an older positive version would be refused
   read-only rather than migrated. Adding version 2 means adding a pure
   migration step under the load rules in section 8.
4. **Deleted sessions are not auto-reconciled**: if a bot session is deleted
   outside the plugin, the record stays; `bot_list` reports
   `available: false` (host-confirmed, §5.2), the panel shows "Session
   unavailable" with Remove, `bot_update` with a title change fails
   `BOT_SESSION_MISSING` (metadata-only or `syncSessionTitle: false` still
   works), and `bot_remove` / `pi-bot.remove` clear the record without
   any session mutation.
5. **Removal is not undoable**: the plugin cannot re-adopt a kept session,
   so a removed bot's persona and team link are lost. The panel asks for a
   second click; the tool description says so.
6. **Title truncation**: `LIMITS.title` is 80, matching the host cap;
   `sessionTitleFor` joins name and role with ` · ` and truncates to 80, so
   the host no longer truncates.
7. **Character counting differs**: plugin limits use UTF-16 code units; host
   limits may use Unicode scalar or byte counts. Very long or astral-plane
   text near a limit can be accepted by the schema and still rejected by the
   host.
8. **Persona authority after compaction**: since v0.4.0 the reminder
   restores name, role, persona (first ~3.5 KB), and team rules every
   context window, but the host frames it as untrusted reference data, not
   a system instruction; persona edits apply from the next window (§7.6,
   05 §9).
9. **Panel field convention**: `pi-bot.roster` takes the lead session id;
   `pi-bot.open-session` and `pi-bot.remove` take
   `{ sessionId: bot, ownerSessionId: lead }`; `pi-bot.stop` keeps its
   v0.2.0 one-field `{ sessionId: bot }` and resolves the owner from the
   active session. New bot-targeted channels use the two-field shape.
10. **Panel polling**: the roster updates every 15 seconds and on the
    bridge's turn/activation/visibility events; no host session-list or
    collaboration event exists for plugins (04 §4.2).
11. **Open-session does not call `ensureLoaded`**: it relies on the store
    having been loaded at activation, and fails with the recorded degraded
    issue (`BOT_STORE_UNREADABLE` / `BOT_STORE_UNSUPPORTED_VERSION`) or
    `BOT_NOT_FOUND` when the team is empty.
12. **Broken-store reads are unavailable, not partial**: a degraded store
    fails every tool (reads included) and every panel channel with the issue
    code; the panel renders this as "Team data unavailable".
13. **Permission labels can lag**: the roster caches `session/list` for 60
    seconds; a mode changed in the bot session shows after the cache
    expires or after Refresh.
14. **Orphaned teams**: if the lead session is deleted, its records stay
    until the user runs the cleanup command (§7.7); nothing removes them
    automatically.
15. **Skill needs `agent.prompt.inject`**: v0.1.0–v0.4.0 declared the skill
    without it, so the host skipped it; v0.5.0 requests the permission. A
    user who declines it keeps a working plugin without the skill.

Resolved in v0.3.0 (kept for history): roster paging (cap raised to 16),
degraded-store display (panel state), `initialTask` notification (decided
silent), the `available: false` defect (§5.2), running-bot removal (refused
with `BOT_RUNNING` on both paths), and the `delivery` type drift (`delivery`
added to `SessionCollaborationSendRequest` and the plugin API spec
`SendInput`).

Open questions for later steps:

- When store version 2 is introduced, what is the first migration case?

## 12. Verification status

- Code baseline: plugin v0.5.0, eight agent tools, four panel channels,
  the session-context hook, the cleanup command, store version 1 with
  degraded modes and write-time snapshots; all 03–06 behaviour is
  implemented on `feat/pi-bot-plugin`.
- v0.5.0 runs: plugin tests **54/54**, real-host E2E **13/13**,
  `pi-plugin check` OK without the `skills-inert` warning.
- v0.4.0 runs: plugin tests **50/50**, real-host E2E **10/10** (adds the
  session-context step), host `frozen-plugin-context.test.mjs` 7/7.
- v0.3.0 test run: `node --test apps/desktop/test/plugin-pi-bot.test.mjs` —
  **47/47 passing** (updated for the 16-entry roster, the `bot_list`
  status fallback, and the remove working check; new tests for running-bot
  refusal on `bot_remove`, roster permission modes and cache, panel remove
  user path, panel remove refusals / lock / rollback, missing-session
  panel cleanup; degraded-store tests extended to `pi-bot.remove`).
- v0.3.0 panel check: a throwaway jsdom script (not committed) loaded the
  real `views/team.html` with a fake bridge and passed: permission labels
  (en/zh), missing-session badge and disabled actions, Remove disabled for
  a working bot, two-step confirm with focus, confirmation and focus kept
  across a background refresh, timeout reset, arming another
  card, `pi-bot.remove` payload, `BOT_RUNNING` notice, Refresh sending
  `refresh: true`, and the degraded / stale states.
- v0.2.0 test run (history):
  `node --test apps/desktop/test/plugin-pi-bot.test.mjs` — **42/42 passing**
  (the prior suite updated where contracts changed, plus lifecycle tests:
  update metadata, unchanged update, input validation, rename sync and
  skip, missing session, 80-char truncation, persist rollback with
  compensating rename, concurrent mutation `BOT_BUSY`, creating-name
  collision, remove default and `deleteSession` with consent, remove
  rollback and retry, newer-store read-only degradation, unreadable store).
- v0.3.0 real-host run: `node scripts/e2e-pi-bot.mjs` — **9/9 passing**
  against host-core with the real `PluginRuntime`, desktop-control
  controller, and collaboration service (PROGRESS.md evidence block). It
  confirms the host facts §5.2 and §10 rely on: the 100-session discovery
  window, `NOT_FOUND` from status for a deleted session, the
  `session/list` shape, and the spawn mode copy.
- Verification of this document: relative links checked to exist, no
  trailing whitespace, `git diff --check` clean on tracked files.
- Residual risk: the plugin tests exercise the `session/collaboration/*`,
  `session/rename`, and `session/delete` operations through a fixture; the
  real Electron service path for send `delivery`, session deletion consent,
  and `session/open` gesture handling is covered by host/Electron tests and
  spec, not by the plugin tests. The 60-second expiry of the permission-mode
  cache is not exercised (the plugin process has no injectable clock); the
  cache hit, bypass, new-bot, and failure paths are. The write-time snapshot
  concurrency property
  is argued in code review and covered indirectly by persist rollback tests,
  not by a deterministic concurrency test (no fs gate hook). A real-app
  acceptance run is planned in step 07.

## 13. Next step

Steps 03 (`c69feacf1`) through 06 (v0.5.0) are implemented. Step 07
(real-app acceptance, including a live compaction) follows the roadmap in
`01-overall-design-analysis.md`.
