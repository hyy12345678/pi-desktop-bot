# 05 — Roadmap

- Status: draft for review
- Sizes are relative (S < M < L < XL), not dates. Each phase ends with its
  acceptance suite green, its specs and these documents updated, and a
  delivery report per `AGENTS.md` §18.
- Every phase is its own branch and worktree from the fork's current
  `origin/main`, merged through a PR into the fork (`AGENTS.md` §5).

## Overview

| Phase | Theme | Size | Depends on | Delivers requirement (01 §4) |
| --- | --- | --- | --- | --- |
| P0 | Foundations and decisions | S | — | — |
| P1 | Global team, bots, Chief, direct chat | XL | P0 | 1, 2, 3, 4 |
| P2 | Bot-to-bot work | L | P1 | 5, 8 |
| P3 | Group chats | XL | P2 | 6 |
| P4 | Memory, parts, history search, scheduling | XL | P1 (P3 for group memory) | 1 (parts), 7 |
| P5 | Group task board, todos, goals | L | P3 | 8 |
| P6 | Private bots | M | P1, P4 | 9 |
| P7 | Extended capabilities | XL (several M items) | P1–P3 | extended |
| P8 | Product polish and release | L | P1–P6 | 10 |

P4 and P5 can run in parallel after P3. P6 can start after P4's memory
scopes exist.

---

## P0 — Foundations and decisions (S)

**Scope**

1. Record the decisions (§Decisions). Done.
2. Fix `AGENTS.md` §2 routing (it named six `AGENTS.md` files that do not
   exist; 02 §1). Done: the table lists only existing files.
2a. Implement the app identity (D1) on its own branch. Done; the surfaces
    that keep the upstream name are listed in [fork-delta.md](fork-delta.md).
3. Create `docs/design/bot-team/fork-delta.md` listing every upstream file
   the fork touches, with the reason (02 §11).
