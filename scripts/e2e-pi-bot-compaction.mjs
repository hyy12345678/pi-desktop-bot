#!/usr/bin/env node
/**
 * Live compaction E2E for pi-bot persona durability, with no paid provider.
 *
 * Real: host-core, the production agent sidecar over its stdio transport,
 * PluginRuntime with a forked pi-bot process, and Electron's plugin model
 * context path (createPluginModelContext + the host session-context cache).
 * The model is a local OpenAI-compatible SSE fixture. The bot record is
 * seeded in the plugin's own store (bot creation through the real host is
 * covered by scripts/e2e-pi-bot.mjs).
 *
 * It proves: the reminder reaches the outgoing model request in the first
 * window; after a real compaction the bootstrap message is gone from the
 * request but the reminder is back (asked with reason "after_compaction");
 * after a host and sidecar restart the snapshot is replayed without asking
 * the plugin again.
 *
 * Cross-platform: `--import` gets a file URL (required on Windows), the host
 * binary comes from scripts/e2e/host.mjs, and all paths use node:path.
 */
import { register } from "node:module";
register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../apps/desktop/electron/main/plugin-runtime.ts");
const { createPluginModelContext } = await import("../apps/desktop/electron/main/runtime/plugin-model-context.ts");
const { sessionContextCache } = await import("../apps/desktop/electron/main/runtime/frozen-plugin-context.ts");
const { runtimeToolDefinitions } = await import("../apps/desktop/electron/main/runtime/tool-binding.ts");
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AgentSidecar } from "../packages/host-runtime/dist/agent-sidecar.js";
import { DEEPSEEK_MODELS } from "../packages/agent-runtime/node_modules/@earendil-works/pi-ai/dist/providers/deepseek.models.js";
import { modelConfigFromPi } from "../packages/agent-runtime/dist/model-capabilities.js";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { withScenario } from "./e2e/fixture.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";
import { createSession } from "./e2e/session.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const pluginDir = join(repoRoot, "examples", "plugins", "pi-bot");
const manifest = JSON.parse(readFileSync(join(pluginDir, "manifest.json"), "utf8"));
const PLUGIN_ID = manifest.id;
const PERSONA_MARKER = "PERSONA-MARKER-7f3a";
const BOOTSTRAP_MARKER = "BOOTSTRAP-ONLY-MARKER-91c2";

