# Fork workflow

How `AGENTS.md` §5 (branches, worktrees, delivery order) applies in this
fork. This file refines §5; it does not replace it. Where they differ, this
file wins **for this fork only**, because the fork has one maintainer, is
developed by AI agents on macOS and Windows, and runs its development app
from the primary checkout.

Reasons are recorded in the analysis of 2026-12-28 (see the PR that added
this file).

## 1. What still applies unchanged

- One request = one branch from the current `origin/main`.
- No development on `main`; the primary checkout stays on `main`.
- A PR into the fork's `main` for every change. Its head contains the latest
  `origin/main` (`node scripts/check-pr-base-main.mjs`). CI must be green
  before merging.
- After merging: fast-forward the primary checkout's `main`, then remove the
  worktree and the merged branch.
- Never discard, reset, or force-push work that is not yours.

## 2. Worktrees: use the script

All worktree setup and teardown goes through
`scripts/fork-worktree.mjs` (tests: `scripts/fork-worktree.test.mjs`). Run
it with `node` from the primary checkout or any worktree.

```bash
node scripts/fork-worktree.mjs create <type>/<short-description>   # mode chosen automatically
node scripts/fork-worktree.mjs status [<branch>]
node scripts/fork-worktree.mjs remove <branch>                     # refuses unsafe removals
```

The worktree goes to `../<repo>-worktrees/<branch with / as ->`.

### 2.1 Modes

| Mode | What it does | Use it when |
| --- | --- | --- |
| `link` (default when `pnpm-lock.yaml` matches the primary checkout) | Links every `node_modules` (root, `docs`, `apps/*`, `packages/*`) to the primary checkout's copy — symlinks on macOS/Linux, junctions on Windows — and builds `packages/*` with the primary checkout's `tsc` in dependency order | The request changes app code, docs, scripts, or tests, and the lockfile is unchanged |
| `install` (default when the lockfile differs) | Runs `pnpm install --frozen-lockfile` into the worktree's own `node_modules`, then builds `packages/*` | The lockfile differs (for example an upstream sync), or the request changes `packages/*` and must be validated through package-name imports |

**Why two modes.** pnpm links workspace packages with relative paths inside
`node_modules`. In a linked worktree, `import "@pi-desktop/shared"` therefore
loads the **primary checkout's** `packages/shared`, not the worktree's.
Relative imports (`../packages/shared/dist/...`) do load the worktree's
build. `status` warns when a linked worktree has changes under `packages/`.
An `install` worktree is a separate dependency environment, which
`AGENTS.md` §5 allows when the host environment is incompatible; record the
reason in the PR.

## 3. Hard rules

1. **Never run `pnpm` in a linked worktree.** pnpm 12 checks dependencies
   before running any script and rewrites the shared `.bin` shims in the
   primary checkout with the worktree's paths. Call tools with `node`
   directly: `node --test …`, `node node_modules/typescript/bin/tsc …`,
   `node scripts/<check>.mjs`. `pnpm` is fine in an `install` worktree.
2. **Remove worktrees only with the script.** `remove` refuses when:
   - the worktree has uncommitted changes;
   - a development plugin in `~/.pi-desktop`, `~/.pi-desktop-dev`,
     `~/.pi-bot`, `~/.pi-bot-dev`, or `PI_DESKTOP_DATA_DIR` loads from inside
     the worktree (re-point it first);
   - primary shims point into the worktree (re-run with `--repair-shims`).
   It never uses `--force`, and it deletes the branch only if git considers
   it merged.
3. **The development app runs from the primary checkout.** After `main`
   moves, restart it. Do not point a development plugin at a worktree for
   longer than one request.

## 4. Exception: documentation-only changes

A change that touches only Markdown under `docs/` or `*.md` files may be made
on a feature branch **in the primary checkout** instead of a worktree, when
all of these hold:

- one agent is working on the repository;
- no development app is running from the primary checkout;
- the change still goes through a PR.

Switch the primary checkout back to `main` when the PR is open.

## 5. Windows

The script creates junctions, which need no administrator rights or
developer mode. Paths are compared case-insensitively by Windows; use the
path the script prints. From PowerShell:

```powershell
node scripts\fork-worktree.mjs create feat/team-sidebar
node scripts\fork-worktree.mjs remove feat/team-sidebar
```

If a junction cannot be removed with `unlink`, the script falls back to
`rmdir`, which removes the junction and not its target.

## 6. Upstream sync

An upstream merge usually changes `pnpm-lock.yaml`, but `create` compares
lockfiles **before** the merge and would pick `link`. Pass `--mode install`
for a sync branch, then follow [fork-delta.md](fork-delta.md) §Upstream sync
routine inside that worktree.

## 7. Known local-only test failures (macOS)

Recorded on 2026-12-29, identical before and after the upstream merge, on a
checkout under `/Volumes` with the tests run from an agent sandbox. Judge
these by the Linux CI result, and compare the failing names against a run on
the unmerged `main`.

- `apps/pi-host` packaging test: `/var` and `/private/var` spellings differ.
  Passes with `TMPDIR` set to its real path.
- `apps/desktop`: 20 failing or cancelled tests in 11 files (Electron
  `sandbox_extension_issue_file_to_process`, plugin websocket and provider
  network tests).
- `host-core` (also identical before and after the D1 identity change):
  `review_rpc_records_workspace_scratch_and_approved_external_write_edit`,
  `outside_paths_prompt_in_plan_and_auto_allows_after_mode_switch`,
  `user_login_path_probes_a_real_path`.
- `host-core` `config_sync::engine::apply::*` (12 tests) fail with
  `SKILL_LIMIT_EXCEEDED` when `~/.agents/skills` holds a large package,
  because they read the real home directory. Run them with an empty `HOME`
  (keep `CARGO_HOME` and `RUSTUP_HOME` pointing at the real ones).

## 8. Progress record

Every pull request that changes the bot team updates
[progress.md](progress.md) in the same change: the slice or phase state, the
acceptance table, the log line, and any new decision, open question, or known
gap. A session that picks up the work reads that file first.
