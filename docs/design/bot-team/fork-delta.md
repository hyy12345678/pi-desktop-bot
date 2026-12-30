# Fork delta

Every file this fork changes **outside** the paths it owns, with the reason.
Paths the fork owns outright (new files) are listed at the end; they never
conflict with upstream merges.

Keep this list current in the same change as the edit (02-architecture
§11). Before merging upstream, read this list: these are the only files
expected to conflict.

- Upstream: `https://github.com/vastsa/PI-Desktop` (remote `upstream`)
- Fork: `https://github.com/hyy12345678/pi-desktop-bot` (remote `origin`)
- Fork point: `c727cbef3` (2026-12-23)
- Last upstream merge: `e24af6967` (2026-12-29)

## Edited upstream files

| File | Change | Reason | Since |
| --- | --- | --- | --- |
| `AGENTS.md`, `CLAUDE.md` | §2 scoped-rules table lists only `AGENTS.md` files that exist; `Policy-Sync` bumped | Upstream table named six missing files | P0 |
| `docs/adr/README.md` | Index row `bot-team-core` | New ADR | P0 |
| `AGENTS.md`, `CLAUDE.md` | One "This fork" line in §5 pointing to `fork-workflow.md`; `Policy-Sync` bumped | Fork worktree rules live in a fork-owned file to keep upstream conflicts small | P0 |
| `.github/workflows/ci.yml` | Step running `scripts/fork-worktree.test.mjs` | Keep the worktree tooling under CI | P0 |
| `examples/plugins/README.md` | pi-bot section removed | Plugin prototype retired (P1d) | prototype |
| `package.json` | `test:e2e:pi-bot*` scripts removed | Prototype E2E retired with the plugin (P1d) | prototype |
| `packages/shared/src/session-collaboration.ts` | Optional `delivery` on `SessionCollaborationSendRequest` | Type matched the Electron service; candidate for an upstream `fix` PR | prototype |
| `docs/spec/07-plugins/03-plugin-api.md` | `delivery?` in `SendInput` | Same | prototype |
| `packages/shared/src/protocol.ts` | `APP_ID`, `APP_NAME` | App identity (D1) | D1 |
| `apps/desktop/package.json`, `apps/desktop/resources/app-update.yml` | App id, product, executable, package and artifact names, permission prompts, update repository; `extraMetadata.name` gives the updater its own cache directory | D1 | D1 |
| `apps/desktop/electron/main/{data-paths,updater}.ts`, `crates/host-core/src/{main.rs,tools/ignore_rules.rs}` | `~/.pi-bot`, `~/.pi-bot-dev`; releases link | D1 | D1 |
| `crates/host-core/src/computer/{policy,tests}.rs` | Computer use also refuses PI Bot's own windows | D1 | D1 |
| `packages/i18n/src/{index,locale-info}.ts` | Read catalogs through `brand.ts`, so locale files stay identical to upstream | D1 | D1 |
| `apps/desktop/index.html`, `apps/desktop/src/features/settings/pages/AboutSettings.tsx` | Hard-coded product name | D1 | D1 |
| `scripts/{dev-electron,e2e-electron-boot,export-linux-asar}.mjs`, `scripts/verify-macos-release.sh`, `.github/workflows/{release,linux-package}.yml` | Follow the new bundle and artifact names | D1 | D1 |
| `apps/desktop/test/{auto-update,ci-workflow,development-branding,development-profile,lifecycle-close-behavior-runtime,lifecycle-confirmation-dialog-user-path,macos-release-lane,macos-release-verification,release-asar,renderer-locale-loading,single-instance}.test.mjs` | Expected names | D1 | D1 |

| `crates/host-core/src/{main.rs,db/repositories.rs,rpc/mod.rs}` | Module lines, the `team::migrations::ensure` call, the `team.` route, the `session.delete` guard | Team domain | P1 |
| `crates/host-core/src/{sessions.rs,session_search.rs}` | `SessionSummary.team` (and `team: None` in existing literals) filled after the query | Team sessions are recognisable | P1 |
| `crates/host-core/src/{plugin_sessions.rs,rpc/project_remove_rpc.rs}` | Plugins cannot delete bot conversations; removing a project keeps them | History protection | P1 |
| `packages/shared/src/types/sessions.ts`, `packages/shared/src/types.ts` | Optional `team` field; export line | Same | P1 |

