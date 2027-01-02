# Development progress

The running record of what has landed, what is next, and what is still open.
Every pull request that changes the bot team updates this file
([fork-workflow.md](fork-workflow.md) §8). The plan itself is in
[05-roadmap.md](05-roadmap.md).

Last updated: 2027-01-02.

## Where things stand

The team works headlessly: host-core stores bots, the agent runtime gives a
bot its identity and team tools, Electron main wires both into a session
launch, and a bot's change to standing instructions waits for the user. The
sidebar now has a Team section that lists the bots, opens a bot's
conversation, and shows that conversation's bot header; team sessions are
excluded from Recent, Projects, and search. A bot's conversation now runs in
Agent mode only (host refuses Plan/Goal/mode changes), stays out of the tray,
scheduled targets, empty-slot reuse and auto-archive, and the topbar neither
renames nor moves it, showing its role instead.

The Team settings destination is open: the bot roster with its editor
(name, role, color, instructions, model, folder, preset, Main), a restore
list for soft-deleted bots, and the team default model a new bot gets when
its creator names none.

The bot details panel is a work panel tab: the conversation header opens
it, and it shows identity, model, folder, preset, Main flag, status, and
the standing instructions, with the way into Team settings. "Open team"
and "New bot" are registered keyboard shortcuts.

The team's onboarding lives in the sidebar section: while no model is ready
(no enabled provider holds credentials) a card links to Settings → Models,
and users with the PI Bot plugin prototype see a one-time import card.
`team.import.piBotStore` reads both plugin stores, adopts each live bot's
existing session as its conversation part 1, and leaves the store files
untouched; lead sessions stay ordinary.

The plugin prototype is retired (P1d): `examples/plugins/pi-bot/`, its
dedicated test module, and its `e2e-pi-bot*` scripts are gone; the record
stays in git history, and the import still reads the stores the plugin
left in user profiles.

P1's live checks passed on real profiles with the user's configured
model: a fresh profile shows Chief; one `create_bot` call made Reviewer
with no settings detour; Reviewer and an imported RBot both answered in
their roles; the import card settled after importing and the plugin-era
history (including its compaction marker) survived as part 1.

P2c landed the work cards in both conversations (work id + live state),
the 3-identical-rounds pause as a Continue / Cancel card, the folder-less
delegation warning at call time, parent reports held until children
settle, and the prompt's delegation hard rules.

P2d landed `delegate_work`'s optional `work_dir` (02 §7.3): the folder
rides the work row (schema v5), must be a project the user has opened,
runs silently inside the delegator's access set, and asks the user once
outside it; the worker's turn runs in that folder through the per-turn
`workspaceRoot`, with delegated-workspace guidance instead of the
git-worktree rules.

Next: P3 — group chats (ledger, member parts, routing by reply mode and
mentions); see 05-roadmap.md §P3.

## Phases

| Phase | Theme | State |
| --- | --- | --- |
| P0 | Foundations and decisions | Done |
| P1 | Global team, bots, Chief, direct chat | Done |
| P2a | Host work domain (schema v2, tools, RPC, tests) | Done |
| P2b | Delivery and waking (deliverable pull, claim, completion wake, stop) | Done |
| P2b-2 | Workspace semantics: creator column (v3, lead backfill), folder awareness in the context, hardened delegation guidance | Done |
| P2c | Work cards in both conversations, no-change pause (Continue / Cancel), folder-less delegation warning, parent reports after children, busy-queue and restart assertions | Done |
| P2d | `delegate_work` `work_dir`: team schema v5, access-set approval card, per-turn `workspaceRoot` through delivery and launch (02 §7.3) | Done |
| P3–P8 | See the roadmap | Not started |

### P1 slices

