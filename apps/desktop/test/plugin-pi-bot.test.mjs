import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { pluginToolName } = await import("@pi-desktop/plugin-sdk");
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const hostEntry = fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url));
const PLUGIN_DIR = fileURLToPath(new URL("../../../examples/plugins/pi-bot/", import.meta.url)).replace(/[\\/]+$/, "");
const MANIFEST = JSON.parse(readFileSync(join(PLUGIN_DIR, "manifest.json"), "utf8"));
const PLUGIN_ID = MANIFEST.id;
const DATA_DIR = join("plugins", "data", PLUGIN_ID);
const OPERATIONS = [
  { id: "session/collaboration/spawn", risk: "write" },
  { id: "session/collaboration/send", risk: "write" },
  { id: "session/collaboration/status", risk: "read" },
  { id: "session/collaboration/list", risk: "read" },
  { id: "session/collaboration/result", risk: "read" },
  { id: "session/collaboration/cancel", risk: "write" },
  { id: "session/list", risk: "read" },
  { id: "session/open", risk: "write" },
  { id: "session/rename", risk: "write" },
  { id: "session/delete", risk: "dangerous" },
];
const LEAD = { sessionId: "lead-1", turnId: "turn-1" };
const OTHER_LEAD = { sessionId: "lead-2", turnId: "turn-2" };

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Read pi-bot's frozen session context through the runtime's real provider path. */
function sessionContextProvider(runtime) {
  return runtime.modelContextProviders(() => true, "sessionContext").find((entry) => entry.pluginId === PLUGIN_ID);
}
async function readSessionContext(runtime, sessionId, reason = "after_compaction") {
  const provider = sessionContextProvider(runtime);
  assert.ok(provider, "pi-bot is a session context provider");
  return provider.read({ sessionId, turnId: "turn-ctx", reason }, new AbortController().signal);
}
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function defaultHandler() {
  const handler = async (input) => {
    const payload = input.args[0];
    switch (input.operation) {
      case "session/collaboration/spawn": {
        // Like the host, a repeated idempotency key replays the first spawn.
        const replay = handler.spawnsByKey.get(payload.idempotencyKey);
        if (replay) return replay;
        handler.spawned += 1;
        const delivery = {
          sessionId: `bot-session-${handler.spawned}`,
          messageId: `spawn-msg-${handler.spawned}`,
          status: "running",
          turnId: `spawn-turn-${handler.spawned}`,
        };
        handler.spawnsByKey.set(payload.idempotencyKey, delivery);
        return delivery;
      }
      case "session/collaboration/send": {
        handler.sent += 1;
        return { sessionId: payload.sessionId, messageId: `send-msg-${handler.sent}`, status: "queued" };
      }
      case "session/collaboration/list":
        return { sessions: handler.liveSessions };
      case "session/collaboration/status":
        if (handler.deleted.includes(payload.sessionId)) {
          throw codedError("NOT_FOUND", `NOT_FOUND: session ${payload.sessionId}`);
        }
        return {
          sessionId: payload.sessionId,
          title: `Bot ${payload.sessionId}`,
          status: handler.statuses[payload.sessionId] ?? "idle",
          observedAt: "2026-01-01T00:00:00.000Z",
          recentExchanges: [],
        };
      case "session/list": {
        const sessions = [{ id: "lead-1", title: "Lead", permissionMode: "auto" }];
        for (let index = 1; index <= handler.spawned; index += 1) {
          const id = `bot-session-${index}`;
          if (handler.deleted.includes(id)) continue;
          sessions.push({ id, title: `Bot ${id}`, permissionMode: handler.modes[id] ?? "inherit" });
        }
        return { sessions };
      }
      case "session/collaboration/result":
        return { sessionId: payload.sessionId, text: `result for ${payload.sessionId}` };
      case "session/collaboration/cancel":
        return { sessionId: payload.sessionId, cancelled: true, sessionRetained: true };
      case "session/open":
        return { ok: true };
      case "session/rename":
        handler.renamed.push({ sessionId: input.args[0], title: input.args[1] });
        return { ok: true };
      case "session/delete":
        handler.deleted.push(input.args[0]);
        return { ok: true };
      default:
        throw codedError("NOT_FOUND", `unexpected operation ${input.operation}`);
    }
  };
  handler.spawned = 0;
  handler.sent = 0;
  handler.liveSessions = [];
  handler.renamed = [];
  handler.deleted = [];
  handler.statuses = {};
  handler.modes = {};
  handler.spawnsByKey = new Map();
  return handler;
}

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-bot-"));
  const previousDataDir = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = dir;
  const control = {
    calls: [],
    consents: [],
    toasts: [],
    active: "sessionId" in options ? options.active : "lead-1",
    handler: options.handler ?? defaultHandler(),
  };
  const runtimes = new Set();
  const start = async () => {
    const runtime = new PluginRuntime({
      hostEntry,
      spawnProcess({ entry }) {
        const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
        return {
          postMessage: (message) => { if (child.connected) child.send(message); },
          onMessage: (handler) => child.on("message", handler),
          onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
          kill: () => child.kill(),
        };
      },
      desktopControl: {
        operations: OPERATIONS,
        async invoke(input) {
          control.calls.push(input);
          return control.handler(input);
        },
      },
      confirmDesktopControl: async (request) => {
        control.consents.push(request);
        return options.confirmDesktopControl ? options.confirmDesktopControl(request) : true;
      },
      getActiveSession: () => (control.active ? { sessionId: control.active } : null),
      showToast: (message, level) => control.toasts.push({ message, level }),
      isPluginActiveInProject: () => true,
      getSessionContext: async (sessionId) => ({ sessionId, messages: [], truncated: false }),
    });
    await runtime.loadFromPath(PLUGIN_DIR, MANIFEST.permissions);
    runtimes.add(runtime);
    return runtime;
  };
  t.after(async () => {
    for (const runtime of runtimes) {
      try { await runtime.unload(PLUGIN_ID); } catch { /* Already unloaded by the test. */ }
    }
    if (previousDataDir === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
    else process.env.PI_DESKTOP_DATA_DIR = previousDataDir;
    rmSync(dir, { recursive: true, force: true });
  });
  const storeDir = join(dir, DATA_DIR);
  const storeFile = join(storeDir, "bots.json");
  if (options.prepare) options.prepare({ dir, storeDir, storeFile });
  const runtime = await start();
  const tool = (name) => {
    const entry = runtime.getTools().find((candidate) => candidate.name === name);
    assert.ok(entry, `tool ${name} should be registered`);
    return entry;
  };
  return {
    dir,
    storeDir,
    storeFile,
    calls: control.calls,
    control,
    runtime,
    start,
    tool,
    invoke: (channel, payload, meta) => runtime.invokePanelBridge(PLUGIN_ID, channel, payload, meta),
    readStore: () => JSON.parse(readFileSync(storeFile, "utf8")),
  };
}

test("manifest declares the pi-bot tools, skill, and team view", async (t) => {
  const { runtime, tool, invoke } = await fixture(t);
  assert.equal(PLUGIN_ID, "io.github.hyy12345678.pi-bot");
  assert.deepEqual(MANIFEST.permissions, [
    "agent.tool.register",
    "agent.modelContext",
    "agent.prompt.inject",
    "desktop.control",
    "ui.view",
  ]);
  // Skills are only offered to the agent with agent.prompt.inject (v0.1–v0.4
  // declared the skill without it, so the agent never received it).
  assert.ok(
    runtime.getSkills().some((skill) => skill.pluginId === PLUGIN_ID),
    "the PI Bot Team skill is registered for the agent",
  );
  assert.equal(MANIFEST.contributes.sessionContext, true);
  assert.deepEqual(
    MANIFEST.contributes.agentTools.map((entry) => entry.name),
    ["bot_create", "bot_list", "bot_send", "bot_status", "bot_result", "bot_cancel", "bot_update", "bot_remove"],
  );
  const view = MANIFEST.contributes.views[0];
  assert.equal(view.id, "team");
  assert.equal(view.icon, "bot");
  assert.equal(view.placement, "sidebar");
  assert.equal(view.scope, "session");
  assert.equal(view.entry, "views/team.html");
  assert.ok(existsSync(join(PLUGIN_DIR, "views", "team.html")));
  assert.ok(existsSync(join(PLUGIN_DIR, "skills", "pi-bot.md")));
  assert.deepEqual(
    runtime.getTools().map((entry) => entry.name).sort(),
    ["bot_cancel", "bot_create", "bot_list", "bot_remove", "bot_result", "bot_send", "bot_status", "bot_update"],
  );
  assert.deepEqual(await invoke("pi-bot.unknown", {}), {
    ok: false,
    code: "NOT_FOUND",
    message: "Unknown panel channel: pi-bot.unknown",
  });
});

test("the skill, README, and panel name the tools the host actually exposes", () => {
  const tools = MANIFEST.contributes.agentTools.map((entry) => entry.name);
  const exposed = new Set(tools.map((name) => pluginToolName(PLUGIN_ID, name)));
  const prefix = pluginToolName(PLUGIN_ID, "");
  for (const file of ["skills/pi-bot.md", "README.md", "views/team.html"]) {
    const text = readFileSync(join(PLUGIN_DIR, file), "utf8");
    const named = (text.match(/plugin_[A-Za-z0-9_]+/g) ?? []).filter((name) => name !== prefix);
    for (const name of named) assert.ok(exposed.has(name), `${file} names ${name}, which the host does not expose`);
    if (file !== "views/team.html") assert.ok(text.includes(prefix), `${file} uses the ${prefix} prefix`);
  }
  const skill = readFileSync(join(PLUGIN_DIR, "skills", "pi-bot.md"), "utf8");
  for (const name of exposed) assert.ok(skill.includes(name), `the skill lists ${name}`);
});

test("bot_create spawns a durable bot session and records it on disk", async (t) => {
  const { tool, calls, readStore, storeFile } = await fixture(t);
  const result = await tool("bot_create").execute(
    {
      name: "Researcher",
      role: "Researches libraries and summarizes trade-offs",
      persona: "Always cite sources and compare at least two options.",
      initialTask: "Compare the top two YAML parsers.",
    },
    LEAD,
  );
  assert.equal(calls.length, 1);
  const input = calls[0];
  assert.equal(input.operation, "session/collaboration/spawn");
  assert.equal(input.args.length, 1);
  assert.equal(input.source, "plugin");
  assert.equal(input.pluginContext.pluginId, PLUGIN_ID);
  assert.equal(input.pluginContext.sessionId, "lead-1");
  assert.equal(input.pluginContext.turnId, "turn-1");
  assert.equal(typeof input.pluginContext.invocationId, "string");
  const payload = input.args[0];
  assert.deepEqual(Object.keys(payload).sort(), ["idempotencyKey", "notifyOnCompletion", "task", "title"]);
  assert.match(result.bot.id, /^bot-[0-9a-f]{12}$/);
  assert.equal(payload.idempotencyKey, `pi-bot:create:${result.bot.id}`);
  assert.equal(payload.notifyOnCompletion, false);
  assert.equal(payload.title, "Researcher · Researches libraries and summarizes trade-offs");
  assert.match(payload.task, /^You are "Researcher", a persistent specialist bot on a lead agent's team\./);
  assert.match(payload.task, /Your role: Researches libraries and summarizes trade-offs/);
  assert.ok(payload.task.includes("Standing instructions:\nAlways cite sources and compare at least two options."));
  assert.ok(payload.task.includes("Your first task:\n\nCompare the top two YAML parsers."));
  assert.ok(payload.task.indexOf("Standing instructions:") < payload.task.indexOf("Your first task:"));

  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(result.bot).sort(), [
    "createdAt", "id", "lastMessageId", "lastTaskAt", "name", "persona", "role", "sessionId", "updatedAt",
  ]);
  assert.equal(result.bot.ownerSessionId, undefined);
  assert.equal(result.bot.name, "Researcher");
  assert.equal(result.bot.role, "Researches libraries and summarizes trade-offs");
  assert.equal(result.bot.persona, "Always cite sources and compare at least two options.");
  assert.equal(result.bot.sessionId, "bot-session-1");
  assert.equal(result.bot.lastMessageId, "spawn-msg-1");
  assert.equal(result.bot.lastTaskAt, result.bot.createdAt);
  assert.deepEqual(result.firstDispatch, { messageId: "spawn-msg-1", status: "running", turnId: "spawn-turn-1" });

  assert.ok(existsSync(storeFile));
  const stored = readStore();
  assert.equal(stored.version, 1);
  assert.equal(stored.bots.length, 1);
  assert.deepEqual(stored.bots[0], {
    id: result.bot.id,
    name: "Researcher",
    role: "Researches libraries and summarizes trade-offs",
    persona: "Always cite sources and compare at least two options.",
    ownerSessionId: "lead-1",
    sessionId: "bot-session-1",
    createdAt: result.bot.createdAt,
    updatedAt: result.bot.updatedAt,
    lastMessageId: "spawn-msg-1",
    lastTaskAt: result.bot.createdAt,
  });
});