const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-bot-compaction-e2e-"));
const requests = [];
// Queued tool calls the fixture model makes before it answers in text.
const toolCalls = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  requests.push(JSON.parse(body));
  res.writeHead(200, { "content-type": "text/event-stream" });
  const call = toolCalls.shift();
  const delta = call
    ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${requests.length}`, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
    : { role: "assistant", content: "Fixture reply." };
  for (const [value, finish] of [[delta, null], [{}, call ? "tool_calls" : "stop"]]) {
    res.write(`data: ${JSON.stringify({ id: "fixture", model: "fixture", choices: [{ index: 0, delta: value, finish_reason: finish }] })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
const model = Object.values(DEEPSEEK_MODELS).find((entry) => entry.id === "deepseek-flash");
const provider = { id: "fixture", name: "Flash fixture", modelId: model.id, baseUrl: model.baseUrl,
  modelConfig: modelConfigFromPi(model), apiKey: "fixture", authKind: "api_key", supportsReasoning: false,
  supportedThinkingLevels: ["off"] };
const fetchHook = join(root, "fixture-fetch.mjs");
await writeFile(fetchHook, `const fetch = globalThis.fetch; globalThis.fetch = (url, init) => {
  if (String(url) !== "https://api.deepseek.com/chat/completions") throw new Error("Unexpected fixture endpoint: " + url);
  return fetch(${JSON.stringify(baseUrl)}, init);
};`);

const results = [];
function record(id, ok, detail = "") {
  results.push({ id, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}${detail ? ` — ${detail}` : ""}`);
}
/** Every text the model saw in one request, split into plugin context and the rest. */
function requestTexts(request) {
  const texts = [];
  for (const message of request.messages ?? []) {
    const parts = typeof message.content === "string" ? [message.content]
      : (message.content ?? []).map((part) => (typeof part?.text === "string" ? part.text : ""));
    texts.push(...parts);
  }
  const all = texts.join("\n");
  const blocks = all.match(/<plugin-context source="[^"]+" trust="untrusted">[\s\S]*?<\/plugin-context>/g) ?? [];
  const outside = blocks.reduce((text, block) => text.replace(block, ""), all);
  return { blocks, outside };
}
function piBotBlocks(request) {
  return requestTexts(request).blocks.filter((block) => block.includes(`source="${PLUGIN_ID}"`));
}

let runtime;
try {
  await withScenario("E2E-pi-bot-compaction", async ({ host, workspace, scenarioRoot }) => {
    const desktopDir = join(scenarioRoot, "desktop");
    process.env.PI_DESKTOP_DATA_DIR = desktopDir;
    // Install through the host like the app does: the host's session-context
    // cache only serves an installed, enabled plugin with the grant.
    const installed = await host.call("plugins.installFromPath", {
      path: pluginDir, enable: true, grantedPermissions: manifest.permissions,
    });
    const installedPath = installed?.result?.path ?? installed?.result?.plugin?.path;
    assert.ok(typeof installedPath === "string" && installedPath, `install reported a path: ${JSON.stringify(installed).slice(0, 300)}`);
    const session = await createSession(host, workspace, "Researcher · Finds facts");
    // The host compares context requests with the project path it recorded,
    // which can differ in spelling from the tmpdir path (macOS /private/var,
    // Windows 8.3 short names); use the recorded one.
    const projectPath = session.projectPath;
    assert.ok(projectPath, "the session is bound to the scenario project");
    const now = new Date().toISOString();
    const storeDir = join(desktopDir, "plugins", "data", PLUGIN_ID);
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(join(storeDir, "bots.json"), JSON.stringify({ version: 1, bots: [{
      id: "bot-0123456789ab", name: "Researcher", role: "Finds facts",
      persona: `Always cite two sources. ${PERSONA_MARKER}`,
      ownerSessionId: "lead-session", sessionId: session.id, createdAt: now, updatedAt: now,
    }] }, null, 2));

    runtime = new PluginRuntime({
      hostEntry: join(repoRoot, "apps", "desktop", "electron", "main", "plugin-host-process.mjs"),
      spawnProcess({ entry }) {
        const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
        return {
          postMessage: (message) => { if (child.connected) child.send(message); },
          onMessage: (handler) => child.on("message", handler),
          onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
          kill: () => child.kill(),
        };
      },
      isPluginActiveInProject: () => true,
    });
    await runtime.loadFromPath(installedPath, manifest.permissions);

    const reasons = [];
    const modelContext = createPluginModelContext({
      isDispatchable: () => true,
      projectFor: (sessionId) => (sessionId === session.id ? projectPath : undefined),
      inProject: () => true,
      providers: (inScope) => runtime.modelContextProviders(inScope),
      sessionProviders: (inScope) => runtime.modelContextProviders(inScope, "sessionContext").map((entry) => ({
        ...entry,
        read: (input, signal) => {
          if (entry.pluginId === PLUGIN_ID) reasons.push(input.reason);
          return entry.read(input, signal);
        },
      })),
      cache: sessionContextCache(async (input) => host.call("plugin.sessionContext", input), () => undefined),
      projectId: async () => undefined,
    });

    let stderr = "";
    const turns = new Map();
    const startSidecar = () => {
      const sidecar = new AgentSidecar({
        launch: {
          command: process.execPath,
          args: [fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url))],
          cwd: workspace,
          env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(fetchHook).href}` },
        },
        onStderr: (chunk) => { stderr += chunk; },
      });
      sidecar.setHost({ call: host.call.bind(host), onNotification: () => () => {}, onExit: () => () => {} });
      sidecar.setPluginModelContextReader((params) => modelContext.read(params));
      sidecar.onNotification((method, envelope) => {
        if (method !== "agent.event") return;
        const turn = turns.get(envelope.turnId);
        if (!turn) return;
        if (envelope.event.type === "error") turn.errors.push(envelope.event.error);
        if (envelope.event.type === "message_end") turn.writes.push(host.call("session.appendMessage", {
          sessionId: session.id, turnId: envelope.turnId, message: envelope.event.message,
        }));
        if (envelope.event.type === "agent_end") turn.resolve();
      });
      return sidecar;
    };
    let pluginTools = [];
    const params = () => ({
      sessionId: session.id, mode: "agent", provider, thinkingLevel: "off", pluginTools,
      projectPath, pluginModelContextEnabled: true,
      commandShell: process.platform === "win32"
        ? { id: "cmd", label: "Command Prompt", dialect: "cmd", available: true, isDefault: true }
        : { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    });
    let sidecar = startSidecar();
    const prompt = async (id, content) => {
      const { turnId } = await host.call("session.beginTurn", { sessionId: session.id });
      await host.call("session.appendMessage", { sessionId: session.id, turnId,
        message: { id, role: "user", content, createdAt: new Date().toISOString() } });
      const turn = { errors: [], writes: [] };
      let timer;
      const ended = new Promise((resolve, reject) => {
        turn.resolve = resolve;
        timer = setTimeout(() => reject(new Error(`Turn timed out: ${JSON.stringify(turn.errors)}\n${stderr}`)), 30_000);
      });
      turns.set(turnId, turn);
      try {
        const before = requests.length;
        await sidecar.call("agent.prompt", { ...params(), turnId, userMessageId: id, content });
        await ended;
        await Promise.all(turn.writes);
        assert.deepEqual(turn.errors, [], JSON.stringify(turn.errors));
        await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
        modelContext.end(session.id, turnId);
        return requests.slice(before);
      } finally {
        clearTimeout(timer);
        turns.delete(turnId);
      }
    };

    try {
      const first = await prompt("user-1", `You are "Researcher". ${BOOTSTRAP_MARKER} Confirm your role.`);
      assert.ok(first.length > 0, "the turn reached the fixture model");
      const firstBlocks = piBotBlocks(first.at(-1));
      assert.equal(firstBlocks.length, 1, "one pi-bot reminder in the first window");
      assert.ok(firstBlocks[0].includes(PERSONA_MARKER));
      assert.ok(requestTexts(first.at(-1)).outside.includes(BOOTSTRAP_MARKER), "the bootstrap message is still in context");
      record("PI-BOT-COMPACT-reminder-in-first-window", true, `reasons ${reasons.join(",")}`);

      await prompt("user-2", "Second task: list one fact.");
      const compactBefore = requests.length;
      await sidecar.call("agent.compact", params());
      const compaction = (await host.call("session.get", { id: session.id })).session.compaction;
      assert.ok(compaction, "the host recorded a compaction checkpoint");
      record("PI-BOT-COMPACT-real-compaction", true, `${requests.length - compactBefore} summary request(s)`);

      const after = await prompt("user-3", "Third task: what is your role?");
      const lastRequest = after.at(-1);
      const texts = requestTexts(lastRequest);
      assert.equal(texts.outside.includes(BOOTSTRAP_MARKER), false, "compaction dropped the bootstrap message");
      assert.equal(texts.outside.includes(PERSONA_MARKER), false, "only the reminder carries the persona now");
      const afterBlocks = piBotBlocks(lastRequest);
      assert.equal(afterBlocks.length, 1, "the reminder is back after compaction");
      assert.ok(afterBlocks[0].includes(PERSONA_MARKER));
      assert.ok(afterBlocks[0].includes("Researcher") && afterBlocks[0].includes("Finds facts"));
      assert.ok(reasons.includes("after_compaction"), `the plugin was asked after compaction: ${reasons.join(",")}`);
      record("PI-BOT-COMPACT-reminder-restored-after-compaction", true, `reasons ${reasons.join(",")}`);

      await sidecar.dispose();
      await host.stop();
      await host.start(PROTOCOL_VERSION);
      sidecar = startSidecar();
      const readsBefore = reasons.length;
      const restored = await prompt("user-4", "Fourth task: still there?");
      const restoredBlocks = piBotBlocks(restored.at(-1));
      assert.equal(restoredBlocks.length, 1, "the reminder survives a host and sidecar restart");
      assert.ok(restoredBlocks[0].includes(PERSONA_MARKER));
      assert.equal(reasons.length, readsBefore, "the saved snapshot was replayed without asking the plugin");
      record("PI-BOT-COMPACT-snapshot-replayed-after-restart", true);

      // The skill's two ToolSearch queries must activate all eight on-demand
      // bot tools in the real runtime (at most four per search).
      pluginTools = runtimeToolDefinitions(runtime.getTools(), [], projectPath, false);
      const skill = readFileSync(join(pluginDir, "skills", "pi-bot.md"), "utf8");
      const queries = [...skill.matchAll(/^\d\. `(plugin_[^`]+ plugin_[^`]+)`$/gm)].map((match) => match[1]);
      assert.equal(queries.length, 2, "the skill documents two activation queries");
      for (const query of queries) toolCalls.push({ name: "ToolSearch", args: { query } });
      const searched = await prompt("user-5", "Activate the team tools.");
      const activated = new Set();
      for (const message of searched.at(-1).messages ?? []) {
        if (message.role !== "tool") continue;
        const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
        const listed = text.match(/Activated on-demand tools: ([^.]+)\./);
        if (listed) for (const name of listed[1].split(",")) activated.add(name.trim());
      }
      const expected = pluginTools.map((tool) => tool.name).sort();
      assert.equal(expected.length, 8);
      assert.deepEqual([...activated].sort(), expected, "the two documented searches activate every bot tool");
      record("PI-BOT-COMPACT-skill-queries-activate-all-tools", true, `${activated.size} tools`);
    } finally {
      await sidecar.dispose();
    }
  }, resolveHostBinary(), root, PROTOCOL_VERSION);
} catch (error) {
  record("PI-BOT-COMPACT-harness", false, error?.stack || String(error));
} finally {
  if (runtime) {
    try { await runtime.unload(PLUGIN_ID); } catch { /* Already unloaded. */ }
  }
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

const failed = results.filter((result) => !result.ok);
console.log(`\npi-bot compaction E2E: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
