# 02 — Architecture

- Status: draft for review
- Decision record: [ADR bot-team-core](../../adr/bot-team-core.md) (Accepted)
- Facts below were checked against the source at `c8fdbceb7`
  (base `origin/main` `c727cbef3`). File paths are relative to the repository
  root unless stated.

## 1. Constraints this design keeps

From `AGENTS.md` §4 and §7. The process model stays frozen:

```text
Renderer ─▶ Preload IPC ─▶ Electron Main ─▶ Rust host-core / Node agent runtime
```

| Rule | Consequence for the team |
| --- | --- |
| SQLite is owned only by host-core | All team state (bots, groups, ledger, work, memory) lives in host-core tables. Main and the renderer never persist team state themselves. |
| Electron Main is a thin orchestrator | Main runs *schedulers* (group turn routing, delivery dispatch) and forwards calls; every rule and every write is a host-core RPC. |
| Agent execution stays out of the renderer | Bots run as ordinary sidecar sessions. |
| `packages/shared` has no desktop dependency | Team wire types go in `packages/shared/src/team.ts`. |
| Hotspots shrink or stay stable | `rpc/mod.rs` (11,235 LOC), `sessions.rs` (8,456), `runtime.ts` (9,688), `Sidebar.tsx` (2,731), `electron/main/index.ts` (1,290), `app-store.ts` (488) each get at most a routing or wiring line. All logic goes into new modules. |
| Architecture changes need an ADR | The ADR above records them. |

Documentation drift found while designing: the root `AGENTS.md` §2 routed to
six scoped `AGENTS.md` files that do not exist (Electron main, IPC,
host-core, agent runtime, Plugin SDK, shared). Only
`apps/desktop/src/AGENTS.md` (and `docs/plugin-plan/AGENTS.md`) exist. Fixed
in P0: the table lists only existing files.

## 2. Layer map

```text
Renderer  apps/desktop/src/features/team/
          ├─ team-store.ts, team-sync.ts        (feature store, like experts)
          ├─ SidebarTeamSection.tsx            (one mount line in Sidebar)
          ├─ BotConversationHeader.tsx         (bot chat = existing SessionPane)
          ├─ group/GroupChatPage.tsx           (ledger view, new page kind)
          ├─ details/BotDetailsPanel.tsx       (work-panel tab)
          └─ settings/TeamSettingsPage.tsx     (new Settings tab)
            │ window.piDesktop.invoke("pi-desktop/team/…")
Main      apps/desktop/electron/main/team/
          ├─ team-ipc.ts                       (validate + forward)
          ├─ team-delivery.ts                  (start turns for work + groups)
          ├─ group-runner.ts                   (routing, barriers, timeouts)
          └─ team-launch.ts                    (teamContext for session launch)
            │ host.call("team.*")
Host-core crates/host-core/src/team/          (domain: model, repository, rules)
          ├─ schema.sql
          ├─ bots.rs, groups.rs, ledger.rs, work.rs, memory.rs, rights.rs
          crates/host-core/src/rpc/team_rpc.rs (thin adapter, one prefix arm)
          crates/host-core/src/team/migrations.rs  (own schema version, §3)
Runtime   packages/agent-runtime/src/team/
          ├─ team-tools.ts                     (AgentTool[] for team sessions)
          └─ team-prompt.ts                    (authoritative "team" section)
Shared    packages/shared/src/team.ts          (wire types, tool names)
          packages/shared/src/protocol.ts      (IPC channel constants)
```

Each new area follows an existing precedent: host domain modules like
`session_goals/` with thin `rpc/goals_rpc.rs` (214 LOC) and a prefix arm in
`rpc/mod.rs`; renderer feature stores like `features/experts/experts-store.ts`
plus `experts-sync.ts`; runtime tool modules like `bash-job-tools.ts` and
`scheduled-tools.ts` that return `AgentTool[]`; IPC modules like
`ipc/goals-ipc.ts`.

## 3. Data model (host-core)

