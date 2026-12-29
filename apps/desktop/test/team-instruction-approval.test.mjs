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

const request = {
  requestId: "request-1",
  sessionId: "session-1",
  toolCallId: "call-1",
  toolName: "update_bot",
  risk: "medium",
  reason: "Changes a bot's standing instructions",
  argsPreview: {
    bot: "Reviewer",
    newInstructions: "Always name the file.\nNEW-TEXT",
    currentInstructions: "",
  },
};

test("an instruction change shows both texts and offers no session-wide approval", async () => {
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
    const { PermissionCard } = await server.ssrLoadModule("/src/components/PermissionCard.tsx");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const render = (permission) =>
      renderToStaticMarkup(
        createElement(I18nextProvider, { i18n }, createElement(PermissionCard, { permission })),
      );

    const card = render(request);
    assert.match(card, /Let Reviewer have new standing instructions\?/);
    assert.match(card, /NEW-TEXT/);
    assert.ok(card.indexOf("New instructions") < card.indexOf("Current instructions"));
    assert.match(card, />None</);
    assert.ok(card.includes(catalogs.en.permission.allowOnce));
    assert.ok(card.includes(catalogs.en.permission.deny));
    assert.equal(card.includes(catalogs.en.permission.allowSession), false);

    // Any other request keeps the ordinary card.
    const ordinary = render({ ...request, toolName: "Write", argsPreview: { path: "a.txt" } });
    assert.ok(ordinary.includes(catalogs.en.permission.allowSession));
    assert.equal(ordinary.includes("Current instructions"), false);
  } finally {
    await server.close();
  }
});