test("bot_create truncates long titles and skips optional spawn fields", async (t) => {
  const { tool, calls } = await fixture(t);
  const name = "N".repeat(48);
  const role = "R".repeat(80);
  const result = await tool("bot_create").execute({ name, role }, LEAD);
  const payload = calls[0].args[0];
  assert.equal(payload.title.length, 80);
  assert.equal(payload.title, `${`${name} · ${role}`.slice(0, 79)}…`);
  assert.ok(!payload.task.includes("Standing instructions"));
  assert.match(payload.task, /No task has been assigned yet\. Briefly confirm your name and role/);
  assert.equal(result.bot.persona, "");
  assert.equal("lastTaskAt" in result.bot, false);
  assert.deepEqual(result.firstDispatch, { messageId: "spawn-msg-1", status: "running", turnId: "spawn-turn-1" });
});

test("bot_create validates arguments before touching the host", async (t) => {
  const { tool, calls } = await fixture(t);
  const create = tool("bot_create");
  const invalid = [
    [{}, LEAD],
    [{ name: "   ", role: "Role" }, LEAD],
    [{ name: "Researcher", role: "" }, LEAD],
    [{ name: "Bad\nName", role: "Role" }, LEAD],
    [{ name: "Bad\u0007Name", role: "Role" }, LEAD],
    [{ name: "x".repeat(49), role: "Role" }, LEAD],
    [{ name: "Researcher", role: "r".repeat(81) }, LEAD],
    [{ name: "Researcher", role: "Role", persona: 7 }, LEAD],
    [{ name: "Researcher", role: "Role", thinkingLevel: "extreme" }, LEAD],
    [{ name: "Researcher", role: "Role", initialTask: "t".repeat(32001) }, LEAD],
  ];
  for (const [args, ctx] of invalid) {
    await assert.rejects(create.execute(args, ctx), { code: "INVALID_ARGUMENT" });
  }
  assert.equal(calls.length, 0);
});

test("bot_create forwards model options and reports host failures", async (t) => {
  const { tool, calls, control } = await fixture(t);
  control.handler = async (input) => {
    assert.equal(input.operation, "session/collaboration/spawn");
    return {
      sessionId: "bot-session-a",
      messageId: "spawn-msg-a",
      status: "queued",
      thinkingLevel: "high",
      modelKey: "provider/resolved-model",
    };
  };
  const created = await tool("bot_create").execute(
    { name: "Coder", role: "Writes code", modelKey: "provider/requested-model", thinkingLevel: "low" },
    LEAD,
  );
  const payload = calls[0].args[0];
  assert.equal(payload.modelKey, "provider/requested-model");
  assert.equal(payload.thinkingLevel, "low");
  assert.equal(created.bot.modelKey, "provider/resolved-model");
  assert.equal(created.bot.thinkingLevel, "high");
  assert.deepEqual(created.firstDispatch, { messageId: "spawn-msg-a", status: "queued" });

  control.handler = async () => { throw codedError("MODEL_NOT_CONFIGURED", "no model for delegation"); };
  await assert.rejects(
    tool("bot_create").execute({ name: "Tester", role: "Tests" }, LEAD),
    { code: "MODEL_NOT_CONFIGURED", message: /no model for delegation/ },
  );

  control.handler = async () => { throw new Error("host fell off the wire"); };
  await assert.rejects(
    tool("bot_create").execute({ name: "Tester", role: "Tests" }, LEAD),
    { code: "BOT_SPAWN_FAILED", message: /Could not create the bot session: host fell off the wire/ },
  );

  control.handler = async () => ({ messageId: "orphan-message" });
  await assert.rejects(
    tool("bot_create").execute({ name: "Tester", role: "Tests" }, LEAD),
    { code: "BOT_SPAWN_FAILED", message: /did not report the created bot session/ },
  );

  const listed = await tool("bot_list").execute({}, LEAD);
  assert.deepEqual(listed.bots.map((bot) => bot.name), ["Coder"]);
});

test("bot names are unique per lead session, case-insensitively, and teams are isolated", async (t) => {
  const { tool, calls, control } = await fixture(t);
  const create = tool("bot_create");
  await create.execute({ name: "Researcher", role: "Finds things" }, LEAD);
  await assert.rejects(
    create.execute({ name: "researcher", role: "Finds things" }, LEAD),
    { code: "BOT_NAME_TAKEN", message: /A bot named "researcher" already exists in this team.*bot_send/ },
  );
  assert.equal(calls.length, 1);

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  control.handler = async (input) => {
    await gate;
    return { sessionId: "bot-session-race", messageId: "spawn-msg-race", status: "running" };
  };
  const first = create.execute({ name: "Writer", role: "Writes docs" }, LEAD);
  const second = create.execute({ name: "WRITER", role: "Writes docs" }, LEAD);
  const rejected = assert.rejects(second, { code: "BOT_NAME_TAKEN" });
  release();
  const [created] = await Promise.all([first, rejected]);
  assert.equal(created.bot.sessionId, "bot-session-race");

  const otherTeam = await create.execute({ name: "Researcher", role: "Finds other things" }, OTHER_LEAD);
  assert.equal(otherTeam.bot.sessionId, "bot-session-race");
  const listedOther = await tool("bot_list").execute({}, OTHER_LEAD);
  assert.deepEqual(listedOther.bots.map((bot) => bot.name), ["Researcher"]);
  assert.equal(listedOther.bots[0].id, otherTeam.bot.id);

  const listedLead = await tool("bot_list").execute({}, LEAD);
  assert.deepEqual(listedLead.bots.map((bot) => bot.name), ["Researcher", "Writer"]);
});

test("a team is capped at 16 bots, including creates still in flight", async (t) => {
  const { tool, invoke } = await fixture(t);
  const create = tool("bot_create");
  const attempts = await Promise.allSettled(
    Array.from({ length: 17 }, (_, index) => create.execute({ name: `Bot ${index}`, role: "Works" }, LEAD)),
  );
  const fulfilled = attempts.filter((attempt) => attempt.status === "fulfilled");
  const rejected = attempts.filter((attempt) => attempt.status === "rejected");
  assert.equal(fulfilled.length, 16);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "BOT_LIMIT_REACHED");

  const listed = await tool("bot_list").execute({}, LEAD);
  assert.equal(listed.bots.length, 16);

  const roster = await invoke("pi-bot.roster", { sessionId: "lead-1" });
  assert.equal(roster.ok, true);
  assert.equal(roster.total, 16);
  assert.equal(roster.bots.length, 16);
  assert.equal(roster.sessionId, "lead-1");
  for (const entry of roster.bots) {
    assert.equal(entry.status.status, "idle");
    assert.equal(entry.error, undefined);
    assert.equal(entry.permissionMode, "inherit");
  }
});

test("only the lead session manages its own team", async (t) => {
  const { tool } = await fixture(t);
  const created = await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  const ref = created.bot.name;
  const botCtx = { sessionId: created.bot.sessionId, turnId: "bot-turn" };

  for (const call of [
    () => tool("bot_list").execute({}, botCtx),
    () => tool("bot_create").execute({ name: "Helper", role: "Helps" }, botCtx),
    () => tool("bot_send").execute({ bot: ref, message: "hi" }, botCtx),
    () => tool("bot_status").execute({ bot: ref }, botCtx),
    () => tool("bot_result").execute({ bot: ref }, botCtx),
    () => tool("bot_cancel").execute({ bot: ref }, botCtx),
    () => tool("bot_update").execute({ bot: ref, name: "Renamed" }, botCtx),
    () => tool("bot_remove").execute({ bot: ref }, botCtx),
  ]) {
    await assert.rejects(call(), { code: "PERMISSION_DENIED", message: /Only the lead session/ });
  }
  for (const call of [
    () => tool("bot_list").execute({}),
    () => tool("bot_list").execute({}, { sessionId: "  " }),
    () => tool("bot_send").execute({ bot: ref, message: "hi" }, {}),
  ]) {
    await assert.rejects(call(), { code: "INVALID_ARGUMENT", message: /session context is required/ });
  }

  const otherList = await tool("bot_list").execute({}, OTHER_LEAD);
  assert.deepEqual(otherList.bots, []);
  for (const call of [
    () => tool("bot_send").execute({ bot: ref, message: "hi" }, OTHER_LEAD),
    () => tool("bot_status").execute({ bot: ref }, OTHER_LEAD),
    () => tool("bot_result").execute({ bot: ref }, OTHER_LEAD),
    () => tool("bot_cancel").execute({ bot: ref }, OTHER_LEAD),
    () => tool("bot_update").execute({ bot: ref, name: "Renamed" }, OTHER_LEAD),
    () => tool("bot_remove").execute({ bot: ref }, OTHER_LEAD),
  ]) {
    await assert.rejects(call(), { code: "BOT_NOT_FOUND" });
  }
});

test("BOT_NOT_FOUND lists known bots and points at bot_list", async (t) => {
  const { tool } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  await tool("bot_create").execute({ name: "Coder", role: "Writes code" }, LEAD);
  await assert.rejects(
    tool("bot_status").execute({ bot: "Reviewer" }, LEAD),
    { code: "BOT_NOT_FOUND", message: /No bot "Reviewer" in this team\. Known bots: Researcher, Coder\..*Use bot_list/ },
  );
  const fresh = await tool("bot_list").execute({}, OTHER_LEAD);
  assert.deepEqual(fresh.bots, []);
  await assert.rejects(
    tool("bot_send").execute({ bot: "Anyone", message: "hi" }, OTHER_LEAD),
    { code: "BOT_NOT_FOUND", message: /no bots yet; create one with bot_create/ },
  );
});