**The team has its own schema version and never touches `user_version`.**
`user_version` is upstream's linear sequence (46 since the sync of
2026-12-29, the number this design first reserved). A fork number taken from
that sequence would collide: a fork database at 47 would skip upstream's own
migration 47 on the next sync. Instead:

- A `team_meta(key, value)` table holds `schema_version` for the team.
- `team::migrations::ensure(conn, path)` runs once in `Database::open`,
  after upstream's chain (one call in `db/repositories.rs`). It creates the
  tables on first use and applies team steps 1, 2, 3, … in order, each in a
  transaction, with `create_migration_backup` before changing a non-empty
  database.
- A team version newer than the build disables the team (tools and RPC fail
  with a clear error) without blocking the rest of the app.
- The team adds no columns to upstream tables.
- Each step has tests for a fresh database, an upgrade from every earlier
  team version, and a newer version.

### 3.1 Tables

```sql
-- P1
CREATE TABLE team_bots (
  id              TEXT PRIMARY KEY,          -- "bot_" + 12 hex
  name            TEXT NOT NULL,             -- unique among live bots (NOCASE)
  role            TEXT NOT NULL DEFAULT '',
  color           TEXT,
  avatar          TEXT,                      -- host-owned file ref or built-in id
  instructions    TEXT NOT NULL DEFAULT '',  -- ≤ 8,000 chars
  is_main         INTEGER NOT NULL DEFAULT 0,
  is_private      INTEGER NOT NULL DEFAULT 0, -- P6
  provider_id     TEXT,                      -- NULL = app default model
  model_id        TEXT,
  thinking_level  TEXT,
  permission_mode TEXT NOT NULL DEFAULT 'inherit', -- user-only (04 §5)
  project_id      INTEGER REFERENCES projects(id) ON DELETE SET NULL, -- working folder
  sort_section    TEXT,                      -- sidebar section label
  sort_index      INTEGER NOT NULL DEFAULT 0,
  revision        INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  deleted_at      INTEGER                    -- soft delete; history protected
);
CREATE UNIQUE INDEX idx_team_bots_name ON team_bots(name COLLATE NOCASE)
  WHERE deleted_at IS NULL;

-- Which host session is which part of which conversation.
CREATE TABLE team_parts (
  session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  bot_id      TEXT NOT NULL REFERENCES team_bots(id),
  group_id    TEXT REFERENCES team_groups(id),   -- NULL = private conversation
  part_index  INTEGER NOT NULL,                  -- 1, 2, …
  state       TEXT NOT NULL CHECK (state IN ('active','archived')),
  handoff     TEXT,                              -- P4 handoff note
  created_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_team_parts_active
  ON team_parts(bot_id, IFNULL(group_id, '')) WHERE state = 'active';

CREATE TABLE team_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- P3
CREATE TABLE team_groups (
  id            TEXT PRIMARY KEY,               -- "grp_" + 12 hex
  name          TEXT NOT NULL,                  -- ≤ 60, unique among live groups
  notice        TEXT NOT NULL DEFAULT '',       -- ≤ 2,000, injected every turn
  admin_bot_id  TEXT REFERENCES team_bots(id),
  reply_mode    TEXT NOT NULL DEFAULT 'admin' CHECK (reply_mode IN ('admin','round')),
  project_id    INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  permission_override TEXT,                     -- user-only uniform preset
  revision      INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE TABLE team_group_members (
  group_id TEXT NOT NULL REFERENCES team_groups(id),
  bot_id   TEXT NOT NULL REFERENCES team_bots(id),
  joined_at INTEGER NOT NULL,
  last_seen_seq INTEGER NOT NULL DEFAULT 0,     -- ledger cursor for deltas
  PRIMARY KEY (group_id, bot_id)
);
CREATE TABLE team_ledger (
  group_id    TEXT NOT NULL REFERENCES team_groups(id),
  seq         INTEGER NOT NULL,                 -- per group, gapless
  author_kind TEXT NOT NULL CHECK (author_kind IN ('user','bot','system')),
  author_bot_id TEXT REFERENCES team_bots(id),
  kind        TEXT NOT NULL CHECK (kind IN ('message','progress','result','notice','event')),
  content     TEXT NOT NULL,                    -- ≤ 32 KiB, Markdown
  mentions    TEXT,                             -- JSON array of bot ids (user messages only)
  work_id     TEXT,                             -- links a result to work (P2)
  source_turn_id TEXT,                          -- member turn that produced it
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (group_id, seq)
);

-- P2
CREATE TABLE team_work (
  id            TEXT PRIMARY KEY,               -- "W" + base32
  parent_work_id TEXT REFERENCES team_work(id),
  from_bot_id   TEXT REFERENCES team_bots(id),  -- NULL = user
  to_bot_id     TEXT NOT NULL REFERENCES team_bots(id),
  group_id      TEXT REFERENCES team_groups(id),
  collaboration_message_id TEXT UNIQUE,         -- session_collaboration_messages.id
  request_id    TEXT,                           -- caller idempotency
  follow_up_to  TEXT REFERENCES team_work(id),
  title TEXT NOT NULL, brief TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','running','waiting','completed','failed','cancelled')),
  result TEXT, error TEXT,
  created_at INTEGER NOT NULL, settled_at INTEGER,
  UNIQUE (from_bot_id, request_id)
);

-- P4
CREATE TABLE team_memory (
  id          TEXT PRIMARY KEY,
  scope_kind  TEXT NOT NULL CHECK (scope_kind IN ('bot','group','team')),
  scope_id    TEXT NOT NULL,                    -- bot id, group id, or 'team'
  topic       TEXT NOT NULL DEFAULT '',         -- '' = index entry
  text        TEXT NOT NULL,                    -- ≤ 300 chars per entry
  pinned      INTEGER NOT NULL DEFAULT 0,
  source      TEXT NOT NULL,                    -- user|bot|review|import
  written_by  TEXT,                             -- bot id or 'user'
  created_at  INTEGER NOT NULL,
  valid_until INTEGER, superseded_by TEXT       -- never destroyed (03 §6)
);
CREATE VIRTUAL TABLE team_memory_fts USING fts5(text, content='team_memory', content_rowid='rowid');

-- P5
CREATE TABLE team_group_tasks (...);  -- 03 §5.6
CREATE TABLE team_group_todos (...);  -- 03 §5.7
CREATE TABLE team_goals (...);        -- 03 §5.8
```

