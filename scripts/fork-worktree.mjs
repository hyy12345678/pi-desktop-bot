#!/usr/bin/env node
/**
 * Request worktrees for this fork: create, inspect, and remove them safely.
 *
 *   node scripts/fork-worktree.mjs create <branch> [--mode link|install] [--no-build] [--base <ref>]
 *   node scripts/fork-worktree.mjs status [<branch>]
 *   node scripts/fork-worktree.mjs remove <branch> [--repair-shims] [--keep-branch]
 *
 * Modes (docs/design/bot-team/fork-workflow.md):
 * - link: the worktree's node_modules directories are links (symlinks, or
 *   junctions on Windows) to the primary checkout's. Fast, but pnpm links
 *   workspace packages with relative paths, so `@pi-desktop/*` imports
 *   resolve to the PRIMARY checkout's packages. Valid only when the request
 *   does not change workspace packages consumed by package name and the
 *   lockfile is identical. Never run pnpm in a linked worktree.
 * - install: `pnpm install --frozen-lockfile` inside the worktree, into its
 *   own node_modules. Required when the lockfile differs from the primary
 *   checkout or packages/* change. pnpm may be used normally there.
 *
 * Only node and git are invoked, except the explicit install mode. Works on
 * macOS, Linux, and Windows.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MARKER = ".fork-worktree.json";
const LINK_PARENTS = [".", "docs", "apps", "packages"];
const DATA_DIR_NAMES = [".pi-desktop", ".pi-desktop-dev", ".pi-bot", ".pi-bot-dev"];

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in scripts/fork-worktree.test.mjs)
// ---------------------------------------------------------------------------

/** Directories, relative to a checkout, that may own a node_modules. */
export function packageDirs(root, fs = { existsSync, readdirSync }) {
  const dirs = [];
  for (const parent of LINK_PARENTS) {
    if (parent === "." || parent === "docs") {
      if (fs.existsSync(join(root, parent, "package.json"))) dirs.push(parent);
      continue;
    }
    if (!fs.existsSync(join(root, parent))) continue;
    for (const name of fs.readdirSync(join(root, parent)).sort()) {
      if (fs.existsSync(join(root, parent, name, "package.json"))) dirs.push(join(parent, name));
    }
  }
  return dirs;
}

/** Links to create: every package dir whose primary copy has node_modules. */
export function planLinks(primary, worktree, fs = { existsSync, readdirSync }) {
  return packageDirs(worktree, fs)
    .filter((dir) => fs.existsSync(join(primary, dir, "node_modules")))
    .filter((dir) => !fs.existsSync(join(worktree, dir, "node_modules")))
    .map((dir) => ({ dir, target: join(primary, dir, "node_modules"), link: join(worktree, dir, "node_modules") }));
}

/** Workspace packages in dependency order, with their tsc build command. */
export function buildOrder(manifests) {
  const byName = new Map(manifests.map((entry) => [entry.name, entry]));
  const order = [];
  const state = new Map();
  const visit = (entry, trail) => {
    if (state.get(entry.name) === "done") return;
    if (state.get(entry.name) === "visiting") throw new Error(`workspace dependency cycle: ${[...trail, entry.name].join(" -> ")}`);
    state.set(entry.name, "visiting");
    for (const dep of entry.workspaceDeps) {
      const next = byName.get(dep);
      if (next) visit(next, [...trail, entry.name]);
    }
    state.set(entry.name, "done");
    order.push(entry);
  };
  for (const entry of [...manifests].sort((a, b) => a.name.localeCompare(b.name))) visit(entry, []);
  return order;
}

/** Map a package `build` script onto the typescript binary; null if it is not plain tsc. */
export function tscArgs(buildScript) {
  const match = /^tsc((?:\s+(?:-p\s+\S+|--build|-b|--project\s+\S+))*)\s*$/.exec(String(buildScript ?? "").trim());
  if (!match) return null;
  return match[1].trim() ? match[1].trim().split(/\s+/) : [];
}

