# PI Bot Team — Overall Design Analysis

- Status: Draft for review
- Scope: product positioning, capability boundaries, architecture, data
  ownership, security, roadmap
- Implementation baseline: `examples/plugins/pi-bot/` (v0.5.0 on branch
  `feat/pi-bot-plugin`; steps 03–06 implemented)
- Related design index: [README.md](README.md)

## 1. Summary

PI Bot Team gives PI-Desktop a persistent, named team of specialist bots
owned by a lead session. The lead agent creates bots through tools, assigns
them tasks, and the user can see the roster in a sidebar panel, open any bot's
durable session, and stop its work.

The capability is delivered as a user-installable plugin built only on public
plugin APIs and the existing session-collaboration API. PI-Desktop core,
the Rust host, and the agent runtime stay unchanged. This keeps the
product independently evolvable while the host continues to own persistence,
permissions, execution, and message delivery.

This document is the first step deliverable of the design track. It records
what exists today, what must not be duplicated, how the pieces fit together,
and the phased path to a complete product.

## 2. Product definition

### 2.1 Problem

PI-Desktop already supports parallel sessions, ephemeral subagent
delegation, session-scoped experts, and scheduled prompts. What it does not
offer is a *standing team*:

- specialist agents that keep their identity (name, role, working style) and
  their own conversation history across tasks;
- a durable roster the user can inspect, open, and address directly;
- a lead agent workflow that builds a team on demand and assigns work to it;
- team membership that survives restarts because it is stored, not inferred.

Today users emulate this by manually creating and renaming multiple
sessions, which has no roster, no ownership model, and no lead-agent
workflow around it.

### 2.2 Vision

A PI-Desktop project can run as a small bot team:

```text
User ──▶ Lead session (agent + pi-bot skill)
              │  bot_create / bot_send / bot_list / bot_status / bot_result / bot_cancel
              ▼
         pi-bot plugin (roster, team rules, panel bridge)
              │  session/collaboration/*
              ▼
         PI-Desktop host: sessions, permissions, queues, delivery
              ▼
         Bot sessions (each a normal durable session with its own history)
```

The user interacts with the team in three ways:

1. tells the lead agent what the team should do;
2. opens the team panel to see who exists, what they are doing, and open or
   stop any bot;
3. opens any bot session and talks to that bot directly.

### 2.3 Target users and representative scenarios

- **Solo developer with a long-running project**: a lead session keeps a
  Researcher, a Reviewer, and a Test-runner bot; each has its own context and
  can be asked follow-ups weeks later.
- **Power user exploring options**: spawns two conflicting-approach bots,
  collects their results, and decides.
- **Plugin author**: uses pi-bot as a reference for building team-style
  plugins with views and session collaboration.

### 2.4 Non-goals (v1)

- Replacing the built-in Task subagent scheduler; the lead agent may still use
  Task for ephemeral work.
- Multi-user collaboration or shared remote teams.
- An autonomous background daemon that acts while PI-Desktop is closed.
- Nested teams (a bot creating further bots). The host forbids workers from
  spawning workers; the design treats this as a platform boundary, not a gap.
- A marketplace of pre-built bots or persona packs.
- Any new host persistence table or IPC contract.

## 3. Capability landscape and boundaries

Related capabilities already exist in PI-Desktop and must not be duplicated.
Design rule: integrate with them, do not rebuild them.

| Capability | Lifetime | Identity | Orchestration | User interaction | Use it when |
| --- | --- | --- | --- | --- | --- |
| Built-in Task subagent (`Task`/`TaskSend`/`TaskList`/`TaskStop`) | One delegation run; resumable chains; process-level scheduler | Built into the agent runtime; not a user roster | Lead agent tools | Transcript only | Bounded, self-contained delegation the user does not need to revisit |
| Session Expert (`contributes.experts[]`) | Locked to one session at draft time | Versioned plugin expert | User picks on New Task | Direct chat in that session | One session needs a specialist runtime with private tools/MCP/skills |
| Scheduled task | Recurring or one-off | None | Time/cadence trigger | Run history | Time-triggered prompts |
| Manual multi-session work | Session lifetime | User-invented names | User switches | Full session UI | Parallel work without team semantics |
| **pi-bot** | Durable bot session | User/agent-chosen name + role + persona | Lead agent `bot_*` tools | Team panel, open session, stop | A standing specialist team with memory and follow-ups |

