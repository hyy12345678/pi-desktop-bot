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
import { TeamSettingsPage } from "../../apps/desktop/src/features/team/settings/TeamSettingsPage";
import { useTeamStore } from "../../apps/desktop/src/features/team/team-store";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const chief = { id: "bot_1", name: "Chief", role: "Team lead", isMain: true, isLead: true,
  instructions: "Lead the team.", permissionMode: "inherit", revision: 1, createdAt: 1, updatedAt: 1 };
useTeamStore.setState({ bots: [
  chief,
  { ...chief, id: "bot_2", name: "Reviewer", role: "Reviews diffs", isMain: false, isLead: false,
    providerId: "p1", modelId: "m1" },
], loaded: true });

const calls = [];
// The onboarding card was dismissed; the settings entry is the recovery path.
let piBotImportable = 2;
window.piDesktop = {
  on() { return () => {}; },
  async invoke(channel, input) {
    calls.push({ channel, input });
    // lib/api's invoke unwraps the preload result shape { ok, data }.
    const reply = (data) => ({ ok: true, data });
    if (channel === IPC.invoke.teamBotListDeleted) {
      return reply({ bots: [{ ...chief, id: "bot_3", name: "Old", role: "Retired", isMain: false, isLead: false }] });
    }
    // The roster refresh echoes the store, so a save does not empty the page.
    if (channel === IPC.invoke.teamOpen) return reply({ bots: useTeamStore.getState().bots });
    if (channel === IPC.invoke.teamSettingsGet) return reply({ settings: { defaultModel: "p1/m1" } });
    if (channel === IPC.invoke.teamSettingsSet) return reply({ settings: input });
    if (channel === IPC.invoke.teamBotRestore) return reply({ bot: { ...chief, id: "bot_3", name: "Old" } });
    if (channel === IPC.invoke.teamBotPurge) return reply({ ok: true });
    if (channel === IPC.invoke.teamBotUpdate) return reply({ bot: { ...chief, role: input?.patch?.role } });
    if (channel === IPC.invoke.teamImportPiBotStoreStatus) {
      return reply({ status: { available: true, importable: piBotImportable, dismissed: true } });
    }
    if (channel === IPC.invoke.teamImportPiBotStore) {
      piBotImportable = 0;
      return reply({ report: { imported: [{ id: "bot_9", name: "Scout" }], skipped: [] } });
    }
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
const button = (label) => [...document.querySelectorAll("button")].find((node) => node.textContent.trim() === label);
const invoked = (channel) => calls.filter((call) => call.channel === channel);

window.teamSettingsProbe = async () => {
  const rootNode = createRoot(document.getElementById("root"));
  flushSync(() => rootNode.render(React.createElement(TeamSettingsPage)));

  await until(() => document.body.textContent.includes("Reviewer"), "roster not listed");
  if (!document.body.textContent.includes("Main bot")) throw new Error("main badge missing");
  if (!document.body.textContent.includes("p1 / m1")) throw new Error("pinned model missing");
  await until(() => document.body.textContent.includes("Old"), "deleted group not listed");
  if (invoked(IPC.invoke.teamSettingsGet).length === 0) throw new Error("settings not loaded");
  if (invoked(IPC.invoke.teamBotListDeleted).length === 0) throw new Error("deleted not loaded");

  // Edit opens the sheet with the bot's own values; Save forwards the
  // user-only fields (preset, Main) with the patch. Open Reviewer's editor.
  const reviewerRow = [...document.querySelectorAll(".agent-capability-row")]
    .find((row) => row.textContent.includes("Reviewer"));
  const reviewerEdit = [...reviewerRow.querySelectorAll("button")]
    .find((node) => node.textContent.trim() === "Edit");
  flushSync(() => { reviewerEdit.click(); });
  await until(() => document.querySelector('[data-testid="bot-editor-name"]'), "editor not open");
  const roleInput = document.querySelector('[data-testid="bot-editor-role"]');
  if (roleInput.value !== "Reviews diffs") throw new Error("editor did not load the role: " + roleInput.value);
  // React 19 overrides the value property: set it through the native setter
  // so the controlled input actually adopts the change.
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  flushSync(() => {
    nativeSetter.call(roleInput, "Reviews everything");
    roleInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await until(() => button("Save"), "save button missing");
  flushSync(() => { button("Save").click(); });
  await until(() => invoked(IPC.invoke.teamBotUpdate).length === 1, "update not sent");
  const update = invoked(IPC.invoke.teamBotUpdate)[0].input;
  if (update.botId !== "bot_2") throw new Error("wrong bot updated: " + JSON.stringify(update));
  if (update.patch.role !== "Reviews everything") throw new Error("role not in the patch: " + JSON.stringify(update.patch));
  if (!("permissionMode" in update.patch) || !("isMain" in update.patch)) throw new Error("user-only fields missing: " + JSON.stringify(update.patch));

  // The lead's editor keeps its Main Bot status locked: the toggle is
  // disabled and states the rule instead of collecting a rejected patch.
  await until(() => !document.querySelector('[data-testid="bot-editor-name"]'), "editor still open after save");
  const chiefRow = [...document.querySelectorAll(".agent-capability-row")]
    .find((row) => row.textContent.includes("Chief"));
  const chiefEdit = [...chiefRow.querySelectorAll("button")]
    .find((node) => node.textContent.trim() === "Edit");
  flushSync(() => { chiefEdit.click(); });
  await until(() => document.querySelector('[data-testid="bot-editor-name"]'), "chief editor not open");
  const mainToggle = document.querySelector(".team-editor-main-row [role=\"switch\"]");
  if (!mainToggle || mainToggle.disabled !== true) throw new Error("lead main toggle not locked");
  // The sheet is portaled to documentElement, not body: read the row itself.
  const mainRow = document.querySelector(".team-editor-main-row");
  if (!mainRow?.textContent.includes("The team lead keeps its Main Bot status.")) {
    throw new Error("lead hint missing: " + mainRow?.textContent);
  }
  flushSync(() => { button("Cancel").click(); });

  // Restore forwards the deleted bot's id.
  const restore = [...document.querySelectorAll("button")].find((node) => node.textContent.includes("Restore"));
  if (!restore) throw new Error("restore button missing");
  flushSync(() => { restore.click(); });
  await until(() => invoked(IPC.invoke.teamBotRestore).length === 1, "restore not sent");

  // The permanent delete is the irreversible second step: the first click
  // arms the confirmation, the second forwards the purge.
  const purgeLabel = catalogs.en.team.purge;
  const purgeConfirm = catalogs.en.team.purgeConfirm.replace("{{name}}", "Old");
  const purgeButton = () => [...document.querySelectorAll("button")]
    .find((node) => node.textContent.trim() === purgeLabel || node.textContent.trim() === purgeConfirm);
  if (!purgeButton()) throw new Error("purge button missing");
  flushSync(() => { purgeButton().click(); });
  if (purgeButton().textContent.trim() !== purgeConfirm) throw new Error("purge did not arm: " + purgeButton().textContent);
  flushSync(() => { purgeButton().click(); });
  await until(() => invoked(IPC.invoke.teamBotPurge).length === 1, "purge not sent");
  if (invoked(IPC.invoke.teamBotPurge)[0].input.botId !== "bot_3") {
    throw new Error("wrong bot purged: " + JSON.stringify(invoked(IPC.invoke.teamBotPurge)[0]));
  }

  // The import row is the persistent path: it shows even though the
  // onboarding card was dismissed, and settles after importing.
  await until(() => document.body.textContent.includes("Import from the PI Bot plugin"),
    "import group missing for a dismissed store");
  if (!document.body.textContent.includes("2 bot(s) from the PI Bot plugin can join the team")) {
    throw new Error("importable count missing");
  }
  const importButton = [...document.querySelectorAll("button")]
    .find((node) => node.textContent.trim() === "Import");
  if (!importButton) throw new Error("import button missing");
  flushSync(() => { importButton.click(); });
  await until(() => invoked(IPC.invoke.teamImportPiBotStore).length === 1, "import not sent");
  await until(() => invoked(IPC.invoke.teamImportPiBotStoreStatus).length >= 2, "status not refetched");
  await until(() => !document.body.textContent.includes("Import from the PI Bot plugin"),
    "import row stayed after importing");
  if (!useAppStore.getState().toasts.some((toast) => toast.message.includes("Imported 1"))) {
    throw new Error("import toast missing: " + JSON.stringify(useAppStore.getState().toasts));
  }

  // A request from another surface (the sidebar's "+" or row menu) opens the
  // editor on the requested bot, once; a stale id opens nothing.
  useTeamStore.setState({ pendingEditor: { kind: "bot", botId: "bot_2" } });
  await until(() => document.querySelector('[data-testid="bot-editor-name"]'), "pending editor did not open");
  if (document.querySelector('[data-testid="bot-editor-name"]').value !== "Reviewer") {
    throw new Error("pending editor opened the wrong bot: " + document.querySelector('[data-testid="bot-editor-name"]').value);
  }
  if (useTeamStore.getState().pendingEditor !== null) throw new Error("pending request not consumed");
  flushSync(() => { button("Cancel").click(); });
  useTeamStore.setState({ pendingEditor: { kind: "bot", botId: "bot_gone" } });
  await frame();
  if (document.querySelector('[data-testid="bot-editor-name"]')) throw new Error("stale target opened an editor");

  flushSync(() => rootNode.unmount());
  return { passed: true };
};
`;

test("Team settings lists bots, edits through the sheet, and restores deleted bots", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "team-settings-ui-"));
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
    console.log("TEAM_SETTINGS_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.teamSettingsProbe()")));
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
    const probe = /TEAM_SETTINGS_PROBE (\{.*\})/.exec(output);
    assert.ok(probe, `probe did not run:\n${output.slice(-2000)}`);
    assert.deepEqual(JSON.parse(probe[1]), { passed: true });
    assert.equal(code, 0, output.slice(-2000));
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