/** Shim lines in the primary checkout that point into a worktree path. */
export function shimReferences(files, worktree) {
  const needles = [worktree, worktree.split(sep).join("/")];
  const hits = [];
  for (const { file, text } of files) {
    for (const line of text.split(/\r?\n/)) {
      if (needles.some((needle) => line.includes(needle))) {
        hits.push(file);
        break;
      }
    }
  }
  return hits;
}

/** Development plugins whose registered path lies inside the worktree. */
export function devPluginsInside(registries, worktree) {
  const root = resolve(worktree);
  const inside = (path) => {
    const rel = relative(root, resolve(path));
    return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel));
  };
  const hits = [];
  for (const { dataDir, registry } of registries) {
    const list = Array.isArray(registry) ? registry : registry?.plugins ?? Object.values(registry ?? {});
    for (const plugin of list) {
      if (plugin && typeof plugin.path === "string" && plugin.source === "dev" && inside(plugin.path)) {
        hits.push({ dataDir, id: plugin.id, path: plugin.path });
      }
    }
  }
  return hits;
}

/** Default worktree path: ../<repo>-worktrees/<branch with / as ->. */
export function defaultWorktreePath(primary, branch) {
  return join(dirname(primary), `${basename(primary)}-worktrees`, branch.replace(/[\\/]+/g, "-"));
}

/** Add an exclude pattern so links are not reported as untracked files. */
export function withExclude(text, pattern) {
  const lines = text.split(/\r?\n/);
  if (lines.includes(pattern)) return text;
  return `${text.replace(/\s*$/, "")}${text.trim() ? "\n" : ""}${pattern}\n`;
}

// ---------------------------------------------------------------------------
// Side effects
// ---------------------------------------------------------------------------

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commonDir(cwd) {
  return resolve(cwd, git(["rev-parse", "--git-common-dir"], cwd));
}

function primaryCheckout(cwd) {
  return dirname(commonDir(cwd));
}

function addExclude(primary, pattern) {
  const exclude = join(commonDir(primary), "info", "exclude");
  mkdirSync(dirname(exclude), { recursive: true });
  writeFileSync(exclude, withExclude(existsSync(exclude) ? readFileSync(exclude, "utf8") : "", pattern));
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function removeLink(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    // A Windows junction may refuse unlink; rmdir removes the junction, not its target.
    if (process.platform === "win32" && error.code === "EPERM") rmdirSync(path);
    else throw error;
  }
}

function readMarker(worktree) {
  try {
    return JSON.parse(readFileSync(join(worktree, MARKER), "utf8"));
  } catch {
    return null;
  }
}

function shimFiles(primary) {
  const files = [];
  for (const dir of packageDirs(primary)) {
    const bin = join(primary, dir, "node_modules", ".bin");
    if (!existsSync(bin)) continue;
    for (const name of readdirSync(bin)) {
      const file = join(bin, name);
      try {
        if (lstatSync(file).isFile()) files.push({ file, text: readFileSync(file, "utf8") });
      } catch {
        // Unreadable shim: ignore.
      }
    }
  }
  return files;
}

function registries() {
  const dirs = new Set(DATA_DIR_NAMES.map((name) => join(homedir(), name)));
  if (process.env.PI_DESKTOP_DATA_DIR) dirs.add(resolve(process.env.PI_DESKTOP_DATA_DIR));
  const out = [];
  for (const dataDir of dirs) {
    const file = join(dataDir, "plugins", "registry.json");
    if (!existsSync(file)) continue;
    try {
      out.push({ dataDir, registry: JSON.parse(readFileSync(file, "utf8")) });
    } catch {
      // A registry being rewritten by a running app is skipped, not fatal.
    }
  }
  return out;
}

function workspaceManifests(root) {
  return packageDirs(root)
    .filter((dir) => dir.startsWith(`packages${sep}`) || dir.startsWith("packages/"))
    .map((dir) => {
      const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
      const deps = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
      return {
        dir,
        name: manifest.name,
        build: manifest.scripts?.build,
        workspaceDeps: deps.filter((name) => name.startsWith("@pi-desktop/")),
      };
    });
}

