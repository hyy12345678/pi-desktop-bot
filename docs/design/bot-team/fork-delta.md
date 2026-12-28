# Fork delta

Every file this fork changes **outside** the paths it owns, with the reason.
Paths the fork owns outright (new files) are listed at the end; they never
conflict with upstream merges.

Keep this list current in the same change as the edit (02-architecture
§11). Before merging upstream, read this list: these are the only files
expected to conflict.

- Upstream: `https://github.com/vastsa/PI-Desktop` (remote `upstream`)
- Fork: `https://github.com/hyy12345678/pi-desktop-bot` (remote `origin`)
- Last upstream merge: `c727cbef3` (fork point, 2026-12-23)

## Edited upstream files

| File | Change | Reason | Since |
| --- | --- | --- | --- |
| `AGENTS.md`, `CLAUDE.md` | §2 scoped-rules table lists only `AGENTS.md` files that exist; `Policy-Sync` bumped | Upstream table named six missing files | P0 |
| `docs/adr/README.md` | Index row `bot-team-core` | New ADR | P0 |
| `examples/plugins/README.md` | pi-bot section | Plugin prototype (retired in P1) | prototype |
| `package.json` | `test:e2e:pi-bot*` scripts | Prototype E2E (retired in P1) | prototype |
| `packages/shared/src/session-collaboration.ts` | Optional `delivery` on `SessionCollaborationSendRequest` | Type matched the Electron service; candidate for an upstream `fix` PR | prototype |
| `docs/spec/07-plugins/03-plugin-api.md` | `delivery?` in `SendInput` | Same | prototype |

Planned edits (registration lines only), filled in when each phase lands:
`crates/host-core/src/db.rs`, `db/repositories.rs`, `rpc/mod.rs`,
`sessions.rs` (`SessionSummary.team`), `packages/agent-runtime/src/runtime.ts`,
`packages/host-runtime/src/agent-sidecar.ts`,
`apps/desktop/electron/main/runtime/session-launch.ts`,
`apps/desktop/electron/main/index.ts`, `apps/desktop/electron/main/ipc/register.ts`,
`packages/shared/src/protocol.ts`, `apps/desktop/src/stores/app-state.ts`,
`apps/desktop/src/features/app/AppShell.tsx`,
`apps/desktop/src/components/Sidebar.tsx`, `apps/desktop/src/lib/settings-search.ts`,
`packages/i18n/src/locales/*`; and for app identity (D1) the identity
constants and packaging config.

## Fork-owned paths

- `docs/design/bot-team/`, `docs/design/pi-bot/`, `docs/adr/bot-team-core.md`
- `examples/plugins/pi-bot/`, `apps/desktop/test/plugin-pi-bot.test.mjs`,
  `scripts/e2e-pi-bot*.mjs` (prototype)
- Planned: `crates/host-core/src/team/`, `crates/host-core/src/rpc/team_rpc.rs`,
  `crates/host-core/src/db/team_migration.rs`, `packages/agent-runtime/src/team/`,
  `packages/shared/src/team.ts`, `apps/desktop/electron/main/team/`,
  `apps/desktop/src/features/team/`, `scripts/e2e-team-*.mjs`

## Upstream sync routine (D3)

Every two weeks and before each phase branch:

```bash
git fetch upstream
git switch -c chore/sync-upstream-<date> origin/main
git merge upstream/main          # resolve only files listed above
node --test apps/desktop/test/*.test.mjs   # plus the phase's team suites
```

Open the sync as a PR into the fork's `main`. Update "Last upstream merge"
above in the same PR.
