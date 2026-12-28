# PI Bot Team (`pi-bot`)

Give the lead agent a team of persistent specialist bots: a `Researcher`, a
`Reviewer`, a `Test Writer`, whatever the work needs. Each bot lives in its own
durable session, keeps a role and persona, remembers earlier work, and reports
back to the lead through session collaboration.

## What it adds

- **Agent tools** (`plugin_io_github_hyy12345678_pi_bot_*` prefix):
  - `bot_create` — create a bot in this lead session's team, optionally with a
    first task; pass `idempotencyKey` so a retry returns the same bot
  - `bot_list` — list the team with live session status (`available: false`
    only when the host confirms the session is gone, `null` when unknown)
  - `bot_update` — change a bot's name, role, or persona, syncing the session title by default
  - `bot_remove` — remove a bot from the team, optionally deleting its session after confirmation
  - `bot_send` — send a task (default) or plain message to a bot
  - `bot_status` — read what a bot is doing right now
  - `bot_result` — read the result of a dispatch or turn
  - `bot_cancel` — cancel a bot's running task while keeping its session
- **Skill** `PI Bot Team` — tells the agent when and how to use the team
- **Command** "PI Bot: Clean up teams of deleted lead sessions" — removes the
  records of teams whose lead session no longer exists (confirmed by the
  host); bot sessions are kept. Teams that cannot be checked or are busy
  are skipped and reported.
- **Session context** — restores each bot's name, role, persona, and team
  rules into its model context after every compaction, so long-running bots
  keep their identity
- **View** `Bot team` — a session-scoped sidebar page that shows each bot's
  status and session permission mode, lets you open the bot's session, stop
  its running task, or remove an idle bot from the team (two-step confirm;
  the session is kept). It also shows when the team data cannot be read and
  when a bot's session no longer exists.

## Install

Open the plugin manager in the desktop app and load this directory
(`examples/plugins/pi-bot`) as a development plugin, or add the directory to
your local plugin sources.

## Permissions

- `agent.tool.register` — register the eight bot tools
- `agent.prompt.inject` — offer the `PI Bot Team` skill to the agent (when
  to build a team, how to delegate, error meanings). If you decline it the
  plugin still works, and the agent learns the rules from the tool
  descriptions only.
- `agent.modelContext` — supply the persona reminder through
  `onSessionContext`. The plugin answers only for its own bot sessions and
  only from its own team records; the host never shows it prompts,
  messages, or transcripts. The reminder reaches the model as untrusted
  reference data of at most 4,096 bytes. Upgrading from 0.3.0 asks you to
  approve this added permission.
- `desktop.control` — call the host's `session/collaboration/*` operations,
  `session/rename`, `session/delete` (only when `bot_remove` passes
  `deleteSession: true`, confirmed by the user), and, from the team panel,
  `session/open` and the read-only `session/list` (for permission-mode
  labels, cached for 60 seconds)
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
- `bot_remove` and the panel's Remove refuse a bot that is running, queued,
  or waiting for approval (`BOT_RUNNING`), so no detached bot keeps working
  for a lead that can no longer address it.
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
  host to delete it. Running bots must be cancelled first in both cases.
- Removing a bot cannot be undone from the plugin: its persona and team link
  are lost, and a new bot always gets a new session.
- The persona reminder is capped at about 4 KB; a longer persona keeps its
  beginning after compaction (the full text stays in the bot's first
  message). `bot_update` changes reach the bot from its next context
  window.
- Creating a bot needs at least one model with "Available for AI delegation"
  turned on: Settings → Models → edit the provider → in the **MODEL
  SETTINGS** list, the **Advanced** button on the model's row (not the
  provider-level "Advanced settings" at the top of the dialog). Without
  `modelKey` the host uses the first such model; a given `modelKey` must name
  a configured model enabled for AI delegation. Otherwise `bot_create` fails
  with `MODEL_NOT_CONFIGURED` and says which setting to change.
- The bot tools are hidden in Plan and Goal modes because they have no
  plan-safe actions.
- Requires PI-Desktop `>=0.25.2-beta.2` (the oldest tested host). Persona
  restoration needs a host with session context and is skipped otherwise.

## Moving a development install from `local.pi-bot`

Before 0.5.0 the plugin id was `local.pi-bot`. The host keys data by id, so
the renamed plugin starts with an empty team. To keep an old team, quit
PI-Desktop and copy `plugins/data/local.pi-bot/bots.json` to
`plugins/data/io.github.hyy12345678.pi-bot/bots.json` inside the PI-Desktop
data directory (the same relative path on macOS, Windows, and Linux), then
start the app. The bot sessions themselves never moved.

## Release notes and license

See [CHANGELOG.md](CHANGELOG.md). Licensed under the GNU Lesser General
Public License v3.0; see [LICENSE](LICENSE).