function buildWorkspacePackages(primary, worktree) {
  const tsc = join(primary, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tsc)) throw new Error(`typescript is not installed in the primary checkout (${tsc})`);
  for (const entry of buildOrder(workspaceManifests(worktree))) {
    const args = tscArgs(entry.build);
    if (!args) {
      console.log(`  skip ${entry.name}: build is not plain tsc (${entry.build ?? "none"})`);
      continue;
    }
    const run = spawnSync(process.execPath, [tsc, ...args], { cwd: join(worktree, entry.dir), stdio: "inherit" });
    if (run.status !== 0) throw new Error(`build failed: ${entry.name}`);
    console.log(`  built ${entry.name}`);
  }
}

/** A fresh install leaves Electron's platform binary to be fetched on first use; desktop tests need it. */
function fetchElectronBinary(worktree) {
  const installer = join(worktree, "apps", "desktop", "node_modules", "electron", "install.js");
  if (!existsSync(installer)) return;
  const run = spawnSync(process.execPath, [installer], { cwd: dirname(installer), stdio: "inherit" });
  if (run.status !== 0) console.log("  warning: the Electron binary was not downloaded; desktop tests will fail until it is");
}

function lockfilesMatch(primary, worktree) {
  const read = (root) => {
    try {
      return readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
    } catch {
      return null;
    }
  };
  return read(primary) !== null && read(primary) === read(worktree);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const positional = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--mode" || arg === "--base") flags[arg.slice(2)] = rest[++index];
    else if (arg.startsWith("--")) flags[arg.slice(2)] = true;
    else positional.push(arg);
  }
  return { command, flags, positional };
}

function create(primary, branch, flags) {
  if (!branch) throw new Error("create needs a branch name, for example feat/team-sidebar");
  const base = flags.base ?? "origin/main";
  const worktree = defaultWorktreePath(primary, branch);
  if (existsSync(worktree)) throw new Error(`worktree path already exists: ${worktree}`);
  git(["fetch", "origin", "main"], primary);
  git(["worktree", "add", "-b", branch, worktree, base], primary);
  console.log(`worktree ${worktree} on ${branch} from ${base}`);

  const sameLock = lockfilesMatch(primary, worktree);
  let mode = flags.mode ?? (sameLock ? "link" : "install");
  if (mode === "link" && !sameLock) {
    throw new Error("pnpm-lock.yaml differs from the primary checkout; use --mode install (or update the primary checkout first)");
  }
  if (mode !== "link" && mode !== "install") throw new Error(`unknown mode: ${mode}`);

  if (mode === "link") {
    addExclude(primary, "node_modules");
    const links = planLinks(primary, worktree);
    for (const { target, link } of links) symlinkSync(target, link, "junction");
    console.log(`linked ${links.length} node_modules directories to the primary checkout`);
    if (!flags["no-build"]) buildWorkspacePackages(primary, worktree);
  } else {
    console.log("installing dependencies into the worktree (lockfile differs or --mode install)");
    const run = spawnSync("pnpm", ["install", "--frozen-lockfile"], {
      cwd: worktree, stdio: "inherit", shell: process.platform === "win32",
    });
    if (run.status !== 0) throw new Error("pnpm install failed in the worktree");
    fetchElectronBinary(worktree);
    if (!flags["no-build"]) {
      const build = spawnSync("pnpm", ["-r", "--filter", "./packages/*", "--if-present", "build"], {
        cwd: worktree, stdio: "inherit", shell: process.platform === "win32",
      });
      if (build.status !== 0) throw new Error("package build failed in the worktree");
    }
  }
  addExclude(primary, MARKER);
  writeFileSync(join(worktree, MARKER), `${JSON.stringify({ branch, mode, base, createdAt: new Date().toISOString() }, null, 2)}\n`);
  console.log(`mode: ${mode}${mode === "link" ? " — do not run pnpm here; @pi-desktop/* imports resolve to the primary checkout" : ""}`);
}