test("bot_send dispatches tasks and messages with task defaults", async (t) => {
  const { tool, calls, control } = await fixture(t);
  const created = await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  assert.equal(created.bot.persona, "");
  assert.equal("lastTaskAt" in created.bot, false);
  const send = tool("bot_send");

  const first = await send.execute({ bot: "RESEARCHER", message: "Find a library" }, LEAD);
  let call = calls.at(-1);
  assert.equal(call.operation, "session/collaboration/send");
  assert.equal(call.pluginContext.sessionId, "lead-1");
  assert.deepEqual(call.args, [{
    sessionId: "bot-session-1",
    content: "Find a library",
    kind: "task",
    notifyOnCompletion: true,
    delivery: "queue",
  }]);
  assert.equal(first.ok, true);
  assert.deepEqual(first.delivery, { messageId: "send-msg-1", status: "queued" });
  assert.equal(first.bot.lastMessageId, "send-msg-1");
  assert.equal(typeof first.bot.lastTaskAt, "string");
  const taskAt = first.bot.lastTaskAt;

  const second = await send.execute({ bot: created.bot.id, message: "Just checking in", kind: "message" }, LEAD);
  call = calls.at(-1);
  assert.deepEqual(call.args, [{
    sessionId: "bot-session-1",
    content: "Just checking in",
    kind: "message",
    notifyOnCompletion: false,
    delivery: "queue",
  }]);
  assert.equal(second.bot.lastMessageId, "send-msg-2");
  assert.equal(second.bot.lastTaskAt, taskAt);

  control.handler = async (input) => ({ sessionId: input.args[0].sessionId, messageId: "send-msg-3", status: "running", turnId: "turn-9" });
  const third = await send.execute(
    { bot: "researcher", message: "Urgent", kind: "message", notifyOnCompletion: true, delivery: "immediate", idempotencyKey: "retry-1" },
    LEAD,
  );
  call = calls.at(-1);
  assert.deepEqual(call.args, [{
    sessionId: "bot-session-1",
    content: "Urgent",
    kind: "message",
    notifyOnCompletion: true,
    delivery: "immediate",
    idempotencyKey: "retry-1",
  }]);
  assert.deepEqual(third.delivery, { messageId: "send-msg-3", status: "running", turnId: "turn-9" });

  const before = calls.length;
  for (const bad of [
    { bot: "researcher", message: "" },
    { bot: "researcher", message: "   " },
    { bot: "researcher", message: "hi", kind: "order" },
    { bot: "researcher", message: "hi", delivery: "later" },
    { bot: "researcher", message: "hi", notifyOnCompletion: "yes" },
    { bot: "researcher", message: "hi", idempotencyKey: 5 },
    { bot: "  ", message: "hi" },
  ]) {
    await assert.rejects(send.execute(bad, LEAD), { code: "INVALID_ARGUMENT" });
  }
  assert.equal(calls.length, before);
});

test("bot_send keeps bot bookkeeping untouched when the host rejects the message", async (t) => {
  const { tool, control, calls } = await fixture(t);
  const handler = control.handler;
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  const first = await tool("bot_send").execute({ bot: "Researcher", message: "First" }, LEAD);
  const sentBefore = calls.length;

  control.handler = async () => { throw codedError("SESSION_NOT_RUNNING", "session is stopped"); };
  await assert.rejects(
    tool("bot_send").execute({ bot: "Researcher", message: "Second" }, LEAD),
    { code: "SESSION_NOT_RUNNING", message: /session is stopped/ },
  );
  assert.equal(calls.length, sentBefore + 1);

  control.handler = async () => { throw new Error("socket dropped"); };
  await assert.rejects(
    tool("bot_send").execute({ bot: "Researcher", message: "Third" }, LEAD),
    { code: "BOT_SEND_FAILED", message: /Could not send to bot "Researcher": socket dropped/ },
  );

  control.handler = handler;
  const listed = await tool("bot_list").execute({}, LEAD);
  assert.equal(listed.bots[0].lastMessageId, first.bot.lastMessageId);
  assert.equal(listed.bots[0].lastTaskAt, first.bot.lastTaskAt);
});

test("bot_status, bot_result, and bot_cancel forward to the collaboration API", async (t) => {
  const { tool, calls } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);

  const status = await tool("bot_status").execute({ bot: "Researcher" }, LEAD);
  let call = calls.at(-1);
  assert.equal(call.operation, "session/collaboration/status");
  assert.deepEqual(call.args, [{ sessionId: "bot-session-1" }]);
  assert.equal(status.ok, true);
  assert.equal(status.bot.name, "Researcher");
  assert.deepEqual(status.status, {
    sessionId: "bot-session-1",
    title: "Bot bot-session-1",
    status: "idle",
    observedAt: "2026-01-01T00:00:00.000Z",
    recentExchanges: [],
  });

  const result = await tool("bot_result").execute({ bot: "Researcher" }, LEAD);
  call = calls.at(-1);
  assert.equal(call.operation, "session/collaboration/result");
  assert.deepEqual(call.args, [{ sessionId: "bot-session-1" }]);
  assert.deepEqual(result.result, { sessionId: "bot-session-1", text: "result for bot-session-1" });

  const targeted = await tool("bot_result").execute({ bot: "Researcher", messageId: "m9", turnId: "t9" }, LEAD);
  call = calls.at(-1);
  assert.deepEqual(call.args, [{ sessionId: "bot-session-1", messageId: "m9", turnId: "t9" }]);
  assert.equal(targeted.bot.sessionId, "bot-session-1");

  const cancel = await tool("bot_cancel").execute({ bot: "Researcher" }, LEAD);
  call = calls.at(-1);
  assert.equal(call.operation, "session/collaboration/cancel");
  assert.deepEqual(call.args, [{ sessionId: "bot-session-1" }]);
  assert.deepEqual(cancel.cancel, { sessionId: "bot-session-1", cancelled: true, sessionRetained: true });

  await tool("bot_cancel").execute({ bot: "Researcher", messageId: "m1" }, LEAD);
  call = calls.at(-1);
  assert.deepEqual(call.args, [{ sessionId: "bot-session-1", messageId: "m1" }]);
});

test("bot_list merges live session data and hides host-only fields", async (t) => {
  const { tool, control } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  await tool("bot_create").execute({ name: "Coder", role: "Writes code" }, LEAD);
  control.handler.liveSessions = [
    {
      sessionId: "bot-session-2",
      title: "Coder",
      status: "running",
      updatedAt: "2026-01-02T00:00:00.000Z",
      modelKey: "provider/model",
      providerName: "Provider",
      modelName: "Model",
      createdBySession: "internal",
      createdSessions: 3,
    },
    { sessionId: "unrelated-session", title: "Other", status: "idle", updatedAt: "2026-01-02T00:00:00.000Z" },
  ];
  const listed = await tool("bot_list").execute({}, LEAD);
  assert.deepEqual(listed.bots.map((bot) => bot.name), ["Researcher", "Coder"]);
  // Researcher is outside the collaboration discovery window but still exists.
  assert.equal(listed.bots[0].available, true);
  assert.deepEqual(listed.bots[0].live, { title: "Bot bot-session-1", status: "idle" });
  assert.equal(listed.bots[0].liveError, undefined);
  assert.equal(listed.bots[1].available, true);
  assert.deepEqual(listed.bots[1].live, {
    title: "Coder",
    status: "running",
    updatedAt: "2026-01-02T00:00:00.000Z",
    modelKey: "provider/model",
    providerName: "Provider",
    modelName: "Model",
  });

  control.handler.liveSessions = [{ sessionId: "bot-session-1", title: "Researcher", status: "idle", updatedAt: "2026-01-03T00:00:00.000Z" }];
  const minimal = await tool("bot_list").execute({}, LEAD);
  assert.deepEqual(minimal.bots[0].live, { title: "Researcher", status: "idle", updatedAt: "2026-01-03T00:00:00.000Z" });

  control.handler = async () => { throw codedError("HOST_UNAVAILABLE", "host-core is restarting"); };
  await assert.rejects(tool("bot_list").execute({}, LEAD), { code: "HOST_UNAVAILABLE" });
  control.handler = async () => { throw new Error("ipc closed"); };
  await assert.rejects(
    tool("bot_list").execute({}, LEAD),
    { code: "BOT_LIST_FAILED", message: /Could not list live sessions: ipc closed/ },
  );
});

test("the bot team survives a plugin reload", async (t) => {
  const { runtime, start, tool, control } = await fixture(t);
  const created = await tool("bot_create").execute(
    { name: "Researcher", role: "Finds things", persona: "Be brief.", initialTask: "Find one library." },
    LEAD,
  );
  await runtime.unload(PLUGIN_ID);

  control.calls.length = 0;
  control.handler.liveSessions = [
    { sessionId: "bot-session-1", title: "Researcher", status: "idle", updatedAt: "2026-01-02T00:00:00.000Z" },
  ];
  const reloaded = await start();
  const listTool = reloaded.getTools().find((entry) => entry.name === "bot_list");
  assert.ok(listTool);
  const listed = await listTool.execute({}, LEAD);
  assert.equal(listed.bots.length, 1);
  assert.equal(listed.bots[0].id, created.bot.id);
  assert.equal(listed.bots[0].persona, "Be brief.");
  assert.equal(listed.bots[0].available, true);
  assert.equal(listed.bots[0].live.status, "idle");

  const sent = await reloaded.getTools().find((entry) => entry.name === "bot_send").execute(
    { bot: "Researcher", message: "Follow up" },
    LEAD,
  );
  assert.equal(sent.ok, true);
  assert.equal(control.calls.at(-1).args[0].sessionId, "bot-session-1");

  const roster = await reloaded.invokePanelBridge(PLUGIN_ID, "pi-bot.roster", { sessionId: "lead-1" });
  assert.equal(roster.ok, true);
  assert.equal(roster.total, 1);
  assert.equal(roster.bots[0].bot.id, created.bot.id);
});

test("broken team stores are set aside instead of crashing the plugin", async (t) => {
  for (const [label, content] of [
    ["invalid JSON", "{ not json"],
    ["non-object version", JSON.stringify({ version: "1", bots: [] })],
    ["version zero", JSON.stringify({ version: 0, bots: [] })],
    ["wrong shape", JSON.stringify({ version: 1, bots: "none" })],
  ]) {
    const { tool, storeDir, storeFile, readStore } = await fixture(t, {
      prepare: ({ storeDir: dir, storeFile: file }) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, content);
      },
    });
    const backups = readdirSync(storeDir).filter((name) => name.startsWith("bots.json.corrupt-"));
    assert.equal(backups.length, 1, `${label} should leave one backup`);
    assert.equal(existsSync(storeFile), false, `${label} should move the store aside`);
    const listed = await tool("bot_list").execute({}, LEAD);
    assert.deepEqual(listed.bots, [], `${label} should start with an empty team`);
    const created = await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
    assert.equal(created.ok, true);
    assert.equal(readStore().bots.length, 1);
  }
});

