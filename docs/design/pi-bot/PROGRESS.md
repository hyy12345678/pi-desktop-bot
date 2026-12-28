# PI Bot Team — Design Track Progress

- Branch: `feat/pi-bot-plugin`
- Worktree: one dedicated worktree per machine (originally
  `C:\workspace\PI-Desktop-worktrees\pi-bot-plugin` on Windows; now also
  `../pi-desktop-bot-worktrees/pi-bot-plugin` on macOS)
- Remote: pushed to `origin/feat/pi-bot-plugin` (head `73cdd3ab8`); no PR yet
- Base: `origin/main` (`c727cbef3`)
- Phase: steps 01–06 done, step 07 partly done (v0.5.0 committed locally, not pushed)
- Last updated: after implementing step 04 (v0.3.0)

## Step status

| Step | Document | Status | Notes |
| --- | --- | --- | --- |
| 01 | [01-overall-design-analysis.md](01-overall-design-analysis.md) | Done (Draft for review) | Positioning, architecture, data ownership, risks, roadmap, open decisions |
| 02 | [02-contracts.md](02-contracts.md) | Done (Draft for review, synced to v0.3.0) | Tool schemas, limits, result shapes, error mapping, panel channels, idempotency/delivery, store format, host mapping, known drift |
| 03 | [03-lifecycle.md](03-lifecycle.md) | Implemented + verified (v0.2.0) + real-host smoke; amended in v0.3.0 | `bot_update`, `bot_remove`, deleted-session reconciliation, store versioning/downgrade protection, Auto-mode creation policy; headless real-host/PluginRuntime validation passed; v0.3.0 adds the `bot_remove` working check and corrects `available` semantics |
| 04 | [04-team-ui.md](04-team-ui.md) | Implemented + verified (v0.3.0) | Degraded-store display, read-only permission-mode label (app copy, cached `session/list`), missing-session cleanup, two-step panel remove (session kept, refused while running), roster cap 16, i18n, `bot_list` availability fix; no event-driven roster |
| 05 | [05-persona-memory.md](05-persona-memory.md) | Implemented + verified (v0.4.0) | Session-context persona reminder per context window (`agent.modelContext`, key `pi-bot.persona.v1`, ≤ 4,000 bytes); Session Expert and per-send prefix rejected; `bot_update` stays metadata-only |
| 06 | [06-distribution.md](06-distribution.md) | Implemented + verified (v0.5.0); publishing prepared, not executed | No upstream write access → plugin center from this repo; skill was inert without `agent.prompt.inject` (fixed); `engines` `>=0.25.2-beta.2`; orphaned-team cleanup command; `bot_create` `idempotencyKey`; plugin CHANGELOG |
| 07 | [07-validation.md](07-validation.md) | Partly done | No-cost acceptance automated: live compaction with a local model fixture (4/4) and Electron panel (3/3); live provider, packaged-app dialogs, and Windows run remain |

## Implementation baseline

- Plugin: `examples/plugins/pi-bot/` — `manifest.json` (v0.5.0, id
  `io.github.hyy12345678.pi-bot` (was `local.pi-bot`), eight agent tools, `sessionContext`), `main.js` (four
  panel channels, `onSessionContext`, cleanup command), `CHANGELOG.md`,
  `skills/pi-bot.md`, `views/team.html`, `README.md`.
- Tests: `apps/desktop/test/plugin-pi-bot.test.mjs` (54 tests);
  `scripts/e2e-pi-bot.mjs` (13 real-host steps).
- Registration: `examples/plugins/README.md` pi-bot section.
- Shared contract: `delivery?` added to
  `packages/shared/src/session-collaboration.ts`
  `SessionCollaborationSendRequest` and to the plugin API spec `SendInput`
  (`docs/spec/07-plugins/03-plugin-api.md`).
- History: v0.2.0 committed at `c69feacf1` (parent `c727cbef3` =
  `origin/main`); step 04 design at `73cdd3ab8`; both on
  `origin/feat/pi-bot-plugin`. v0.3.0 is committed locally on the same
  branch in the macOS worktree and not pushed yet.

## Validation evidence and reuse rule

