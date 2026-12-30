# 01 — Product Definition

- Status: draft for review
- Reference: [DS-Bot README](https://github.com/Fei-Craft/DS-Bot),
  [DS-Bot vision](https://github.com/Fei-Craft/DS-Bot/blob/main/docs/vision.md),
  DS-Bot decided designs under `docs/plans/` (read 2026-12-28)

## 1. One-paragraph summary

PI Bot Team turns PI-Desktop into a **persistent team of bots**. Each bot is
a long-lived identity with its own name, role, instructions, model,
working folder, permission preset, and one continuous conversation. The user
talks to any bot directly. A **Main Bot** (default name "Chief") builds and
manages the team on request. Bots delegate work to each other and report
back, and they collaborate in **group chats** with an admin, @mentions, a
shared task board, and shared memory. Bots remember across time through
long-term memory. Everything stays on the user's computer.

## 2. Problem

PI-Desktop is a strong single-agent workspace: projects, durable sessions,
modes, subagents, scheduled prompts, plugins, and remote access. What it does
not offer is a **standing team**:

- Specialists do not exist as identities. A "researcher" is a session the
  user renamed; nothing keeps its role, rules, model, and folder together.
- The user manages sessions, not colleagues: picking, switching, and
  re-explaining context is manual.
- Parallel work exists only as ephemeral Task subagents inside one session,
  or as plugin-driven session collaboration with no product surface.
- There is no multi-party conversation where several agents and the user
  work on one project together.
- Memory is per project (host project memory) or per plugin (official
  enhancements), not per agent identity or per team.

The plugin prototype (`../pi-bot/`) proved that the host primitives
(durable sessions, collaboration ledger, compaction, session context) can
carry bots, and showed where a plugin cannot reach (section 7).

## 3. Target users and scenarios

| User | Scenario |
| --- | --- |
| Solo developer on a long project | Keeps a Reviewer, a Test Writer, and a Researcher. Talks to each directly for weeks; each remembers its part of the project. |
| Builder who delegates | Tells Chief "set up a team for this migration". Chief creates three bots, puts them in a group with a goal, and reports progress. |
| Power user comparing approaches | Creates two bots with different models and instructions, asks both in a group, reads both answers side by side. |
| User with sensitive work | Keeps one private bot with its own folder that no other bot can read or message. |
| Mobile user | Checks the team's progress and answers approval cards from the phone (later phase, building on LAN WebUI). |

## 4. Core requirements

Adapted from DS-Bot's ten requirements to PI-Desktop's architecture. Each
requirement names the phase that delivers it ([05-roadmap.md](05-roadmap.md)).

1. **One continuous conversation per bot** (P1, parts in P4). A bot has no
   session list and no manual session switching. When context fills up, the
   conversation is compacted, or later rolls to a fresh *part* with a handoff
   note; earlier parts stay readable and searchable.
2. **Identity is authoritative and durable** (P1). A bot's identity, rules,
   and team context are system instructions that survive compaction, restart,
   and restore. (The plugin could only inject them as untrusted reference
   data; see [../pi-bot/05-persona-memory.md](../pi-bot/05-persona-memory.md) §9.)
3. **Independent profiles** (P1). Each bot keeps its own model, thinking
   level, instructions, working folder (project), and permission preset,
   separate from app defaults.
4. **Levels of rights** (P1). Main Bots create and change other bots and
   groups. Other bots change only themselves. Only the user deletes bots,
   grants or revokes Main status, sets permission presets, and makes a bot
   private.
5. **Bots work together** (P2). Bots delegate work to each other, ask
   back, report results exactly once, and never loop forever.
6. **Group chats are the core collaboration form** (P3). A group has
   members, an admin who answers by default, @mentions that run members in
   parallel, a shared folder, and a shared notice.
7. **Long-term memory** (P4). Bot, group, and team memory with clear read
   and write rights; private memory stays private.
8. **Reliable and checkable** (P2–P5). Bots stay inside their task, results
   are evidence-based, group goals advance stage by stage with evidence, and
   every behaviour is covered by tests.
9. **Private bots** (P6). Isolated folder, memory, and history; outbound
   actions need the user's approval.
10. **Data stays local; polished interface** (all phases). All team data
    lives in the app's data directory. The UI follows the PI-Desktop design
    system and is localized.

Extended capabilities (P7): local agent CLIs as bots, a browser per bot,
computer use per bot, connectors, phone and browser remote, IM bridges,
and a local API.

## 5. Glossary

| Term | Meaning |
| --- | --- |
| **Team** | The single, app-wide set of bots and groups. Not owned by a session or project. |
| **Bot** | A long-lived identity: profile + private conversation + memory. |
| **Main Bot** | A bot with team-management rights. At least one exists. The team's lead — the first "Chief", or the first Main Bot adopted for older profiles — is permanent: it can be neither deleted nor demoted. |
| **Private conversation** | The bot's one-to-one chat with the user. One continuous conversation. |
| **Part** | One durable host session inside a conversation. A conversation is a chain of parts; only the newest is active. |
| **Handoff note** | Summary that starts a new part (P4). |
| **Group** | A multi-party chat: user + 2–12 bots, an admin, a ledger, a folder, a notice. |
| **Ledger** | The group's ordered message log, with an author per entry. |
| **Member session** | The host session a bot uses inside one group. One per (bot, group). |
| **Work item** | A unit of delegated work between bots, with exactly one result (P2). |
| **Permission preset** | The bot's tool-approval level, mapped to PI-Desktop permission modes. Set only by the user. |
| **Lead** (prototype term) | The plugin prototype's owning session. Replaced by Main Bot and the global team. |

## 6. DS-Bot and this product

### 6.1 What we take

- The product model: global team, Main Bot, direct chat, one continuous
  conversation per bot, group chats with admin and @mentions, rights levels,
  private bots, layered memory.
- Behaviour rules that proved necessary there, recorded in
  [03-features.md](03-features.md): exactly-once results, no-echo `@` in bot
  replies, explicit task registration, refusal messages that name who can
  act, only user input grants authority.

### 6.2 Where we differ, and why

| Area | DS-Bot | This product | Reason |
| --- | --- | --- | --- |
| Engine | A DSH plugin plus its own desktop shell over a pinned DSH | Built into the PI-Desktop core (this fork) | Owner decision (option B); PI-Desktop already has the host, runtime, and UI layers |
| Persistence | Plugin-owned files and `coordination.sqlite` | Rust host-core SQLite (`team_*` tables) and host-owned files | Repository rule: SQLite is owned by host-core only |
| Bot sessions | DSH sessions behind the plugin | PI-Desktop durable sessions, tagged by a host side table | Reuses compaction, transcripts, permissions, queueing, remote routing |
| Coordination | Own works/calls/inbox tables | Extends the host session-collaboration ledger first (P2), adds team tables where groups need barriers (P3) | Avoids a second delivery engine; the ledger already has exactly-once settlement, recovery, and ceilings |
| Memory | Markdown files per scope | Host-core entries with Markdown export; supersede-not-delete | Same principle as the official enhancements memory and the host ownership rule |
| Parts | Automatic steward (compact vs switch) | Compaction first (P1); steward and parts in P4 | PI-Desktop compaction already keeps system instructions; parts are an optimisation |
| Shell | DS-Bot replaces the DSH UI | Team UI added to the PI-Desktop shell; ordinary sessions keep working | Existing users and upstream features stay usable |

## 7. What the plugin prototype proved

From `../pi-bot/` (54+ plugin tests, 13-step real-host E2E, live compaction
E2E, Electron panel E2E, one manual live-provider run):

- Durable sessions plus the collaboration ledger carry bots and their work
  correctly, including restarts.
- A persona injected per context window survives compaction with a real
  model. A core implementation makes it authoritative instead of untrusted.
- Plugin limits that block the product, each answered in
  [02-architecture.md](02-architecture.md):
  - plugin tools are deferred behind `ToolSearch`; models call them without
    activating them and invent arguments (02 §6);
  - team ownership by one session makes the team invisible elsewhere (02 §4);
  - the collaboration discovery list is a bounded window, not an index
    (02 §7.1);
  - creating bots needs a model with "Available for AI delegation", which
    users cannot find (03 §2.2);
  - plugin views cannot render a multi-author conversation natively (02 §8).

## 8. Non-goals

- Replacing ordinary PI-Desktop sessions, modes, projects, or Task
  subagents. They remain available beside the team.
- Multi-user or cloud-synced teams. A team belongs to one local profile.
- An autonomous daemon that acts while the app is closed.
- Copying DS-Bot code or assets.
- Bot marketplaces or shared persona packs (may be revisited after P8).

## 9. Success measures

- First bot created from a fresh install within 2 minutes, with no hidden
  setting to discover (03 §2.2).
- A bot keeps its identity after 10 compactions in a long conversation
  (automated long-run E2E with a fixture model, P1).
- Zero "tool not found" or invented-argument failures for team tools in
  the acceptance suites (core tools, P1).
- A three-bot group finishes a staged goal with evidence and exactly-once
  results in the acceptance scenario (P5).