test("invalid records are dropped on load while valid ones are kept", async (t) => {
  const base = {
    name: "Researcher",
    role: "Finds things",
    persona: "Be precise.",
    ownerSessionId: "lead-1",
    sessionId: "bot-session-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const { tool, control } = await fixture(t, {
    prepare: ({ storeDir, storeFile }) => {
      mkdirSync(storeDir, { recursive: true });
      writeFileSync(storeFile, JSON.stringify({
        version: 1,
        bots: [
          { ...base, id: "bot-valid-1", thinkingLevel: "extreme", lastTaskAt: 123 },
          { ...base, id: "bot-valid-1", sessionId: "bot-session-2" },
          { ...base, id: "bot-dup-session", sessionId: "bot-session-1" },
          { ...base, id: "bot-no-session", sessionId: "" },
          { ...base, id: "bot-control", name: "Bad\nName", sessionId: "bot-session-3" },
          "not an object",
          { ...base, id: "bot-valid-2", name: "Writer", role: "Writes", persona: "p".repeat(5000), sessionId: "bot-session-4", thinkingLevel: "high" },
        ],
      }));
    },
  });
  control.handler.liveSessions = [];
  const listed = await tool("bot_list").execute({}, LEAD);
  assert.deepEqual(listed.bots.map((bot) => bot.id), ["bot-valid-1", "bot-valid-2"]);
  assert.equal(listed.bots[0].thinkingLevel, undefined);
  assert.equal(listed.bots[0].lastTaskAt, undefined);
  assert.equal(listed.bots[1].persona.length, 4000);
  assert.equal(listed.bots[1].thinkingLevel, "high");
});

test("bot_create rolls back when the new bot cannot be persisted", async (t) => {
  const { tool, storeFile } = await fixture(t);
  mkdirSync(storeFile, { recursive: true });
  writeFileSync(join(storeFile, "keep.txt"), "occupied");
  await assert.rejects(
    tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD),
    { code: "BOT_PERSIST_FAILED", message: /Bot "Researcher" was created in session bot-session-1, but saving the bot team failed/ },
  );
  const listed = await tool("bot_list").execute({}, LEAD);
  assert.deepEqual(listed.bots, []);
  assert.ok(existsSync(storeFile));
});

test("bot_send still delivers when only bookkeeping cannot be persisted", async (t) => {
  const { tool, calls, storeFile, control } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);

  rmSync(storeFile);
  mkdirSync(storeFile);

  const sent = await tool("bot_send").execute({ bot: "Researcher", message: "Still send this" }, LEAD);
  assert.equal(calls.at(-1).operation, "session/collaboration/send");
  assert.equal(sent.ok, true);
  assert.equal(sent.delivery.messageId, "send-msg-1");
  assert.equal(sent.bot.lastMessageId, "send-msg-1");
  assert.match(sent.warning, /The message was sent, but updating the bot team store failed/);

  const status = await tool("bot_status").execute({ bot: "Researcher" }, LEAD);
  assert.equal(status.ok, true);
  assert.equal(status.bot.lastMessageId, "send-msg-1");
});

test("the team panel only reports the active session's team", async (t) => {
  const { tool, invoke, control, calls } = await fixture(t);
  await Promise.all(
    Array.from({ length: 13 }, (_, index) => tool("bot_create").execute({ name: `Bot ${index}`, role: "Works" }, LEAD)),
  );
  const beforeStale = calls.length;
  control.active = "another-session";
  assert.deepEqual(await invoke("pi-bot.roster", { sessionId: "lead-1" }), {
    ok: false,
    code: "BOT_STALE_SESSION",
    message: "This team panel belongs to a session that is no longer active.",
  });
  control.active = null;
  assert.equal((await invoke("pi-bot.roster", { sessionId: "lead-1" })).code, "BOT_STALE_SESSION");
  assert.equal(calls.length, beforeStale);

  control.active = "lead-1";
  assert.equal((await invoke("pi-bot.roster", {})).code, "INVALID_ARGUMENT");
  assert.equal((await invoke("pi-bot.roster", { sessionId: "  " })).code, "INVALID_ARGUMENT");

  const handler = control.handler;
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/status" && input.args[0].sessionId === "bot-session-2") {
      throw codedError("HOST_UNAVAILABLE", "status backend down");
    }
    return handler(input);
  };
  const roster = await invoke("pi-bot.roster", { sessionId: "lead-1" });
  assert.equal(roster.ok, true);
  assert.equal(roster.total, 13);
  assert.equal(roster.bots.length, 13);
  const failed = roster.bots.find((entry) => entry.bot.sessionId === "bot-session-2");
  assert.ok(failed);
  assert.equal(failed.status, null);
  assert.deepEqual(failed.error, { code: "HOST_UNAVAILABLE", message: "status backend down" });
  for (const entry of roster.bots) {
    if (entry === failed) continue;
    assert.equal(entry.status.status, "idle");
    assert.equal(entry.error, undefined);
  }
});

test("the team panel opens and stops bots only within the active session's team", async (t) => {
  const { tool, invoke, calls, control } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);

  const opened = await invoke("pi-bot.open-session", { sessionId: "bot-session-1", ownerSessionId: "lead-1" });
  assert.deepEqual(opened, { ok: true });
  let call = calls.at(-1);
  assert.equal(call.operation, "session/open");
  assert.deepEqual(call.args, ["bot-session-1"]);

  const before = calls.length;
  assert.equal((await invoke("pi-bot.open-session", { sessionId: "bot-session-1", ownerSessionId: "lead-2" })).code, "BOT_NOT_FOUND");
  assert.equal((await invoke("pi-bot.open-session", { sessionId: "bot-session-9", ownerSessionId: "lead-1" })).code, "BOT_NOT_FOUND");
  assert.equal((await invoke("pi-bot.open-session", { sessionId: "bot-session-1" })).code, "INVALID_ARGUMENT");
  assert.equal((await invoke("pi-bot.open-session", { ownerSessionId: "lead-1" })).code, "INVALID_ARGUMENT");
  assert.equal(calls.length, before);

  const stopped = await invoke("pi-bot.stop", { sessionId: "bot-session-1" });
  call = calls.at(-1);
  assert.equal(call.operation, "session/collaboration/cancel");
  assert.deepEqual(call.args, [{ sessionId: "bot-session-1" }]);
  assert.deepEqual(stopped, {
    ok: true,
    cancel: { sessionId: "bot-session-1", cancelled: true, sessionRetained: true },
  });
  assert.equal((await invoke("pi-bot.stop", { sessionId: "bot-session-9" })).code, "BOT_NOT_FOUND");
  assert.equal((await invoke("pi-bot.stop", {})).code, "INVALID_ARGUMENT");

  const handler = control.handler;
  control.active = "lead-2";
  const cancelCalls = calls.length;
  assert.equal((await invoke("pi-bot.stop", { sessionId: "bot-session-1" })).code, "BOT_NOT_FOUND");
  assert.equal(calls.length, cancelCalls);
  control.active = null;
  assert.equal((await invoke("pi-bot.stop", { sessionId: "bot-session-1" })).code, "BOT_STALE_SESSION");

  control.active = "lead-1";
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/cancel") throw codedError("NOT_RUNNING", "nothing to cancel");
    return handler(input);
  };
  assert.deepEqual(await invoke("pi-bot.stop", { sessionId: "bot-session-1" }), {
    ok: false,
    code: "NOT_RUNNING",
    message: "nothing to cancel",
  });
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/cancel") throw new Error("wire cut");
    return handler(input);
  };
  assert.deepEqual(await invoke("pi-bot.stop", { sessionId: "bot-session-1" }), {
    ok: false,
    code: "BOT_CANCEL_FAILED",
    message: "wire cut",
  });
});

test("unloading removes the tools and rejects further calls", async (t) => {
  const { runtime, tool } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  const listTool = tool("bot_list");
  await runtime.unload(PLUGIN_ID);
  assert.deepEqual(runtime.getTools(), []);
  await assert.rejects(listTool.execute({}, LEAD), { code: "NOT_FOUND" });
});

test("bot_update changes metadata, syncs the session title, and persists", async (t) => {
  const { runtime, start, tool, control, calls, readStore } = await fixture(t);
  const created = await tool("bot_create").execute(
    {
      name: "Researcher",
      role: "Finds things",
      persona: "Be brief.",
      modelKey: "provider/model",
      thinkingLevel: "high",
    },
    LEAD,
  );
  const updated = await tool("bot_update").execute(
    { bot: "researcher", name: "Analyst", role: "Analyzes findings", persona: "Cite sources." },
    LEAD,
  );
  assert.equal(updated.ok, true);
  assert.equal(updated.changed, true);
  assert.equal(updated.titleSynced, true);
  assert.equal(updated.bot.id, created.bot.id);
  assert.equal(updated.bot.name, "Analyst");
  assert.equal(updated.bot.role, "Analyzes findings");
  assert.equal(updated.bot.persona, "Cite sources.");
  assert.equal(updated.bot.sessionId, "bot-session-1");
  assert.equal(updated.bot.createdAt, created.bot.createdAt);
  assert.equal(updated.bot.modelKey, "provider/model");
  assert.equal(updated.bot.thinkingLevel, "high");
  assert.equal(created.bot.lastMessageId, updated.bot.lastMessageId);

  assert.deepEqual(control.handler.renamed, [
    { sessionId: "bot-session-1", title: "Analyst · Analyzes findings" },
  ]);
  assert.deepEqual(control.consents, []);
  const renameCall = calls.at(-1);
  assert.equal(renameCall.operation, "session/rename");
  assert.deepEqual(renameCall.args, ["bot-session-1", "Analyst · Analyzes findings"]);

  const stored = readStore();
  assert.equal(stored.bots.length, 1);
  assert.equal(stored.bots[0].name, "Analyst");
  assert.equal(stored.bots[0].updatedAt, updated.bot.updatedAt);

  await runtime.unload(PLUGIN_ID);
  const reloaded = await start();
  const listed = await reloaded.getTools().find((entry) => entry.name === "bot_list").execute({}, LEAD);
  assert.equal(listed.bots.length, 1);
  assert.equal(listed.bots[0].name, "Analyst");
  assert.equal(listed.bots[0].role, "Analyzes findings");
  assert.equal(listed.bots[0].persona, "Cite sources.");
  assert.equal(listed.bots[0].modelKey, "provider/model");
});

test("bot_update returns unchanged without touching the host when nothing changes", async (t) => {
  const { tool, control, calls, storeFile } = await fixture(t);
  const created = await tool("bot_create").execute(
    { name: "Researcher", role: "Finds things", persona: "Be brief." },
    LEAD,
  );
  const callsBefore = calls.length;
  const rawBefore = readFileSync(storeFile, "utf8");
  const same = await tool("bot_update").execute(
    { bot: created.bot.id, name: " Researcher ", role: "Finds things", persona: "  Be brief.  " },
    LEAD,
  );
  assert.deepEqual(same, { ok: true, bot: created.bot, changed: false, titleSynced: false });
  assert.equal(calls.length, callsBefore);
  assert.equal(control.handler.renamed.length, 0);
  assert.equal(readFileSync(storeFile, "utf8"), rawBefore);
});