| Check | Result | When |
| --- | --- | --- |
| `node --test apps/desktop/test/plugin-pi-bot.test.mjs` | 21/21 passing | Implementation step (before design docs) |
| `node --test apps/desktop/test/plugin-pi-bot.test.mjs` | 42/42 passing | Step 03 implementation (v0.2.0) |
| Design docs link/path check | Passing | Steps 01–03 |
| Design docs trailing whitespace scan | Clean | Steps 01–03 (re-run after step 03 sync) |
| `git diff --check` | Passing | Steps 01–03 (tracked files; untracked docs also whitespace-scanned) |
| Headless real-host + real PluginRuntime smoke (15 steps) | 15/15 passing | After commit `c69feacf1`; see evidence block below |
| `node --check examples/plugins/pi-bot/main.js` · manifest JSON parse | Passing | Step 03 implementation; re-run for v0.3.0 |
| `node --test apps/desktop/test/plugin-pi-bot.test.mjs` | 47/47 passing | Step 04 implementation (v0.3.0), macOS, Node v22.23.2 |
| Throwaway jsdom check of `views/team.html` (fake bridge, not committed) | Passing | Step 04 implementation (v0.3.0); see `04-team-ui.md` §9 |
| `tsc --noEmit` for `packages/shared` | Passing | Step 04 (`delivery` type) |
| `node scripts/check-architecture.mjs` · `biome lint` | Passing | Step 04 |
| `node scripts/e2e-pi-bot.mjs` (headless real host-core + real PluginRuntime, committed) | 9/9 passing | v0.3.0 at `8918b64e7`, macOS; see evidence block below |
| `node --test apps/desktop/test/plugin-pi-bot.test.mjs` | 50/50 passing | Step 05 (v0.4.0), macOS |
| `node scripts/e2e-pi-bot.mjs` | 10/10 passing | Step 05 (v0.4.0), macOS, adds `PI-BOT-persona-session-context` |
| `node --test apps/desktop/test/frozen-plugin-context.test.mjs` (host replay guarantee) | 7/7 passing | Step 05 |
| `node --test apps/desktop/test/plugin-pi-bot.test.mjs` | 54/54 passing | Step 06 (v0.5.0), macOS |
| `node scripts/e2e-pi-bot.mjs` | 13/13 passing | Step 06 (v0.5.0), macOS, adds skill, keyed-create replay, orphan cleanup |
| `pi-plugin check` / `pi-plugin pack` | OK, no `skills-inert` warning | Step 06 |
| `node scripts/e2e-pi-bot-compaction.mjs` (real sidecar + host, local model fixture) | 4/4 passing | Step 07, macOS |
| `node scripts/e2e-pi-bot-panel.mjs` (Electron/Chromium, real bridge) | 3/3 passing | Step 07, macOS; found and fixed a stale-language notice |
| `node --test apps/desktop/test/plugin-pi-bot.test.mjs` | 55/55 passing | Step 07 (tool-name guard added) |

Reuse rule: do not repeat a validation whose code and fixtures are unchanged;
cite the recorded result instead. Add new tests at the lowest level that
fails on regression when behaviour changes. Do not run `verify:ui:*` unless
the user explicitly asks.

### Headless real-machine validation (step 03 follow-up)

What ran (throwaway script, not committed; deleted after the run):
`node .pi-bot-validation.tmp.mjs` in the worktree. It boots the real
`target/debug/pi-desktop-host-core.exe` against an isolated temp data dir and
project, installs `examples/plugins/pi-bot` through `plugins.installFromPath`,
and wires the real `PluginRuntime` (real forked plugin process), real
`createMcpControlController`, and real `createSessionCollaborationService` to
the real host. Stubbed only at external edges: the sidecar `agent.getStatus`
returns idle, and the agent-host bridge `startTurn` / `queue` are no-ops, so no
model/provider network call happens.

Passed steps (15):
1. Host handshake (protocol 11) + stub provider/settings seed.
2. `plugins.installFromPath` → installed copy under data dir, `status: ready`,
   `enabled: true`, permissions `agent.tool.register`, `desktop.control`,
   `ui.view`.
3. Lead session created (mode `agent`, permission `inherit`) and turn admitted
   via `session.beginTurn` (the host only accepts an admitted running
   `sourceTurnId`).
4. 8 tools registered: `bot_create`, `bot_list`, `bot_send`, `bot_status`,
   `bot_result`, `bot_cancel`, `bot_update`, `bot_remove`.
5. `bot_create` → real collaboration spawn: host session titled
   `Researcher · Finds facts`, mode `agent`, permission `inherit`; message
   `queued`; `modelKey` inherited; store file
   `<dataDir>/plugins/data/local.pi-bot/bots.json` has version 1 and the bot
   record; collaboration list shows parent/child linkage.
6. Panel `pi-bot.roster` returns the bot with live collaboration status;
   `pi-bot.open-session` (with `{userGesture: true}`) returns the real host
   session through `session/open`.