| `packages/agent-runtime/src/runtime.ts` | `team` option and `setTeam`, team section, team tools in the catalog and core set; no `Task` tools or `EnterPlanMode` for a bot | Identity and tools | P1 |
| `packages/agent-runtime/src/{sidecar,system-transcript}.ts` | Pass `team` through; `team` in the section order | Same | P1 |
| `packages/host-runtime/src/agent-sidecar.ts` | `team.tools.execute` in the host proxy allowlist | Tools reach host-core | P1 |
| `apps/desktop/electron/main/runtime/session-launch.ts` | Add `teamContext`, drop delegates for a bot | Launch wiring | P1 |
| `package.json`, `.github/workflows/ci.yml` | `test:e2e:team-p1` / `test:e2e:team-ui` scripts and CI steps | Gate the team end to end | P1 |
| `crates/host-core/src/{task_slot.rs,rpc/session_configuration.rs}` | `team::ensure_agent_mode` before Plan/Goal/mode changes | A bot conversation runs in Agent mode | P1c-2 |
| `apps/desktop/electron/main/tray-sessions.ts` | The tray lists no team conversation | Same | P1c-2 |
| `apps/desktop/src/features/chat/composer/{ComposerPlusMenu,ComposerToolbar}.tsx` | No Plan/Goal task or mode picker in a bot conversation | Same | P1c-2 |
| `apps/desktop/src/features/scheduled/scheduled-target-session.ts`, `apps/desktop/src/lib/session-create.ts`, `apps/desktop/src/stores/slices/session-archive.ts` | Team conversations are no scheduled target, empty slot, or archive candidate | Same | P1c-2 |
| `apps/desktop/src/components/ConversationTopbar.tsx`, `apps/desktop/src/styles/chrome.css` | A bot conversation is not renamed or moved here; its role reads beside the name | Same | P1c-2 |
| `apps/desktop/test/sidebar-modules-visibility.test.mjs` | The `team` module's visibility selector | Same | P1c-2 |

| `packages/shared/src/{protocol.ts,racp/parity.ts,racp/parity.test.ts}`, `docs/adr/racp-unified-control.md` | Four `team/*` channels (`bot/restore`, `bot/listDeleted`, `settings/get`, `settings/set`); pending-channel cap 275 → 279 | Team settings tab (P1c-3a) | P1c-3a |
| `apps/desktop/src/lib/settings-search.ts`, `apps/desktop/src/features/settings/{SettingsDestinationContent.tsx,SettingsPage.tsx}` | The `team` Settings destination (nav entry, tab rendering, icon) | Same | P1c-3a |
| `packages/i18n/src/locales/*/index.ts` | `settings.nav.team`, `settings.team`, and the `team.*` editor/settings strings | Same | P1c-3a |

| `apps/desktop/src/lib/work-panel-tabs.ts`, `apps/desktop/src/stores/slices/work-panel-slice.ts`, `apps/desktop/src/stores/app-state.ts`, `apps/desktop/src/components/workpanel/WorkPanel.tsx` | The `team` work panel tab (kind, builder, action, renderer line) | Bot details panel (P1c-3b) | P1c-3b |
| `packages/shared/src/keyboard-shortcuts.ts`, `apps/desktop/src/features/app/useAppShellRuntime.tsx`, `apps/desktop/src/components/Sidebar.tsx` | `openTeam` and `newBot` shortcuts and their dispatch; the sidebar reuses the team store's shared `openBot` | Same | P1c-3b |
| `biome.json` | `apps/desktop/src/features/team/**` in the lint includes | The fork's team feature code joins the linter's scope | P1c-3b |

| `packages/shared/src/{protocol.ts,racp/parity.ts,racp/parity.test.ts}` | Three `team/import/*` channels (`piBotStoreStatus`, `piBotStore`, `piBotStoreDismiss`); pending-channel cap 279 → 282 | Onboarding cards and the plugin store import (P1c-3c) | P1c-3c |

| `crates/host-core/src/permissions.rs`, `rpc/mod.rs` | `create_full_preview_request`; `team.tools.execute` has no request budget | An instruction approval shows all the text and waits for the user | P1 |
| `packages/shared/src/rpc-timeouts.ts` | `team.tools.execute` has no transport timeout | Same | P1 |
| `apps/desktop/src/components/PermissionCard.tsx`, `apps/desktop/src/styles/messages.css` | Instruction-change presentation | Same | P1 |
| `packages/i18n/src/locales/*/index.ts` | `permission.team*` strings | Same | P1 |