4. Set up the upstream remote and a sync routine (`git fetch upstream`,
   merge into the fork's `main`, run all suites).
5. Decide the fate of `feat/pi-bot-plugin`: recommended, merge it into the
   fork's `main` as the prototype record (plugin, scripts, design track),
   then retire the plugin in P1.
6. Review and accept the ADR proposal.

**Acceptance**: decisions recorded in this document; ADR status updated;
`fork-delta.md` exists; one upstream merge done and suites green.

---

## P1 — Global team, bots, Chief, direct chat (XL)

Delivered as separate pull requests: (a) host-core team domain and RPC
(done), (b) runtime tools, identity section, launch wiring, and
`e2e-team-p1` (done), (c) sidebar, bot header, details and settings, (d) prototype
import and plugin retirement. State: [progress.md](progress.md).

**Scope**

- Host-core: `team/` domain, team schema version 1 (`team_bots`, `team_parts`,
  `team_settings`, empty `team_groups`), rights module, `team.*` RPC for
  bots, conversations, context, tools, settings, import; `SessionSummary.team`;
  refusal of `session.delete` for part sessions.
- Runtime: `team/team-tools.ts` (`list_bots`, `create_bot`, `update_bot`)
  as core tools in team sessions; `team` system section; Task tools off in
  team sessions. Questions to the user use the existing `asktool`.
- Main: `team-ipc.ts`, `team-launch.ts` (teamContext at launch), status
  tracking for `list_bots`.
- Renderer: `features/team/` store and sync, sidebar Team section, bot
  conversation header, bot details panel, Team settings tab with bot
  editor, onboarding card, import card, i18n in 9 locales.
- Chief created on first open.
- Import from the plugin prototype; plugin retired: removed from
  `examples/plugins/` or marked deprecated with its README pointing to the
  team.

**Acceptance**

1. Fresh profile: opening the team shows Chief; telling Chief "create a
   reviewer bot" creates it with no settings detour (fixture model E2E).
2. The user chats with the new bot directly; it answers in its role.
3. After 10 compactions the bot still states its identity and rules
   (fixture model E2E; checks the `team` system section in every request).
4. An ordinary bot calling `create_bot` gets `TEAM_FORBIDDEN` naming Chief.
5. `update_bot` with `permission_mode` / `is_main` is rejected.
6. Profile edits (model, folder, instructions) apply from the next turn;
   folder change starts a new part.
7. Team sessions never appear in Recent or Projects; ordinary sessions are
   unchanged.
8. Plugin store import binds existing bot sessions as part 1.
9. Zero "tool not found" for team tools across the suites.

**Tests**: host-core unit + migration + rights matrix; runtime team-tools
and prompt survival; main IPC and launch; renderer components; E2E
`scripts/e2e-team-p1.mjs` (real host + real sidecar + fixture model).

**Risks**: SessionSummary contract change (additive; contract tests for
producer and consumers); sidebar hotspot (one mount line only); upstream
merge conflicts in `session-launch.ts` and `runtime.ts` (one line each).

---

## P2 — Bot-to-bot work (L)

**Scope**: `team_work` (team schema version 2); `stop_bot`; `delegate_work`, `ask_back`,
`answer_work`, `cancel_work`, `note_bot`, `list_work`; delegation trees,
cycle refusal, no-progress pause; work cards in both conversations; main
`team-delivery.ts` on top of session collaboration; `delegate_work`'s
optional `work_dir` with the access-set approval (02 §7.3).

**Acceptance**

1. Chief delegates to Reviewer; Reviewer's result returns to Chief exactly
   once, including across a host restart mid-work.
2. A → B → A wait cycle is refused with `TEAM_WORK_CYCLE`.
3. A parent result is reported only after all children settle.
4. A delegation to a busy bot queues behind its current turn; the user's
   own messages still steer or queue as today.
5. A chain with 3 no-change rounds pauses and shows Continue / Cancel.

**Tests**: host-core work model and recovery; main delivery with a fake
host; E2E `e2e-team-p2.mjs`.

**Risks**: interaction with collaboration hop budget and permission
ceilings (explicit tests); quota burn (caps in 04 §6).

---

## P3 — Group chats (XL)

**Scope**: groups, members, ledger (team schema version 3); member parts; Main
`group-runner.ts` (routing by reply mode and mentions, parallel invitations,
barriers, progress, timeouts, Stop all); group tools; group page with
ledger rendering, member strip, @-autocomplete; group settings.

**Acceptance**

1. `@Reviewer @Tester` runs both in parallel; the admin summarises once
   after both settle.
2. An unaddressed message goes to the admin in `admin` mode; members answer
   in turn in `round` mode.
3. A bot writing `@Name` in its reply wakes nobody.
4. Group notice and folder apply to every member turn.
5. A member never sees its private conversation unless it uses
   `read_own_chat`, which shows in the ledger.
6. Stop all stops only this group's work.

**Tests**: router with controlled clocks; ledger ordering (gapless seq);
E2E `e2e-team-p3.mjs` with a fixture model that scripts member replies;
one Electron page check for the ledger view.

**Risks**: the new page kind and ledger renderer are the largest UI work;
member session count grows with groups × members (limits in 03 §8).

---

## P4 — Memory, parts, history search, scheduling (XL)

**Scope**: `team_memory` + FTS (team schema version 4); memory tools, always-read
section, deltas, auto-recall, review, daily tidy with undo; memory panel;
parts rollover with the context steward and handoff notes; history search
over all parts (`read_own_chat`); scheduled tasks with bot and group targets;
usage by bot and group.

**Acceptance**

1. Memory rights matrix (03 §6.1) holds for every tool.
2. A full index moves old unpinned entries to `earlier` and never fails a
   write.
3. A long conversation rolls to part 2 with a handoff note; the bot
   continues the open request; the UI shows one scroll.
4. `read_own_chat` finds a message from part 1.
5. A scheduled task posts into a bot conversation and into a group.

**Risks**: steward quality (fixture-based tests plus one live run, as in
the prototype); FTS index size (bounded by retention settings).

---

## P5 — Group task board, todos, goals (L)

**Scope**: `team_group_tasks`, `team_group_todos`, `team_goals`
(team schema version 5); `group_task`, `group_todo`, `group_goal`; goal header;
goal checks.

**Acceptance**: a three-bot group completes a two-stage goal with evidence
per stage; a stage without evidence cannot pass; two no-progress checks show
"waiting on you".

---

## P6 — Private bots (M)

**Scope**: private switch, folder overlap check, isolation in every team
tool and memory path, approval cards for outbound actions, protected records
after deletion and release flow.

**Acceptance**: every team tool refuses cross-boundary access with
`TEAM_PRIVATE`; outbound actions show the full content for approval;
protected records survive deletion until released.

---

## P7 — Extended capabilities (several M items)

Order proposed by value and existing groundwork; each item gets its own
design note first:

1. Phone and browser remote for the team, on top of LAN WebUI.
2. Browser per bot (partitions in the `pi.browser` plugin).
3. Computer use per bot (lease, per-bot access level).
4. Local API / MCP for other agents (MCP control plane).
5. Local agent CLIs as bots.
6. IM bridges.
7. Teams on remote hosts (`pi-host` + RACP).

---

## P8 — Product polish and release (L)

**Scope**: avatars and status motion within the design system; Team
overview in Settings; packaging for macOS, Windows, Linux under the fork's
app identity; update channel; user documentation; real-device checks on
Windows and Linux (the prototype was validated on macOS only).

**Acceptance**: install, upgrade, and first-run flows pass on all three
platforms; release checklist (pattern: `../pi-bot/07-validation.md` §4).

---

## Migration from the plugin prototype

| Prototype piece | Fate |
| --- | --- |
| `examples/plugins/pi-bot/` | Retired in P1 after import exists |
| `bots.json` stores | Imported by `team.import.piBotStore`; files left untouched |
| `scripts/e2e-pi-bot*.mjs` | Templates for `e2e-team-p*.mjs`; removed with the plugin |
| `docs/design/pi-bot/` | Kept as the validation record; README points here |
| `delivery?` in `SessionCollaborationSendRequest` | Kept (independent fix) |

## Decisions

All decided by the product owner on 2026-12-28.

| # | Decision | Outcome |
| --- | --- | --- |
| D1 | App identity of the fork | Display name **PI Bot**, app id **`io.github.hyy12345678.pi-bot`**, data directory **`~/.pi-bot`** (development **`~/.pi-bot-dev`**). No import from `~/.pi-desktop` for now (none exists on the development machine); add it if users need it. Implemented as the first P0 code change |
| D2 | `feat/pi-bot-plugin` history | Merged into the fork's `main` through a PR, as the prototype record |
| D3 | Upstream sync cadence | Every two weeks and before each phase branch ([fork-delta.md](fork-delta.md)) |
| D4 | Task subagents in team sessions | Hidden (02 §6) |
| D5 | Default permission preset for new bots | "Ask every time" |
| D6 | Ordinary sessions beside the team | Kept; the default home is revisited in P8 |
| D7 | Bot creation without "Available for AI delegation" | Yes (03 §2.2) |
| D8 | P7 order | As listed in P7, phone and browser remote first |

## Delivery approach for P1

Build a **thin vertical slice first**: Chief appears → the user asks it to
create a bot → the bot shows in the sidebar → the user chats with it → it
keeps its identity after compaction. Settings pages, the details panel, and
the plugin import follow once that slice works end to end.