7. Host restart: bot session and store survive; `bot_list` reads live title
   (restart recovers the running lead turn to `interrupted`); a new lead turn
   is admitted afterwards.
8. `bot_status`, `bot_result`, `bot_cancel` succeed through the real service.
9. `bot_update` renames the real host session to `Analyst · Reviews findings`;
   session id unchanged.
10. `bot_remove` default: `sessionOutcome: "kept"`, no consent request, host
    session still exists.
11. `bot_remove {deleteSession: true}`: host consent request
    `{operation: "session/delete", pluginId: "local.pi-bot", args: [sessionId], offerSession: false}`,
    real host session deleted, store entry gone.
12. Denied consent keeps both the host session and the bot record; error is
    `PERMISSION_DENIED: user declined session/delete`.
13. Panel channel ops reached the desktop control layer: `session/open`,
    `session/rename`, `session/delete`.

```text
Task candidate: c69feacf1
Base main: c727cbef3 (origin/main)
E2E suites: headless real-host + real-PluginRuntime smoke (15 steps)
Result: PASS 15/15
Environment: Windows; Node v22.20.0; host binary from primary checkout
  target/debug/pi-desktop-host-core.exe; worktree node_modules junction and
  prebuilt packages/*/dist; isolated temp data dir and project; no Electron
  window, no renderer build, no provider network call
```

Not covered by this smoke (deferred to full Electron E2E / step 07): real
renderer build and panel UI rendering, native consent dialog presentation,
real model turn completion/notification, shared-install or host-version
matrix. The host rejects spawns whose `sourceTurnId` is not an admitted
running turn (`PERMISSION_DENIED: sending turn is no longer active`) and
recovers running turns to `interrupted` on restart — expected host behavior,
not a plugin defect.

## Design decisions recorded so far

- Plugin-first delivery over public plugin APIs; no core, IPC, host, or
  Plugin SDK changes (step 01).
- Teams are scoped to the owning lead session (step 01, step 02).
- Bot sessions are durable sessions owned by the host; the plugin owns only
  the team roster store (step 01, step 02).
- Stable plugin error codes for plugin-owned failures; host codes pass
  through (step 02).
- `pi-bot.open-session` starts `session/open` synchronously to keep the user
  gesture valid (step 02).
- Panel channel ids use lead session for roster and bot session for stop;
  recorded as an asymmetry to keep consistent or migrate together (step 02).
- `bot_update` renames the host session (via `session/rename`) before
  persisting metadata, so a failed rename leaves nothing to retry; best-effort
  compensating rename on persist failure (step 03).
- `bot_remove` keeps the session by default; `deleteSession: true` uses the
  dangerous `session/delete` with `confirm: true` and the host's native
  consent dialog (on every delete; no remembered session grant); running
  sessions are refused with `AGENT_BUSY` (cancel first). Desktop session
  deletion is a permanent hard delete; plugin never uses the trash path
  (step 03).
- Missing/deleted sessions are never auto-pruned from the roster; stale
  records keep their name and quota slot until explicit `bot_remove`. Stored
  records bind only by exact session id (step 03).
- Store versioning rule (step 03, implemented): newer store →
  `readonly-newer` (`BOT_STORE_UNSUPPORTED_VERSION`, file untouched);
  unreadable or unexpected load failure → `unavailable`
  (`BOT_STORE_UNREADABLE`, file untouched); older positive version → refused
  the same way because no migration chain exists while `STORE_VERSION` is 1;
  invalid JSON/malformed root → existing backup-and-clear. Degraded modes
  hold no team and refuse all eight tools and all panel channels; `persist()`
  re-checks the mode. Future format bumps require version bump, migration
  chain, and fixtures (step 03).
- `persist()` snapshots state at write time inside the serialized chain so a
  rolled-back mutation cannot be persisted by a later write (step 03,
  implemented).
- `LIMITS.title` is 80 to match host `MAX_SESSION_TITLE_CHARS`; the plugin
  truncates `name · role` itself (step 03, implemented).
- `bot_remove` with `deleteSession: true` shows the host consent dialog every
  time: `session/delete` is not in the host's rememberable-consent list
  (`offerSession: false`). Skill and README say so (step 03, implemented).
- Per-bot mutation lock (`mutatingBots`): `bot_update` and `bot_remove` fail
  with `BOT_BUSY` while another mutation is in flight for the same bot or the
  same name is being reserved by a create (step 03, implemented).
