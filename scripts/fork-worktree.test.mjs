import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import {
  buildOrder, defaultWorktreePath, devPluginsInside, packageDirs, planLinks, shimReferences, tscArgs, withExclude,
} from "./fork-worktree.mjs";

function checkout(t, dirs, withModules) {
  const root = mkdtempSync(join(tmpdir(), "fork-worktree-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of dirs) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "package.json"), "{}");
    if (withModules.includes(dir)) mkdirSync(join(root, dir, "node_modules"));
  }
  return root;
}

test("package dirs cover the root, docs, apps, and packages", (t) => {
  const root = checkout(t, [".", "docs", join("apps", "desktop"), join("packages", "shared"), join("packages", "racp")], []);
  mkdirSync(join(root, "packages", "not-a-package"));
  assert.deepEqual(packageDirs(root), [".", "docs", join("apps", "desktop"), join("packages", "racp"), join("packages", "shared")]);
});

test("links are planned only where the primary has node_modules and the worktree does not", (t) => {
  const dirs = [".", join("apps", "desktop"), join("packages", "shared"), join("packages", "i18n")];
  const primary = checkout(t, dirs, [".", join("apps", "desktop"), join("packages", "shared")]);
  const worktree = checkout(t, dirs, [join("packages", "shared")]);
  const plan = planLinks(primary, worktree);
  assert.deepEqual(plan.map((entry) => entry.dir), [".", join("apps", "desktop")]);
  assert.equal(plan[0].target, join(primary, ".", "node_modules"));
  assert.equal(plan[0].link, join(worktree, ".", "node_modules"));
});

test("workspace packages build in dependency order and cycles are refused", () => {
  const order = buildOrder([
    { name: "@pi-desktop/host-runtime", workspaceDeps: ["@pi-desktop/agent-runtime", "@pi-desktop/shared"] },
    { name: "@pi-desktop/agent-runtime", workspaceDeps: ["@pi-desktop/shared", "@pi-desktop/plugin-sdk"] },
    { name: "@pi-desktop/shared", workspaceDeps: [] },
    { name: "@pi-desktop/plugin-sdk", workspaceDeps: [] },
  ]).map((entry) => entry.name);
  assert.ok(order.indexOf("@pi-desktop/shared") < order.indexOf("@pi-desktop/agent-runtime"));
  assert.ok(order.indexOf("@pi-desktop/plugin-sdk") < order.indexOf("@pi-desktop/agent-runtime"));
  assert.ok(order.indexOf("@pi-desktop/agent-runtime") < order.indexOf("@pi-desktop/host-runtime"));
  assert.throws(
    () => buildOrder([{ name: "a", workspaceDeps: ["b"] }, { name: "b", workspaceDeps: ["a"] }]),
    /dependency cycle/,
  );
});

test("only plain tsc build scripts map onto the typescript binary", () => {
  assert.deepEqual(tscArgs("tsc -p tsconfig.json"), ["-p", "tsconfig.json"]);
  assert.deepEqual(tscArgs("tsc --build"), ["--build"]);
  assert.deepEqual(tscArgs("tsc"), []);
  assert.equal(tscArgs("electron-vite build"), null);
  assert.equal(tscArgs("tsc -p a.json && node x.js"), null);
  assert.equal(tscArgs(undefined), null);
});

test("shim references find primary shims that point into a worktree", () => {
  const worktree = join(sep, "work", "repo-worktrees", "feat-x");
  const files = [
    { file: "tsc", text: `#!/bin/sh\nexport NODE_PATH="${worktree}/node_modules/.pnpm/node_modules"\n` },
    { file: "vite", text: `#!/bin/sh\nexport NODE_PATH="${join(sep, "work", "repo")}/node_modules"\n` },
    { file: "electron", text: `# cmd-shim-target=${worktree}/node_modules/electron/cli.js\n` },
  ];
  assert.deepEqual(shimReferences(files, worktree), ["tsc", "electron"]);
  assert.deepEqual(shimReferences(files, join(sep, "work", "repo-worktrees", "feat-y")), []);
});

test("development plugins inside a worktree are found in every registry shape", () => {
  const worktree = join(sep, "work", "repo-worktrees", "feat-x");
  const hits = devPluginsInside([
    { dataDir: "a", registry: [
      { id: "inside", source: "dev", path: join(worktree, "examples", "plugins", "p") },
      { id: "installed", source: "installed", path: join(worktree, "examples", "plugins", "q") },
      { id: "elsewhere", source: "dev", path: join(sep, "work", "repo", "examples", "plugins", "p") },
      { id: "sibling", source: "dev", path: `${worktree}-other${sep}plugin` },
    ] },
    { dataDir: "b", registry: { plugins: [{ id: "nested", source: "dev", path: worktree }] } },
  ], worktree);
  assert.deepEqual(hits.map((hit) => hit.id), ["inside", "nested"]);
});

test("default worktree paths sit beside the primary checkout", () => {
  const primary = join(sep, "work", "pi-desktop-bot");
  assert.equal(
    defaultWorktreePath(primary, "feat/team-sidebar"),
    join(sep, "work", "pi-desktop-bot-worktrees", "feat-team-sidebar"),
  );
});

test("exclude patterns are added once", () => {
  assert.equal(withExclude("", "node_modules"), "node_modules\n");
  assert.equal(withExclude("# local\n", "node_modules"), "# local\nnode_modules\n");
  assert.equal(withExclude("a\nnode_modules\n", "node_modules"), "a\nnode_modules\n");
});