The exact P5 columns are specified in 03 and frozen when P5 starts.

Team schema version 1 (P1) also creates `team_groups` (empty until P3), because
`team_parts.group_id` references it and SQLite cannot add a foreign key to
an existing table. Every other later table arrives in its own phase
migration.

### 3.2 Ownership and deletion

- **Bots are soft-deleted.** `deleted_at` hides the bot; its parts, ledger
  entries, work, and memory stay readable in history and are purged only by
  an explicit user action ("Delete history") in Team settings. This keeps
  group transcripts intact after a member leaves.
- **Part sessions are never deleted while the bot exists.** The host refuses
  `session.delete` and a plugin's session delete for a session with a
  `team_parts` row. `projects.remove` skips these sessions, so they lose their
  folder but keep their history. The ordinary sidebar does not show team sessions, so the
  user is not offered a delete that would be refused.
- `ON DELETE CASCADE` on `team_parts.session_id` remains as a safety net for
  project removal paths that hard-delete sessions; the team domain then marks
  the conversation broken and opens a new part on next use.

### 3.3 Session summaries

`SessionSummary` (`crates/host-core/src/sessions.rs`) gains an optional
`team: { botId, groupId?, part, state }` field, filled from `team_parts`
after the summary query (like the worktree summary), so upstream's SQL is
unchanged. It is additive and
`skip_serializing_if = None`, so older consumers are unaffected. The renderer
uses it to keep team sessions out of Recent and Projects, and to render a bot
header instead of a session title.

## 4. A bot is a chain of host sessions

```text
Bot "Reviewer"
 ├─ private conversation: part 1 (archived) ─▶ part 2 (active)   ← user chats here
 ├─ group "Migration": member part 1 (active)                     ← group turns run here
 └─ group "Docs":      member part 1 (active)
```