- Auto-mode creation: no plugin-side block or confirmation in v0.2; skill,
  tool descriptions, and README warn about inheritance, panel surfaces it
  read-only (step 03, step 04).
- Step 04 panel decisions (implemented in v0.3.0): degraded-store states render as a
  distinct localized state; roster stays polling + existing events (no host
  event exists); roster cap raised 12 → 16; roster entries gain
  `permissionMode` read-only via `session/list` (no consent, no host
  change), labelled with the app's own `chat.permission*` copy and cached
  for 60 s because `session/list` has no page cap; new `pi-bot.remove`
  channel (payload like `open-session`, stale check like `roster`) removes
  the record and keeps the session (no consent), uses a two-step inline
  confirmation because removal cannot be undone from the plugin, and is
  refused with `BOT_RUNNING` while the bot works (the same check now guards
  `bot_remove`); session deletion stays
  tool-only with the host consent dialog; missing-session cards show
  "Session unavailable" and offer Remove; panel language follows the app
  locale (no `localStorage` key); `bot_create` spawn keeps
  `notifyOnCompletion: false`; `syncSessionTitle` stays `true`; orphaned
  teams deferred to step 06.
- `bot_list` availability (step 04, implemented): v0.2.0 reported
  `available: false` for any bot outside the host's collaboration
  discovery window (100 most recently updated, Agent-only sessions), not
  only for deleted sessions. v0.3.0 falls back to per-bot
  `session/collaboration/status` and reports `false` only on host
  `NOT_FOUND`, `null` when unknown (`04-team-ui.md` §4.10).

## Open decisions (from step 01, still open)

1. ~~Distribution~~ — resolved in step 06: plugin center from this
   repository; id and license are publisher decisions
   ([06-distribution.md](06-distribution.md) §7).
2. Cross-session team library (deferred until per-session model validated).
3. ~~Auto-mode creation policy (step 03)~~ — resolved in
   [03-lifecycle.md](03-lifecycle.md) §8 (no hard enforcement in v0.2).
4. ~~Persona durability under compaction (step 05)~~ — resolved in
   [05-persona-memory.md](05-persona-memory.md).

## New open items from step 03

- Whether `bot_update` should also change `modelKey` / `thinkingLevel`.
- ~~Whether `bot_update` should notify the bot about a new role/persona~~ —
  resolved in step 05: metadata-only; the reminder applies from the next
  context window.
- ~~Whether `bot_remove` with `deleteSession: false` should refuse or
  auto-cancel while the bot is running~~ — resolved in v0.3.0: refuse with
  `BOT_RUNNING` on both paths, never auto-cancel (`03-lifecycle.md` §5.2).
- ~~Explicit maintenance flow for orphaned teams~~ — resolved in step 06:
  cleanup command.
- ~~Whether `syncSessionTitle` should default to `false`~~ — resolved in
  `04-team-ui.md` §4.8: keep `true`.

## New open items from step 02

- ~~Caller-supplied create idempotency key~~ — resolved in step 06.
- ~~Roster paging for 13–16 bots~~ — resolved in `04-team-ui.md` §4.3:
  raise the roster cap to 16, no paging.
- ~~`delivery` missing from shared TS types and the plugin API spec type
  block~~ — resolved in v0.3.0: added as optional to both.
- ~~`initialTask` completion feedback~~ — resolved in `04-team-ui.md` §4.7:
  keep `notifyOnCompletion: false` on spawn; lead polls or uses `bot_send`.

### Headless real-host E2E (v0.3.0)

`scripts/e2e-pi-bot.mjs` (`test:e2e:pi-bot`) replaces the deleted v0.2.0
throwaway smoke. Real: host-core binary and database, `PluginRuntime` with
a forked plugin process, `createMcpControlController`, and
`createSessionCollaborationService`. Stubbed at external edges only: the
sidecar reports idle and the agent-host bridge starts no model turn; bot
turns are completed through host RPCs. Scenarios: real spawn copies the
lead's stored mode; roster labels from the real `session/list`; a queued
bot is refused on `bot_remove` (both modes) and `pi-bot.remove`; a
completed bot is idle; with 101 newer sessions both bots fall outside the
100-session collaboration window and `bot_list` still reports them
available; a deleted session yields the real host `NOT_FOUND` in the
roster and `available: false`; panel remove cleans the missing record and
keeps a live session; a stale panel is refused.

