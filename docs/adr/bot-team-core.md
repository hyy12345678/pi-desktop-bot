# ADR bot-team-core: Persistent bot team built into the core

- Status: Accepted (2026-12-29)
- Date: 2026-12-28
- Amends: ADR racp-unified-control (decision 9: the pending-channel cap
  rises 268 → 279 for the eleven `team/*` channels)
- Related: ADR 0237 (session orchestration stays in a plugin; workers
  cannot create workers), ADR 0239 (host-owned session collaboration
  messages), ADR 0254 (native Pi session continuation),
  `docs/design/bot-team/`, `docs/design/pi-bot/`

## Context

This fork aims to become a persistent bot team product: long-lived bots
with one continuous conversation each, a Main Bot that manages the team,
bot-to-bot work, group chats, and layered memory. A plugin prototype
(`examples/plugins/pi-bot`, v0.1–v0.5) validated the host primitives but hit
limits a plugin cannot remove: plugin tools are deferred behind ToolSearch,
injected identity is untrusted reference data, teams were owned by one
session, plugin views cannot render multi-author conversations, and bot
creation depended on a delegation opt-in users could not find. The fork has
no upstream write access, so it can change its own core.

## Decision

Build the team into the core of this fork, inside the frozen process model:

- Host-core owns all team state in new `team_*` tables and a `team/`
  domain module reached through one `team.` RPC prefix. A bot is a profile
  plus a chain of ordinary durable sessions ("parts") tagged by
  `team_parts`.
- The bot's identity, rights, and group context are an authoritative
  system-prompt section built from host data at launch.
- Team tools are core tools in team sessions; the caller is resolved from
  the session, never from arguments; rights are checked in host-core.
- Bot-to-bot work extends the session-collaboration ledger. Group chats use
  a host-owned ledger rendered by a dedicated page, with one member session
  per bot per group; the shared message contract is not changed.
- Electron Main schedules deliveries and group turns but holds no team
  state. New code lives in new modules; upstream files get registration
  lines only, tracked in a fork-delta list.

## Consequences

- The fork diverges from upstream. Merge cost is bounded by keeping edits to
  registration lines and additive contract changes.
- `SessionSummary` gains an optional `team` field; producers and consumers
  need contract tests.
- The plugin prototype is retired after its data can be imported.
- The fork needs its own app identity before release to avoid sharing data
  with an upstream install.

This ADR does not amend ADR 0237 or ADR 0239 for ordinary sessions: the
Session Orchestrator plugin and plugin collaboration keep working
unchanged. Team bots are created by the team domain, not by collaboration
`spawn`, so the worker rule is not in their path.

## Alternatives

- **Keep a plugin.** Rejected: the limits above cannot be removed from a
  plugin without core changes anyway.
- **A separate application over a pinned engine** (DS-Bot's desktop form).
  Rejected for now: PI-Desktop already provides the UI shell, and a second
  shell would duplicate it.
- **Change the shared message contract to carry authors** for group chats.
  Rejected: it changes persisted data for every session; a ledger keeps the
  change inside the team domain.
