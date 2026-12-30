import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { SidebarTeamSection } from "../../apps/desktop/src/features/team/SidebarTeamSection";
import { useTeamStore } from "../../apps/desktop/src/features/team/team-store";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

// The roster the sidebar lists; the cards live under it in the same section.
const chief = { id: "bot_1", name: "Chief", role: "Team lead", isMain: true,
  instructions: "Lead.", permissionMode: "ask", revision: 1, createdAt: 1, updatedAt: 1 };
const bots = [chief];

let status = { available: true, importable: 2, dismissed: false };
const calls = [];
window.piDesktop = {
  on() { return () => {}; },
  async invoke(channel, input) {
    calls.push({ channel, input });
    // lib/api's invoke unwraps the preload result shape { ok, data }.
    const reply = (data) => ({ ok: true, data });
    if (channel === IPC.invoke.teamImportPiBotStoreStatus) return reply({ status });
    if (channel === IPC.invoke.teamImportPiBotStore) {
      status = { ...status, importable: 0, dismissed: true };
      return reply({ report: { imported: [{ id: "bot_9", name: "Scout" }], skipped: [] } });
    }
    if (channel === IPC.invoke.teamImportPiBotStoreDismiss) {
      status = { ...status, dismissed: true };
      return reply({ ok: true });
    }
    if (channel === IPC.invoke.teamOpen) return reply({ bots });
    return reply({ ok: true });
  },
};

const frame = () => new Promise(requestAnimationFrame);
async function until(predicate, message) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (predicate()) return;
    await frame();
  }
  throw new Error(message + ": " + document.body.textContent);
}
const invoked = (channel) => calls.filter((call) => call.channel === channel);
const card = (testId) => document.querySelector('[data-testid="' + testId + '"]');

window.teamOnboardingProbe = async () => {
  // What team-sync does at startup: the roster loads and marks the store ready.
  await useTeamStore.getState().refreshBots();
  // No provider holds credentials, so the model card must show.
  useAppStore.setState({ providers: [] });
  const rootNode = createRoot(document.getElementById("root"));
  flushSync(() => rootNode.render(React.createElement(SidebarTeamSection, {
    bots, activeSessionId: undefined, runningSessions: {}, onOpenBot: () => {},
  })));

  await until(() => card("team-model-card"), "model card missing with no ready model");
  await until(() => card("team-import-card"), "import card missing for an importable store");
  if (!document.body.textContent.includes("Import your PI Bot teams?")) {
    throw new Error("import card copy missing");
  }

  // The model card links to Settings → Models.
  const modelsButton = document.querySelector('[data-action="open-model-settings"]');
  if (!modelsButton) throw new Error("settings link missing");
  flushSync(() => { modelsButton.click(); });
  const settings = useAppStore.getState();
  if (!settings.settingsOpen || settings.settingsTab !== "agent") {
    throw new Error("settings did not open on models: " + JSON.stringify(
      { open: settings.settingsOpen, tab: settings.settingsTab }));
  }
  useAppStore.setState({ settingsOpen: false, settingsTab: "general" });

  // Import settles the one-time card and refreshes the roster.
  const importButton = document.querySelector('[data-action="import-pi-bot-store"]');
  if (!importButton) throw new Error("import button missing");
  flushSync(() => { importButton.click(); });
  await until(() => invoked(IPC.invoke.teamImportPiBotStore).length === 1, "import not sent");
  await until(() => invoked(IPC.invoke.teamImportPiBotStoreStatus).length >= 2, "status not refetched");
  await until(() => !card("team-import-card"), "import card stayed after importing");
  if (!useAppStore.getState().toasts.some((toast) => toast.message.includes("Imported 1"))) {
    throw new Error("import toast missing: " + JSON.stringify(useAppStore.getState().toasts));
  }

  // A ready provider hides the model card; nothing is left to show.
  useAppStore.setState({ providers: [
    { id: "p1", name: "Local", enabled: true, hasSecret: true, models: [] },
  ] });
  await until(() => !card("team-model-card"), "model card stayed after a model became ready");
  flushSync(() => rootNode.unmount());

  // A fresh run whose store was never settled shows the card once more;
  // "Not now" settles it without importing.
  status = { available: true, importable: 1, dismissed: false };
  useAppStore.setState({ providers: [] });
  const rootNode2 = createRoot(document.getElementById("root"));
  flushSync(() => rootNode2.render(React.createElement(SidebarTeamSection, {
    bots, activeSessionId: undefined, runningSessions: {}, onOpenBot: () => {},
  })));
  await until(() => card("team-import-card"), "import card missing for an unsettled store");
  const laterButton = document.querySelector('[data-action="dismiss-pi-bot-store"]');
  if (!laterButton) throw new Error("dismiss button missing");
  flushSync(() => { laterButton.click(); });
  await until(() => invoked(IPC.invoke.teamImportPiBotStoreDismiss).length === 1, "dismiss not sent");
  await until(() => !card("team-import-card"), "import card stayed after dismissing");
  if (invoked(IPC.invoke.teamImportPiBotStore).length !== 1) {
    throw new Error("dismissing must not import");
  }

  flushSync(() => rootNode2.unmount());
  return { passed: true };
};
`;

test("Team onboarding cards link a missing model to settings and import the plugin store once", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "team-onboarding-ui-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
      loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
    });
    await writeFile(join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1000, height: 800,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("TEAM_ONBOARDING_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.teamOnboardingProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    } finally {
      clearTimeout(timer);
    }
    const probe = /TEAM_ONBOARDING_PROBE (\{.*\})/.exec(output);
    assert.ok(probe, `probe did not run:\n${output.slice(-2000)}`);
    assert.deepEqual(JSON.parse(probe[1]), { passed: true });
    assert.equal(code, 0, output.slice(-2000));
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