```text
Task candidate: 8918b64e7 + scripts/e2e-pi-bot.mjs (uncommitted at run time)
Base main: c727cbef3 (origin/main)
E2E suites: node scripts/e2e-pi-bot.mjs
Result: PASS 9/9
Environment: macOS arm64; Node v22.23.2; rustc 1.101.0 stable;
  host-core built in the primary checkout (`cargo build -p host-core
  --locked`, target/debug); worktree node_modules symlinked to the primary
  checkout; packages/shared/dist built in the worktree with
  `node node_modules/typescript/bin/tsc -p packages/shared/tsconfig.json`;
  isolated scratch dirs; no Electron window, no renderer, no provider call
```

## Cross-platform handoff (macOS → Windows)

Development continues on the Windows machine. Facts checked for v0.3.0:

- Line endings: `.gitattributes` sets `* text=auto eol=lf`; every file
  changed in v0.3.0 is LF in the index and the working tree
  (`git ls-files --eol`). No CRLF churn is expected on checkout.
- Code paths: `main.js` keeps using `path.join` and the plugin data
  directory from `pi.plugin.getDataPath()`; v0.3.0 adds no path literals,
  shell calls, or platform branches.
- Tests: no sleeps or wall-clock waits. The concurrency test uses an
  explicit promise gate. The forced persist failure replaces `bots.json`
  with a directory, the same technique the v0.2.0 suite already used
  three times and that passed 42/42 on Windows.
- Clock: the permission-mode cache treats a bot whose `createdAt` equals
  the cached read time as newer and re-reads, so coarse Windows timer
  resolution cannot hide a new bot's label.
- Local-only macOS setup that does not travel with the branch: the
  `node_modules` symlinks in the macOS worktree, their
  `.git/info/exclude` entries, and the throwaway jsdom panel check in
  `/tmp/pi-bot-domcheck/`. None of them is committed.

Resume on Windows (PowerShell, primary checkout and worktree as before):

```powershell
cd C:\workspace\PI-Desktop-worktrees\pi-bot-plugin
git fetch origin
git status --short          # must be clean before updating
git pull --ff-only          # after v0.3.0 is pushed
node --test apps/desktop/test/plugin-pi-bot.test.mjs
```

- Reuse the existing `node_modules` junction to the primary checkout; do
  not run `pnpm install` in the worktree (AGENTS.md §5).
- The `delivery?` field in `@pi-desktop/shared` is type-only; the built
  JavaScript is unchanged, so the plugin tests do not need a rebuild.
  A typecheck that resolves `@pi-desktop/shared` through the junction
  reads the primary checkout's `dist` (built from `main`) until that
  package is rebuilt from this branch; nothing reads `delivery` from the
  type today.
- Real-host E2E on Windows (`scripts/e2e/host.mjs` resolves the `.exe`;
  the script scopes by the project path the host records, so 8.3 short
  names or drive-letter case in `%TEMP%` do not matter):

  ```powershell
  node node_modules\typescript\bin\tsc -p packages\shared\tsconfig.json
  $env:PI_DESKTOP_HOST_BIN = "C:\workspace\PI-Desktop\target\debug\pi-desktop-host-core.exe"
  node scripts\e2e-pi-bot.mjs
  ```

  Adjust `PI_DESKTOP_HOST_BIN` to the primary checkout's build output.
- **Do not run `pnpm <script>` from a worktree whose `node_modules` is a
  link to the primary checkout.** pnpm 12 verifies dependencies before
  running a script and rewrote the shared `.bin` shims with worktree paths
  on macOS (fixed by rewriting them back and checking with the AGENTS.md §5
  grep). Windows junctions share the same shims. Call the script with
  `node` directly (`node scripts/check-pr-base-main.mjs`,
  `node --test ...`, `node node_modules/typescript/bin/tsc ...`).

## Next action

Step 04 (v0.3.0) is implemented and verified at the plugin-test and panel
DOM level. Next:

1. Done: v0.3.0 committed locally on `feat/pi-bot-plugin` (not pushed;
   handoff to Windows is deferred).
2. Done: `scripts/e2e-pi-bot.mjs` passed 9/9 against a real host-core on
   macOS (evidence above). Re-run it on Windows after a handoff.
3. Done: step 05 (v0.4.0), see [05-persona-memory.md](05-persona-memory.md).
4. Done: step 06 (v0.5.0), see [06-distribution.md](06-distribution.md).
5. Done: id `io.github.hyy12345678.pi-bot` and LGPL-3.0 license (06 §7).
6. Step 07 partly done ([07-validation.md](07-validation.md)): remaining
   are one live-provider compaction (needs authorization and cost), the
   packaged-app permission dialogs, and the Windows run.

