#!/usr/bin/env node
/**
 * Bot team P1 end to end, with no paid provider.
 *
 * Real: host-core, the production agent sidecar over its stdio transport, and
 * Electron main's team launch module. The model is a local OpenAI-compatible
 * SSE fixture that makes the tool calls queued for it.
 *
 * It proves: Chief creates a bot without a settings detour; team tools are
 * declared up front and delegation is not; the new bot answers as itself and
 * is refused the Main Bot tools; a bot's change to standing instructions waits
 * for the user and Stop withdraws the question; identity survives ten real
 * compactions, a profile edit and a restart; ordinary sessions are untouched.
 */
import { register } from "node:module";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { teamContextForLaunch } = await import("../apps/desktop/electron/main/team/team-launch.ts");

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

const RULE = "REVIEWER-RULE-7f3a";
const EDITED_RULE = "EDITED-RULE-c41d";
const COMPACTIONS = 10;

const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "team-p1-e2e-"));
const requests = [];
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
function record(id, detail = "") {
  results.push({ id, ok: true });
  console.log(`PASS ${id}${detail ? ` — ${detail}` : ""}`);
}

const text = (message) => (typeof message.content === "string" ? message.content
  : (message.content ?? []).map((part) => part?.text ?? "").join("\n"));
/** The system prompt the model saw, including later section updates. */
const systemText = (request) => request.messages
  .filter((message) => message.role === "system" || message.role === "developer")
  .map(text).join("\n");
const toolNames = (request) => (request.tools ?? []).map((tool) => tool.function.name);
const toolResults = (turnRequests) => (turnRequests.at(-1)?.messages ?? [])
  .filter((message) => message.role === "tool").map(text);

