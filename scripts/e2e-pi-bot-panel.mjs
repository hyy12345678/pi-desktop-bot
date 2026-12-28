#!/usr/bin/env node
/**
 * Electron E2E for the pi-bot team panel, without Playwright.
 *
 * Real: Electron/Chromium rendering `views/team.html`, a contextIsolated
 * preload exposing `window.pluginBridge`, and PluginRuntime with a forked
 * pi-bot process answering every panel channel. The desktop-control edge
 * (session collaboration and session list) is a deterministic stub; the real
 * host path is covered by scripts/e2e-pi-bot.mjs.
 *
 * The window is created hidden (`show: false`) so the run does not take
 * focus. Screenshots go to the scratch directory (PI_PANEL_SHOTS keeps them).
 * Cross-platform: the Electron binary comes from scripts/e2e/boot.mjs
 * (`electron.exe` on Windows) and all paths use node:path.
 */
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const pluginDir = join(root, "examples", "plugins", "pi-bot");
const manifest = JSON.parse(readFileSync(join(pluginDir, "manifest.json"), "utf8"));
const PLUGIN_ID = manifest.id;
const scratch = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-bot-panel-e2e-"));
const shotsDir = process.env.PI_PANEL_SHOTS || join(scratch, "shots");
mkdirSync(shotsDir, { recursive: true });
process.env.PI_DESKTOP_DATA_DIR = join(scratch, "desktop");
register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../apps/desktop/electron/main/plugin-runtime.ts");