| Slice | Content | State |
| --- | --- | --- |
| P1a | host-core `team/` domain, `team.*` RPC, `SessionSummary.team` | Done, #6 |
| P1b | Team tools, `team` system section, launch wiring, `e2e-team-p1` | Done, #7 |
| P1c-1 | Approval card for a bot's instruction changes | Done, #8 |
| P1c-2 | Sidebar Team section, bot conversation and header; team sessions out of Recent and Projects | Done |
| P1c-2b | A bot conversation is an Agent-mode-only surface: no Plan/Goal anywhere, no tray, no scheduled target, no empty-slot reuse, no auto-archive; topbar shows the role and neither renames nor moves it | Done |
| P1c-3a | Team settings tab: roster + editor, restore, team default model (`team.settings.*`, `team.bot.restore/listDeleted`) | Done |
| P1c-3b | Details panel (work panel tab), "Open team" / "New bot" shortcuts | Done |
| P1c-3c | Onboarding card, plugin import card (`team.import.*`) | Done |
| P1d | Retire the plugin prototype (import landed in P1c-3c) | Done |
| P1c-4 | Management completion: permanent lead (kv, refused delete/demote), sidebar "+" and row context menu, permanent delete of deleted bots (`team.bot.purge`) | Done |
| P2a | Host work domain: `team_work` (schema v2), `delegate_work`/`ask_back`/`answer_work`/`cancel_work`/`note_bot`/`list_work`, cycle refusal, derived states, `team.work.list/cancel` RPC | Done |
| P2b | Delivery and waking: `TEAM_TOOL_NAMES` opens the ten tools, main's `team-delivery` service pulls `team.work.deliverable` on `team.changed` and dispatches through session collaboration (claim = exactly-once), notes ride the task's admission, `team.stop` interrupts the running turn, the team prompt teaches delegation, `e2e-team-p2` | Done |
| P2b-2 | Workspace semantics: `team_bots.created_by_bot_id` (schema v3, lead backfill for pre-column bots), the team context carries every bot's working folder, the prompt tells folder-less bots to ask and leads to route file work by folder, `delegate`-first guidance | Done |
| P2c | Work cards in both conversations (work id + live state joined by the collaboration message id), 3-identical-rounds pause as a Continue / Cancel approval card, folder-less delegation warning at call time, the settle hook holds a parent's report until its children settle, delegation hard rules in the prompt (named delegation is honoured even when the work looks done; blocked outcomes are reported, never silently redone), `e2e-team-p2` covers busy queue, parent tree, restart mid-work and the pause | Done |
| P2d | `delegate_work`'s optional `work_dir` (02 §7.3): `team_work.work_dir` (schema v5), `ensure_project_folder` (a user-opened project only), in-set folders run silently while out-of-set folders raise an approval card (deny = `TEAM_FORBIDDEN`), Main's bridge injects the per-turn `workspaceRoot` via `team.work.forMessage`, and the runtime distinguishes a delegated folder (`workspaceRootKind: "delegated"`) from a session's own worktree, `e2e-team-p2` covers both folder scenarios | Done |

## P1 acceptance ([05-roadmap.md](05-roadmap.md) §P1)

| # | Criterion | State | Evidence |
| --- | --- | --- | --- |
| 1 | Opening the team shows Chief; Chief creates a reviewer bot with no settings detour | Met | `e2e-team-p1`; live: fresh profile shows Chief in the sidebar, one `create_bot` call created Reviewer, no settings detour |
| 2 | The user chats with the new bot; it answers in its role | Met | `e2e-team-p1` (fixture model); live: Reviewer answered in role (self-described reviewer duties) and imported RBot restated its rules, both on the configured model |
| 3 | Identity and rules survive 10 compactions | Met | `e2e-team-p1` |
| 4 | An ordinary bot calling `create_bot` gets `TEAM_FORBIDDEN` naming Chief | Met | `team::tests`, `e2e-team-p1` |
| 5 | `update_bot` with rights fields is rejected | Met | `team::tests`, `e2e-team-p1` |
| 6 | Profile edits apply next turn; a folder change starts a new part | Met in host and runtime | `team::tests`, `e2e-team-p1` |
| 7 | Team sessions never appear in Recent or Projects | Met in renderer | `session-origin-team.test.mjs`, `team-sidebar-section.test.mjs` |
| 8 | Plugin store import binds existing bot sessions | Met | `team::tests`, `e2e-team-p1` (`TEAM-P1-plugin-import-binds-part-1`), `team-onboarding-cards.test.mjs`; live: imported bots kept their plugin-era history (part 1) on two real profiles, the store files stayed untouched, and the card settled after import |
| 9 | No "tool not found" for team tools | Met | `e2e-team-p1` |

## Log