test("bot_update validates input and can clear a persona without touching the host", async (t) => {
  const { tool, control, calls, readStore } = await fixture(t);
  await tool("bot_create").execute(
    { name: "Researcher", role: "Finds things", persona: "Be brief." },
    LEAD,
  );
  const callsBefore = calls.length;
  for (const [args, pattern] of [
    [{}, /bot must be a non-empty string of at most 200 characters/],
    [{ bot: "Researcher" }, /Provide at least one of: name, role, persona/],
    [{ bot: "Researcher", name: null }, /Provide at least one of: name, role, persona/],
    [{ bot: "Researcher", persona: null }, /Provide at least one of: name, role, persona/],
    [{ bot: "Researcher", name: "x".repeat(49) }, /name must be a non-empty string of at most 48 characters/],
    [{ bot: "Researcher", name: "   " }, /name must be a non-empty string of at most 48 characters/],
    [{ bot: "Researcher", name: "Bad\nName" }, /name must not contain control characters/],
    [{ bot: "Researcher", role: "Bad\u0007Role" }, /role must not contain control characters/],
    [{ bot: "Researcher", role: "r".repeat(81) }, /role must be a non-empty string of at most 80 characters/],
    [{ bot: "Researcher", persona: 5 }, /persona must be a string of at most 4000 characters/],
    [{ bot: "Researcher", persona: "p".repeat(4001) }, /persona must be a string of at most 4000 characters/],
    [{ bot: "Researcher", persona: "Be brief.", syncSessionTitle: "no" }, /syncSessionTitle must be a boolean/],
    [{ bot: "Missing", role: "x".repeat(81) }, /role must be a non-empty string of at most 80 characters/],
  ]) {
    await assert.rejects(tool("bot_update").execute(args, LEAD), {
      code: "INVALID_ARGUMENT",
      message: pattern,
    });
  }
  await assert.rejects(tool("bot_update").execute({ bot: "Missing", role: "Analyzes" }, LEAD), {
    code: "BOT_NOT_FOUND",
  });
  assert.equal(calls.length, callsBefore);
  assert.equal(control.handler.renamed.length, 0);

  const cleared = await tool("bot_update").execute({ bot: "Researcher", persona: "" }, LEAD);
  assert.equal(cleared.ok, true);
  assert.equal(cleared.changed, true);
  assert.equal(cleared.titleSynced, false);
  assert.equal(cleared.bot.persona, "");
  assert.equal(calls.length, callsBefore);
  assert.equal(control.handler.renamed.length, 0);
  assert.equal(readStore().bots[0].persona, "");
});

test("bot_update keeps team names unique but allows a case-only rename", async (t) => {
  const { tool, control, readStore } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  await tool("bot_create").execute({ name: "Coder", role: "Writes code" }, LEAD);

  await assert.rejects(
    tool("bot_update").execute({ bot: "Researcher", name: "coder" }, LEAD),
    { code: "BOT_NAME_TAKEN" },
  );
  await assert.rejects(
    tool("bot_update").execute({ bot: "Researcher", name: "Coder" }, LEAD),
    { code: "BOT_NAME_TAKEN" },
  );
  assert.equal(control.handler.renamed.length, 0);
  assert.equal(readStore().bots[0].name, "Researcher");

  const renamed = await tool("bot_update").execute({ bot: "Researcher", name: "RESEARCHER" }, LEAD);
  assert.equal(renamed.ok, true);
  assert.equal(renamed.changed, true);
  assert.equal(renamed.titleSynced, true);
  assert.equal(renamed.bot.name, "RESEARCHER");
  assert.equal(control.handler.renamed.at(-1).title, "RESEARCHER · Finds things");

  const again = await tool("bot_update").execute({ bot: "researcher", name: "RESEARCHER" }, LEAD);
  assert.equal(again.changed, false);
  assert.equal(again.titleSynced, false);
  assert.equal(control.handler.renamed.length, 1);
});

test("bot_update handles missing sessions and skipped title sync without corrupting the team", async (t) => {
  const { tool, control, calls, storeFile } = await fixture(t);
  await tool("bot_create").execute(
    { name: "Researcher", role: "Finds things", persona: "Be brief." },
    LEAD,
  );
  const rawBefore = readFileSync(storeFile, "utf8");
  const base = control.handler;

  control.handler = async (input) => (input.operation === "session/rename" ? { ok: false } : base(input));
  await assert.rejects(tool("bot_update").execute({ bot: "Researcher", role: "Analyzes" }, LEAD), {
    code: "BOT_SESSION_MISSING",
    message: /call bot_remove to clean up this team record, or retry bot_update with syncSessionTitle:false/,
  });
  assert.equal(readFileSync(storeFile, "utf8"), rawBefore);

  control.handler = async (input) => {
    if (input.operation === "session/rename") {
      throw codedError("INVALID_ARGUMENT", "native-pi sessions cannot be renamed");
    }
    return base(input);
  };
  await assert.rejects(tool("bot_update").execute({ bot: "Researcher", role: "Analyzes" }, LEAD), {
    code: "INVALID_ARGUMENT",
    message: /cannot be renamed/,
  });
  assert.equal(readFileSync(storeFile, "utf8"), rawBefore);

  control.handler = async (input) => {
    if (input.operation === "session/rename") throw new Error("ipc closed");
    return base(input);
  };
  await assert.rejects(tool("bot_update").execute({ bot: "Researcher", role: "Analyzes" }, LEAD), {
    code: "BOT_RENAME_FAILED",
    message: /Could not rename the session for bot "Researcher": ipc closed/,
  });
  assert.equal(readFileSync(storeFile, "utf8"), rawBefore);

  const callsBefore = calls.length;
  control.handler = async (input) => {
    if (input.operation === "session/rename") throw new Error("rename should not be called");
    return base(input);
  };
  const updated = await tool("bot_update").execute(
    { bot: "Researcher", role: "Analyzes", syncSessionTitle: false },
    LEAD,
  );
  assert.equal(updated.ok, true);
  assert.equal(updated.changed, true);
  assert.equal(updated.titleSynced, false);
  assert.equal(updated.bot.role, "Analyzes");
  assert.equal(calls.length, callsBefore);
  assert.equal(base.renamed.length, 0);
  assert.equal(JSON.parse(readFileSync(storeFile, "utf8")).bots[0].role, "Analyzes");
});

test("bot_update truncates the synced session title to 80 characters", async (t) => {
  const { tool, control } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  const role = "r".repeat(80);
  const updated = await tool("bot_update").execute({ bot: "Researcher", role }, LEAD);
  assert.equal(updated.ok, true);
  const title = control.handler.renamed.at(-1).title;
  assert.equal(title.length, 80);
  assert.equal(title, `${`Researcher · ${role}`.slice(0, 79)}…`);
});

test("bot_update rolls back and restores the session title when the store cannot be saved", async (t) => {
  const { tool, control, storeFile, readStore } = await fixture(t);
  const created = await tool("bot_create").execute(
    { name: "Researcher", role: "Finds things", persona: "Be brief." },
    LEAD,
  );
  rmSync(storeFile);
  mkdirSync(storeFile);

  await assert.rejects(
    tool("bot_update").execute({ bot: "Researcher", name: "Analyst", role: "Analyzes", persona: "Cite." }, LEAD),
    { code: "BOT_PERSIST_FAILED", message: /was not saved.*The session title was restored\./s },
  );
  assert.deepEqual(control.handler.renamed, [
    { sessionId: "bot-session-1", title: "Analyst · Analyzes" },
    { sessionId: "bot-session-1", title: "Researcher · Finds things" },
  ]);
  const listed = await tool("bot_list").execute({}, LEAD);
  assert.equal(listed.bots[0].name, "Researcher");
  assert.equal(listed.bots[0].role, "Finds things");
  assert.equal(listed.bots[0].persona, "Be brief.");
  assert.equal(listed.bots[0].updatedAt, created.bot.updatedAt);

  const base = control.handler;
  let renameCalls = 0;
  control.handler = async (input) => {
    if (input.operation === "session/rename") {
      renameCalls += 1;
      if (renameCalls > 1) return { ok: false };
    }
    return base(input);
  };
  await assert.rejects(tool("bot_update").execute({ bot: "Researcher", role: "Reviews" }, LEAD), {
    code: "BOT_PERSIST_FAILED",
    message: /was not saved.*The session title could not be restored\./s,
  });
  const stillListed = await tool("bot_list").execute({}, LEAD);
  assert.equal(stillListed.bots[0].role, "Finds things");

  rmSync(storeFile, { recursive: true, force: true });
  control.handler = base;
  const renamed = await tool("bot_update").execute({ bot: "Researcher", name: "Writer" }, LEAD);
  assert.equal(renamed.ok, true);
  assert.equal(renamed.bot.role, "Finds things");
  assert.equal(renamed.bot.persona, "Be brief.");
  const stored = readStore();
  assert.equal(stored.bots.length, 1);
  assert.equal(stored.bots[0].name, "Writer");
  assert.equal(stored.bots[0].role, "Finds things");
  assert.equal(stored.bots[0].persona, "Be brief.");
});

test("bot_update and bot_remove refuse to touch a bot that is being mutated", async (t) => {
  const { tool, control } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  const base = control.handler;
  let releaseRename;
  const renameGate = new Promise((resolve) => { releaseRename = resolve; });
  let markStarted;
  const renameStarted = new Promise((resolve) => { markStarted = resolve; });
  control.handler = async (input) => {
    if (input.operation === "session/rename") {
      markStarted();
      await renameGate;
    }
    return base(input);
  };

  const pending = tool("bot_update").execute({ bot: "Researcher", name: "Analyst" }, LEAD);
  await renameStarted;
  await assert.rejects(
    tool("bot_update").execute({ bot: "Researcher", persona: "Too soon." }, LEAD),
    { code: "BOT_BUSY" },
  );
  await assert.rejects(tool("bot_remove").execute({ bot: "Researcher" }, LEAD), { code: "BOT_BUSY" });
  releaseRename();

  const updated = await pending;
  assert.equal(updated.ok, true);
  assert.equal(updated.bot.name, "Analyst");
  assert.equal(updated.bot.persona, "");
  assert.equal(base.renamed.length, 1);

  const removed = await tool("bot_remove").execute({ bot: "Analyst" }, LEAD);
  assert.equal(removed.ok, true);
  assert.equal(removed.sessionOutcome, "kept");
});

test("bot_update cannot take a name that another create is still reserving", async (t) => {
  const { tool, control } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  const base = control.handler;
  let releaseSpawn;
  const spawnGate = new Promise((resolve) => { releaseSpawn = resolve; });
  let markSpawnStarted;
  const spawnStarted = new Promise((resolve) => { markSpawnStarted = resolve; });
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/spawn" && input.args[0].task.includes('"Writer"')) {
      markSpawnStarted();
      await spawnGate;
    }
    return base(input);
  };

  const creating = tool("bot_create").execute({ name: "Writer", role: "Writes" }, LEAD);
  await spawnStarted;
  await assert.rejects(
    tool("bot_update").execute({ bot: "Researcher", name: "writer" }, LEAD),
    { code: "BOT_NAME_TAKEN" },
  );
  releaseSpawn();
  const created = await creating;
  assert.equal(created.ok, true);
});

test("bot_remove keeps the session by default and frees the name and team slot", async (t) => {
  const { tool, control, calls, readStore } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  const callsBefore = calls.length;
  const removed = await tool("bot_remove").execute({ bot: "researcher" }, LEAD);
  assert.equal(removed.ok, true);
  assert.equal(removed.sessionOutcome, "kept");
  assert.equal(removed.removed.name, "Researcher");
  assert.equal(removed.removed.sessionId, "bot-session-1");
  // The only host call is the read-only working check.
  assert.deepEqual(
    calls.slice(callsBefore).map((call) => [call.operation, call.args]),
    [["session/collaboration/status", [{ sessionId: "bot-session-1" }]]],
  );
  assert.deepEqual(control.handler.deleted, []);
  assert.deepEqual(control.consents, []);
  assert.deepEqual(readStore().bots, []);
  await assert.rejects(tool("bot_status").execute({ bot: "Researcher" }, LEAD), { code: "BOT_NOT_FOUND" });

  const recreated = await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  assert.equal(recreated.ok, true);
  assert.equal(recreated.bot.sessionId, "bot-session-2");

  for (let index = 1; index < 16; index += 1) {
    await tool("bot_create").execute({ name: `Worker ${index}`, role: "Works" }, LEAD);
  }
  await assert.rejects(tool("bot_create").execute({ name: "Worker 16", role: "Works" }, LEAD), {
    code: "BOT_LIMIT_REACHED",
  });
  await tool("bot_remove").execute({ bot: "Researcher" }, LEAD);
  const refilled = await tool("bot_create").execute({ name: "Worker 16", role: "Works" }, LEAD);
  assert.equal(refilled.ok, true);
});

