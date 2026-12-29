# PI Bot Team — Product Design Track

This directory designs the **bot team product**: PI-Desktop turned into a
persistent team of long-lived bots that the user talks to directly, that
work with each other, and that collaborate in group chats. The reference
target is [DS-Bot](https://github.com/Fei-Craft/DS-Bot) (Apache-2.0); this
track learns from its published product rules and does not copy its code.

The earlier plugin track in [`../pi-bot/`](../pi-bot/README.md) (plugin
v0.1–v0.5) is the **technical validation** for this product. Its findings
are carried into these documents and cited where they decide something.

## Status

- Design: in use; each phase updates it where the code differs.
- Delivery form: **built into this fork's core** (option B, decided by the
  product owner). The architecture decision is recorded in
  [ADR bot-team-core](../../adr/bot-team-core.md) (Accepted).
- Decisions D1–D8: taken (2026-12-28, [05-roadmap.md](05-roadmap.md)).
- Implementation: **[progress.md](progress.md)** records what has landed,
  what is next, and what is open. Start there.

## Documents

| Document | Content |
| --- | --- |
| [01-product.md](01-product.md) | Vision, target users, core requirements, glossary, what DS-Bot does and how this product differs, non-goals |
| [02-architecture.md](02-architecture.md) | Layer ownership, new domains, data model, how a bot maps onto sessions, identity in the system prompt, core team tools, coordination, group chat model, IPC/RPC surfaces, upstream-sync strategy |
| [03-features.md](03-features.md) | Detailed behaviour per feature area: bots and parts, roles and rights, bot-to-bot work, group chats, memory, scheduling, private bots, UI surfaces, the full team tool contract |
| [04-security.md](04-security.md) | Threat model, trust boundaries, approvals, private bots, prompt-injection rules |
| [progress.md](progress.md) | Current state, P1 acceptance, log of merged changes, decisions made while building, open questions |
| [05-roadmap.md](05-roadmap.md) | Phases P0–P8 with scope, acceptance criteria, tests, risks, migration from the plugin, and the decisions taken |
| [fork-delta.md](fork-delta.md) | Every upstream file the fork edits, fork-owned paths, and the upstream sync routine |
| [fork-workflow.md](fork-workflow.md) | How `AGENTS.md` §5 applies in this fork: the worktree script, link and install modes, hard rules, the docs-only exception, Windows |

## Reading order

Read 01 for what and why, 02 for how the system is cut, 03 for exact
behaviour, 04 before touching permissions, tools, or cross-bot data, and 05
for what to build first.

## Conventions

- English, matching repository policy. Product copy in the UI is localized
  (9 locales, `packages/i18n`).
- A design document is a plan, not a contract. Behaviour becomes
  authoritative in code, tests, and `docs/spec/` when each phase lands.
- Every phase updates its documents and the specs it changes in the same
  change, as `AGENTS.md` §13 requires.