const results = [];
function record(id, ok, detail = "") {
  results.push({ id, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}${detail ? ` — ${detail}` : ""}`);
}
function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

// Deterministic desktop-control edge for three bots: idle, running, missing.
let spawned = 0;
const statuses = { "bot-session-1": "idle", "bot-session-2": "running" };
const missing = new Set(["bot-session-3"]);
const modes = { "bot-session-1": "auto", "bot-session-2": "inherit" };
const invocations = [];
const desktopControl = {
  operations: [
    { id: "session/collaboration/spawn", risk: "write" },
    { id: "session/collaboration/status", risk: "read" },
    { id: "session/collaboration/list", risk: "read" },
    { id: "session/collaboration/cancel", risk: "write" },
    { id: "session/list", risk: "read" },
    { id: "session/open", risk: "write" },
  ],
  async invoke(input) {
    const payload = input.args?.[0];
    switch (input.operation) {
      case "session/collaboration/spawn":
        spawned += 1;
        return { sessionId: `bot-session-${spawned}`, messageId: `m-${spawned}`, status: "queued" };
      case "session/collaboration/status":
        if (missing.has(payload.sessionId)) throw codedError("NOT_FOUND", `NOT_FOUND: session ${payload.sessionId}`);
        return { sessionId: payload.sessionId, title: payload.sessionId, status: statuses[payload.sessionId] ?? "idle" };
      case "session/collaboration/list":
        return { sessions: [] };
      case "session/collaboration/cancel":
        statuses[payload.sessionId] = "cancelled";
        return { sessionId: payload.sessionId, cancelled: true, sessionRetained: true };
      case "session/list":
        return { sessions: Object.entries(modes).map(([id, permissionMode]) => ({ id, permissionMode })) };
      case "session/open":
        return { ok: true };
      default:
        throw codedError("NOT_FOUND", `unexpected operation ${input.operation}`);
    }
  },
};
let appearance = { theme: "dark", base: "dark", locale: "en", fontScale: 1, pluginTheme: null };
const runtime = new PluginRuntime({
  hostEntry: join(root, "apps", "desktop", "electron", "main", "plugin-host-process.mjs"),
  spawnProcess({ entry }) {
    const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
    return {
      postMessage: (message) => { if (child.connected) child.send(message); },
      onMessage: (handler) => child.on("message", handler),
      onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
      kill: () => child.kill(),
    };
  },
  desktopControl,
  confirmDesktopControl: async () => true,
  getActiveSession: () => ({ sessionId: "lead-1" }),
  isPluginActiveInProject: () => true,
  getAppearance: () => appearance,
  getSessionContext: async (sessionId) => ({ sessionId, messages: [], truncated: false }),
});

let electron;
const bridge = createServer(async (request, response) => {
  try {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { channel, payload } = JSON.parse(body);
    invocations.push({ channel, payload });
    const value = await runtime.invokePanelBridge(PLUGIN_ID, channel, payload);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ value }));
  } catch (error) {
    response.statusCode = 500;
    response.end(JSON.stringify({ error: error?.message || String(error) }));
  }
});

try {
  await runtime.loadFromPath(pluginDir, manifest.permissions);
  const tool = (name) => runtime.getTools().find((entry) => entry.name === name);
  const lead = { sessionId: "lead-1", turnId: "turn-1" };
  await tool("bot_create").execute({ name: "Alpha", role: "Idle helper" }, lead);
  await tool("bot_create").execute({ name: "Beta", role: "Busy worker" }, lead);
  await tool("bot_create").execute({ name: "Gamma", role: "Lost session" }, lead);

  await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  const port = bridge.address().port;
  const preload = join(scratch, "preload.cjs");
  const main = join(scratch, "main.cjs");
  writeFileSync(preload, `const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("pluginBridge", {
  invoke: (channel, payload) => ipcRenderer.invoke("bridge", channel, payload),
  on: (event, handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on("fixture:" + event, listener);
    return () => ipcRenderer.removeListener("fixture:" + event, listener);
  },
});`);
  // The scenario runs in the Electron main process and reports JSON lines.
  writeFileSync(main, `const { app, BrowserWindow, ipcMain, session } = require("electron");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
app.setPath("userData", ${JSON.stringify(join(scratch, "electron-profile"))});
const report = (step, data) => process.stdout.write("STEP " + JSON.stringify({ step, data }) + "\\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((details, done) => done({ cancel: /^https?:/i.test(details.url) }));
  ipcMain.handle("bridge", async (_event, channel, payload) => {
    const response = await fetch("http://127.0.0.1:${port}/invoke", { method: "POST", body: JSON.stringify({ channel, payload }) });
    const body = await response.json();
    if (body.error) throw new Error(body.error);
    return body.value;
  });
  const win = new BrowserWindow({ show: false, width: 420, height: 760,
    webPreferences: { preload: ${JSON.stringify(preload)}, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const errors = [];
  // Electron changed this event's signature; accept both shapes.
  win.webContents.on("console-message", (event, level, message) => {
    const severity = event?.level ?? level;
    if (severity === "error" || severity === 3) errors.push(event?.message ?? message);
  });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const until = async (code, label) => {
    for (let i = 0; i < 200; i += 1) { if (await js(code)) return; await sleep(25); }
    throw new Error("Timed out waiting for " + label);
  };
  const cards = () => js(\`Array.from(document.querySelectorAll(".card")).map((card) => ({
    name: card.querySelector(".name").textContent,
    text: card.textContent,
    buttons: Array.from(card.querySelectorAll("button")).map((b) => ({ label: b.textContent, disabled: b.disabled })),
  }))\`);
  const click = (name, label) => js(\`(() => {
    const card = Array.from(document.querySelectorAll(".card")).find((c) => c.querySelector(".name").textContent === \${JSON.stringify(name)});
    const button = Array.from(card.querySelectorAll("button")).find((b) => b.textContent === \${JSON.stringify(label)});
    button.click();
    return document.activeElement === button || document.activeElement?.dataset?.removeFor === button.dataset.removeFor;
  })()\`);
  const shot = async (name) => writeFileSync(join(${JSON.stringify(shotsDir)}, name), (await win.webContents.capturePage()).toPNG());
  try {
    await win.loadFile(${JSON.stringify(join(pluginDir, "views", "team.html"))}, { query: { piSessionId: "lead-1" } });
    await until('document.querySelectorAll(".card").length === 3', "three cards");
    report("roster", await cards());
    await shot("roster-en.png");
    const focused = await click("Alpha", "Remove");
    await until('Array.from(document.querySelectorAll("button")).some((b) => b.textContent === "Confirm remove")', "confirm state");
    report("armed", { cards: await cards(), focused: await js('document.activeElement?.textContent') });
    await click("Alpha", "Confirm remove");
    await until('document.getElementById("notice").textContent.length > 0', "remove notice");
    await until('document.querySelectorAll(".card").length === 2', "two cards after remove");
    report("removed", { notice: await js('document.getElementById("notice").textContent'), cards: await cards() });
    await click("Gamma", "Remove");
    await click("Gamma", "Confirm remove");
    await until('document.querySelectorAll(".card").length === 1', "one card after missing-session cleanup");
    report("cleaned", await cards());
    win.webContents.send("fixture:appearance:changed", { theme: "light", base: "light", locale: "zh-CN" });
    await until('document.getElementById("title").textContent === "Bot 团队"', "zh title");
    report("zh", { title: await js('document.getElementById("title").textContent'), base: await js('document.documentElement.dataset.base'),
      notice: await js('document.getElementById("notice").textContent'), cards: await cards() });
    await shot("roster-zh-light.png");
    report("errors", errors);
  } catch (error) {
    report("failure", String(error && error.stack || error));
  } finally {
    app.quit();
  }
});`);

  const { electronBinary } = resolveElectronBinary(root);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const steps = {};
  await new Promise((resolve, reject) => {
    electron = spawn(electronBinary, [main], { env, stdio: ["ignore", "pipe", "pipe"] });
    let buffer = "";
    let stderr = "";
    electron.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.startsWith("STEP ")) {
          const { step, data } = JSON.parse(line.slice(5));
          steps[step] = data;
        }
      }
    });
    electron.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { electron.kill(); reject(new Error(`Electron timed out\n${stderr.slice(-2000)}`)); }, 90_000);
    electron.on("exit", () => { clearTimeout(timer); resolve(); });
    electron.on("error", reject);
  });
  if (steps.failure) throw new Error(`Electron scenario failed: ${steps.failure}`);

  const byName = (cards, name) => cards.find((card) => card.name === name);
  const button = (card, label) => card.buttons.find((entry) => entry.label === label);
  try {
    const roster = steps.roster;
    assert.equal(roster.length, 3);
    assert.match(byName(roster, "Alpha").text, /Permissions: Auto/);
    assert.match(byName(roster, "Beta").text, /Permissions: Default/);
    assert.match(byName(roster, "Gamma").text, /Session unavailable/);
    assert.equal(button(byName(roster, "Beta"), "Remove").disabled, true, "a running bot cannot be removed");
    assert.equal(button(byName(roster, "Gamma"), "Open").disabled, true);
    assert.equal(button(byName(roster, "Gamma"), "Remove").disabled, false);
    record("PI-BOT-PANEL-roster-rendered-in-chromium", true, "labels, running lock, missing-session state");
  } catch (error) { record("PI-BOT-PANEL-roster-rendered-in-chromium", false, error.message); }
  try {
    assert.ok(button(byName(steps.armed.cards, "Alpha"), "Confirm remove"));
    assert.equal(steps.armed.focused, "Confirm remove", "focus stays on the confirm button");
    assert.equal(steps.removed.notice, "Removed from the team. The bot session is kept as a normal session.");
    assert.deepEqual(steps.removed.cards.map((card) => card.name), ["Beta", "Gamma"]);
    const removeCalls = invocations.filter((entry) => entry.channel === "pi-bot.remove");
    assert.deepEqual(removeCalls.map((entry) => entry.payload.sessionId), ["bot-session-1", "bot-session-3"]);
    assert.ok(removeCalls.every((entry) => entry.payload.ownerSessionId === "lead-1"));
    assert.deepEqual(steps.cleaned.map((card) => card.name), ["Beta"]);
    record("PI-BOT-PANEL-two-step-remove-through-real-bridge", true, "live and missing-session bots removed");
  } catch (error) { record("PI-BOT-PANEL-two-step-remove-through-real-bridge", false, error.message); }
  try {
    assert.equal(steps.zh.title, "Bot 团队");
    assert.equal(steps.zh.base, "light");
    assert.match(steps.zh.cards[0].text, /权限：跟随默认/);
    assert.equal(steps.zh.notice, "已从团队移除，Bot 会话保留为普通会话。", "an open notice follows the language change");
    assert.ok(button(steps.zh.cards[0], "移除"));
    assert.deepEqual(steps.errors, [], `console errors: ${JSON.stringify(steps.errors)}`);
    record("PI-BOT-PANEL-locale-and-theme-follow-the-app", true, `screenshots in ${shotsDir}`);
  } catch (error) { record("PI-BOT-PANEL-locale-and-theme-follow-the-app", false, error.message); }
} catch (error) {
  record("PI-BOT-PANEL-harness", false, error?.stack || String(error));
} finally {
  if (electron && electron.exitCode === null) electron.kill();
  try { await runtime.unload(PLUGIN_ID); } catch { /* Already unloaded. */ }
  bridge.closeAllConnections?.();
  await new Promise((resolve) => bridge.close(() => resolve()));
  if (!process.env.PI_PANEL_SHOTS) await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
}

const failed = results.filter((result) => !result.ok);
console.log(`\npi-bot panel E2E: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