| Date | PR | Change |
| --- | --- | --- |
| 2026-12-28 | #1 | Plugin prototype v0.5.0, design documents, decisions D1–D8 |
| 2026-12-29 | #2 | `scripts/fork-worktree.mjs` and the fork workflow |
| 2026-12-29 | #3 | Upstream sync to `3ff7c56b0` |
| 2026-12-29 | #4 | App identity: PI Bot, `~/.pi-bot` (D1) |
| 2026-12-29 | #5 | Upstream sync to `e24af6967` |
| 2026-12-29 | #6 | P1a: host-core team domain |
| 2026-12-29 | #7 | P1b: runtime tools and identity, launch wiring, end-to-end test |
| 2026-12-29 | #8 | P1c-1: instruction changes need the user's approval |
| 2026-12-29 | #10 | P1c-2: sidebar Team section, bot conversation, header, list filtering |
| 2026-12-30 | #10 | Chief conversation is created lazily on first open |
| 2026-12-30 | #11 | P1c-2b: a bot conversation is an Agent-mode-only surface (host refusal, composer/tray/scheduled/slot/archive/topbar) |
| 2026-12-30 | #12 | P1c-3a: Team settings tab with the bot editor, restore, and the team default model |
| 2026-12-30 | #13 | P1c-3b: bot details work panel tab, conversation-header entry, Open team / New bot shortcuts |
| 2026-12-30 | #14 | P1c-3c: onboarding cards and the plugin store import |
| 2026-12-30 | #15 | P1d: plugin prototype retired |
| 2026-12-30 | — | P1 live checks passed: acceptance #1, #2, #8 Met (recorded without a code PR) |
| 2026-12-30 | #17 | Team settings import entry: the persistent recovery path after dismissing the onboarding card |
| 2026-12-30 | #18 | P1c-4 management completion: permanent lead (kv identity, refused delete/demote, editor lock), sidebar "+" and row context menu, permanent delete of deleted bots (`team.bot.purge`) |
| 2026-12-30 | #19 | P2a host work domain: `team_work` schema v2, six work tools with cycle refusal and derived states, `team.work.list/cancel` RPC; tools undeclared until P2b delivery |
| 2026-12-31 | #20 | P2b delivery and waking: ten team tools declared, `team.work.deliverable` RPC, main's team-delivery service and `@team` dispatch exemption, claim-time note riding, `stop_bot` with runtime interrupt, delegation guidance in the team prompt, `e2e-team-p2` |
| 2026-12-31 | — | P2b live check found the delegation gap: the lead had no folder (blind Glob, asked the user) and did the work itself instead of delegating; recorded without a code PR, fixed in P2b-2 |
| 2026-12-31 | #21 | P2b-2 workspace semantics: creator column (team schema v3, lead backfill), folder awareness in the team context and prompt, delegate-first guidance for hands-on work |
| 2026-12-31 | #22 | Fix: the v3 backfill read the lead from `team_meta` instead of the `kv` table, so pre-column bots kept no creator; team schema v4 re-runs the adoption from the right source, and the bot editor now sends every field explicitly so "App default", "no working folder" and cleared instructions actually clear |
| 2026-12-31 | — | P2b live checks: delegation happy path passed (Chief delegates, Coder wakes with its folder, the report returns, Chief credits the worker); the failure path exposed two prompt gaps — a blocked report was silently self-served without telling the user, and a re-delegation request was refused because "the work was already done" — both fixed by the P2c prompt rules |
| 2026-12-31 | #23 | P2c work cards and reliability: session messages render the work id and live state in both conversations, a delegation that has settled three identical rounds asks the user before running again, a folder-less target with a file brief is warned at call time, the settle hook holds a parent's report for open children and releases it once, and the prompt binds the delegation rules the live runs showed missing |

## Decisions taken during implementation