Boundaries to keep:

- **pi-bot vs Task**: Task is for ephemeral delegation with no roster entry.
  If the user needs to return to that worker, talk to it directly, or reuse its
  accumulated context, use a bot.
- **pi-bot vs Session Expert**: Session Expert is a runtime choice for a
  session, not a roster. A future version may use an expert-capable spawn path
  when the host supports it; v1 does not.
- **pi-bot vs Scheduled tasks**: time triggers stay in the host scheduling
  feature. pi-bot never starts work while the app is closed and has no hidden
  timer.

## 4. Design principles

1. Plugin first. Core changes are out of scope until a host capability is
   proven missing, and then go through an ADR.
2. Host ownership. Sessions, project binding, permission modes, queues,
   delivery, and results belong to the host and are consumed through public
   APIs.
3. Plugin ownership. Roster metadata (name, role, persona, model choice) and
   team rules (ownership by lead session, uniqueness, limits, prompts) belong
   to the plugin.
4. Least privilege. Declared permissions are `agent.tool.register`,
   `desktop.control`, and `ui.view`. No filesystem, shell, secret, or network
   API is used.
5. Local first. No telemetry, no remote service, no bundled data.
6. Safe defaults. Creation must not surprise the user: the inherited
   permission mode and model must be visible in connection results and UI.
7. One step, one document. Every design step's output is a document in this
   directory.

## 5. Platform constraints the design must respect

Verified against the host implementation and specs:

- `session/collaboration/*` operations are first-party-plugin-only and
  require an authenticated plugin tool invocation context.
- `spawn` creates a new durable session linked to the caller
  (`created_by_session_id`, `plugin_id`) and inherits the caller's project
  path, permission mode, and thinking level (unless overridden).
- Workers cannot spawn workers:
  `PERMISSION_DENIED: workers may message existing sessions but cannot create
  further workers`.
- `spawn` model selection requires a model enabled for AI delegation
  (`availableForSubagents`) or the default model; an explicit non-default
  model without AI delegation is rejected.
- `send` requires an active tool invocation context (`sessionId`, `turnId`,
  `invocationId` matching the active turn), so panel calls cannot spawn or
  send; panels can only call trusted plugin server operations.
- Content is capped by the host (65,536 characters); `title` is truncated by
  the host to 80 characters; target inbox size is capped
  (`AGENT_BUSY: target session inbox is full`).
- Host permissions, permission ceiling, and hop limits apply to bot messages.
- The plugin Node entry process is trusted code without an OS sandbox; the
  permission model constrains `pi.*` host APIs only.

## 6. Architecture

### 6.1 Process and responsibility view

```mermaid
flowchart TD
    U[User] --> L[Lead session<br/>agent + pi-bot skill]
    U --> P[Team panel view<br/>session-scoped sidebar]
    L --> T[pi-bot tools<br/>bot_create/list/send/status/result/cancel]
    P --> B[pluginBridge<br/>pi-bot.roster / open-session / stop]
    T --> PL[pi-bot plugin main.js<br/>roster store + team rules + prompts]
    B --> PL
    PL --> H[Electron main: session-collaboration service<br/>and desktop invoke gateway]
    H --> R[Rust host-core<br/>sessions, links, queues, delivery]
    R --> A[Agent runtime]
    A --> BS1[Bot session A]
    A --> BS2[Bot session B]
    R -. completion callback .-> L
```

| Layer | Owns | Does not own |
| --- | --- | --- |
| Lead session | Team intent, delegation decisions | Persistence of the roster |
| pi-bot plugin | Roster, names/roles/personas, limits, prompts, panel data | Sessions, permissions, delivery guarantees, message history |
| Electron main | Public API routing, session collaboration, plugin runtime | Team semantics |
| Rust host-core | Session lifecycle, collaboration links, queueing, permission ceilings, event/limits | Bot persona text |
| Agent runtime | Executing bot sessions | Roster |