- **Creating a bot** (`team.bot.create`) inserts `team_bots` and, in the
  same transaction, creates its first private part: an `agent` session with
  the bot's name, project, model, thinking level, and permission mode, and a
  `team_parts` row, which is what marks the session as a team session. No collaboration `spawn` is involved, so the
  worker rule ("workers cannot create workers") does not apply: who may
  create bots is decided by team rights (03 §3), not by session links.
- **Profile is the source of truth.** `team.bot.update` updates the profile
  and, in the same transaction, applies model / thinking / permission /
  project to every active part of that bot (`session.configure` equivalent
  inside host-core). A running turn keeps its settings; the change applies to
  the next turn. This replaces the prototype's "copy the lead's mode once"
  behaviour (`../pi-bot/03-lifecycle.md` §8).
- **The working folder is the bot's project.** Changing it (or the group's
  folder) closes the active part and opens a new one, because transcripts
  and scratch directories are bound to a project.
- **Parts.** P1 has one part per conversation and relies on compaction. P4
  adds rollover (03 §2.5): the context steward may close the active part
  with a handoff note and open part N+1; the UI shows parts as one scroll.

## 5. Identity is a system section, not reference data

The prototype delivered the persona through `onSessionContext`, which the
runtime frames as `<plugin-context trust="untrusted">` on the user message.
The core design replaces it.

- **Launch.** `apps/desktop/electron/main/runtime/session-launch.ts` asks
  `team/team-launch.ts` for a `teamContext` when the session has a `team` binding
  (one call, beside the existing `expertPayload`). Host-core assembles it
  (`team.context.forSession`): bot identity, instructions, rights, group
  notice and member list for member sessions, and the team roster (names,
  roles, Main flags; private bots shown only by name). Live state (busy,
  waiting) is **not** included, to keep the prompt cache stable; bots read it
  with `list_bots`.
- **Runtime.** `team/team-prompt.ts` renders `teamContext` as its own
  `composeSystemPrompt` section `team`, placed directly after `runtime`. System sections are stored in compaction checkpoints
  (`systemMessageJson`) and recomposed at launch, so the identity survives
  compaction and restore. A profile or roster edit reaches a live runtime
  through `setTeam` and is appended as a section update from the next turn.
- **Size.** Bounded to 6,000 characters plus the bot's instructions (≤
  8,000). The roster is truncated by section with a "use list_bots" line.

## 6. Team tools are core tools

The prototype's biggest failure in real use: plugin tools are deferred behind
`ToolSearch` (4 per search), the model called them without activating them
("Tool … not found") and invented arguments for schemas it had not seen
(`../pi-bot/07-validation.md` §2.4).

- `packages/agent-runtime/src/team/team-tools.ts` builds the team tools as
  `AgentTool[]` when the launch carries `teamContext`; ordinary sessions do
  not get them.
- `runtime.ts` gains one spread line in `buildToolDefinitions()` and one
  condition in `isCoreTool()`: team tools are always declared and active in
  team sessions. No `ToolSearch` step.
- Execution: each tool calls `host.call("team.tools.execute", { sessionId,
  turnId, toolName, args })` through the existing host proxy
  (`packages/host-runtime/src/agent-sidecar.ts` `HOST_PROXY_ALLOWED` gains
  `team.tools.execute`). Host-core resolves **who is calling from
  `sessionId` → `team_parts`**, never from arguments, then checks rights.
  Tools that must start turns (delegation, group posts) return a delivery
  request that Main's `team-delivery.ts` performs, the same split as session
  collaboration today.
- Tool set by phase: 03 §8. Errors use stable codes and messages that name
  who can act ("Ask a Main Bot to create bots"), since the model sees only
  the message text (`../pi-bot/02-contracts.md` §6.3).
- **Task subagents in team sessions:** `Task`, `TaskSend`, `TaskList`,
  `TaskStop` are not offered in team sessions. Parallel work is done by
  other bots, which keeps every unit of work visible on the team. Background
  Bash (`BashOutput` / `BashList` / `BashStop`) stays.