function status(primary, branch) {
  const lines = git(["worktree", "list", "--porcelain"], primary).split("\n");
  const trees = [];
  let current = null;
  for (const line of lines) {
    if (line.startsWith("worktree ")) trees.push((current = { path: line.slice(9) }));
    else if (line.startsWith("branch ") && current) current.branch = line.slice(18);
  }
  const shims = shimFiles(primary);
  for (const tree of trees) {
    if (resolve(tree.path) === resolve(primary)) continue;
    if (branch && tree.branch !== branch) continue;
    const marker = readMarker(tree.path);
    const links = packageDirs(tree.path).filter((dir) => isLink(join(tree.path, dir, "node_modules"))).length;
    const changedPackages = git(["diff", "--name-only", "origin/main...HEAD"], tree.path)
      .split("\n").filter((file) => file.startsWith("packages/")).length;
    console.log(`${tree.branch ?? "(detached)"}  ${tree.path}`);
    console.log(`  mode ${marker?.mode ?? "unknown"}, ${links} linked node_modules, ${changedPackages} changed files under packages/`);
    if (marker?.mode === "link" && changedPackages > 0) {
      console.log("  WARNING: packages/ changed in a linked worktree; package-name imports still load the primary checkout's copies. Use --mode install for validation.");
    }
    const refs = shimReferences(shims, tree.path);
    if (refs.length) console.log(`  WARNING: ${refs.length} primary shims point into this worktree (run remove --repair-shims)`);
    for (const hit of devPluginsInside(registries(), tree.path)) {
      console.log(`  NOTE: dev plugin ${hit.id} in ${hit.dataDir} loads from this worktree`);
    }
  }
}

function remove(primary, branch, flags) {
  if (!branch) throw new Error("remove needs a branch name");
  const worktree = defaultWorktreePath(primary, branch);
  if (!existsSync(worktree)) throw new Error(`no worktree at ${worktree}`);
  const dirty = git(["status", "--porcelain"], worktree);
  if (dirty) throw new Error(`worktree has uncommitted changes; commit or move them first:\n${dirty}`);

  const plugins = devPluginsInside(registries(), worktree);
  if (plugins.length) {
    const list = plugins.map((hit) => `  ${hit.id} (${hit.dataDir}) -> ${hit.path}`).join("\n");
    throw new Error(`development plugins load from this worktree; re-point them first:\n${list}`);
  }

  const refs = shimReferences(shimFiles(primary), worktree);
  if (refs.length) {
    if (!flags["repair-shims"]) {
      throw new Error(`${refs.length} primary shims point into this worktree, for example ${refs[0]}. Re-run with --repair-shims.`);
    }
    const needles = [worktree, worktree.split(sep).join("/")];
    for (const file of refs) {
      let text = readFileSync(file, "utf8");
      for (const needle of needles) text = text.split(needle).join(needle === worktree ? primary : primary.split(sep).join("/"));
      writeFileSync(file, text);
    }
    console.log(`repaired ${refs.length} shims`);
    if (shimReferences(shimFiles(primary), worktree).length) throw new Error("shims still reference the worktree after repair");
  }

  let unlinked = 0;
  for (const dir of packageDirs(worktree)) {
    const link = join(worktree, dir, "node_modules");
    if (isLink(link)) {
      removeLink(link);
      unlinked += 1;
    }
  }
  console.log(`unlinked ${unlinked} node_modules links`);
  git(["worktree", "remove", worktree], primary);
  console.log(`removed worktree ${worktree}`);
  if (!flags["keep-branch"]) {
    try {
      git(["branch", "-d", branch], primary);
      console.log(`deleted merged branch ${branch}`);
    } catch {
      console.log(`kept branch ${branch}: it is not merged into its upstream or HEAD`);
    }
  }
}

function main() {
  const { command, flags, positional } = parseArgs(process.argv.slice(2));
  const primary = primaryCheckout(process.cwd());
  if (command === "create") create(primary, positional[0], flags);
  else if (command === "status") status(primary, positional[0]);
  else if (command === "remove") remove(primary, positional[0], flags);
  else {
    console.log("usage: node scripts/fork-worktree.mjs create|status|remove <branch> [options]");
    process.exitCode = command ? 1 : 0;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`fork-worktree: ${error.message}`);
    process.exitCode = 1;
  }
}