### 6.2 Team and bot model

- A **team** is the set of bots in the roster whose `ownerSessionId` is the
  current lead session. No separate team object exists in v1.
- A **bot** is a roster record pointing at one durable session created through
  host `spawn`. Its identity is `name` (unique per team, case-insensitive),
  `role` (one line), and `persona` (optional standing instructions).
- The lead session is the only session allowed to create or manage bots in
  its team. Tools reject calls without a lead tool context.
- Bots cannot create bots; the hierarchy is one level deep.
- Limits in v1: 16 bots per lead session, name <= 48 characters, role <= 80
  characters, persona <= 4,000 characters, message <= 32,000 characters.
- Optional per-bot `modelKey` and `thinkingLevel` are stored and passed on
  spawn; omitted values inherit from the lead session.

### 6.3 Tool surface and panel surface

Agent tools (registered at plugin load; run in the lead session):

- `bot_create`: spawn a bot session and persist the roster record; optional
  first task.
- `bot_list`: roster plus live session status for the current lead team.
- `bot_send`: deliver a follow-up (`kind`: `task` or `message`; `delivery`:
  `queue` or `immediate`; `notifyOnCompletion`, default true for tasks;
  optional `idempotencyKey`).
- `bot_status` / `bot_result`: observe a bot run.
- `bot_cancel`: stop running work and queued messages while keeping the
  session.

Panel operations (trusted plugin server operations; session-scoped):

- `pi-bot.roster`: list bots for the panel's `piSessionId`.
- `pi-bot.open-session`: open a bot session in the normal session UI.
- `pi-bot.stop`: cancel a bot's current work.

The detailed schemas, error codes, and panel message protocol are a later
step deliverable (`02-*.md`).

### 6.4 Persona and long-term memory

Options considered:

| Option | Mechanism | Pros | Cons |
| --- | --- | --- | --- |
| A. Bootstrap prompt (v1) | Persona and role are included in the first task that spawns the bot | Zero host changes; simple; appears in history | Depends on context retention; compaction may erode it |
| B. Per-send prefix | Re-attach a compact persona block to every dispatched message | Survives compaction | Extra tokens; transcript noise; not applied when the user chats directly |
| C. Session Expert-backed bot | Host owns standing instructions and private tools | Native durable identity | `spawn` currently has no expert parameter; expert is locked at draft time; needs host support and likely an ADR |
| D. Session-context reminder (v0.4.0) | `onSessionContext` returns the bot's identity per context window; the host replays it | Survives compaction and restore; plugin-only | Untrusted reference data, not a system instruction; 4,096-byte cap; one high-risk permission |

Decision: v0.1–v0.3 used option A. Step 05 showed from the compaction spec
that A loses the persona after the first compaction and adopted option D
([05-persona-memory.md](05-persona-memory.md)); A stays as the full-text
record in the session's first message. B is rejected. A host-owned
instruction slot (C or a spawn field) remains the path if D's authority
proves insufficient. Memory is the bot session history itself; the plugin
keeps no shadow memory.

### 6.5 Result delivery

Task completions are delivered back to the lead session by the host because
`bot_send` sets `notifyOnCompletion` (default true for `kind: "task"`).
The plugin does not implement its own queue, retry, or callback loop; it
relays host status and results. Idempotency keys are passed through so retries
by the lead agent do not double-enqueue.

## 7. Data and persistence

- Store file: `<pluginDataDir>/bots.json`, located through
  `pi.plugin.getDataPath()`. The plugin never reads the host database.
- Shape: `{ "version": 1, "bots": [BotRecord] }`; a record holds `id`,
  `name`, `role`, `persona`, `ownerSessionId`, `sessionId`, `createdAt`,
  `updatedAt`, optional `modelKey`, `thinkingLevel`, `lastTaskAt`,
  `lastMessageId`.
- Writes are atomic and serialized through a promise chain; concurrent
  `bot_create` calls are guarded by a pending-create counter that counts
  against the 16-bot limit.