- **Modes:** team sessions run in Agent mode. Plan and Goal task slots are
  not offered; group goals (P5) replace them for multi-bot work.

## 7. Coordination: bot-to-bot work

### 7.1 Reuse of the collaboration ledger

`crates/host-core/src/session_collaboration/` already provides durable
messages, delivery by turn admission, exactly-once settlement with result
text, completion receipts back to the sender, permission ceilings, an inbox
cap, a hop budget, and startup recovery. P2 builds `delegate_work` on it:

- `team_work` is the team-level record; each row points to one
  `session_collaboration_messages` row (`collaboration_message_id`).
- Source and target are the **active private parts** of the two bots (or
  their member sessions inside a group).
- The collaboration `plugin_id` column carries the reserved principal
  `@team` for team traffic. Collaboration permission checks still apply.
- The bounded discovery list (`MAX_DISCOVERABLE_SESSIONS = 100`) is not used:
  the team index is `team_bots` / `team_parts`, which fixes the prototype's
  `available: false` defect class at the root.

### 7.2 Changes the team needs on top

| Need | Change |
| --- | --- |
| Delegation trees ("report up only after children settle") | `team_work.parent_work_id`; the collaboration settle hook asks the work domain (`holds_open_children` / `released_parents` in `team/work/receipts.rs`) before it sends a receipt: a parent whose message finished while a child is open holds its report, and the settle, cancel or startup recovery that closes the last child releases it — once, idempotent by the receipt's own reply uniqueness. The seam is those two queries from `settlement.rs`; plugin collaboration is untouched |
| Ask back without blocking the target forever | `ask_back` creates a child work item toward the delegator and puts the asking work in `waiting` |
| No infinite loops | Refuse a delegation that closes a wait cycle (graph check in `work.rs`); keep the collaboration hop budget as a second guard; pause a delegation whose exact brief has settled three identical rounds in a row (Continue / Cancel card, 03 §4.2) |
| Results are not new requests | A result never starts work; a follow-up needs `follow_up_to` |
| Busy target | Work queues behind the target's current turn (existing inbox and `turn_queue`); user messages to a busy bot are steer or queue (existing composer behaviour) |
| Idempotency | `UNIQUE (from_bot_id, request_id)` |

### 7.3 Workspace access (decided with P2b-2)

A bot's **workspace access set** is its own working folder plus the current
folders of the bots it created (`team_bots.created_by_bot_id`, team schema
v3; the v3 backfill read the lead from the wrong table and v4 repairs it). The rule the design landed on, after weighing the alternatives:

- **Creator-based, not "every Main Bot reads everything"**: a sub-team's
  workspaces are visible to its own lead and the user, not to every Main Bot.
  Boundaries that never prompt are not boundaries.
- **Derived from current state, not creation history**: when a child's
  folder changes, the creator's access set follows; the old folder leaves
  the set unless another child holds it. No permission ratchet.
- **No Chief exception**: the permanent lead coordinates, and coordination
  needs routing (text briefs), not ambient read. A cross-subtree delegation
  asks the user once (approval card) instead of silently crossing.
- **Chief is not privileged in power, only in existence**: every Main Bot
  administers all bots (folder changes included) and builds its own
  sub-team in its own workspace. Chief differs in lifecycle (permanent,
  undeletable lead) and role (the default global entry point), not in
  rights. The user keeps preset / Main / private / delete exclusively.

Two flows this enables:

- `create_bot` without a folder argument inherits the creator's folder
  (already the P1 rule): setting the lead's folder once makes the whole
  sub-team work there. An explicit folder wins; an explicit empty string
  means none; the settings UI's "no folder" choice stays explicit.
