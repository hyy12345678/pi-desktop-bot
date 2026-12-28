# PI Bot Team Design Track

> **Superseded direction (2026-12-28).** This plugin track is now the
> technical validation for the core product designed in
> [`../bot-team/`](../bot-team/README.md). Its findings are cited there;
> the plugin is retired in that track's phase P1.

This directory holds the product and technical design of the PI Bot Team
initiative (a plugin-first "AI bot team" layer on top of PI-Desktop).

Each step of the work lands in its own numbered document so decisions,
constraints, and open questions stay reviewable without changing the
authoritative specs or ADRs.

## Conventions

- One step = one document: `NN-short-topic.md`.
- Documents are in English, matching repository policy.
- A design document is a plan and analysis, not a contract. Product behaviour
  remains authoritative in `docs/spec/`, and architecture decisions remain
  authoritative in ADRs under `docs/adr/`.
- Every document states: goal, non-goals, assumptions, design, risks, open
  questions, and the verification status at the time of writing.

Progress tracking across steps lives in
[PROGRESS.md](PROGRESS.md).

## Documents

| Step | Document | Status |
| --- | --- | --- |
| 01 | [Overall design analysis](01-overall-design-analysis.md) | Draft for review |
| 02 | [Tool, error, panel, and persistence contracts](02-contracts.md) | Draft for review (synced to v0.3.0) |
| 03 | [Lifecycle, reconciliation, and store versioning](03-lifecycle.md) | Implemented (v0.2.0; amended in v0.3.0) |
| 04 | [Team UI](04-team-ui.md) | Implemented (v0.3.0) |
| 05 | [Persona durability under compaction](05-persona-memory.md) | Implemented (v0.4.0) |
| 06 | [Distribution, orphaned teams, and create idempotency](06-distribution.md) | Implemented (v0.5.0) |
| 07 | [Validation and release acceptance](07-validation.md) | Partly done (no-cost suites passing) |

Step 04 is a thin panel increment on top of the v0.2.0 contracts: degraded-store
display, read-only permission-mode label, missing-session cleanup, panel
remove (session kept), roster cap 16, i18n, and a fix for the v0.2.0
`bot_list` `available: false` signal. Step 05 restores each bot's identity
after compaction through the host's session-context hook. Step 06 makes the
package release-ready for the plugin center, fixes the inert skill, and adds
orphaned-team cleanup and create idempotency. Step 07 automates the no-cost
acceptance runs (live compaction with a local model, Electron panel); a
live-provider run and the packaged-app dialogs remain.
