# 07 — Validation and Release Acceptance (v0.5.0)

- Status: Partly done. The no-cost acceptance runs are automated and
  passing, and one manual live-provider compaction passed (section 2.5);
  the packaged-app dialogs and the Windows run remain (section 5).
- Depends on: steps 03–06.

## 1. Goal

Prove the behaviour the design track promises at the highest level that is
reachable without a paid provider or the user's running desktop, keep it
re-runnable on macOS and Windows, and list exactly what is still unproven.

## 2. Acceptance suites

| Suite | Command | Real | Stubbed | Result (macOS, `d8c490b52`+) |
| --- | --- | --- | --- | --- |
| Plugin contract tests | `node --test apps/desktop/test/plugin-pi-bot.test.mjs` | `PluginRuntime`, forked plugin process, store on disk | desktop-control edge | 56/56 |
| Real-host E2E | `node scripts/e2e-pi-bot.mjs` | host-core, `PluginRuntime`, desktop-control controller, collaboration service | sidecar status, model turn | 13/13 |
| Live compaction E2E | `node scripts/e2e-pi-bot-compaction.mjs` | host-core with the plugin installed, production agent sidecar, `createPluginModelContext` + host session-context cache, `PluginRuntime` | model (local OpenAI-compatible SSE fixture) | 5/5 |
| Electron panel E2E | `node scripts/e2e-pi-bot-panel.mjs` | Electron/Chromium rendering `team.html`, contextIsolated preload bridge, `PluginRuntime` | desktop-control edge | 3/3 |
| Host replay guarantee | `node --test apps/desktop/test/frozen-plugin-context.test.mjs` | host context snapshot logic | — | 7/7 |
| Package | `pi-plugin check` / `pi-plugin pack` | devkit | — | OK, 7 files |

### 2.1 What the live compaction run proves

1. First window: the outgoing request carries exactly one
   `<plugin-context source="io.github.hyy12345678.pi-bot">` block with the
   persona; the bootstrap message is still in context; the plugin was asked
   with `reason: "initial"`.
2. A real `agent.compact` through the sidecar produces a host checkpoint
   (one summary request to the fixture).
3. After compaction the request no longer contains the bootstrap message or
   the persona outside the reminder; the reminder is back, with name, role,
   and persona; the plugin was asked with `reason: "after_compaction"`.
4. After a host and sidecar restart, the next request carries the reminder
   again and the plugin is **not** asked: the host replayed its saved
   snapshot.
5. The two `ToolSearch` queries the skill documents activate all eight
   on-demand bot tools in the real runtime (at most four per search).

### 2.5 Manual live-provider compaction (dev app, macOS)

The publisher ran the dev app (`node scripts/dev-electron.mjs`, isolated
`~/.pi-desktop-dev`) with a custom OpenAI-compatible endpoint, created a
bot whose persona was "每次回答都以【R】开头" (start every answer with
【R】), gave it tasks, ran `/compact` in the bot session, and asked who it
was. The answer started with 【R】, gave its name and role, and restated
the team rules in the reminder's own terms (only lead-assigned work, no
managing other bots, a short report per task). Pass. Manual and
single-run: it shows the reminder working with a real model, not a
statistical guarantee.

### 2.4 Findings from the first manual run in the dev app

- `bot_create` failed with `MODEL_NOT_CONFIGURED` until a model had
  "Available for AI delegation" turned on (Settings → Models → the model's
  Advanced button in the MODEL SETTINGS list, not the provider's Advanced
  settings). The lead guessed model keys; the error now says what to change.
- After creating a bot, the lead called `bot_list` and `bot_send` without
  activating them (`Tool ... not found`) and invented `bot_send` arguments
  it had never seen. The skill and the `bot_create` description now tell it
  to activate the tools with the two searches above.

### 2.2 What the Electron panel run proves

- In real Chromium with the production preload shape: permission labels,
  the running-bot Remove lock, the missing-session state, the two-step
  Remove with focus on the confirm button, removal of a live and a missing
  bot through the real panel channel, and theme and locale following
  `appearance:changed`. The window is created hidden; screenshots are
  written to the scratch directory (`PI_PANEL_SHOTS` keeps them).
- It found one defect, fixed in this step: a notice shown before a language
  change stayed in the old language. Notices are now rebuilt from the
  current strings, and the run asserts the Chinese notice after the switch.

### 2.3 Environment facts found while building the suites

- The host's session-context cache serves only a plugin installed in the
  host (`plugins.installFromPath`) with the `agent.modelContext` grant, and
  only for the project path the host recorded. The tmpdir spelling can
  differ (`/var` vs `/private/var` on macOS, 8.3 short names on Windows);
  both E2E scripts scope by the host-recorded path.
- `--import` for the sidecar fetch hook must be a file URL on Windows; the
  compaction script uses `pathToFileURL`.

## 3. Running on Windows

From the request worktree with `node_modules` junctions to the primary
checkout (no `pnpm` from the worktree, see PROGRESS.md):

```powershell
foreach ($p in "shared","plugin-sdk","racp","host-runtime","agent-runtime") {
  Push-Location "packages\$p"; node ..\..\node_modules\typescript\bin\tsc -p tsconfig.json; Pop-Location
}
$env:PI_DESKTOP_HOST_BIN = "<primary checkout>\target\debug\pi-desktop-host-core.exe"
node --test apps\desktop\test\plugin-pi-bot.test.mjs
node scripts\e2e-pi-bot.mjs
node scripts\e2e-pi-bot-compaction.mjs
node scripts\e2e-pi-bot-panel.mjs
```

The package builds need each `packages\<name>\node_modules` to resolve; link
them to the primary checkout the same way as the root `node_modules`.

## 4. Release checklist (v0.5.0)

- [x] Contract tests, real-host, compaction, and panel suites green.
- [x] `pi-plugin check` clean apart from the expected high-risk permission
      notice; `pi-plugin pack` reproducible.
- [x] Reverse-domain id, LGPL-3.0 license file, CHANGELOG, README with every
      tool, command, permission, and limit.
- [x] `engines.piDesktop` equals the oldest tested host.
- [ ] Windows run of section 3 (deferred until the Windows handoff).
- [x] Live-provider compaction (section 2.5, manual).
- [ ] Install the `.piplug` in a clean packaged app and review the
      permission dialog, including the upgrade diff from a 0.3.x install.
- [ ] Tag, GitHub release with the `.piplug` and its SHA-256, plugin-center
      submission (06 §4.5).

## 5. Not covered, and what it needs

| Gap | Why it is open | Needs |
| --- | --- | --- |
| Install and upgrade permission dialogs, native `session/delete` consent | Rendered by the packaged desktop app, not by these harnesses | A packaged build in a clean profile; `verify:ui:*` only on explicit request |
| Windows | Not run on Windows yet | The Windows handoff |