| `apps/desktop/electron/main/{ipc/register.ts,runtime/host.ts}` | Register the `team.*` IPC routes and forward them to host-core | Renderer reaches the team | P1c-2 |
| `packages/shared/src/{types/team.ts,protocol.ts,sidebar-modules.ts,types/settings.ts}` | Team wire types, `team.*` IPC contracts, `team` sidebar module id, `sidebarModules` setting | Same | P1c-2 |
| `packages/shared/src/racp/parity.ts` | `team` in the RACP feature-parity list | Keep parity tests truthful | P1c-2 |
| `apps/desktop/src/components/{Sidebar.tsx,ChatSurface.tsx}` | Team section mount, bot conversation header mount | The user enters the team from the sidebar | P1c-2 |
| `apps/desktop/src/features/app/useAppShellRuntime.tsx` | Start the roster sync after bootstrap | Keep the roster fresh | P1c-2 |
| `apps/desktop/src/lib/session-origin.ts` | `isTeamSession`, `listableSessions` | Team conversations leave the ordinary lists | P1c-2 |
| `apps/desktop/src/styles/sidebar-threads.css` | Team section, bot rows, header, onboarding card styles | Same | P1c-2, P1c-3c |
| `packages/i18n/src/locales/*/index.ts` | `nav.team` and `team.*` strings | Same | P1c-2 |
| `apps/desktop/test/session-origin-team.test.mjs` | Team-session filter regression test | Same | P1c-2 |

Planned edits (registration lines only), filled in when each phase lands:
`apps/desktop/electron/main/index.ts`, `apps/desktop/electron/main/ipc/register.ts`,
`packages/shared/src/protocol.ts`, `apps/desktop/src/stores/app-state.ts`,
`apps/desktop/src/features/app/AppShell.tsx`,
`apps/desktop/src/components/Sidebar.tsx`, `apps/desktop/src/lib/settings-search.ts`,
`packages/i18n/src/locales/*`.

## Where the upstream name remains (D1)

| Surface | Why it stays | Revisit |
| --- | --- | --- |
| Remote hosts: `~/.pi-desktop/pi-host` install and `apps/pi-host` default data directory | The pi-host artifact is downloaded from upstream releases. **Do not point PI Bot at a machine that upstream PI-Desktop also manages** | P7 |
| In-app "report an issue" and the pi-host download (`GITHUB_REPO`) | One constant serves both, and the fork publishes no releases | P8 |
| Icons | No fork artwork yet | P8 |
| Agent system prompts, `X-Title` and OAuth/MCP client names, LAN web page, changelog, `PI_DESKTOP_*` variables, `pi-desktop://` session links | Sent to models or third parties, internal contracts, or not yet reachable in the fork's flows | P1 (prompts), P7 (LAN page) |

## Fork-owned paths
- `packages/i18n/src/brand.ts`, `packages/i18n/test/brand.test.mjs`

- `docs/design/bot-team/` (including `fork-workflow.md`), `docs/design/pi-bot/`,
  `docs/adr/bot-team-core.md`
- `scripts/fork-worktree.mjs`, `scripts/fork-worktree.test.mjs`
- (prototype retired in P1d: `examples/plugins/pi-bot/`,
  `apps/desktop/test/plugin-pi-bot.test.mjs`, `scripts/e2e-pi-bot*.mjs`;
  the record stays in git history, and `team.import.piBotStore` still reads
  the stores the plugin left in user profiles)
- `crates/host-core/src/team/`, `crates/host-core/src/rpc/team_rpc.rs`,
  `packages/shared/src/types/team.ts`
- `packages/agent-runtime/src/team/`, `apps/desktop/electron/main/team/`,
  `apps/desktop/test/team-*.test.mjs`, `scripts/e2e-team-*.mjs`
- `apps/desktop/src/features/team/`, `apps/desktop/electron/main/ipc/team-ipc.ts`

## Upstream sync routine (D3)

Every two weeks and before each phase branch:

```bash
# --mode install is required: at creation the branch still has the old lockfile
node scripts/fork-worktree.mjs create chore/sync-upstream-<date> --mode install --no-build
cd ../pi-desktop-bot-worktrees/chore-sync-upstream-<date>
git fetch upstream
git merge upstream/main          # resolve only files listed above
pnpm install --frozen-lockfile && pnpm build:js
pnpm --filter @pi-desktop/desktop typecheck && pnpm -r --if-present test
```

Open the sync as a PR into the fork's `main`. Update "Last upstream merge"
above in the same PR.