- `delegate_work` gains an optional `work_dir` (landed in P2d): the
  delegator attaches a folder from its access set and the worker's turn
  runs there; a folder outside the set raises a user approval card
  (`args_preview` names the folder and the access set; deny answers
  `TEAM_FORBIDDEN — outside your workspace`). The folder must be a project
  the user has opened (`ensure_project_folder` canonicalizes and checks
  `project_id`, so a bot cannot conjure access to an arbitrary path).
  Implementation facts: the folder rides the `team_work` row (team schema
  v5, `work_dir` column — not `turn_queue`, which is upstream's table), the
  delivered task names it (`Working folder for this task: …`), and Main's
  agent-host bridge asks the host `team.work.forMessage` RPC for the
  pending message to inject a per-turn `workspaceRoot` into the launch
  (covering both direct delivery and queue drain, without touching the
  upstream turn contract; if the host is briefly unavailable the prompt
  proceeds without the folder and logs). The sidecar passes the root with
  `workspaceRootKind: "delegated"` so the runtime uses the delegated-
  workspace guidance instead of the git-worktree rules that apply to a
  session's own isolation worktree; `projectPath` keeps the session's own
  project identity. A bot cannot change its own folder while a turn runs
  (its part would roll under it), so a folder-less bot asks the user —
  or, for non-Main bots, a Main Bot — to set one.

The team context tells each bot its own folder and every teammate's
current folder, so a folder-less lead asks instead of blind-globbing an
empty workspace, and a lead routes file work to a bot whose folder covers
it.

## 8. Group chats

The renderer's transcript has no author field (`UiMessageRole` is
`user | assistant | system | tool`, `packages/shared/src/types/messages.ts`).
Rather than change the persisted message contract of every session, a group
is **its own conversation surface backed by the ledger**.

- **Ledger.** `team_ledger` is the group's visible history with authors. It
  is the only thing the group page renders.
- **Member sessions.** Each member has one host session per group (a part
  with `group_id`). Its transcript is the member's private working context
  for that group; the user can open it from the member's card for
  inspection.
- **A user message** is appended to the ledger, then `group-runner.ts` in
  Main routes it:
  - `admin` reply mode: unaddressed messages invite the admin; `@Name` or
    `@all` invite the named members **in parallel**.
  - `round` mode: members are invited one at a time, admin first.
- **An invitation** starts a turn in the member session whose input is the
  ledger delta since that member's `last_seen_seq`, framed as quoted entries
  with authors and marked as group content (04 §4). The member's final reply
  is appended to the ledger as `author_kind = 'bot'` when the turn settles;
  `[PASS]` appends nothing.
- **No echo.** `@Name` written by a bot renders as a link and wakes nobody.
  Bots start group work only with `delegate_work` inside the group or
  `post_to_group` with `intent: "request"` (03 §5).
- **Progress.** A member still working 15 s after its first tool call posts
  progress entries (merged when under 30 s apart); its reply slot is freed
  so others can speak.
- **Barriers.** Several invitations from one user message share one barrier;
  the admin is woken once when all settle, to summarise. Implemented as a
  `team_work` parent with child items.
