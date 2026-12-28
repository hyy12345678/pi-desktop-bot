# Changelog

## 0.5.0

- The plugin id is now `io.github.hyy12345678.pi-bot` (was `local.pi-bot`)
  for publishing. Tools are named `plugin_io_github_hyy12345678_pi_bot_*`.
  A development install under the old id keeps its own team; see the README
  to carry it over.
- The package ships the LGPL-3.0 license.
- Team panel: a notice shown before a language change now switches to the
  new language too.
- The skill and the `bot_create` description tell the lead to activate the
  on-demand bot tools with `ToolSearch` before calling them; in a real-app
  run the lead called `bot_list` and `bot_send` without activating them and
  got `Tool ... not found`.
- `bot_create` failing with `MODEL_NOT_CONFIGURED` now tells the lead which
  setting to change ("Available for AI delegation" in a model's Advanced
  settings) instead of leaving it to guess model keys.
- The PI Bot Team skill now reaches the agent. Earlier versions declared it
  without `agent.prompt.inject`, so the host skipped it.
- `bot_create` accepts `idempotencyKey`. Retrying with the same key returns
  the same bot (`replayed: true`) and recovers a bot whose record failed to
  save.
- New command "PI Bot: Clean up teams of deleted lead sessions" removes the
  records of teams whose lead session no longer exists. Bot sessions are
  kept.
- `engines.piDesktop` is `>=0.25.2-beta.2`, the oldest tested host.
- Adds the `agent.prompt.inject` permission.

## 0.4.0

- Each bot's name, role, persona, and team rules are restored into its model
  context after every compaction through the host's session-context hook.
- `bot_update` changes reach the bot from its next context window.
- Adds the `agent.modelContext` permission.

## 0.3.0

- `bot_list` reports `available: false` only when the host confirms a bot
  session is gone; `null` means it could not be checked.
- Team panel: all 16 bots, each bot session's permission mode, a two-step
  Remove that keeps the session, and distinct states for unreadable team
  data and missing sessions.
- A running, queued, or waiting bot cannot be removed (`BOT_RUNNING`).

## 0.2.0

- `bot_update` and `bot_remove`, store versioning with read-only protection
  for newer or unreadable stores, and per-bot mutation locks.

## 0.1.0

- First version: create, list, message, observe, and cancel bots; team panel.