| Date | Decision | Why |
| --- | --- | --- |
| 2026-12-29 | The team versions its own tables in `team_meta` | `user_version` is upstream's sequence; a fork number would collide on the next sync |
| 2026-12-29 | Only a Main Bot or the user changes a working folder; only opened projects are allowed | The folder decides what a bot can read without asking |
| 2026-12-29 | No `ask_user` tool; bots use the existing `asktool` | It already shows a choice card and is always declared |
| 2026-12-29 | `stop_bot` moves to P2 | Before delegation, bots only run when the user talks to them, and the user has a Stop button |
| 2026-12-29 | Bot conversations get no `Task` tools and no `EnterPlanMode` | D4, and team sessions run in Agent mode |
| 2026-12-30 | `team.open` persists the Chief bot row but not a session row; the conversation starts on the first `team.conversation.open` | `team.open` runs during renderer startup, and an eagerly created chief session changed the raw `session.list` count for fresh profiles, breaking the empty-slot reuse invariant (US-UI-11) |
| 2026-12-29 | A bot changing any existing bot's standing instructions raises an approval card, in every permission mode, with no "allow for session" (user decision) | Text from a web page or file must not make itself permanent in a system prompt |
| 2026-12-30 | A stale team default model (removed provider, missing credentials) falls back to the app default instead of failing `create_bot` | 03 §2.2 reserves `TEAM_MODEL_UNAVAILABLE` for a model the creator named explicitly; a stale stored default must not block team growth |
| 2026-12-30 | P1c-3 splits: the settings tab first (P1c-3a), then the details panel and onboarding (P1c-3b) | The settings tab owns every user-only edit (§2.1) and needs its RPC surface; the panel and card read what it writes, and each PR stays reviewable |
| 2026-12-30 | The uncommitted follow-up work found in the `feat/team-sidebar` worktree was re-landed on current `main` selectively: the Agent-mode lock and the surface exclusions were kept and adapted; its draft team store, sync, sidebar section and IPC (older shapes of what PR #10 landed) were dropped | Re-applying the draft versions would downgrade the reviewed PR #10 versions; only the main-missing behaviour is valuable |
| 2026-12-30 | P1c-4 records and closes a P1c-2 scope omission: 03 §9 had always put the sidebar's "+" New bot entry in P1, but no P1c slice carried it and it was never marked deferred | Untracked plan items die silently; the ledger note keeps the gap auditable instead of rediscovering it in review |
| 2026-12-30 | The lead is a kv-recorded identity (`team/leadBotId`), not a name convention and not a schema column | A name can be renamed; a column needs a schema bump P2 would have to carry anyway. Existing profiles adopt their first live Main Bot on the next `team.open`, so no migration runs |
| 2026-12-30 | `team_work` derives its live state by joining the collaboration message at read time (memoized per tree read); the stored column holds only team-owned transitions (`queued`, `waiting`, `cancelled`) | A settle hook into `session_collaboration` would race the startup fence and the receipt path; deriving cannot leave the two disagreeing, and a restart self-heals by construction |
| 2026-12-30 | The work tools stay out of `TEAM_TOOL_NAMES` in P2a and join it in P2b together with the waking delivery | A declared tool whose work never starts (nothing wakes the target before P2b) would be a silent black hole for the model; every shipped increment stays honest |
| 2026-12-30 | `stop_bot` moves from P2a to P2b | Stopping a running turn is a runtime action; host-side only the queued messages could be cancelled, which is half the tool |
| 2026-12-30 | The parent of a delegation resolves from the turn: the collaboration message admitted for this turn names the work the caller is running | `delegate_work` takes no parent argument, so the tree follows the real execution chain and a model cannot forge a deeper parent |
| 2026-12-31 | Notes ride a task at claim time, not at pull time: `begin_delivery` merges queued `@team` notes into the task row's turn input and marks them delivered, exactly one collaboration row binds the turn | The `turn_id` unique index allows one non-completion row per turn; merging at freeze keeps the transcript, provenance re-derivation and the receipt in agreement, and a read-only deliverable pull can never strand a note by stamping it early |
| 2026-12-31 | A note alone never wakes anyone; it waits for the next task toward the same part | A note is FYI by design (03 §4.1); waking an idle bot for it spends a full turn on no work, and the exactly-once claim still delivers it with the very next task |
| 2026-12-31 | The 3-turn no-progress pause moves to P2c with the work cards | The pause is visible as a card state; shipping the runtime counter without its surface would pause bots with nothing the user can see or resume |
| 2026-12-31 | Workspace access is creator-based (own folder + current folders of created bots), not "all Main Bots read all", and Chief gets no exception | A sub-team's boundary must ring when crossed (one approval card), and coordination needs routing, not ambient read; boundaries that never prompt are decoration |
| 2026-12-31 | The access set derives from current folder state, never a creation-time snapshot | The creator's relation is to the bot and its work, which move with the folder; deriving also avoids a permission ratchet (a moved-away folder leaves the set) |
| 2026-12-31 | Pre-column bots backfill their creator to the lead on the v3 migration | The lead built the team in practice, so the backfill matches reality; a missing lead leaves them NULL, granting nothing |
| 2026-12-31 | The v3 creator backfill queried `team_meta`, but the lead identity lives in `kv` (ns `team`, key `leadBotId`); the first test passed vacuously because the create path had already recorded the creator | A migration step must be tested against the state it repairs, not the state a fresh create already produces; v4 re-runs the adoption from `kv` and heals profiles that already ran the broken step |
| 2026-12-31 | The bot editor sends every editable field explicitly, including empty strings | host-core's patch contract is "missing = unchanged, empty = clear"; omitting empty fields made "App default", "no working folder" and cleared instructions silently keep the old value — a live check caught it as "save did not take effect" |
| 2026-12-31 | A bot cannot change its own working folder (kept from P1) and the prompt tells folder-less bots to ask the user — not to self-assign | Changing one's own folder rolls the part the turn runs in; the flow stays in conversation (the bot asks, the user sets once, inheritance covers the sub-team) and a folder-change approval card is a P2c candidate alongside `work_dir` |
| 2026-12-30 | Permanent delete is only reachable from the Deleted list, as an armed second click, and cascades the bot's sessions and transcript files through the same cleanup `sessions::delete_session` uses | The two-step path keeps the reversible step always available; orphaning a purged bot's sessions would leak rows no surface can open |
| 2027-01-02 | `work_dir` rides the `team_work` row (schema v5), not `turn_queue` | `turn_queue` is upstream's table and cannot grow a fork column; a per-message lookup (`team.work.forMessage`) recovers the folder for both direct delivery and queue drain without touching the upstream turn contract |
| 2027-01-02 | A `work_dir` must be a project the user has opened (`ensure_project_folder` canonicalizes and checks `project_id`) | A free-form path would let a bot pick what it can read; the project list is the user's own boundary |
| 2027-01-02 | The approval card for an out-of-set `work_dir` mirrors `confirm_delegation_loop` (args preview names the folder and the access set; deny answers `TEAM_FORBIDDEN`) | A sub-team boundary crossed silently is not a boundary; one approval keeps the flow conversational instead of failing the tool cold |
| 2027-01-02 | The runtime learns `workspaceRootKind: "delegated"` beside the root, and `firstMismatch` normalizes the absent kind to the constructor's default | A delegated folder must not carry the git-worktree rules of a session's own isolation (no settle/merge story), and an absent kind must keep matching the default or every isolated session would rebuild its runtime per prompt |
| 2027-01-02 | Main's bridge tolerates `TEAM_UNAVAILABLE` when it looks up a work's folder: the prompt proceeds without the folder and logs | Plugin delivery must not hard-depend on team state; the folder is an optimization of the turn's cwd, not a precondition of delivering the message |

## Open questions

- None that block the next slice.

## Known gaps

- Changing model or permission preset in the composer of a bot conversation
  is not written back to the profile (P1c).
- A bot can still rewrite a role or name without approval. Both are one line
  and appear in other bots' rosters.
- The LAN web page shows an instruction approval as a generic tool card.
- The plugin prototype's tools are still offered beside the team tools until
  the plugin is retired (P1d).
- After a profile edit the old text stays in the transcript's first system
  message until the next compaction; the update is appended and labelled.
- The details panel shows no context percentage yet: the per-part context
  read arrives with the P4 context steward.
- The Team section's run-state dot is the app store's `runningSessions`
  flag only (a minimal P1c-2 read of "the bot is producing a reply"), not a
  deeper per-bot busy signal.
- A queued completion receipt that no one claimed before a restart is
  closed `interrupted` by the startup fence (it is kept as data, but never
  wakes the delegator). Surfaced while writing the P2c restart assertion;
  receipt durability is a batches/`turn_queue` question, not a work-domain
  one.
- A deferred parent report carries the parent's turn-end text, which may
  predate the child's outcome; the parent can follow up to its delegator
  after its post-child turn, but the receipt itself is not rewritten
  (03 §4.2 records the timing as the contract).
- The pause detects identical rounds of one exact brief toward one bot; a
  loop whose briefs differ each round is caught only by the collaboration
  hop budget.
- Surfaces that still use the upstream name: [fork-delta.md](fork-delta.md).

## How to verify

```bash
cargo test -p host-core --locked team::
pnpm build:js
pnpm --filter @pi-desktop/agent-runtime exec vitest run src/team
node --test apps/desktop/test/team-*.test.mjs
cargo build -p host-core --locked && pnpm test:e2e:team-p1
pnpm test:e2e:team-ui
node --test apps/desktop/test/team-settings-page.test.mjs
node --test apps/desktop/test/team-details-panel.test.mjs
node --test apps/desktop/test/agent-host-bridge-work-dir.test.mjs
```

`test:e2e:team-ui` runs the real desktop with a fixture model; on the macOS
development machine it hits the Electron sandbox limit of
[fork-workflow.md](fork-workflow.md) §7, so judge it by CI.

Local-only test failures on the macOS development machine are listed in
[fork-workflow.md](fork-workflow.md) §7.
