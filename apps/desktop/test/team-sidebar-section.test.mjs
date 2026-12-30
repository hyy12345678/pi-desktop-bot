import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const bots = [
  { id: "bot_1", name: "Chief", role: "Team lead", color: "#ff0000", sessionId: "sess-team-1" },
  { id: "bot_2", name: "Scout", role: "Researcher", sessionId: "sess-team-2" },
];

async function loadSection() {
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
    const { SidebarTeamSection } = await server.ssrLoadModule("/src/features/team/SidebarTeamSection.tsx");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const render = (props) =>
      renderToStaticMarkup(
        createElement(I18nextProvider, { i18n }, createElement(SidebarTeamSection, props)),
      );
    return { render };
  } finally {
    await server.close();
  }
}

test("the team section lists every bot with per-bot run state", async () => {
  const { render } = await loadSection();
  const html = render({ bots, runningSessions: { "sess-team-2": true }, onOpenBot: () => {} });

  assert.match(html, /Team/);
  assert.equal(html.includes(catalogs.en.team.empty), false);
  for (const bot of bots) {
    assert.ok(html.includes(bot.name), `lists ${bot.name}`);
    assert.ok(html.includes(bot.role), `lists ${bot.role}`);
  }
  // bot_1 has no running conversation; bot_2's row shows the working state.
  assert.ok(html.includes(catalogs.en.team.statusIdle));
  assert.ok(html.includes(catalogs.en.team.statusWorking));
});

test("the team section shows the empty state when the roster has no bots", async () => {
  const { render } = await loadSection();
  const html = render({ bots: [], runningSessions: {}, onOpenBot: () => {} });
  assert.ok(html.includes(catalogs.en.team.empty));
});