- **Notice and folder.** The group notice goes into each member session's
  `team` system section. The group folder overrides members' folders inside
  the group (member parts are created in the group's project).

## 9. Interfaces

### 9.1 Host RPC (`team.*`, `rpc/team_rpc.rs`)

| Method | Phase | Purpose |
| --- | --- | --- |
| `team.open` | P1 | The bots; creates Chief when the team is empty (Chief's conversation starts lazily on first `team.conversation.open`) |
| `team.bot.list / get / create / update / delete` | P1 | Profile CRUD by the user, including Main and preset; delete is soft |
| `team.bot.restore` | P1 | With the settings page |
| `team.bot.setPrivate` | P6 | User-only |
| `team.conversation.open` | P1 | Return (or create) the active private part of a bot |
| `team.context.forSession` | P1 | Build `teamContext` for launch |
| `team.tools.execute` | P1 | Run a team tool for a team session |
| `team.settings.get / set` | P1 | Team-wide settings (default model, onboarding state) |
| `team.work.list` | P2 | Derived work items for the conversation cards: one bot's, or the whole team's when no bot is named |
| `team.work.cancel` | P2 | The user cancels work the way a delegator does |
| `team.work.deliverable` | P2 | Every queued `@team` task that should wake its target bot, with the silent notes riding the same admission; main's team delivery pulls it on `team.changed` and dispatches through the session-collaboration dispatcher |
| `team.group.*`, `team.ledger.*` | P3 | Group CRUD, members, ledger append/page, invitations |
| `team.memory.*` | P4 | Entries, search, review proposals |
| `team.part.rollover` | P4 | Close and open parts with a handoff note |
| `team.task.*`, `team.todo.*`, `team.goal.*` | P5 | Group boards and goals |
| `team.import.piBotStore` | P1 | One-time import of the plugin prototype's `bots.json` (05 §P1) |

Each request type uses `#[serde(deny_unknown_fields)]` and an `authorize()`
step, following `rpc/background_jobs.rs`.

### 9.2 IPC (`pi-desktop/team/*`)

Renderer-facing channels mirror the user-allowed subset of the RPC table
(the renderer is the desktop principal). Events: `pi-desktop/team/changed`
(bot or group revision), `pi-desktop/team/ledger` (new ledger entries), and
`pi-desktop/team/work` (work state). Channels are added to `IPC.invoke` /
`IPC.event` in `packages/shared/src/protocol.ts`; the preload whitelist is
derived from them.

### 9.3 Renderer navigation

- Bot chat reuses the `chat` page: selecting a bot selects its active part
  session; `SessionPane` renders it with `BotConversationHeader`.
- A new page kind `group` is added to the `page` union in
  `stores/app-state.ts`, rendered in `features/app/AppShell.tsx`.
- Sidebar: `SidebarTeamSection` mounted once in `Sidebar.tsx` next to
  `SidebarRecentSessionsSection`; a new `SidebarModuleId` `team` lets users
  hide it. Recent and Projects filter out sessions with a `team` binding.

## 10. Compatibility and migration

- **Existing users**: no change unless they open the team. Ordinary sessions,
  modes, Task subagents, scheduled prompts, and plugins keep working.
- **Plugin prototype data**: `team.import.piBotStore` reads
  `plugins/data/<id>/bots.json` (both `local.pi-bot` and
  `io.github.hyy12345678.pi-bot`), creates bots for live sessions (binding
  the existing session as part 1), and leaves the file untouched. Lead
  sessions become ordinary sessions. The plugin is then retired (05 §P1).
- **Downgrade**: team tables do not change `user_version`, so a build
  without the team still opens the database and ignores them; team sessions
  remain ordinary sessions there. An older team build disables the team when
  it sees a newer team version (§3).
- **Remote hosts**: P1–P6 keep the team local. Team sessions are not routed
  through `BackendRouter`; remote-host support is a P7 item.

## 11. Keeping the fork syncable with upstream

Option B accepts a long-lived fork. To keep `git merge upstream/main`
cheap:

1. New code lives in new files (`team/` folders in every layer).
2. Edits to upstream files are limited to registration lines, listed in
   `docs/design/bot-team/fork-delta.md` (created in P0 and kept current).
3. Shared contracts change only additively (optional fields, new channels).
4. No reformatting or refactoring of upstream files.
5. Merge upstream into the fork at least every two weeks; run the team
   suites after each merge.

## 12. Test strategy

| Layer | Tests |
| --- | --- |
| Host-core | Rust unit tests per domain module; migration tests (fresh, upgrade, forced downgrade); rights matrix tests; cycle detection; settlement exactly-once and recovery |
| Runtime | `team-tools` unit tests (schemas, error mapping); system-section survival through compaction (fixture model) |
| Main | `node --test` for `group-runner` routing, barriers, timeouts with controlled clocks; `team-delivery` with a fake host |
| Renderer | Component tests for sidebar section, bot header, group page, settings forms; i18n key tests already enforce catalogs |
| E2E | Headless real host + real sidecar + fixture model, following `scripts/e2e-team-p1.mjs` (one suite per phase); Electron page checks only for real cross-process risk; `verify:ui:*` only on explicit request |
