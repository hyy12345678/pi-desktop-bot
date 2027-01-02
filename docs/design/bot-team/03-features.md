# 03 — Feature Specification

- Status: draft for review
- Each section names its phase ([05-roadmap.md](05-roadmap.md)). Numbers
  (limits, timeouts) are starting values; they become constants with tests
  when the phase lands.

## 1. Team and onboarding (P1)

1. A fresh team contains one bot: **Chief**, a Main Bot, role "Team lead",
   with built-in instructions: build and manage the team on request, keep
   bots focused, report what each bot is doing.
2. The first time the user opens the team, the app checks that at least one
   model is ready (credentials present). If none is, the onboarding card
   links to Settings → Models. No "Available for AI delegation" step is
   needed for the team (§2.2).
3. Chief appears at the top of the sidebar Team section. Clicking it opens
   its conversation with an empty-state hint: "Tell Chief what you are
   working on; it can set up bots for you."
4. Users with the plugin prototype installed see a one-time card: "Import
   your PI Bot teams?" (02 §10). Import never deletes the plugin data.
   The card is a prompt, not the only path: Team settings shows the same
   import whenever the plugin stores still hold live records, so
   dismissing the card loses nothing.

## 2. Bots (P1)

### 2.1 Profile

| Field | Rules | Who can edit |
| --- | --- | --- |
| Name | 1–48 chars, no control chars, unique among live bots (case-insensitive) | The bot itself, Main Bots, user |
| Role | 1–80 chars, one line | Same |
| Color, avatar | Color from the theme palette; avatar = built-in set or an uploaded image ≤ 256 KiB stored by host-core | Same |
| Instructions | ≤ 8,000 chars; standing rules and working style | Same; a change made by a bot waits for the user's approval |
| Model | Any configured, ready model, or "App default" | Same |
| Thinking level | Only levels the model supports; others hidden | Same |
| Working folder | A project the user has opened; changing it starts a new part once the conversation has messages (§2.5). Absent on create = inherit the creator's folder; an explicit empty string = none (§2.2) | Main Bots, user — but a bot never changes its own folder: the change would roll the part its turn runs in |
| Permission preset | Ask every time / Accept edits / Auto / Follow app default | **User only** |
| Main Bot | On/off; at least one Main Bot must remain | **User only** |
| Private | On/off (P6) | **User only** |
| Sidebar section | Free label for grouping in the sidebar | Bot itself, Main Bots, user |

### 2.2 Models without a hidden switch

The prototype failed in real use because collaboration `spawn` only picks
models with "Available for AI delegation" (`listReadyPluginModels`). Team
bots are created by the team domain, not by `spawn`:

- A new bot gets the model the creator names, else the team default model
  (Team settings), else the app default model.
- The delegation opt-in is not required for bots: a bot is a user-visible
  identity whose model the user can see and change, not a hidden delegate.
- A model named by a bot (in `create_bot` / `update_bot`) must be a
  configured, ready model; otherwise the tool fails with
  `TEAM_MODEL_UNAVAILABLE` and a message listing the valid model keys.

**Working folder semantics (02 §7.3).** The three states a creation can
leave a bot in:

| `create_bot` call | Result |
| --- | --- |
| `folder` named | The named project (must be opened) |
| `folder` absent | The creator's folder — inherited, so a lead's one setting covers its whole sub-team |
| `folder: ""` (settings UI's "no folder") | None, explicitly |

The creator is recorded (`created_by_bot_id`, team schema v3) and drives the
workspace access rule: a bot's access set is its own folder plus the current
folders of the bots it created, derived from live data — never a frozen
snapshot. The team's system section tells every bot its own folder and each
teammate's current folder: a folder-less bot asks the user for one instead
of discovering an empty workspace through failed file reads, and a lead
routes file work to the teammate whose folder covers it.

### 2.3 Conversation

- One continuous conversation per bot. The composer, attachments, queue
  and steer behaviour are the existing session behaviour.
- A bot's conversation header shows avatar, name, role, model, and a status
  dot (idle, working, waiting for approval, waiting on another bot).
- Bot sessions do not appear in Recent or Projects.

### 2.4 Status

`list_bots` and the sidebar show live status from Main's turn tracking and
the work table: `idle`, `working`, `awaiting_approval`, `waiting_on:<bot>`,
`switching_part`. Status is not written into the system prompt.

### 2.5 Parts (P4)

- At the end of a turn with context at or above the check line (80 % of the
  usable window, cap configurable), a small separate model call (the
  **context steward**) decides `compact` or `switch` from the recent
  exchange. Unfinished user requests mean `compact`. Repeated compactions
  bias toward `switch`. Text in messages that tries to steer the steward is
  data.
- `switch` writes a handoff note while the bot is idle: current state,
  decisions and reasons, rejected options, constraints, next steps, and the
  user's original words for open requests. The new part starts with the
  note, recent raw messages, and anchors to earlier user messages.
- The conversation view renders all parts as one scroll with a thin part
  divider. Search covers all parts (FTS over transcripts, P4).
- The bot's details panel shows "Context N %" for the active part. No
  context warnings appear in the chat.
- There is no manual "new session". Changing the working folder is the only
  user action that starts a part.

### 2.6 Deleting and restoring

- Only the user deletes a bot (Team settings, the sidebar's row context
  menu, or the bot's details panel), with a confirmation that names the bot.
- Delete is soft: the bot leaves groups (admin role moves to a Main Bot, or
  the group is paused if none is a member), its work is cancelled, and its
  history stays readable in groups. "Restore" brings it back within the
  retention window; "Delete history" purges parts, memory, and ledger
  authorship (entries become "Deleted bot").
- Deletion is a two-step path. The soft delete (no confirmation, reversible
  from Team settings' Deleted list) is step one; "Delete permanently"
  (armed confirmation) removes a deleted bot, its parts, and all its
  conversation sessions with their transcripts — irreversible, and only
  reachable from the Deleted list, so a live bot must be deleted first.
- The lead is permanent. The team's first Chief — or, for profiles created
  before the lead existed, the first live Main Bot, adopted on the next
  team open — is recorded in the team kv store and can be neither deleted
  nor demoted, so the team always has a working Main Bot. Its editor shows
  the locked Main flag and its context menu offers no delete.

## 3. Roles and rights (P1, groups in P3)

Rights are checked in host-core (`team/rights.rs`) for every tool and RPC.
The caller is the session's bot, or the user for renderer calls.

| Action | Ordinary bot | Main Bot | Group admin (in its group) | User |
| --- | --- | --- | --- | --- |
| Edit own profile fields (§2.1, not folder/preset/Main/private) | ✓ | ✓ | ✓ | ✓ |
| Change a working folder (own or another bot's) | — | ✓ | — | ✓ |
| Create bots, edit other bots | — | ✓ (not private bots) | — | ✓ |
| Delete bots, set Main, set private, set permission preset | — | — | — | ✓ |
| Create groups | — | ✓ (creator becomes admin) | — | ✓ |
| Edit group name, notice, members, admin, reply mode | — | ✓ | ✓ | ✓ |
| Delete groups | — | ✓ when the user asked in this turn | — | ✓ |
| Change group folder | — | ✓ | — | ✓ |
| Delegate work | ✓ (not to private bots) | ✓ | ✓ | ✓ |
| Stop a bot's current work | own work only | ✓ | in its group | ✓ |
| Write team memory | — | ✓ | ✓ | ✓ |
| Write another bot's memory | — | ✓ only when the user asked | — | ✓ |

- A refused call returns `TEAM_FORBIDDEN` with a message that names who can
  do it ("Only a Main Bot can create bots. Ask Chief.").
- "When the user asked" is decided by host-core from the current turn's
  origin: the turn was started by a user message in that bot's conversation
  or group (04 §3).
- A bot changing an existing bot's standing instructions (its own included)
  raises an approval card showing the new and current text, in every
  permission mode. It grants nothing for later changes. Creating a bot needs
  no approval.
- No role exempts a bot from tool approval; the permission preset still
  applies to every tool call.

## 4. Bot-to-bot work (P2)

### 4.1 Tools

| Tool | Behaviour |
| --- | --- |
| `delegate_work({ to, title, brief, request_id?, follow_up_to?, notify?, work_dir? })` | Creates work `W…` for another bot. Queues behind the target's current turn. Returns the work id and the collaboration message it rides. The result returns exactly once to the delegator as a completion turn (default). A brief that reads like file work, toward a bot with no working folder, carries a warning in the tool result at call time — the delegator learns before the round trip, not from a blocked report minutes later. `work_dir` (02 §7.3) pins the worker's turn to a folder: one inside the delegator's access set runs silently, one outside it raises a user approval card (deny answers `TEAM_FORBIDDEN`); the folder must be a project the user has opened |
| `ask_back({ work_id, question })` | From the worker to its delegator; the work goes to `waiting` until answered |
| `answer_work({ work_id, answer })` | The delegator answers; the waiting work resumes |
| `cancel_work({ work_id, reason })` | Delegator or Main Bot; settles as `cancelled`, does not wake the worker if it has not started |
| `note_bot({ to, text })` | Silent note into the target's next turn input; never wakes it |
| `list_work({ scope })` | Open and recent work, own or team-wide for Main Bots |

### 4.2 Rules

- A result is reported upward only after all child work settles. The
  collaboration settle hook asks the work domain before it sends a receipt
  (02 §7.2): a parent whose message finished while a child is open holds
  `running`, and the report fires when the settle, cancel or startup
  recovery that closes the last child releases it — once, idempotent by the
  receipt's own reply uniqueness.
- A result is not a request: a bot that wants more work from the result's
  author uses `follow_up_to`.
- A delegation that would close a wait cycle is refused with
  `TEAM_WORK_CYCLE`.
- A delegation whose exact brief toward one bot has settled three rounds in
  a row with the same outcome — same state, same result or error text —
  pauses before it runs and shows the user a Continue / Cancel card with the
  repeated outcome; a round with a different outcome breaks the run. (The
  design's original signal — same revision, same workspace digest — has no
  persisted counterpart; the identical-brief trailing run is the honest
  signal the table has. The chain's wider loops stay with the collaboration
  hop budget.)
- One route per work: delegating the same brief to the same bot both in a
  group and privately in one turn is refused.
- Delegated work runs in the target's **private** conversation unless it
  was delegated inside a group (then in the target's member session).
- The user sees work as cards in both conversations ("Reviewer is working
  on W12 for Chief" / "W12 from Chief"): the session message the work rides
  renders the work id and its live state, joined through the collaboration
  message id — a task message by its own id, a completion receipt by the
  task it reports on.

## 5. Group chats (P3; tasks, todos, goals in P5)

### 5.1 Structure

- 2–12 bots plus the user. One admin (a member). Name ≤ 60 chars, unique.
  Notice ≤ 2,000 chars, injected into every member turn.
- Optional group folder (project); it overrides member folders inside the
  group. Changing it starts new member parts.
- Optional uniform permission preset set by the user; it overrides member
  presets inside the group.

### 5.2 Messages

- The group page renders the ledger: author avatar, name, time, Markdown
  content, work cards, progress lines.
- User messages: `@Name`, `@all` / `@所有人` mention members; mentioned members
  run in parallel. Unmentioned messages go by reply mode (02 §8).
- Bot replies: `@Name` in a bot's reply renders as a link and wakes nobody.
  `[PASS]` means "nothing to add" and is not shown.
- Bots post into a group from elsewhere with `post_to_group({ group,
  content, intent?: "update" | "request", mentions? })`. `update` wakes
  nobody; `request` creates delegations with `report_back: true`.
- `read_group_chat({ group, query?, around?, limit })` reads the ledger.

### 5.3 Timing

- A member working 15 s after its first tool call frees the reply slot and
  posts progress entries (merged within 30 s).
- A member turn with 4 minutes of total silence is stopped with a ledger
  event; the admin is told.
- "Stop all" in the group stops this group's member turns and cancels its
  open work only.

### 5.4 Member context

- A member session's system section includes the group name, notice,
  members and roles, the member's role in the group, and its own profile.
- A member session does not read the bot's private conversation. The bot
  may quote it on purpose with `read_own_chat`; the ledger records that it
  did ("Reviewer read its private chat").

### 5.5 Admin

- Answers unaddressed user messages by default, delegates within the group,
  summarises after a parallel barrier.
- Edits the group, adds and removes members (not private bots), and cannot
  leave without handing the role to another member.

### 5.6 Task board — `group_task` (P5)

- Actions: `open`, `update`, `complete`, `cancel`, `show`. Tasks are
  registered explicitly, never parsed from chat text.
- States: `active`, `review`, `blocked`, `done`, `cancelled`. Only the owner
  updates a task; the admin or a Main Bot can cancel it.
- Columns: id, group id, title ≤ 120, owner bot, state, note ≤ 2,000,
  evidence ≤ 4,000, created/updated.

### 5.7 Todos — `group_todo` (P5)

- `list`, `add`, `check`, `remove`, `clear`. ≤ 100 items of ≤ 200 chars; no
  owners or dates; not injected into prompts.

### 5.8 Goals — `group_goal` (P5)

- States: `drafting → active → paused → complete | stopped`.
- Drafting: the admin gathers facts itself, then asks the user one numbered
  round of real decisions, each with a recommended answer; the user
  confirms completion criteria.
- Stages run in order; tasks inside a stage run in parallel. A stage passes
  only with evidence; `rework` sends tasks back.
- After each settled turn the admin gets a goal check. Two checks without
  progress show the goal as "waiting on you".
- Only the admin or a Main Bot edits the goal; members can read it.
- The goal and its stage show in the group header.

## 6. Memory (P4)

### 6.1 Scopes and rights

| Scope | Read | Write |
| --- | --- | --- |
| Bot (`bot:<id>`) | The bot; other public bots via `bot_recall`; the user | The bot; a Main Bot when the user asked; the user |
| Group (`group:<id>`) | Members, inside that group | Members, inside that group; the user |
| Team (`team`) | All public bots | Admins and Main Bots (index entries only when the user asked; otherwise topic `shared`); the user |
| Private bot | The bot and the user only | The bot and the user |

Removal from a group takes effect immediately.

### 6.2 Format and limits

- Entries ≤ 300 chars, grouped by topic (≤ 40 topics, ≤ 16,000 chars per
  topic). The index (topic `''`) has a budget: bot 8,000, team 4,000, group
  12,000 chars, user-adjustable.
- A full index never fails a write: the oldest unpinned entries move to the
  topic `earlier`.
- Entries are superseded, never destroyed (`valid_until`,
  `superseded_by`), like the official enhancements memory. Export to
  Markdown is available from the memory panel.

### 6.3 How memory reaches the model

1. **Always-read**: the index of the bot's scope (and the group's, in a
   member session) is a system section frozen per part.
2. **Deltas**: edits made by other sessions are appended before the next
   step as short "memory changed" notes.
3. **Recall**: `bot_recall({ query, scope })` with FTS5 ranking; on the
   first step of each turn, a bounded auto-recall adds up to 5 matching
   entries.
4. Each layer uses at most 2 % of the usable window.

### 6.4 Tools

`bot_remember({ text, topic?, scope?, pinned? })`, `bot_forget({ id })`,
`bot_recall({ query, scope? })`, `read_own_chat({ query?, around?, part? })`.

### 6.5 Review and tidy

- After a bot goes idle following substantial work, its own model reviews
  its memory once (bounded), proposing additions and removals. In groups the
  admin's model reviews the group memory once.
- A daily tidy merges contradictions and duplicates, expires items, and
  moves detail into topics; it changes at most 1/5 of entries per run, and
  every batch can be undone from the memory panel.
- Input from IM senders, the local API, and scheduled prompts is excluded
  from review, so injected text cannot become permanent memory (04 §4).

## 7. Scheduling, private bots, extended capabilities

### 7.1 Scheduled tasks (P4)

Existing scheduled tasks (`scheduled_tasks`, `config_json.targetSessionId`)
gain a **bot target** or a **group target**:

- A bot target posts the prompt into the bot's active private part.
- A group target appends a `system`-authored ledger entry ("Scheduled:
  …") and invites the admin.

Scheduled prompts are not user input and never grant user authority
(04 §3).

### 7.2 Private bots (P6)

- User-only switch. A private bot cannot be Main, cannot join groups, and
  needs its own working folder that does not overlap any other bot's or
  group's folder (symlinks resolved).
- Other bots see only its name, role, and a private badge; they cannot
  delegate to it, message it, stop it, recall its memory, or read its
  history or files through team tools.
- Its own outbound actions that cross the boundary (delegating, posting to
  a group, writing team memory, writing outside its folder) need a user
  approval card showing the full content.
- After deletion its records stay protected until the user releases them
  item by item in Team settings.
- The UI states that this is a team boundary, not an OS sandbox.

### 7.3 Extended capabilities (P7)

Each is its own design note before implementation:

| Capability | Starting point in PI-Desktop |
| --- | --- |
| Local agent CLIs as bots (Claude Code, Codex, …) | None today; importers exist (`electron/main/importers/`). Needs a CLI adapter process per bot, MCP bridge for team tools |
| Browser per bot | `pi.browser` plugin; needs per-bot partitions |
| Computer use per bot | `packages/computer-use`; needs a per-bot lease |
| Phone and browser remote | LAN WebUI (`electron/main/lan-webui/`) |
| IM bridges | None |
| Local API / MCP for other agents | MCP control plane (`electron/main/mcp-control.ts`) |
| Remote host teams | `pi-host` + RACP (`packages/racp`) |

## 8. Team tool contract

All tools are core tools in team sessions (02 §6). Inputs are JSON objects
with `additionalProperties: false`. Every failure returns a stable code and
a message that tells the model what to do next.

| Tool | Phase | Caller | Summary |
| --- | --- | --- | --- |
| `list_bots` | P1 | any | Roster with role, Main flag, model, status; private bots by name only |
| `create_bot` | P1 | Main | name, role, instructions?, model?, thinking?, folder?, section? (a retry fails with `TEAM_NAME_TAKEN`) |
| `update_bot` | P1 | self / Main | Profile fields except preset, Main, private |
| `stop_bot` | P2 | own / Main | Stop the bot's current turn; queued input stays |
| `delegate_work`, `ask_back`, `answer_work`, `cancel_work`, `note_bot`, `list_work` | P2 | §4 | Bot-to-bot work |
| `create_group`, `update_group`, `delete_group`, `post_to_group`, `read_group_chat` | P3 | §5 | Groups |
| `bot_remember`, `bot_forget`, `bot_recall`, `read_own_chat` | P4 | §6 | Memory and history |
| `group_task`, `group_todo`, `group_goal` | P5 | §5.6–5.8 | Boards and goals |

Questions to the user use the existing `asktool`; the team adds no tool
for them.

Error codes: `TEAM_FORBIDDEN`, `TEAM_NOT_FOUND`, `TEAM_NAME_TAKEN`,
`TEAM_LIMIT`, `TEAM_MODEL_UNAVAILABLE`, `TEAM_BUSY`, `TEAM_WORK_CYCLE`,
`TEAM_PRIVATE`, `TEAM_INVALID_ARGUMENT`, `TEAM_CONFLICT`, `TEAM_UNAVAILABLE`. Host codes such as
`PERMISSION_DENIED` and `AGENT_BUSY` pass through.

Limits: 64 live bots, 32 live groups, 12 members per group, 200 open work
items per bot.

## 9. UI surfaces

Follow the PI-Desktop design system (`docs/spec/04-ux/07-ui-design-system.md`)
and `apps/desktop/src/AGENTS.md`: shared primitives only, all strings via
i18n in 9 locales, shortcuts via `packages/shared/src/keyboard-shortcuts.ts`.

| Surface | Phase | Content |
| --- | --- | --- |
| Sidebar → Team section | P1 | Bots (avatar, name, status dot), user-defined sections, collapsible; groups below (P3); "+" opens Team settings on New bot; row context menu (hover "…" or right-click): Open, Edit (→ Team settings), soft Delete — none for the lead; "New group" joins the "+" menu in P3 |
| Bot conversation | P1 | Existing chat surface with bot header, work cards (P2), part dividers (P4) |
| Bot details (work panel tab) | P1 | Profile, model, folder, preset, Main flag, status, context %, memory (P4), work (P2) |
| Group page | P3 | Ledger view, member strip with status, notice, @-autocomplete in the composer, Stop all, goal header (P5) |
| Team settings tab | P1 | Bots list and editor (pattern: `AgentSubagentsPage` + `SubagentEditorSheet`), Deleted list with Restore and Delete permanently, team default model, groups (P3), private releases (P6), import |
| Approval and question cards | P1 | Existing approval UI; `ask_user` card |
| Onboarding card | P1 | Model readiness, plugin import |

Keyboard: "Open team" and "New bot" shortcuts registered in the keyboard
registry. Accessibility: status dots have text labels; the ledger is a
`log` region with accessible names per entry.