test("bot_remove deletes the session only when asked and confirmed", async (t) => {
  const { tool, control, calls, readStore } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  const removed = await tool("bot_remove").execute({ bot: "Researcher", deleteSession: true }, LEAD);
  assert.equal(removed.ok, true);
  assert.equal(removed.sessionOutcome, "deleted");
  assert.equal(removed.removed.name, "Researcher");
  assert.deepEqual(control.handler.deleted, ["bot-session-1"]);
  const deleteCall = calls.at(-1);
  assert.equal(deleteCall.operation, "session/delete");
  assert.deepEqual(deleteCall.args, ["bot-session-1"]);
  assert.equal(deleteCall.confirm, true);
  assert.equal(control.consents.length, 1);
  assert.equal(control.consents[0].operation, "session/delete");
  assert.deepEqual(control.consents[0].args, ["bot-session-1"]);
  assert.equal(control.consents[0].offerSession, false);
  assert.deepEqual(readStore().bots, []);
});

test("bot_remove deletion respects consent, missing sessions, and host refusals", async (t) => {
  const cases = [
    {
      name: "user declines the confirmation",
      confirmDesktopControl: async () => "deny",
      onDelete: async () => ({ ok: true }),
      expected: { code: "PERMISSION_DENIED", message: /user declined session\/delete/ },
    },
    {
      name: "the running bot is refused by the host",
      onDelete: async () => {
        throw codedError("AGENT_BUSY", "Cannot delete a running session");
      },
      expected: { code: "AGENT_BUSY", message: /Cannot delete a running session/ },
    },
    {
      name: "the host returns an unexpected response",
      onDelete: async () => ({}),
      expected: { code: "BOT_DELETE_FAILED", message: /The host did not confirm deleting the bot session/ },
    },
    {
      name: "the host call throws a plain error",
      onDelete: async () => {
        throw new Error("ipc closed");
      },
      expected: {
        code: "BOT_DELETE_FAILED",
        message: /Could not delete the session for bot "Researcher": ipc closed/,
      },
    },
  ];
  for (const testCase of cases) {
    await t.test(testCase.name, async (t) => {
      const { tool, control, readStore } = await fixture(t, {
        confirmDesktopControl: testCase.confirmDesktopControl,
      });
      await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
      const base = control.handler;
      control.handler = async (input) =>
        input.operation === "session/delete" ? testCase.onDelete(input) : base(input);

      await assert.rejects(
        tool("bot_remove").execute({ bot: "Researcher", deleteSession: true }, LEAD),
        testCase.expected,
      );
      assert.equal(readStore().bots.length, 1, "the record should be kept");
      const listed = await tool("bot_list").execute({}, LEAD);
      assert.equal(listed.bots[0].name, "Researcher");
      assert.equal(listed.bots[0].available, true, "the session was not deleted");
      assert.equal(control.consents.length, 1);

      control.handler = base;
      const cleaned = await tool("bot_remove").execute({ bot: "Researcher" }, LEAD);
      assert.equal(cleaned.ok, true);
      assert.equal(cleaned.sessionOutcome, "kept");
      assert.deepEqual(readStore().bots, []);
    });
  }
  await t.test("the session is already missing", async (t) => {
    const { tool, control, readStore } = await fixture(t);
    await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
    const base = control.handler;
    control.handler = async (input) =>
      input.operation === "session/delete" ? { ok: false } : base(input);
    const removed = await tool("bot_remove").execute({ bot: "Researcher", deleteSession: true }, LEAD);
    assert.equal(removed.ok, true);
    assert.equal(removed.sessionOutcome, "already-missing");
    assert.deepEqual(readStore().bots, []);
  });
});

test("bot_remove restores the record when removal cannot be saved and allows a retry", async (t) => {
  const { tool, control, storeFile, readStore } = await fixture(t);
  const created = await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  rmSync(storeFile);
  mkdirSync(storeFile);

  await assert.rejects(
    tool("bot_remove").execute({ bot: "Researcher", deleteSession: true }, LEAD),
    {
      code: "BOT_PERSIST_FAILED",
      message:
        /Could not remove bot "Researcher" from the team.*The session is already gone, but the team record could not be removed and will reappear after a restart; repeat bot_remove to clear it\./s,
    },
  );
  assert.deepEqual(control.handler.deleted, ["bot-session-1"]);
  const listed = await tool("bot_list").execute({}, LEAD);
  assert.deepEqual(listed.bots.map((bot) => bot.id), [created.bot.id]);
  assert.equal(listed.bots[0].available, false);

  rmSync(storeFile, { recursive: true, force: true });
  const base = control.handler;
  control.handler = async (input) =>
    input.operation === "session/delete" ? { ok: false } : base(input);
  const retried = await tool("bot_remove").execute({ bot: "Researcher", deleteSession: true }, LEAD);
  assert.equal(retried.ok, true);
  assert.equal(retried.sessionOutcome, "already-missing");
  assert.deepEqual(readStore().bots, []);
  await assert.rejects(tool("bot_remove").execute({ bot: "Researcher" }, LEAD), {
    code: "BOT_NOT_FOUND",
  });
});

test("missing bot sessions are reported and reconciled without rewriting the store", async (t) => {
  const { tool, control, storeFile, calls } = await fixture(t);
  await tool("bot_create").execute(
    { name: "Researcher", role: "Finds things", persona: "Be brief." },
    LEAD,
  );
  const rawBefore = readFileSync(storeFile, "utf8");
  control.handler.liveSessions = [];
  const base = control.handler;

  // A status read that fails for another reason is unknown, never "gone".
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/status") throw codedError("HOST_UNAVAILABLE", "status backend down");
    return base(input);
  };
  const unknown = await tool("bot_list").execute({}, LEAD);
  assert.equal(unknown.bots[0].available, null);
  assert.equal(unknown.bots[0].live, null);
  assert.deepEqual(unknown.bots[0].liveError, { code: "HOST_UNAVAILABLE", message: "status backend down" });

  control.handler = async (input) => {
    if (input.operation === "session/collaboration/status" || input.operation === "session/collaboration/send") {
      throw codedError("NOT_FOUND", "session not found");
    }
    if (input.operation === "session/rename") return { ok: false };
    return base(input);
  };
  const listed = await tool("bot_list").execute({}, LEAD);
  assert.equal(listed.bots[0].available, false);
  assert.equal(listed.bots[0].live, null);
  assert.equal(listed.bots[0].liveError, undefined);
  assert.equal(readFileSync(storeFile, "utf8"), rawBefore);

  await assert.rejects(tool("bot_status").execute({ bot: "Researcher" }, LEAD), { code: "NOT_FOUND" });
  await assert.rejects(
    tool("bot_send").execute({ bot: "Researcher", message: "hi" }, LEAD),
    { code: "NOT_FOUND" },
  );
  await assert.rejects(
    tool("bot_update").execute({ bot: "Researcher", name: "Analyst" }, LEAD),
    { code: "BOT_SESSION_MISSING" },
  );
  assert.equal(readFileSync(storeFile, "utf8"), rawBefore);

  // The missing session has nothing running, so cleanup proceeds after the
  // status read and never calls session/delete.
  const callsBefore = calls.length;
  const removed = await tool("bot_remove").execute({ bot: "Researcher" }, LEAD);
  assert.equal(removed.ok, true);
  assert.equal(removed.sessionOutcome, "kept");
  assert.deepEqual(calls.slice(callsBefore).map((call) => call.operation), ["session/collaboration/status"]);
  control.handler = base;
  await assert.rejects(
    tool("bot_send").execute({ bot: "Researcher", message: "hi" }, LEAD),
    { code: "BOT_NOT_FOUND" },
  );
});

test("bot_remove refuses a bot that is still working, with or without deleting the session", async (t) => {
  const { tool, control, calls, readStore } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  for (const status of ["running", "queued", "waiting_permission"]) {
    control.handler.statuses["bot-session-1"] = status;
    for (const args of [{ bot: "Researcher" }, { bot: "Researcher", deleteSession: true }]) {
      await assert.rejects(tool("bot_remove").execute(args, LEAD), {
        code: "BOT_RUNNING",
        message: new RegExp(`Bot "Researcher" is still working \\(${status}\\)\\. Stop it with bot_cancel`),
      });
    }
  }
  assert.equal(calls.some((call) => call.operation === "session/delete"), false);
  assert.deepEqual(control.consents, []);
  assert.equal(readStore().bots.length, 1);

  const base = control.handler;
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/status") throw codedError("HOST_UNAVAILABLE", "host-core is restarting");
    return base(input);
  };
  await assert.rejects(tool("bot_remove").execute({ bot: "Researcher" }, LEAD), { code: "HOST_UNAVAILABLE" });
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/status") throw new Error("ipc closed");
    return base(input);
  };
  await assert.rejects(tool("bot_remove").execute({ bot: "Researcher" }, LEAD), {
    code: "BOT_STATUS_FAILED",
    message: /Could not check whether bot "Researcher" is working: ipc closed/,
  });
  assert.equal(readStore().bots.length, 1, "an unknown working state keeps the record");

  control.handler = base;
  control.handler.statuses["bot-session-1"] = "completed";
  const removed = await tool("bot_remove").execute({ bot: "Researcher" }, LEAD);
  assert.equal(removed.ok, true);
  assert.deepEqual(readStore().bots, []);
});

test("the team roster labels bots with their stored permission mode from a cached session list", async (t) => {
  const { tool, invoke, control, calls } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  await tool("bot_create").execute({ name: "Coder", role: "Writes code" }, LEAD);
  control.handler.modes["bot-session-2"] = "auto";
  const listReads = () => calls.filter((call) => call.operation === "session/list").length;
  const modesOf = (roster) => roster.bots.map((entry) => [entry.bot.name, entry.permissionMode]);

  const first = await invoke("pi-bot.roster", { sessionId: "lead-1" });
  assert.equal(first.ok, true);
  assert.deepEqual(modesOf(first), [["Researcher", "inherit"], ["Coder", "auto"]]);
  const listCall = calls.find((call) => call.operation === "session/list");
  assert.deepEqual(listCall.args, []);
  assert.equal(listReads(), 1);

  // Polls inside the cache window reuse the earlier read.
  control.handler.modes["bot-session-1"] = "ask";
  assert.deepEqual(modesOf(await invoke("pi-bot.roster", { sessionId: "lead-1" })), [["Researcher", "inherit"], ["Coder", "auto"]]);
  assert.equal(listReads(), 1);

  // The Refresh button bypasses the cache.
  const refreshed = await invoke("pi-bot.roster", { sessionId: "lead-1", refresh: true });
  assert.deepEqual(modesOf(refreshed), [["Researcher", "ask"], ["Coder", "auto"]]);
  assert.equal(listReads(), 2);

  // A bot created after the cached read forces a new read.
  await tool("bot_create").execute({ name: "Reviewer", role: "Reviews" }, LEAD);
  control.handler.modes["bot-session-3"] = "accept-edits";
  const grown = await invoke("pi-bot.roster", { sessionId: "lead-1" });
  assert.deepEqual(modesOf(grown), [["Researcher", "ask"], ["Coder", "auto"], ["Reviewer", "accept-edits"]]);
  assert.equal(listReads(), 3);

  // A failed read omits every label, never fails the roster, and is retried.
  const base = control.handler;
  control.handler = async (input) => {
    if (input.operation === "session/list") throw codedError("HOST_UNAVAILABLE", "down");
    return base(input);
  };
  const failed = await invoke("pi-bot.roster", { sessionId: "lead-1", refresh: true });
  assert.equal(failed.ok, true);
  assert.deepEqual(failed.bots.map((entry) => entry.permissionMode), [null, null, null]);
  assert.deepEqual(failed.bots.map((entry) => entry.status.status), ["idle", "idle", "idle"]);
  control.handler = base;
  const recovered = await invoke("pi-bot.roster", { sessionId: "lead-1" });
  assert.deepEqual(modesOf(recovered), [["Researcher", "ask"], ["Coder", "auto"], ["Reviewer", "accept-edits"]]);
  assert.equal(listReads(), 5);

  // A session absent from the list gets no label.
  control.handler.deleted.push("bot-session-2");
  const absent = await invoke("pi-bot.roster", { sessionId: "lead-1", refresh: true });
  assert.deepEqual(absent.bots.map((entry) => entry.permissionMode), ["ask", null, "accept-edits"]);
  const missing = absent.bots[1];
  assert.equal(missing.status, null);
  assert.equal(missing.error.code, "NOT_FOUND");
});

