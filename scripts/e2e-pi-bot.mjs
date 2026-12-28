#!/usr/bin/env node
/**
 * Headless E2E for the pi-bot example plugin against a real host-core.
 *
 * Real: host-core binary and database, PluginRuntime with a forked plugin
 * process, the reviewed desktop-control controller, and the Electron session
 * collaboration service. Stubbed at external edges only: the Agent sidecar
 * reports idle and the agent-host bridge never starts a model turn, so no
 * provider is called. Bot turns are completed through host RPCs the way the
 * collaboration protocol E2E does.
 *
 * Cross-platform: the host binary is resolved by scripts/e2e/host.mjs
 * (`.exe` on Windows, PI_DESKTOP_HOST_BIN override), all paths use
 * node:path, and scratch state lives under PI_SCRATCH_DIR or the OS tmpdir.
 */
import { register } from "node:module";
register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../apps/desktop/electron/main/plugin-runtime.ts");
const { createMcpControlController } = await import("../apps/desktop/electron/main/mcp-control.ts");
const { createSessionCollaborationService } = await import(
  "../apps/desktop/electron/main/services/session-collaboration.ts"
);
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IPC } from "../packages/shared/dist/protocol.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const pluginDir = join(root, "examples", "plugins", "pi-bot");
const manifest = JSON.parse(readFileSync(join(pluginDir, "manifest.json"), "utf8"));
const PLUGIN_ID = manifest.id;
const scratch = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-bot-e2e-"));
const hostDir = join(scratch, "host");
const desktopDir = join(scratch, "desktop");
const projectPath = join(scratch, "project");