- Unreadable or unsupported files are moved to `bots.json.corrupt-<ts>` and
  the team starts empty instead of silently overwriting data.
- Session history, message ids, and results stay in the host. The roster is
  metadata and can be rebuilt by inspecting bot sessions only manually.
- Known lifecycle gap: if the user deletes a bot session from the normal UI,
  the roster record remains and host calls will fail with a mapped error.
  Reconciliation (prune/detach stale bots, explicit `bot_remove`) is planned
  in a later step.
- Schema changes require a migration path, not a version bump with data loss.

## 8. UX design

- **In the lead session**: the bundled skill explains when to create bots, how
  to delegate, how to collect results, and when to prefer built-in Task
  subagents instead. Tool schemas are the contract; the skill is guidance.
- **Team panel**: a session-scoped sidebar view showing the team for the
  active session, bot status, each bot session's stored permission mode,
  Open, Stop, and a two-step Remove (session kept). It shows distinct
  states for a stale panel, unreadable or newer team data, and a missing
  bot session. It polls every 15 seconds plus bridge events, and localizes
  content (en / zh) through an inline dictionary that follows the app
  locale ([04-team-ui.md](04-team-ui.md)).
- **Future UX (not v1)**: event-driven panel updates (needs a host event),
  badges/notifications on completions, model display, rename/edit from the
  UI, and team templates.

## 9. Security, permissions, and safety

- Declared permissions are the minimum needed: tool registration, desktop
  invocation, and a sidebar view. Secrets, provider keys, and host storage
  stay out of reach by API.
- The plugin entry is trusted code under the user's OS account; installation
  trust is the security boundary. The plugin accesses only its private data
  directory and documented `pi.*` APIs.
- The host enforces collaboration rules (context, permission ceiling, worker
  non-spawning, queue caps, content limits, model AI-delegation opt-in); the
  plugin adds no bypass.
- **Permission inheritance risk**: bot sessions inherit the lead session's
  permission mode. Creating bots from an Auto-mode lead lets them execute
  restricted actions without asking. The design must surface the inherited
  mode on creation and in the roster, and the skill must warn the lead to
  create bots deliberately. Step 03 settled the v0.2 policy: warn in the
  skill and tool descriptions, surface it read-only in the panel, and add
  no plugin-side block ([03-lifecycle.md](03-lifecycle.md) §8).
- Bot results and session text are untrusted data for the lead agent; the
  skill instructs the lead to verify important claims before acting.

## 10. Reliability, concurrency, and lifecycle

- Creation guards: pending-create counting, name uniqueness check, and
  cleanup in `finally` keep concurrent creates consistent.
- Persistence: serialized atomic writes; bookkeeping failure after a
  successful send returns a warning instead of hiding the delivery.
- Cleanup: panel polling stops on `pagehide`; plugin unload waits for pending
  writes and clears in-memory state.
- Host failures are mapped to stable plugin error codes; unexpected errors
  remain visible in plugin logs without leaking sensitive data.
- Known constraints: session titles are capped at 80 characters by both the
  host and the plugin (`LIMITS.title`, aligned in step 03); panel calls
  cannot perform lead-only operations; one bot session belongs to exactly one
  bot record.

## 11. Verification strategy

- Baseline already validated on this branch:
  `node --test apps/desktop/test/plugin-pi-bot.test.mjs` — 42/42 passing
  after step 03 (v0.2.0), covering manifest validation, tool registration,
  create/update/remove/send/status/result/cancel flows, limits, concurrency,
  store recovery and degraded modes, re-activation, and panel operations
  through the plugin runtime fixture.
- Reuse rule: do not repeat a validation whose code and fixtures are
  unchanged; record previously passed results as evidence.
- New behaviour gets the lowest-level test that fails on regression: plugin
  handler tests for tool/store logic, panel bridge tests for UI-facing
  operations, and real Electron E2E only where process boundaries matter and
  the user explicitly allows it. Repository policy does not run `verify:ui:*`
  unless requested.