test("the team panel removes a bot from the team and keeps its session", async (t) => {
  const { tool, invoke, control, calls, readStore } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  await tool("bot_create").execute({ name: "Coder", role: "Writes code" }, LEAD);
  const before = await invoke("pi-bot.roster", { sessionId: "lead-1" });
  assert.deepEqual(before.bots.map((entry) => entry.bot.name), ["Researcher", "Coder"]);

  const callsBefore = calls.length;
  const removed = await invoke("pi-bot.remove", { sessionId: " bot-session-1 ", ownerSessionId: "lead-1" });
  assert.equal(removed.ok, true);
  assert.equal(removed.sessionOutcome, "kept");
  assert.equal(removed.removed.name, "Researcher");
  assert.equal(removed.removed.sessionId, "bot-session-1");
  assert.equal(removed.removed.ownerSessionId, undefined);
  assert.deepEqual(
    calls.slice(callsBefore).map((call) => [call.operation, call.args]),
    [["session/collaboration/status", [{ sessionId: "bot-session-1" }]]],
  );
  assert.deepEqual(control.handler.deleted, []);
  assert.deepEqual(control.consents, []);
  assert.deepEqual(readStore().bots.map((bot) => bot.name), ["Coder"]);

  const after = await invoke("pi-bot.roster", { sessionId: "lead-1" });
  assert.equal(after.total, 1);
  assert.deepEqual(after.bots.map((entry) => entry.bot.name), ["Coder"]);
  await assert.rejects(tool("bot_status").execute({ bot: "Researcher" }, LEAD), { code: "BOT_NOT_FOUND" });
  const recreated = await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  assert.equal(recreated.bot.sessionId, "bot-session-3", "a removed bot is never re-bound to its old session");
});

test("the team panel remove refuses stale panels, foreign bots, working bots, and degraded writes", async (t) => {
  const { tool, invoke, control, calls, readStore, storeFile } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  await tool("bot_create").execute({ name: "Other", role: "Works elsewhere" }, OTHER_LEAD);
  const payload = { sessionId: "bot-session-1", ownerSessionId: "lead-1" };
  const callsBefore = calls.length;

  assert.equal((await invoke("pi-bot.remove", { sessionId: "bot-session-1" })).code, "INVALID_ARGUMENT");
  assert.equal((await invoke("pi-bot.remove", { ownerSessionId: "lead-1" })).code, "INVALID_ARGUMENT");
  control.active = "lead-2";
  assert.deepEqual(await invoke("pi-bot.remove", payload), {
    ok: false,
    code: "BOT_STALE_SESSION",
    message: "This team panel belongs to a session that is no longer active.",
  });
  control.active = null;
  assert.equal((await invoke("pi-bot.remove", payload)).code, "BOT_STALE_SESSION");
  control.active = "lead-1";
  assert.equal((await invoke("pi-bot.remove", { sessionId: "bot-session-9", ownerSessionId: "lead-1" })).code, "BOT_NOT_FOUND");
  assert.equal((await invoke("pi-bot.remove", { sessionId: "bot-session-2", ownerSessionId: "lead-1" })).code, "BOT_NOT_FOUND");
  assert.equal(calls.length, callsBefore, "rejected requests make no host call");

  for (const status of ["running", "queued", "waiting_permission"]) {
    control.handler.statuses["bot-session-1"] = status;
    const refused = await invoke("pi-bot.remove", payload);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "BOT_RUNNING");
    assert.match(refused.message, /is still working/);
  }
  control.handler.statuses["bot-session-1"] = "idle";

  const base = control.handler;
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/status") throw codedError("HOST_UNAVAILABLE", "status backend down");
    return base(input);
  };
  assert.equal((await invoke("pi-bot.remove", payload)).code, "HOST_UNAVAILABLE");
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/status") throw new Error("ipc closed");
    return base(input);
  };
  assert.equal((await invoke("pi-bot.remove", payload)).code, "BOT_STATUS_FAILED");
  assert.equal(readStore().bots.length, 2, "failed checks keep the record");

  // A second remove (or update) while the first is in flight is refused.
  let reached;
  let release;
  const atStatus = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/status") {
      reached();
      await gate;
    }
    return base(input);
  };
  const first = invoke("pi-bot.remove", payload);
  await atStatus;
  assert.equal((await invoke("pi-bot.remove", payload)).code, "BOT_BUSY");
  await assert.rejects(tool("bot_remove").execute({ bot: "Researcher" }, LEAD), { code: "BOT_BUSY" });
  release();
  control.handler = base;
  assert.equal((await first).ok, true);
  assert.deepEqual(readStore().bots.map((bot) => bot.name), ["Other"]);

  // Persist failure restores the record so the user can retry.
  await tool("bot_create").execute({ name: "Coder", role: "Writes code" }, LEAD);
  rmSync(storeFile);
  mkdirSync(storeFile);
  const coder = { sessionId: "bot-session-3", ownerSessionId: "lead-1" };
  const unsaved = await invoke("pi-bot.remove", coder);
  assert.equal(unsaved.ok, false);
  assert.equal(unsaved.code, "BOT_PERSIST_FAILED");
  assert.match(unsaved.message, /Could not remove bot "Coder" from the team/);
  assert.deepEqual((await invoke("pi-bot.roster", { sessionId: "lead-1" })).bots.map((entry) => entry.bot.name), ["Coder"]);
  rmSync(storeFile, { recursive: true, force: true });
  assert.equal((await invoke("pi-bot.remove", coder)).ok, true);
  assert.deepEqual(readStore().bots.map((bot) => bot.name), ["Other"]);
});

test("the team panel cleans up a bot whose session no longer exists", async (t) => {
  const { tool, invoke, control, readStore } = await fixture(t);
  await tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD);
  control.handler.deleted.push("bot-session-1");
  const roster = await invoke("pi-bot.roster", { sessionId: "lead-1" });
  assert.equal(roster.bots[0].status, null);
  assert.equal(roster.bots[0].error.code, "NOT_FOUND");
  assert.equal(roster.bots[0].permissionMode, null);
  const removed = await invoke("pi-bot.remove", { sessionId: "bot-session-1", ownerSessionId: "lead-1" });
  assert.equal(removed.ok, true);
  assert.equal(removed.sessionOutcome, "kept");
  assert.deepEqual(readStore().bots, []);
  assert.deepEqual(control.consents, []);
});

test("bot sessions get a persona reminder through session context that survives compaction", async (t) => {
  const { runtime, tool } = await fixture(t);
  const provider = sessionContextProvider(runtime);
  assert.ok(provider);
  assert.equal(provider.key, "pi-bot.persona.v1");
  const created = await tool("bot_create").execute(
    { name: "Researcher", role: "Finds facts", persona: "Always cite two sources." },
    LEAD,
  );

  for (const reason of ["initial", "after_compaction"]) {
    const text = await readSessionContext(runtime, created.bot.sessionId, reason);
    assert.match(text, /^PI Bot Team record for this session/);
    assert.match(text, /You are "Researcher", a persistent specialist bot on a lead agent's team\./);
    assert.match(text, /Your role: Finds facts/);
    assert.match(text, /Standing instructions from the lead:\nAlways cite two sources\./);
    assert.match(text, /Team rules: do only work the lead assigns/);
  }
  assert.equal(await readSessionContext(runtime, "lead-1"), undefined, "the lead gets no bot reminder");
  assert.equal(await readSessionContext(runtime, "unrelated-session"), undefined);

  await tool("bot_update").execute({ bot: "Researcher", name: "Analyst", persona: "" }, LEAD);
  const updated = await readSessionContext(runtime, created.bot.sessionId);
  assert.match(updated, /You are "Analyst"/);
  assert.doesNotMatch(updated, /Standing instructions/, "an empty persona omits the section");

  await tool("bot_remove").execute({ bot: "Analyst" }, LEAD);
  assert.equal(await readSessionContext(runtime, created.bot.sessionId), undefined, "a removed bot gets no reminder");
});

test("the persona reminder stays within the host byte cap without splitting characters", async (t) => {
  const { runtime, tool } = await fixture(t);
  const marker = " … [persona truncated; the full text is in this session's first message]";
  const cases = [
    ["Wide", "研".repeat(4000)],
    ["Emoji", "😀".repeat(2000)],
    ["Ascii", "a".repeat(4000)],
  ];
  for (const [name, persona] of cases) {
    const created = await tool("bot_create").execute({ name, role: "Works", persona }, LEAD);
    const text = await readSessionContext(runtime, created.bot.sessionId);
    const bytes = Buffer.byteLength(text, "utf8");
    assert.ok(bytes <= 4000, `${name}: ${bytes} bytes`);
    assert.equal(text.includes("\uFFFD"), false, `${name}: no replacement character`);
    assert.equal(LONE_SURROGATE.test(text), false, `${name}: no split surrogate pair`);
    assert.match(text, /Team rules: /, `${name}: rules survive truncation`);
    if (Buffer.byteLength(persona, "utf8") > 3000) {
      assert.ok(text.includes(`${marker}\nTeam rules:`), `${name}: truncation is marked`);
    }
  }
});

test("a degraded store gives no persona reminder", async (t) => {
  const { runtime } = await fixture(t, {
    prepare: ({ storeDir, storeFile }) => {
      mkdirSync(storeDir, { recursive: true });
      writeFileSync(storeFile, JSON.stringify({
        version: 2,
        bots: [{ id: "bot-future-1", name: "Researcher", role: "Finds things", ownerSessionId: "lead-1", sessionId: "bot-session-1" }],
      }));
    },
  });
  assert.equal(await readSessionContext(runtime, "bot-session-1"), undefined);
});

test("bot_create explains MODEL_NOT_CONFIGURED as a setting the user must change", async (t) => {
  const { tool, control, readStore, storeFile } = await fixture(t);
  const base = control.handler;
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/spawn") {
      throw codedError("MODEL_NOT_CONFIGURED", "No matching configured model is available");
    }
    return base(input);
  };
  await assert.rejects(tool("bot_create").execute({ name: "Researcher", role: "Finds facts" }, LEAD), {
    code: "MODEL_NOT_CONFIGURED",
    message: /turn on "Available for AI delegation".*Do not guess model keys\. Host: No matching configured model is available/s,
  });
  await assert.rejects(
    tool("bot_create").execute({ name: "Researcher", role: "Finds facts", modelKey: "anthropic/claude" }, LEAD),
    { code: "MODEL_NOT_CONFIGURED", message: /Model "anthropic\/claude" is not a configured, ready model\. Omit modelKey/ },
  );
  assert.equal(existsSync(storeFile) ? readStore().bots.length : 0, 0, "nothing is recorded");
});