Residual gaps, not blocking step 04:
- `version < STORE_VERSION` migration chain not implemented (no older
  released format while `STORE_VERSION` is 1); such a store is refused
  read-only with the file untouched.
- Write-time snapshot concurrency property has no deterministic test (no fs
  gate hook in the fixture); covered by code review and persist rollback
  tests.
- The 60-second expiry of the permission-mode cache is not exercised (no
  injectable clock in the plugin process); hit, bypass, new-bot, and
  failure paths are tested.
- Real host consent dialog for `session/delete`, `session/open` gesture
  handling, and the panel inside Electron are covered by host/Electron tests
  and the step 07 acceptance run, not by the plugin tests.
- The real-host E2E exercises the host and Electron services but not the
  Electron window, the native consent dialog, or a real model turn
  (step 07).

## Change log

- Step 01: created design index and overall design analysis.
- Step 02: added contracts document (derived from `main.js`, `manifest.json`,
  `team.html`, tests, and host/Electron sources) and this progress file.
- Step 03: added lifecycle/reconciliation/store-versioning design; resolved
  Auto-mode creation decision in 01; linked roadmap entry.
- Step 03 implementation: added `bot_update` and `bot_remove` (manifest
  v0.2.0), store degraded modes and write-time persist snapshot, title cap
  80, skill/README/plugins-index updates, 42/42 tests passing, synced
  02-contracts and 03-lifecycle.
- Step 03 commit: `c69feacf1` on `feat/pi-bot-plugin` (12 files), not pushed.
- Real-host validation: headless real-host + real-PluginRuntime smoke, 15/15
  steps passing (see validation evidence and evidence block above); script
  deleted after the run.
- Step 04 design: added `04-team-ui.md` (thin panel design, target v0.3.0),
  updated README index and this progress file; closed roster-paging,
  degraded-store-display, `initialTask`-notification, and
  `syncSessionTitle` open items; deferred orphaned-team maintenance to
  step 06.
- Step 04 review: checked 01–04 against current code. Corrected
  `04-team-ui.md` (permission label copy, `session/list` cost and cache,
  `pi-bot.remove` payload/stale/lock/running rules and confirmation,
  refresh wording, `STRINGS` keys, new §4.10 `bot_list` availability
  fix); added the v0.2.0 `available: false` caveat to `02-contracts.md`
  §5.2/§11 and `03-lifecycle.md` §6.1/§6.2; synced the 01 roadmap row for
  step 04; fixed this file's worktree and push status.
- Step 04 implementation (v0.3.0): roster cap 16 with cached
  `session/list` permission modes; `pi-bot.remove` with stale/lock/working
  checks and shared `removeRecord`; `bot_remove` working check
  (`BOT_RUNNING`); `bot_list` status fallback with tri-state `available`
  and `liveError`; panel states, labels, two-step remove, and strings;
  manifest 0.3.0; skill and READMEs; `delivery` added to the shared send
  type and spec; 47/47 plugin tests and a jsdom panel check passing;
  02/03/04 synced.
- Real-host E2E: added `scripts/e2e-pi-bot.mjs` and `test:e2e:pi-bot`;
  9/9 passing on macOS against host-core built with stable Rust. Recorded
  the pnpm-in-worktree shim hazard and the Windows run commands.
- Step 05 (v0.4.0): `05-persona-memory.md`; `onSessionContext` persona
  reminder with key `pi-bot.persona.v1`, 4,000-byte bound and code-point
  truncation; `agent.modelContext` permission and `sessionContext`
  contribution; `bot_update` description, skill, and README; 50/50 plugin
  tests, 10/10 real-host E2E; 01/02/03 synced.
- Step 06 (v0.5.0): `06-distribution.md`; no upstream write access, so the
  plugin center is the channel; skill activation fixed with
  `agent.prompt.inject`; `engines` `>=0.25.2-beta.2`; orphaned-team cleanup
  command; `bot_create` `idempotencyKey` with host spawn-ledger recovery;
  plugin CHANGELOG; 54/54 plugin tests, 13/13 real-host E2E.
- Publisher decisions: id `io.github.hyy12345678.pi-bot`, LGPL-3.0 license
  file, tool-name guard test.
- Step 07 (partial): `07-validation.md`; `scripts/e2e-pi-bot-compaction.mjs`
  (4/4) and `scripts/e2e-pi-bot-panel.mjs` (3/3); fixed panel notices that
  kept the old language after a locale change.