const results = [];
function record(id, ok, detail = "") {
  results.push({ id, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}${detail ? ` — ${detail}` : ""}`);
}
async function step(id, run) {
  try {
    const detail = await run();
    record(id, true, typeof detail === "string" ? detail : "");
  } catch (error) {
    record(id, false, error?.stack || String(error));
  }
}
function codeOf(error) {
  return error?.code || error?.errorCode || error?.rpc?.data?.errorCode;
}
async function rejectsWith(promise, code) {
  try {
    await promise;
  } catch (error) {
    assert.equal(codeOf(error), code, `expected ${code}, got ${codeOf(error)}: ${error?.message}`);
    return error;
  }
  assert.fail(`expected ${code}, but the call succeeded`);
}

const host = new Host(resolveHostBinary(), hostDir, { quiet: true });
const activeTurns = new Map();
const opened = [];
const toasts = [];
let runtime;

// Electron-equivalent handlers for the four session IPC channels pi-bot uses
// (apps/desktop/electron/main/ipc/session-ipc.ts), without renderer enrichment.
async function invokeIpc(channel, args) {
  switch (channel) {
    case IPC.invoke.sessionList:
      return host.call("session.list");
    case IPC.invoke.sessionRename:
      return host.call("session.rename", { id: args[0], title: args[1] });
    case IPC.invoke.sessionDelete:
      if (activeTurns.has(args[0])) {
        throw Object.assign(new Error("Cannot delete a running session"), { errorCode: "AGENT_BUSY" });
      }
      return host.call("session.delete", { id: args[0] });
    case IPC.invoke.sessionOpen:
      opened.push(args[0]);
      return { ok: true };
    default:
      throw Object.assign(new Error(`IPC channel not wired in this E2E: ${channel}`), { errorCode: "NOT_FOUND" });
  }
}

const collaboration = createSessionCollaborationService({
  getHost: () => host,
  getSidecar: () => ({
    async call(method, params) {
      if (method === "agent.getStatus") {
        return { status: { sessionId: params.sessionId, isRunning: false, pendingToolConfirmations: 0 } };
      }
      return {};
    },
  }),
  getBridge: () => ({
    queue: { list: () => [], prioritize: async () => undefined },
    agentHost: {
      startTurn: async () => ({ turn: { id: randomUUID(), status: "queued" } }),
      refreshDeliveries: async () => undefined,
    },
    interruptSessionMessage: async () => undefined,
  }),
  getActiveTurn: (sessionId) => activeTurns.get(sessionId),
  flushTranscript: async () => true,
  isPluginLoaded: () => true,
  isQuitting: () => false,
  onChanged: () => undefined,
  log: () => undefined,
});
const desktopControl = createMcpControlController({
  channels: IPC.invoke,
  invoke: invokeIpc,
  invokeSessionCollaboration: (input) => collaboration.invoke(input),
});

function uiMessage(role, content) {
  return { id: randomUUID(), role, content, createdAt: new Date().toISOString(), status: "complete" };
}

/** Run one queued delivery to completion through the host, as a real turn would. */
async function completeBotTurn(botSessionId, messageId) {
  const turn = await host.call("session.beginTurn", { sessionId: botSessionId, sessionMessageId: messageId });
  await host.call("session.appendMessage", {
    sessionId: botSessionId, turnId: turn.turnId, message: uiMessage("user", turn.sessionMessage.content),
  });
  await host.call("session.appendMessage", {
    sessionId: botSessionId, turnId: turn.turnId, message: uiMessage("assistant", "Done."),
  });
  await host.call("session.endTurn", { turnId: turn.turnId, status: "completed", createNotification: false });
  await host.call("session.collaboration.settle", { turnId: turn.turnId });
}

try {
  process.env.PI_DESKTOP_DATA_DIR = desktopDir;
  await host.start();
  await host.call("workspace.set", { path: projectPath }).catch(() => undefined);
  const { provider } = await host.call("providers.create", {
    name: "pi-bot E2E provider",
    vendorKey: "custom",
    type: "openai_compatible",
    protocol: "openai_compatible",
    baseUrl: "https://pi-bot-e2e.invalid/v1",
    authKind: "none",
    defaultModelId: "bot-model",
    models: [{ id: "bot-model", thinkingLevels: ["off"], defaultThinkingLevel: "off", availableForSubagents: true }],
  });
  const model = { providerId: provider.id, modelId: "bot-model" };
  async function agentSession(title, permissionMode) {
    const created = await host.call("session.create", { title, mode: "agent", projectPath, ...model });
    return (await host.call("session.configure", { id: created.session.id, mode: "agent", permissionMode })).session;
  }
  const lead = await agentSession("pi-bot E2E lead", "accept-edits");
  // Scope by the path the host recorded, not the tmpdir spelling: Windows can
  // return 8.3 short names or a different drive-letter case for the same dir.
  const scopePath = lead.projectPath;
  assert.ok(scopePath, "the lead session is bound to the E2E project");
  const { turnId: leadTurn } = await host.call("session.beginTurn", { sessionId: lead.id });
  activeTurns.set(lead.id, leadTurn);
  const LEAD = { sessionId: lead.id, turnId: leadTurn };

  runtime = new PluginRuntime({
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
    getActiveSession: () => ({ sessionId: lead.id }),
    showToast: (message, level) => toasts.push({ message, level }),
    isPluginActiveInProject: () => true,
    pluginActiveInProject: (_pluginId, path) => path === scopePath,
    getSessionContext: async (sessionId) => ({ sessionId, messages: [], truncated: false }),
  });
  await runtime.loadFromPath(pluginDir, manifest.permissions);
  const tool = (name) => {
    const entry = runtime.getTools().find((candidate) => candidate.name === name);
    assert.ok(entry, `tool ${name} is registered`);
    return entry;
  };
  const panel = (channel, payload) => runtime.invokePanelBridge(PLUGIN_ID, channel, payload);

  let researcher;
  let reviewer;
  await step("PI-BOT-create-real-spawn", async () => {
    assert.equal(manifest.version, "0.5.0");
    researcher = await tool("bot_create").execute({ name: "Researcher", role: "Finds facts", initialTask: "Find one fact." }, LEAD);
    reviewer = await tool("bot_create").execute({ name: "Reviewer", role: "Reviews findings" }, LEAD);
    const sessions = (await host.call("session.list")).sessions;
    const botSession = sessions.find((session) => session.id === researcher.bot.sessionId);
    assert.ok(botSession, "the bot session exists in the host");
    assert.equal(botSession.permissionMode, "accept-edits", "spawn copies the lead's stored mode");
    return `sessions ${researcher.bot.sessionId}, ${reviewer.bot.sessionId}`;
  });

  await step("PI-BOT-persona-session-context", async () => {
    const provider = runtime.modelContextProviders(() => true, "sessionContext").find((entry) => entry.pluginId === PLUGIN_ID);
    assert.ok(provider, "pi-bot registered a session context provider");
    assert.equal(provider.key, "pi-bot.persona.v1");
    const read = (sessionId) =>
      provider.read({ sessionId, turnId: randomUUID(), reason: "after_compaction" }, new AbortController().signal);
    const text = await read(researcher.bot.sessionId);
    assert.match(text, /You are "Researcher"/);
    assert.match(text, /Your role: Finds facts/);
    assert.ok(Buffer.byteLength(text, "utf8") <= 4000);
    assert.equal(await read(lead.id), undefined, "the lead gets no bot reminder");
    return `${Buffer.byteLength(text, "utf8")} bytes`;
  });

  await step("PI-BOT-roster-permission-mode-from-real-session-list", async () => {
    const roster = await panel("pi-bot.roster", { sessionId: lead.id, refresh: true });
    assert.equal(roster.ok, true, JSON.stringify(roster));
    assert.equal(roster.total, 2);
    assert.deepEqual(roster.bots.map((entry) => entry.permissionMode), ["accept-edits", "accept-edits"]);
    const states = roster.bots.map((entry) => entry.status && entry.status.status);
    return `statuses ${states.join(", ")}`;
  });

  await step("PI-BOT-working-bot-refused-on-both-paths", async () => {
    const status = await tool("bot_status").execute({ bot: "Researcher" }, LEAD);
    assert.ok(["queued", "running"].includes(status.status.status), `bot is working: ${status.status.status}`);
    await rejectsWith(tool("bot_remove").execute({ bot: "Researcher" }, LEAD), "BOT_RUNNING");
    await rejectsWith(tool("bot_remove").execute({ bot: "Researcher", deleteSession: true }, LEAD), "BOT_RUNNING");
    const viaPanel = await panel("pi-bot.remove", { sessionId: researcher.bot.sessionId, ownerSessionId: lead.id });
    assert.equal(viaPanel.ok, false);
    assert.equal(viaPanel.code, "BOT_RUNNING");
    return `real status ${status.status.status}`;
  });

  await step("PI-BOT-completed-bot-is-idle", async () => {
    await completeBotTurn(researcher.bot.sessionId, researcher.firstDispatch.messageId);
    await completeBotTurn(reviewer.bot.sessionId, reviewer.firstDispatch.messageId);
    const status = await tool("bot_status").execute({ bot: "Researcher" }, LEAD);
    assert.ok(!["queued", "running", "waiting_permission"].includes(status.status.status), status.status.status);
    return `status ${status.status.status}`;
  });

  await step("PI-BOT-list-outside-discovery-window", async () => {
    for (let index = 0; index < 101; index += 1) await agentSession(`pi-bot E2E filler ${index}`, "ask");
    const discovered = (await host.call("session.collaboration.list")).sessions.map((session) => session.sessionId);
    assert.equal(discovered.includes(researcher.bot.sessionId), false, "the bot is outside the host's 100-session window");
    const listed = await tool("bot_list").execute({}, LEAD);
    for (const bot of listed.bots) {
      assert.equal(bot.available, true, `${bot.name} is live`);
      assert.ok(bot.live && typeof bot.live.status === "string", `${bot.name} has live status from the status read`);
      assert.equal(bot.liveError, undefined);
    }
    return `discovery window ${discovered.length} sessions; both bots available`;
  });

  await step("PI-BOT-deleted-session-is-confirmed-gone", async () => {
    await host.call("session.delete", { id: reviewer.bot.sessionId });
    const listed = await tool("bot_list").execute({}, LEAD);
    const gone = listed.bots.find((bot) => bot.name === "Reviewer");
    assert.equal(gone.available, false, "host NOT_FOUND maps to available: false");
    assert.equal(gone.live, null);
    const roster = await panel("pi-bot.roster", { sessionId: lead.id, refresh: true });
    const entry = roster.bots.find((candidate) => candidate.bot.name === "Reviewer");
    assert.equal(entry.status, null);
    assert.equal(entry.error.code, "NOT_FOUND", "the real host NOT_FOUND code reaches the plugin");
    assert.equal(entry.permissionMode, null);
    return `error ${entry.error.code}`;
  });

  await step("PI-BOT-panel-remove-cleans-missing-session", async () => {
    const removed = await panel("pi-bot.remove", { sessionId: reviewer.bot.sessionId, ownerSessionId: lead.id });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(removed.sessionOutcome, "kept");
  });

  await step("PI-BOT-panel-remove-keeps-live-session", async () => {
    const removed = await panel("pi-bot.remove", { sessionId: researcher.bot.sessionId, ownerSessionId: lead.id });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    const sessions = (await host.call("session.list")).sessions;
    assert.ok(sessions.some((session) => session.id === researcher.bot.sessionId), "the session is kept");
    const roster = await panel("pi-bot.roster", { sessionId: lead.id });
    assert.equal(roster.total, 0);
    const recreated = await tool("bot_create").execute({ name: "Researcher", role: "Finds facts" }, LEAD);
    assert.notEqual(recreated.bot.sessionId, researcher.bot.sessionId, "a new bot never re-binds the old session");
    return "session kept; name reusable";
  });

  await step("PI-BOT-skill-offered-to-agent", async () => {
    const skills = runtime.getSkills().filter((skill) => skill.pluginId === PLUGIN_ID);
    assert.equal(skills.length, 1, "the PI Bot Team skill is registered");
  });

  await step("PI-BOT-create-idempotency-with-real-host-replay", async () => {
    const args = { name: "Keyed", role: "Recovers", idempotencyKey: "e2e-keyed-1" };
    const first = await tool("bot_create").execute(args, LEAD);
    const replay = await tool("bot_create").execute(args, LEAD);
    assert.equal(replay.replayed, true);
    assert.equal(replay.bot.sessionId, first.bot.sessionId);
    await completeBotTurn(first.bot.sessionId, first.firstDispatch.messageId);
    await tool("bot_remove").execute({ bot: "Keyed" }, LEAD);
    // The record is gone; the host's spawn ledger replays the same session.
    const recovered = await tool("bot_create").execute(args, LEAD);
    assert.equal(recovered.replayed, undefined);
    assert.equal(recovered.bot.id, first.bot.id);
    assert.equal(recovered.bot.sessionId, first.bot.sessionId, "the host replayed the original spawn");
    return `session ${recovered.bot.sessionId} recovered`;
  });

  await step("PI-BOT-cleanup-team-of-deleted-lead", async () => {
    const lead2 = await agentSession("pi-bot E2E doomed lead", "ask");
    const { turnId } = await host.call("session.beginTurn", { sessionId: lead2.id });
    activeTurns.set(lead2.id, turnId);
    const orphan = await tool("bot_create").execute({ name: "Orphan", role: "Outlives its lead" }, { sessionId: lead2.id, turnId });
    await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
    activeTurns.delete(lead2.id);
    await host.call("session.delete", { id: lead2.id });
    const command = runtime.getCommands().find((entry) => entry.id === "pi-bot.cleanupOrphanedTeams");
    assert.ok(command, "the cleanup command is registered");
    await command.run();
    assert.match(toasts.at(-1).message, /removed 1 bot record\(s\) from 1 team\(s\)/);
    const stored = JSON.parse(readFileSync(join(desktopDir, "plugins", "data", PLUGIN_ID, "bots.json"), "utf8"));
    assert.equal(stored.bots.some((bot) => bot.ownerSessionId === lead2.id), false, "the orphaned record is gone");
    assert.ok(stored.bots.some((bot) => bot.ownerSessionId === lead.id), "the live lead's team is kept");
    const sessions = (await host.call("session.list")).sessions;
    assert.ok(sessions.some((session) => session.id === orphan.bot.sessionId), "the bot session is kept");
    return toasts.at(-1).message;
  });

  await step("PI-BOT-stale-panel-refused", async () => {
    const other = await agentSession("pi-bot E2E other lead", "ask");
    const stale = await panel("pi-bot.remove", { sessionId: "anything", ownerSessionId: other.id });
    assert.equal(stale.code, "BOT_STALE_SESSION");
  });
} catch (error) {
  record("PI-BOT-harness", false, error?.stack || String(error));
} finally {
  if (runtime) {
    try { await runtime.unload(PLUGIN_ID); } catch { /* Already unloaded. */ }
  }
  try { await host.stop(); } catch { /* Host already stopped. */ }
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}

const failed = results.filter((result) => !result.ok);
console.log(`\npi-bot E2E: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