test("bot_create with an idempotency key replays the same bot instead of duplicating it", async (t) => {
  const { tool, calls, readStore } = await fixture(t);
  const args = { name: "Researcher", role: "Finds facts", persona: "Cite sources.", idempotencyKey: "create-researcher-1" };
  const first = await tool("bot_create").execute(args, LEAD);
  assert.equal(first.replayed, undefined);
  assert.match(first.bot.id, /^bot-[0-9a-f]{12}$/);
  assert.equal(calls.at(-1).args[0].idempotencyKey, `pi-bot:create:${first.bot.id}`);

  const spawnsBefore = calls.filter((call) => call.operation === "session/collaboration/spawn").length;
  const again = await tool("bot_create").execute(args, LEAD);
  assert.equal(again.ok, true);
  assert.equal(again.replayed, true);
  assert.deepEqual(again.bot, first.bot);
  assert.equal(again.firstDispatch, undefined);
  assert.equal(calls.filter((call) => call.operation === "session/collaboration/spawn").length, spawnsBefore, "a replay makes no host call");
  assert.equal(readStore().bots.length, 1);

  await assert.rejects(tool("bot_create").execute({ ...args, role: "Something else" }, LEAD), {
    code: "BOT_IDEMPOTENCY_CONFLICT",
    message: /already created bot "Researcher" with different settings/,
  });
  await assert.rejects(tool("bot_create").execute({ ...args, idempotencyKey: "bad\u0001key" }, LEAD), {
    code: "INVALID_ARGUMENT",
  });

  // The key is scoped to the lead: another lead's identical key is a new bot.
  const other = await tool("bot_create").execute(args, OTHER_LEAD);
  assert.equal(other.replayed, undefined);
  assert.notEqual(other.bot.id, first.bot.id);
  assert.notEqual(other.bot.sessionId, first.bot.sessionId);

  // Without a key, creates stay independent.
  await tool("bot_create").execute({ name: "Coder", role: "Writes code" }, LEAD);
  await assert.rejects(tool("bot_create").execute({ name: "Coder", role: "Writes code" }, LEAD), { code: "BOT_NAME_TAKEN" });
});

test("bot_create with an idempotency key recovers the session after a failed save", async (t) => {
  const { tool, storeFile, readStore } = await fixture(t);
  await tool("bot_create").execute({ name: "Seed", role: "Keeps the store file present" }, LEAD);
  rmSync(storeFile);
  mkdirSync(storeFile);
  const args = { name: "Researcher", role: "Finds facts", idempotencyKey: "create-researcher-2" };
  await assert.rejects(tool("bot_create").execute(args, LEAD), {
    code: "BOT_PERSIST_FAILED",
    message: /Retry bot_create with the same idempotencyKey to add this session to the team\./,
  });
  rmSync(storeFile, { recursive: true, force: true });
  const recovered = await tool("bot_create").execute(args, LEAD);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.replayed, undefined, "the record was lost, so this is a real create");
  assert.equal(recovered.bot.sessionId, "bot-session-2", "the host replayed the first spawn's session");
  assert.deepEqual(readStore().bots.map((bot) => bot.name).sort(), ["Researcher", "Seed"]);

  // Without a key the failure explains how to make the next create recoverable.
  rmSync(storeFile);
  mkdirSync(storeFile);
  await assert.rejects(tool("bot_create").execute({ name: "Unkeyed", role: "Works" }, LEAD), {
    code: "BOT_PERSIST_FAILED",
    message: /pass an idempotencyKey to bot_create so a retry can recover the session/,
  });
});

test("the cleanup command removes only teams whose lead session the host confirms is gone", async (t) => {
  const { runtime, tool, control, readStore } = await fixture(t);
  await tool("bot_create").execute({ name: "Alive", role: "Works" }, LEAD);
  await tool("bot_create").execute({ name: "Orphan A", role: "Works" }, OTHER_LEAD);
  await tool("bot_create").execute({ name: "Orphan B", role: "Works" }, OTHER_LEAD);
  await tool("bot_create").execute({ name: "Unknown", role: "Works" }, { sessionId: "lead-3", turnId: "turn-3" });
  const command = runtime.getCommands().find((entry) => entry.id === "pi-bot.cleanupOrphanedTeams");
  assert.ok(command, "the cleanup command is registered");
  assert.equal(command.title, "PI Bot: Clean up teams of deleted lead sessions");

  const base = control.handler;
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/status") {
      const id = input.args[0].sessionId;
      if (id === "lead-2") throw codedError("NOT_FOUND", "NOT_FOUND: session lead-2");
      if (id === "lead-3") throw codedError("HOST_UNAVAILABLE", "host-core is restarting");
    }
    return base(input);
  };
  await command.run();
  assert.deepEqual(readStore().bots.map((bot) => bot.name).sort(), ["Alive", "Unknown"]);
  assert.deepEqual(base.deleted, [], "no session is deleted");
  assert.deepEqual(control.toasts.at(-1), {
    message:
      "PI Bot: removed 2 bot record(s) from 1 team(s) whose lead session was deleted. Bot sessions were kept. 1 team(s) were skipped because they could not be checked or are busy; run the command again later.",
    level: "info",
  });

  // Nothing left to clean once the unknown lead is back.
  control.handler = base;
  await command.run();
  assert.equal(control.toasts.at(-1).message, "PI Bot: no teams of deleted lead sessions were found.");
  assert.deepEqual(readStore().bots.map((bot) => bot.name).sort(), ["Alive", "Unknown"]);
});

test("the cleanup command skips busy teams and restores records when the save fails", async (t) => {
  const { runtime, tool, control, readStore, storeFile } = await fixture(t);
  await tool("bot_create").execute({ name: "Orphan", role: "Works" }, OTHER_LEAD);
  const command = runtime.getCommands().find((entry) => entry.id === "pi-bot.cleanupOrphanedTeams");
  const base = control.handler;
  let reached;
  let release;
  const atRename = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  control.handler = async (input) => {
    if (input.operation === "session/collaboration/status" && input.args[0].sessionId === "lead-2") {
      throw codedError("NOT_FOUND", "NOT_FOUND: session lead-2");
    }
    if (input.operation === "session/rename") {
      reached();
      await gate;
    }
    return base(input);
  };
  const update = tool("bot_update").execute({ bot: "Orphan", role: "Busy" }, OTHER_LEAD);
  await atRename;
  await command.run();
  assert.match(control.toasts.at(-1).message, /no teams of deleted lead sessions were found\. 1 team\(s\) were skipped/);
  release();
  await update;
  assert.equal(readStore().bots.length, 1);

  rmSync(storeFile);
  mkdirSync(storeFile);
  await command.run();
  assert.equal(control.toasts.at(-1).level, "error");
  assert.match(control.toasts.at(-1).message, /^PI Bot: cleanup failed and nothing was removed: /);
  rmSync(storeFile, { recursive: true, force: true });
  const roster = await tool("bot_list").execute({}, OTHER_LEAD);
  assert.deepEqual(roster.bots.map((bot) => bot.name), ["Orphan"], "the record was restored in memory");
});

test("a team store from a newer plugin version is left untouched in read-only mode", async (t) => {
  const newer = JSON.stringify(
    {
      version: 2,
      bots: [
        {
          id: "bot-future-1",
          name: "Researcher",
          role: "Finds things",
          persona: "Be brief.",
          ownerSessionId: "lead-1",
          sessionId: "bot-session-1",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    },
    null,
    2,
  );
  const { tool, invoke, calls, storeDir, storeFile } = await fixture(t, {
    prepare: ({ storeDir: dir, storeFile: file }) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, newer);
    },
  });
  const code = "BOT_STORE_UNSUPPORTED_VERSION";
  for (const call of [
    () => tool("bot_list").execute({}, LEAD),
    () => tool("bot_create").execute({ name: "Other", role: "Works" }, LEAD),
    () => tool("bot_send").execute({ bot: "Researcher", message: "hi" }, LEAD),
    () => tool("bot_status").execute({ bot: "Researcher" }, LEAD),
    () => tool("bot_result").execute({ bot: "Researcher" }, LEAD),
    () => tool("bot_cancel").execute({ bot: "Researcher" }, LEAD),
    () => tool("bot_update").execute({ bot: "Researcher", role: "Analyzes" }, LEAD),
    () => tool("bot_remove").execute({ bot: "Researcher" }, LEAD),
  ]) {
    await assert.rejects(call(), {
      code,
      message: /store version 2; this build reads version 1/,
    });
  }
  for (const [channel, payload] of [
    ["pi-bot.roster", { sessionId: "lead-1" }],
    ["pi-bot.open-session", { sessionId: "bot-session-1", ownerSessionId: "lead-1" }],
    ["pi-bot.stop", { sessionId: "bot-session-1" }],
    ["pi-bot.remove", { sessionId: "bot-session-1", ownerSessionId: "lead-1" }],
  ]) {
    const result = await invoke(channel, payload);
    assert.equal(result.ok, false, `${channel} should fail while degraded`);
    assert.equal(result.code, code);
    assert.match(result.message, /written by a newer version/);
  }
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(storeFile, "utf8"), newer);
  assert.deepEqual(readdirSync(storeDir).filter((name) => name.includes(".corrupt-")), []);
});

test("an unreadable team store is protected instead of overwritten", async (t) => {
  const { tool, invoke, calls, storeDir, storeFile } = await fixture(t, {
    prepare: ({ storeFile: file }) => {
      mkdirSync(join(file, "nested"), { recursive: true });
      writeFileSync(join(file, "nested", "keep.txt"), "user data");
    },
  });
  const code = "BOT_STORE_UNREADABLE";
  for (const call of [
    () => tool("bot_list").execute({}, LEAD),
    () => tool("bot_create").execute({ name: "Researcher", role: "Finds things" }, LEAD),
    () => tool("bot_update").execute({ bot: "Researcher", role: "Analyzes" }, LEAD),
    () => tool("bot_remove").execute({ bot: "Researcher" }, LEAD),
  ]) {
    await assert.rejects(call(), { code, message: /could not be read/ });
  }
  for (const [channel, payload] of [
    ["pi-bot.roster", { sessionId: "lead-1" }],
    ["pi-bot.open-session", { sessionId: "bot-session-1", ownerSessionId: "lead-1" }],
    ["pi-bot.stop", { sessionId: "bot-session-1" }],
    ["pi-bot.remove", { sessionId: "bot-session-1", ownerSessionId: "lead-1" }],
  ]) {
    const result = await invoke(channel, payload);
    assert.equal(result.ok, false, `${channel} should fail while degraded`);
    assert.equal(result.code, code);
    assert.match(result.message, /could not be read|not available/);
  }
  assert.deepEqual(calls, []);
  assert.ok(existsSync(join(storeFile, "nested", "keep.txt")));
  assert.deepEqual(readdirSync(storeDir), ["bots.json"]);
});
