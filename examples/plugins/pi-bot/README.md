# PI Bot Team (`pi-bot`)

Give the lead agent a team of persistent specialist bots: a `Researcher`, a
`Reviewer`, a `Test Writer`, whatever the work needs. Each bot lives in its own
durable session, keeps a role and persona, remembers earlier work, and reports
back to the lead through session collaboration.

## What it adds

- **Agent tools** (`plugin_local_pi_bot_*` prefix):
  - `bot_create` — create a bot in this lead session's team, optionally with a first task
  - `bot_list` — list the team with live session status
  - `bot_update` — change a bot's name, role, or persona, syncing the session title by default
  - `bot_remove` — remove a bot from the team, optionally deleting its session after confirmation
  - `bot_send` — send a task (default) or plain message to a bot
  - `bot_status` — read what a bot is doing right now
  - `bot_result` — read the result of a dispatch or turn
  - `bot_cancel` — cancel a bot's running task while keeping its session
- **Skill** `PI Bot Team` — tells the agent when and how to use the team
- **View** `Bot team` — a session-scoped sidebar page that shows each bot's
  status, lets you open the bot's session, or stop its running task

## Install

Open the plugin manager in the desktop app and load this directory
(`examples/plugins/pi-bot`) as a development plugin, or add the directory to
your local plugin sources.

## Permissions

- `agent.tool.register` — register the eight bot tools
- `desktop.control` — call the host's `session/collaboration/*` operations,
  `session/rename`, `session/delete` (only when `bot_remove` passes
  `deleteSession: true`, confirmed by the user), and `session/open` from the
  team panel
- `ui.view` — contribute the `Bot team` sidebar view

## Data and safety

- The team roster is stored in the plugin's private data directory as
  `bots.json` (`{ "version": 1, "bots": [...] }`), written atomically through
  a temporary file and rename using a snapshot taken when the write runs.
- Invalid JSON or a malformed structure is renamed to
  `bots.json.corrupt-<time>` and the plugin starts with an empty team instead
  of crashing.
- A store written by a newer plugin version is left untouched: the plugin
  enters a read-only degraded mode and every bot mutation reports
  `BOT_STORE_UNSUPPORTED_VERSION` instead of overwriting newer data.
- An unreadable store (for example, permissions or I/O errors) is not
  overwritten either: mutations report `BOT_STORE_UNREADABLE` and the file is
  left in place.
- `bot_update` rolls back the record if the store cannot be saved and tries to
  restore the previous session title. `bot_remove` restores the record if the
  store cannot be saved.
- `bot_update` and `bot_remove` refuse to touch a bot that is currently
  starting, being created, or being updated (`BOT_BUSY`).
- Bot records are owned by the session that created them: tools called from a
  bot session, or from a different session, cannot read or manage them.
- Bots inherit the project and the permission mode of the session that spawned
  them, including Auto.
- The host still enforces the host control contract (agent permissions,
  delegation-enabled models, project scope, confirmation for session
  deletion). This plugin is not an OS sandbox: bots run with the same user
  privileges as the desktop app.

## Limits

- Up to 16 bots per lead session; names are unique per session
  (case-insensitive) and at most 48 characters; role at most 80 characters;
  persona at most 4000 characters.
- `bot_remove` keeps the bot session by default; `deleteSession: true` asks the
  host to delete it (running bots must be cancelled first).
- `modelKey` must name a model enabled for AI delegation in model settings;
  omitting it inherits the configured subagent model.
- The bot tools are hidden in Plan and Goal modes because they have no
  plan-safe actions.
