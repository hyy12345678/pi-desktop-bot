import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const bot = {
  id: "bot_1",
  name: "Reviewer",
  role: "Reviews diffs",
  color: "#6E8B3D",
  instructions: "Name the file.",
  isMain: false,
  providerId: "p1",
  modelId: "m1",
  permissionMode: "accept-edits",
  projectPath: "/tmp/proj",
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
};

async function loadPanel() {
  const server = await createServer({
    root: ROOT,
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { BotDetailsPanel } = await server.ssrLoadModule(
      "/src/features/team/details/BotDetailsPanel.tsx",
    );
    // The linked worktree resolves `@pi-desktop/i18n` to the primary
    // checkout's build, which does not carry this branch's keys yet.
    const { catalogs } = await server.ssrLoadModule("/../../packages/i18n/src/index.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const render = (props) =>
      renderToStaticMarkup(
        createElement(I18nextProvider, { i18n }, createElement(BotDetailsPanel, props)),
      );
    return { render, catalogs };
  } finally {
    await server.close();
  }
}

test("the bot details panel shows the profile a bot cannot change for itself", async () => {
  const { render, catalogs } = await loadPanel();
  let edits = 0;
  const html = render({ bot, status: "working", onEdit: () => { edits += 1; } });

  assert.ok(html.includes("Reviewer"), "shows the name");
  assert.ok(html.includes("Reviews diffs"), "shows the role");
  assert.ok(html.includes("p1 / m1"), "shows the pinned model");
  assert.ok(html.includes("/tmp/proj"), "shows the working folder");
  assert.ok(html.includes(catalogs.en.team.preset_accept_edits), "shows the preset");
  assert.ok(html.includes("Name the file."), "shows the standing instructions");
  assert.ok(html.includes(catalogs.en.team.detailsEdit), "offers the edit action");
  assert.ok(html.includes(catalogs.en.team.statusWorking), "announces the run state");
  // Not a Main bot: the badge stays away.
  assert.ok(!html.includes(catalogs.en.team.mainBot), "no Main badge on an ordinary bot");
});

test("the bot details panel marks the Main bot and survives a missing bot", async () => {
  const { render, catalogs } = await loadPanel();
  const main = render({ bot: { ...bot, isMain: true, providerId: undefined, modelId: undefined, projectPath: undefined, instructions: "" }, status: "idle", onEdit: () => {} });
  assert.ok(main.includes(catalogs.en.team.mainBot), "badges the Main bot");
  assert.ok(main.includes(catalogs.en.team.appDefaultModel), "falls back to the app default model");
  assert.ok(main.includes(catalogs.en.team.noFolder), "falls back to no folder");

  const missing = render({ bot: null, status: "idle", onEdit: () => {} });
  assert.ok(missing.includes(catalogs.en.team.detailsMissing), "explains a missing bot");
});
