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
- Last upstream merge: `3ff7c56b0` (2026-12-29)

## Edited upstream files

| File | Change | Reason | Since |
| --- | --- | --- | --- |
| `AGENTS.md`, `CLAUDE.md` | §2 scoped-rules table lists only `AGENTS.md` files that exist; `Policy-Sync` bumped | Upstream table named six missing files | P0 |
| `docs/adr/README.md` | Index row `bot-team-core` | New ADR | P0 |
| `AGENTS.md`, `CLAUDE.md` | One "This fork" line in §5 pointing to `fork-workflow.md`; `Policy-Sync` bumped | Fork worktree rules live in a fork-owned file to keep upstream conflicts small | P0 |
| `.github/workflows/ci.yml` | Step running `scripts/fork-worktree.test.mjs` | Keep the worktree tooling under CI | P0 |
| `examples/plugins/README.md` | pi-bot section | Plugin prototype (retired in P1) | prototype |
| `package.json` | `test:e2e:pi-bot*` scripts | Prototype E2E (retired in P1) | prototype |
| `packages/shared/src/session-collaboration.ts` | Optional `delivery` on `SessionCollaborationSendRequest` | Type matched the Electron service; candidate for an upstream `fix` PR | prototype |
| `docs/spec/07-plugins/03-plugin-api.md` | `delivery?` in `SendInput` | Same | prototype |

Planned edits (registration lines only), filled in when each phase lands:
`crates/host-core/src/db/repositories.rs` (one `team::migrations::ensure` call), `rpc/mod.rs`,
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

- `docs/design/bot-team/` (including `fork-workflow.md`), `docs/design/pi-bot/`,
  `docs/adr/bot-team-core.md`
- `scripts/fork-worktree.mjs`, `scripts/fork-worktree.test.mjs`
- `examples/plugins/pi-bot/`, `apps/desktop/test/plugin-pi-bot.test.mjs`,
  `scripts/e2e-pi-bot*.mjs` (prototype)
- Planned: `crates/host-core/src/team/`, `crates/host-core/src/rpc/team_rpc.rs`,
  `packages/agent-runtime/src/team/`,
  `packages/shared/src/team.ts`, `apps/desktop/electron/main/team/`,
  `apps/desktop/src/features/team/`, `scripts/e2e-team-*.mjs`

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