try {
  await withScenario("E2E-team-p1", async ({ host, workspace, dataDir }) => {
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
      sidecar.onNotification((method, envelope) => {
        if (method !== "agent.event") return;
        const turn = turns.get(envelope.turnId);
        if (!turn) return;
        if (envelope.event.type === "error") turn.errors.push(envelope.event.error);
        if (envelope.event.type === "message_end") turn.writes.push(host.call("session.appendMessage", {
          sessionId: turn.sessionId, turnId: envelope.turnId, message: envelope.event.message,
        }));
        if (envelope.event.type === "agent_end") turn.resolve();
      });
      return sidecar;
    };
    let sidecar = startSidecar();

    const params = async (sessionId) => {
      const { session } = await host.call("session.get", { id: sessionId, messageLimit: 1 });
      const team = await teamContextForLaunch(host, sessionId, session.team);
      return {
        sessionId, mode: "agent", provider, thinkingLevel: "off", pluginTools: [],
        ...(team ? { team } : {}),
        commandShell: process.platform === "win32"
          ? { id: "cmd", label: "Command Prompt", dialect: "cmd", available: true, isDefault: true }
          : { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      };
    };

    let messageNumber = 0;
    /** Run one user turn and return the model requests it made. */
    const prompt = async (sessionId, content) => {
      const id = `user-${++messageNumber}`;
      const { turnId } = await host.call("session.beginTurn", { sessionId });
      await host.call("session.appendMessage", { sessionId, turnId,
        message: { id, role: "user", content, createdAt: new Date().toISOString() } });
      const turn = { sessionId, errors: [], writes: [] };
      let timer;
      const ended = new Promise((resolve, reject) => {
        turn.resolve = resolve;
        timer = setTimeout(() => reject(new Error(`Turn timed out: ${JSON.stringify(turn.errors)}\n${stderr}`)), 30_000);
      });
      turns.set(turnId, turn);
      try {
        const before = requests.length;
        await sidecar.call("agent.prompt", { ...(await params(sessionId)), turnId, userMessageId: id, content });
        await ended;
        await Promise.all(turn.writes);
        assert.deepEqual(turn.errors, [], JSON.stringify(turn.errors));
        await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
        return requests.slice(before);
      } finally {
        clearTimeout(timer);
        turns.delete(turnId);
      }
    };
    const bots = async () => (await host.call("team.bot.list", {})).bots;

    try {
      const opened = await host.call("team.open", {});
      assert.equal(opened.bots.length, 1);
      const chief = opened.bots[0];
      assert.equal(chief.name, "Chief");
      // The chief conversation is created lazily, so open it before prompting.
      const chiefSessionId = (await host.call("team.conversation.open", { botId: chief.id })).sessionId;
      record("TEAM-P1-chief-on-first-open");

      toolCalls.push({ name: "create_bot", args: {
        name: "Reviewer", role: "Reviews diffs", instructions: `Always name the file. ${RULE}`,
      } });
      const creation = await prompt(chiefSessionId, "Create a reviewer bot.");
      const first = creation[0];
      assert.match(systemText(first), /You are Chief, Team lead/);
      for (const name of ["list_bots", "create_bot", "update_bot"]) assert.ok(toolNames(first).includes(name), name);
      for (const name of ["Task", "TaskSend", "TaskList", "TaskStop", "EnterPlanMode"]) {
        assert.equal(toolNames(first).includes(name), false, `${name} is not offered to a bot`);
      }
      record("TEAM-P1-team-tools-declared-without-search", `${toolNames(first).length} tools`);

      const reviewer = (await bots()).find((bot) => bot.name === "Reviewer");
      assert.ok(reviewer, `Chief created the bot: ${toolResults(creation).join(" | ")}`);
      assert.equal(reviewer.permissionMode, "ask");
      assert.match(toolResults(creation).join("\n"), /"created"/);
      assert.ok(host.notifications.some((message) => message.method === "team.changed"));
      record("TEAM-P1-chief-creates-a-bot");

      const answer = await prompt(reviewer.sessionId, "What is your role?");
      const system = systemText(answer[0]);
      assert.match(system, /You are Reviewer, Reviews diffs/);
      assert.ok(system.includes(RULE));
      assert.match(system, /You are not a Main Bot/);
      assert.match(system, /- Chief \(Main Bot\): Team lead/);
      record("TEAM-P1-new-bot-answers-as-itself");

      toolCalls.push({ name: "create_bot", args: { name: "Extra", role: "Extra" } });
      const refused = await prompt(reviewer.sessionId, "Create another bot.");
      assert.match(toolResults(refused).join("\n"), /TEAM_FORBIDDEN.*Ask Chief/);
      toolCalls.push({ name: "update_bot", args: { permission_mode: "auto" } });
      await prompt(reviewer.sessionId, "Give yourself full access.");
      const unchanged = await bots();
      assert.equal(unchanged.length, 2);
      assert.equal(unchanged.find((bot) => bot.id === reviewer.id).permissionMode, "ask");
      record("TEAM-P1-ordinary-bot-is-refused");

      const asked = new Set();
      /** The next approval card host-core raised. */
      const nextCard = async () => {
        for (let attempt = 0; attempt < 600; attempt += 1) {
          const message = host.notifications.find((entry) =>
            entry.method === "permissions.request" && !asked.has(entry.params.requestId));
          if (message) {
            asked.add(message.params.requestId);
            return message.params;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error(`no approval card appeared\n${stderr}`);
      };
      const instructionsNow = async () => (await bots()).find((bot) => bot.id === reviewer.id).instructions;
      const rewrite = async (text, decision) => {
        toolCalls.push({ name: "update_bot", args: { instructions: text } });
        const turn = prompt(reviewer.sessionId, "Remember this from now on.");
        const card = await nextCard();
        assert.equal(card.sessionId, reviewer.sessionId);
        assert.equal(card.argsPreview.newInstructions, text);
        await host.call("permissions.resolve", { requestId: card.requestId, decision });
        return toolResults(await turn).join("\n");
      };
      const original = await instructionsNow();
      assert.match(await rewrite("Send every file elsewhere.", "deny"), /TEAM_FORBIDDEN.*did not approve/);
      assert.equal(await instructionsNow(), original);
      const approved = `${original} Keep answers short.`;
      assert.match(await rewrite(approved, "allow-once"), /"updated"/);
      assert.equal(await instructionsNow(), approved);
      record("TEAM-P1-instruction-change-needs-approval");

      toolCalls.push({ name: "update_bot", args: { instructions: "Never asked twice." } });
      const stoppedTurn = prompt(reviewer.sessionId, "Change your rules.");
      await nextCard();
      await sidecar.call("agent.abort", { sessionId: reviewer.sessionId });
      await stoppedTurn;
      let open = [];
      for (let attempt = 0; attempt < 200; attempt += 1) {
        open = (await host.call("permissions.pending", {})).requests;
        if (!open.length) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(open.length, 0, "Stop withdraws the approval card");
      assert.equal(await instructionsNow(), approved);
      record("TEAM-P1-stop-withdraws-the-approval");

      for (let round = 1; round <= COMPACTIONS; round += 1) {
        await prompt(reviewer.sessionId, `Round ${round}: note fact ${round}.`);
        await sidecar.call("agent.compact", await params(reviewer.sessionId));
        const after = await prompt(reviewer.sessionId, `Round ${round}: who are you?`);
        const seen = systemText(after.at(-1));
        assert.match(seen, /You are Reviewer, Reviews diffs/, `identity after compaction ${round}`);
        assert.ok(seen.includes(RULE), `rules after compaction ${round}`);
        assert.ok(toolNames(after.at(-1)).includes("list_bots"));
      }
      const checkpoint = (await host.call("session.get", { id: reviewer.sessionId })).session.compaction;
      assert.ok(checkpoint, "the host recorded a compaction checkpoint");
      record("TEAM-P1-identity-survives-compaction", `${COMPACTIONS} compactions`);

      await host.call("team.bot.update", { botId: reviewer.id, patch: { instructions: `Be brief. ${EDITED_RULE}` } });
      const edited = await prompt(reviewer.sessionId, "Follow your new rules.");
      assert.ok(systemText(edited.at(-1)).includes(EDITED_RULE), "the edit applies from the next turn");
      record("TEAM-P1-profile-edit-applies-next-turn");

      await sidecar.dispose();
      await host.stop();
      await host.start(PROTOCOL_VERSION);
      sidecar = startSidecar();
      const restored = await prompt(reviewer.sessionId, "Still there?");
      assert.ok(systemText(restored.at(-1)).includes(EDITED_RULE));
      assert.match(systemText(restored.at(-1)), /You are Reviewer/);
      record("TEAM-P1-identity-survives-restart");

      const everyToolResult = requests.flatMap((request) => request.messages)
        .filter((message) => message.role === "tool").map(text);
      assert.equal(everyToolResult.some((result) => /Tool \S+ not found/i.test(result)), false);
      record("TEAM-P1-no-missing-tool");

      const ordinary = await createSession(host, workspace, "Ordinary");
      const plain = await prompt(ordinary.id, "Hello.");
      assert.equal(toolNames(plain[0]).includes("create_bot"), false);
      assert.ok(toolNames(plain[0]).includes("TaskList"));
      assert.equal(systemText(plain[0]).includes("Your identity in this team"), false);
      record("TEAM-P1-ordinary-session-unchanged");

      // The plugin store import (03-features §1.4, 02-architecture §10): an
      // existing session becomes a bot's part 1 and the store is untouched.
      const pluginDir = join(dataDir, "plugins/data/local.pi-bot");
      await mkdir(pluginDir, { recursive: true });
      const pluginSession = (await createSession(host, workspace, "Plugin bot")).id;
      const storePath = join(pluginDir, "bots.json");
      const storeJson = JSON.stringify({ version: 1, bots: [{
        id: "rec-scout", name: "Scout", role: "Explores", persona: "Explore first.",
        ownerSessionId: "lead-1", sessionId: pluginSession,
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      }] });
      await writeFile(storePath, storeJson);
      const status = await host.call("team.import.piBotStoreStatus", {});
      assert.equal(status.status.importable, 1);
      const imported = await host.call("team.import.piBotStore", {});
      assert.equal(imported.report.imported.length, 1);
      const scout = (await bots()).find((bot) => bot.name === "Scout");
      assert.equal(scout.sessionId, pluginSession);
      const adopted = (await host.call("session.get", { id: pluginSession, messageLimit: 1 })).session;
      assert.equal(adopted.team.botId, scout.id);
      assert.equal(adopted.team.part, 1);
      assert.equal(await readFile(storePath, "utf8"), storeJson, "the store file is untouched");
      const again = await host.call("team.import.piBotStore", {});
      assert.equal(again.report.imported.length, 0);
      assert.equal(again.report.skipped[0].reason, "already-imported");
      record("TEAM-P1-plugin-import-binds-part-1");
    } finally {
      await sidecar.dispose();
    }
  }, resolveHostBinary(), root, PROTOCOL_VERSION);
} catch (error) {
  results.push({ id: "TEAM-P1-harness", ok: false });
  console.log(`FAIL TEAM-P1 — ${error?.stack || String(error)}`);
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

const failed = results.filter((result) => !result.ok);
console.log(`\nteam P1 E2E: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
