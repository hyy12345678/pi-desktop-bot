---
name: PI Bot Team
description: Build and run a persistent team of specialist bots for multi-step or long-running work. Use when work can be split across durable specialist roles; skip simple or one-shot tasks.
---

# PI Bot Team

PI Bot Team lets the lead agent (you) run a team of persistent specialist bots.
Each bot lives in its own durable session, keeps a role and working persona,
remembers earlier work across dispatches, and reports back to you. Use it when
the user's request is complex, long-running, or naturally splits into parallel
or specialized roles.

## Available tools

Tool names are prefixed by the plugin id:

- `plugin_io_github_hyy12345678_pi_bot_bot_create` — create a bot (name, role, optional persona, optional first task, optional model/thinking level)
- `plugin_io_github_hyy12345678_pi_bot_bot_list` — list this team's bots with live status
- `plugin_io_github_hyy12345678_pi_bot_bot_update` — rename a bot, change its role or persona, and keep the session title in sync
- `plugin_io_github_hyy12345678_pi_bot_bot_remove` — remove a bot from the team (keeps its session unless `deleteSession: true`)
- `plugin_io_github_hyy12345678_pi_bot_bot_send` — send a task or follow-up message to a bot
- `plugin_io_github_hyy12345678_pi_bot_bot_status` — read what a bot is doing right now
- `plugin_io_github_hyy12345678_pi_bot_bot_result` — read the result of a dispatch or turn
- `plugin_io_github_hyy12345678_pi_bot_bot_cancel` — cancel a bot's running task (its session is kept)

### Activate the tools first

These tools are on-demand: a tool you have not activated fails with
`Tool <name> not found`, and you cannot see its parameters until it is
active. `ToolSearch` activates at most four tools per call, so before your
first bot call run these two searches (exact text, names separated by
spaces):

1. `plugin_io_github_hyy12345678_pi_bot_bot_create plugin_io_github_hyy12345678_pi_bot_bot_list plugin_io_github_hyy12345678_pi_bot_bot_send plugin_io_github_hyy12345678_pi_bot_bot_status`
2. `plugin_io_github_hyy12345678_pi_bot_bot_result plugin_io_github_hyy12345678_pi_bot_bot_cancel plugin_io_github_hyy12345678_pi_bot_bot_update plugin_io_github_hyy12345678_pi_bot_bot_remove`

Activation lasts for the whole session. Never call a bot tool you have not
activated, and never guess its parameters.

Bots are looked up by name (case-insensitive) or id. A team belongs to the
session that created it; bots cannot see or manage other bots.

## When to use it

Good fits:

- multi-step work with independent workstreams (research + implementation + review)
- long-running or recurring responsibilities the user will come back to
- a specialist the user may want to talk to directly later

Avoid it for:

- simple questions, small edits, or one-shot tasks — just do them yourself
- “delegation for its own sake”: every bot costs a session and model calls

## Workflow

1. Check the existing team with `plugin_io_github_hyy12345678_pi_bot_bot_list`; reuse a bot
   instead of creating a duplicate.
2. Create a bot with `plugin_io_github_hyy12345678_pi_bot_bot_create`:
   - `name`: short and stable, e.g. `Researcher`
   - `role`: one line describing the responsibility
   - `persona`: standing style/instructions (optional)
   - `initialTask`: first task, so the bot starts immediately (optional)
   - Keep the team small: a few focused bots beat many vague ones.
   - Pass a unique `idempotencyKey` per intended bot. If the call times out
     or fails with `BOT_PERSIST_FAILED`, retry with the same key and the
     same settings: you get the same bot back (`replayed: true`) instead of
     a duplicate. `BOT_IDEMPOTENCY_CONFLICT` means the key was already used
     for different settings; pick a new key.
3. Dispatch follow-up work with `plugin_io_github_hyy12345678_pi_bot_bot_send`:
   - `kind: "task"` (default) notifies you on completion by default
   - `delivery: "queue"` (default) or `"immediate"` for an urgent steer
   - Be explicit and self-contained in each message; the bot has its own memory
     but not the lead conversation.
4. Track progress:
   - `plugin_io_github_hyy12345678_pi_bot_bot_status` for what a bot is doing now
   - `plugin_io_github_hyy12345678_pi_bot_bot_result` for a specific dispatch or turn result
5. Stop work that is no longer needed with `plugin_io_github_hyy12345678_pi_bot_bot_cancel`.
   The bot session is kept for later tasks.
6. Change a bot with `plugin_io_github_hyy12345678_pi_bot_bot_update` (name, role, persona):
   - Pass only the fields that change. An empty `persona: ""` clears it.
   - The bot's session title is renamed by default (`syncSessionTitle: true`);
     pass `syncSessionTitle: false` to update metadata only.
   - If the bot's session is gone, the tool fails with `BOT_SESSION_MISSING`.
   - The bot sees a new name, role, or persona from its next context window
     (after its next compaction). If it must act on the change now, also
     tell it with `plugin_io_github_hyy12345678_pi_bot_bot_send`.
7. Remove a bot with `plugin_io_github_hyy12345678_pi_bot_bot_remove`:
   - By default the bot's session is kept as a normal session; the name and
     team slot are freed. The bot's persona and team link cannot be
     recovered, and a new bot always gets a new session.
   - `deleteSession: true` permanently deletes the session after a host
     confirmation prompt. Do not set it unless the user asked to delete the
     session.
   - A bot that is running, queued, or waiting for approval cannot be removed
     (`BOT_RUNNING`); cancel it with `plugin_io_github_hyy12345678_pi_bot_bot_cancel` first.
   - `BOT_BUSY` means another update or removal of the same bot is still in
     progress; retry after it finishes.
8. When reporting to the user, summarize what each bot did and any result they
   must verify. Do not dump raw tool output.

## Limits and notes

- A team holds at most 16 bots; pick names that describe the role.
- `modelKey` is optional and usually best omitted: the host then uses the
  first model the user enabled for AI delegation. Bots can only be created
  when at least one model has "Available for AI delegation" turned on
  (Settings → Models → edit the provider → the Advanced button on the
  model's row in MODEL SETTINGS, not the provider's "Advanced settings"). If `bot_create`
  fails with `MODEL_NOT_CONFIGURED`, ask the user to turn it on; do not guess
  model keys. A given `modelKey` must be `<provider id>/<model id>` of a
  configured model. `thinkingLevel` is optional as well.
- Bots inherit the project and the permission mode of the session that spawned
  them, including Auto. Treat newly created bots as having the lead's
  privileges.
- If `bot_list` reports a bot with `available: false`, the host confirmed its
  session no longer exists. It cannot receive work; clean it up with
  `bot_remove` (no need to delete a missing session).
- `available: null` means the bot's session could not be checked right now
  (see `liveError`). Do not remove the bot for that; retry `bot_list` or
  `bot_status` later.
- Each bot's name, role, persona, and team rules are restored into its model
  context after every compaction (as untrusted reference data, at most about
  4 KB; a longer persona keeps its beginning). Put the most important
  standing instructions first.
- If the team store cannot be read or was written by a newer plugin version,
  the bot tools fail with `BOT_STORE_UNREADABLE` or
  `BOT_STORE_UNSUPPORTED_VERSION`. Tell the user instead of retrying; do not
  try to recreate the team.
- The user can watch the team in the “Bot team” sidebar view, open a bot's
  session directly, stop its running task, or remove an idle bot from the
  team (its session is kept). The view also shows each bot session's
  permission mode.
- In Plan and Goal modes these tools are hidden; switch to a normal mode to use
  the bot team.