- Verification status of this document: documentation only; `git diff --check`
  must be clean and all referenced paths must exist.

## 12. Roadmap and step deliverables

| Step | Deliverable | Content |
| --- | --- | --- |
| 01 | [01-overall-design-analysis.md](01-overall-design-analysis.md) (this file) | Positioning, boundaries, architecture, risks, roadmap |
| 02 | [02-contracts.md](02-contracts.md) | Detailed tool schemas, error codes, panel protocol, idempotency rules |
| 03 | [03-lifecycle.md](03-lifecycle.md) | Bot rename/update/remove, deleted-session reconciliation, store versioning and degraded modes (implemented, v0.2.0) |
| 04 | [04-team-ui.md](04-team-ui.md) | Degraded-store and missing-session states, stored permission-mode label, panel remove, roster cap 16, i18n, `bot_list` availability fix, `bot_remove` working check; event-driven roster dropped (no host event), completion notices decided (implemented, v0.3.0) |
| 05 | [05-persona-memory.md](05-persona-memory.md) | Persona durability after compaction via the session-context reminder; Session Expert path evaluated and rejected for per-bot personas (implemented, v0.4.0) |
| 06 | [06-distribution.md](06-distribution.md) | Plugin-center distribution from this repository, skill activation fix, `engines`, orphaned-team cleanup command, create idempotency (implemented, v0.5.0; id and license left to the publisher) |
| 07 | [07-validation.md](07-validation.md) | Acceptance suites (real host, live compaction with a local model, Electron panel), release checklist, remaining gaps (partly done) |

Each step's document is written before code for that step, and code changes
for a step land with that step's tests and link back to the document.

## 13. Open decisions

1. **Distribution**: **Resolved in step 06**
   ([06-distribution.md](06-distribution.md)): the publisher account has no
   upstream write access, so pi-bot is distributed as an installable
   plugin through the plugin center from this repository. The published id
   and license remain publisher decisions.
2. **Cross-session teams**: v1 scopes teams to the owning lead session. Is a
   shareable team library required later? Recommendation: defer until the
   per-session model is validated.
3. **Auto-mode creation**: should creating a bot under an Auto-mode lead be
   shown with a warning or require explicit confirmation? **Resolved in
   step 03** ([03-lifecycle.md](03-lifecycle.md) §8): v0.2 does not block or
   add confirmation in the plugin (effective mode is not exposed to plugin
   APIs and reconstructing it would duplicate host policy); the skill, tool
   descriptions, and README state that bots inherit the lead's permission
   mode including Auto, and step 04 surfaces it read-only in the panel.
   Revisit only with a host-side capability.
4. **Persona durability**: **Resolved in step 05**
   ([05-persona-memory.md](05-persona-memory.md)): the compaction spec drops
   the bootstrap message, so v0.4.0 restores the identity through the
   session-context reminder. Revisit a host-owned instruction slot only if
   real use shows drift despite the reminder.

## 14. References

- [Plugin development guide](../../plugin-development.md)
- [Session Experts spec](../../spec/07-plugins/19-session-experts.md)
- [Plugin storage isolation spec](../../spec/07-plugins/11-plugin-storage-isolation.md)
- [Async background task and subagent scheduling ADR](../../adr/async-background-task-and-subagent-scheduling.md)
- [Resumable subagent delegations ADR](../../adr/0279-resumable-subagent-delegations.md)
- [Session experts and task slots ADR](../../adr/session-experts-and-task-slots.md)
- [IPC protocol, session collaboration section](../../spec/03-runtime/01-ipc-protocol.md)
- Plugin implementation: [`examples/plugins/pi-bot/main.js`](../../../examples/plugins/pi-bot/main.js),
  [`manifest.json`](../../../examples/plugins/pi-bot/manifest.json),
  [`skills/pi-bot.md`](../../../examples/plugins/pi-bot/skills/pi-bot.md),
  [`views/team.html`](../../../examples/plugins/pi-bot/views/team.html)
- Tests: [`apps/desktop/test/plugin-pi-bot.test.mjs`](../../../apps/desktop/test/plugin-pi-bot.test.mjs)
