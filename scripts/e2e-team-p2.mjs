#!/usr/bin/env node
/**
 * Bot team P2 end to end, with no paid provider.
 *
 * Real: host-core's work domain, the production agent sidecar over stdio, and
 * the delivery protocol main drives (deliverable pull → session.beginTurn
 * claim → agent.prompt with the claimed origin → settle → completion back).
 * The model is a local OpenAI-compatible SSE fixture that makes the tool calls
 * queued for it.
 *
 * It proves the P2 acceptance basics: delegate_work wakes the worker with the
 * brief exactly once, a riding note joins the same turn, the result returns to
 * the delegator as a completion, a worker cannot delegate back up its own
 * chain (TEAM_WORK_CYCLE), and stop_bot cancels queued work without waking
 * the worker.
 */
import { register } from "node:module";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { teamContextForLaunch } = await import("../apps/desktop/electron/main/team/team-launch.ts");

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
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

const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "team-p2-e2e-"));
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
const toolNames = (request) => (request.tools ?? []).map((tool) => tool.function.name);
/** The system prompt the model saw, including later section updates. */
const systemText = (request) => request.messages
  .filter((message) => message.role === "system" || message.role === "developer")
  .map(text).join("\n");
const toolResults = (turnRequests) => (turnRequests.at(-1)?.messages ?? [])
  .filter((message) => message.role === "tool").map(text);

try {
  await withScenario("E2E-team-p2", async ({ host, workspace }) => {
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
    const sidecar = startSidecar();

    const params = async (sessionId, extra = {}) => {
      const { session } = await host.call("session.get", { id: sessionId, messageLimit: 1 });
      const team = await teamContextForLaunch(host, sessionId, session.team);
      return {
        sessionId, mode: "agent", provider, thinkingLevel: "off", pluginTools: [],
        ...(team ? { team } : {}),
        commandShell: process.platform === "win32"
          ? { id: "cmd", label: "Command Prompt", dialect: "cmd", available: true, isDefault: true }
          : { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
        ...extra,
      };
    };

    let messageNumber = 0;
    /**
     * A plain user turn (what main does for a human prompt), and a delivery
     * turn (what main's team delivery does for queued work): the claim in
     * session.beginTurn is the exactly-once gate either way.
     */
    const runTurn = async (sessionId, prepare, extraParams = {}) => {
      const turn = { sessionId, errors: [], writes: [] };
      let timer;
      const ended = new Promise((resolve, reject) => {
        turn.resolve = resolve;
        timer = setTimeout(() => reject(new Error(`Turn timed out: ${JSON.stringify(turn.errors)}\n${stderr}`)), 30_000);
      });
      const { turnId, prompt } = await prepare();
      turns.set(turnId, turn);
      try {
        const before = requests.length;
        const accepted = await sidecar.call("agent.prompt", { ...(await params(sessionId, extraParams)), turnId, ...prompt });
        assert.equal(accepted.accepted, true);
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
    const userTurn = (sessionId, content) => runTurn(sessionId, async () => {
      const { turnId } = await host.call("session.beginTurn", { sessionId });
      const id = `user-${++messageNumber}`;
      await host.call("session.appendMessage", { sessionId, turnId,
        message: { id, role: "user", content, createdAt: new Date().toISOString() } });
      return { turnId, prompt: { userMessageId: id, content } };
    });
    /** The delivery turn: claim the queued batch and run with its origin. */
    const deliveryTurn = (sessionId, messageId) => runTurn(sessionId, async () => {
      const claim = await host.call("session.beginTurn", { sessionId, sessionMessageId: messageId });
      assert.ok(claim.sessionMessage?.content, "the claim returns the frozen batch text");
      return { turnId: claim.turnId, prompt: {
        content: claim.sessionMessage.content, sessionMessage: claim.sessionMessage.origin,
      } };
    });
    const bots = async () => (await host.call("team.bot.list", {})).bots;
    const deliverable = async () => (await host.call("team.work.deliverable", {})).deliveries;

    try {
      const opened = await host.call("team.open", {});
      const chief = opened.bots[0];
      let chiefSessionId = (await host.call("team.conversation.open", { botId: chief.id })).sessionId;

      // The P2 work tools are declared alongside the P1 roster tools.
      toolCalls.push({ name: "list_work", args: {} });
      const roster = await userTurn(chiefSessionId, "What work is there?");
      const declared = toolNames(roster[0]);
      for (const name of ["delegate_work", "ask_back", "answer_work", "cancel_work", "note_bot", "list_work", "stop_bot"]) {
        assert.ok(declared.includes(name), `${name} is declared`);
      }
      assert.match(toolResults(roster).join("\n"), /"open":\[\]/);
      record("TEAM-P2-work-tools-declared", `${declared.length} tools`);

      // Workspace awareness (P2b-2): the user opens the scenario workspace
      // as a project and sets the lead's folder, the flow that used to
      // dead-end with the bot blind-Globbing an empty workspace.
      // host-core canonicalizes project paths (/var -> /private/var on macOS).
      const workspaceFolder = realpathSync(workspace);
      await host.call("projects.create", { path: workspace });
      await host.call("team.bot.update", { botId: chief.id, patch: { folder: workspaceFolder } });
      // A folder change rolls the conversation to a new part (03 §2.5), so the
      // lead's session is re-opened before the context check.
      chiefSessionId = (await host.call("team.conversation.open", { botId: chief.id })).sessionId;
      const aware = await host.call("team.context.forSession", { sessionId: chiefSessionId });
      assert.equal(aware.context.bot.folder, workspaceFolder);

      // Delegate plus a riding note: both tool calls run in one Chief turn.
      toolCalls.push({ name: "create_bot", args: { name: "Reviewer", role: "Reviews diffs" } });
      toolCalls.push({ name: "delegate_work", args: {
        to: "Reviewer", title: "Review the parser", brief: "Check the parser change and report findings.",
      } });
      toolCalls.push({ name: "note_bot", args: { to: "Reviewer", text: "The build is green." } });
      const delegation = await userTurn(chiefSessionId, "Create a reviewer and hand it the parser review.");
      const reviewer = (await bots()).find((bot) => bot.name === "Reviewer");
      assert.ok(reviewer, `Chief created the bot: ${toolResults(delegation).join(" | ")}`);
      assert.match(systemText(delegation[0]), new RegExp(`Your working folder is ${workspaceFolder}`));
      assert.equal(reviewer.projectPath, workspaceFolder, "a bot created without a folder works where its creator works");
      record("TEAM-P2-folder-awareness-and-inheritance");

      // The worker's own prompt carries its folder too.
      const delegated = toolResults(delegation).join("\n");
      assert.match(delegated, /"delegated":"Reviewer"/);
      assert.match(delegated, /"id":"W[0-9a-f]{12}"/);
      assert.match(delegated, /"state":"queued"/);
      assert.match(delegated, /"messageId":"[0-9a-f-]{36}"/, "the work carries the message the cards join by");
      assert.match(delegated, /"noted":"Reviewer"/);
      record("TEAM-P2-delegate-and-note-accepted");

      // The deliverable pull is read-only: two pulls see the same one task,
      // with the silent note riding it.
      const firstPull = await deliverable();
      assert.equal(firstPull.length, 1);
      assert.equal(firstPull[0].sessionId, reviewer.sessionId);
      assert.equal(firstPull[0].notes, 1);
      assert.deepEqual(await deliverable(), firstPull);
      record("TEAM-P2-deliverable-lists-the-task-once", `notes=${firstPull[0].notes}`);

      // The claim is the exactly-once gate: after the turn begins, the pull
      // finds nothing and a second claim of the same message conflicts.
      const claimed = await host.call("session.beginTurn", {
        sessionId: reviewer.sessionId, sessionMessageId: firstPull[0].messageId,
      });
      assert.ok(claimed.sessionMessage.content.includes("Check the parser change"), "the task leads the batch");
      assert.ok(claimed.sessionMessage.content.includes("The build is green."), "the note rides the batch");
      assert.equal((await deliverable()).length, 0, "a claimed task is no longer deliverable");
      await assert.rejects(
        host.call("session.beginTurn", { sessionId: reviewer.sessionId, sessionMessageId: firstPull[0].messageId }),
        (error) => /CONFLICT/.test(String(error?.message ?? error)),
        "a second claim of the same delivery conflicts",
      );
      record("TEAM-P2-claim-is-exactly-once");

      // The worker cannot delegate back up its own chain.
      toolCalls.push({ name: "delegate_work", args: {
        to: "Chief", title: "Return the favour", brief: "Do the review for me.",
      } });
      const cycle = await runTurn(reviewer.sessionId, async () => ({ turnId: claimed.turnId, prompt: {
        content: claimed.sessionMessage.content, sessionMessage: claimed.sessionMessage.origin,
      } }));
      assert.match(toolResults(cycle).join("\n"), /TEAM_WORK_CYCLE/);
      assert.match(systemText(cycle[0]), new RegExp(`Your working folder is ${workspaceFolder}`));
      assert.equal((await host.call("team.work.list", {})).work.find((entry) => entry.toBot === "Reviewer").state, "running", "the claimed work is running");
      record("TEAM-P2-cycle-refused");

      // The worker answers; the result returns to the delegator once.
      const settled = await host.call("session.collaboration.settle", { turnId: claimed.turnId });
      assert.ok(settled.callback, "settling produces the delegator's receipt");
      const pending = await host.call("session.collaboration.pending", {});
      const receipt = pending.messages.find((message) => message.targetSessionId === chiefSessionId);
      assert.ok(receipt, "the completion is queued toward the delegator");
      assert.equal(receipt.kind, "completion");
      assert.match(receipt.content, /Fixture reply\./);
      const beforeWake = (await host.call("team.work.list", {})).work;
      const work = beforeWake.find((entry) => entry.toBot === "Reviewer");
      assert.equal(work.state, "completed", `the work settled: ${JSON.stringify(work)}`);
      record("TEAM-P2-completion-returns-to-delegator", work.id);

      // The delegator is woken with the report and reads it out.
      const chiefWake = await deliveryTurn(chiefSessionId, receipt.id);
      assert.ok(chiefWake.length > 0, "the delegator's turn ran");
      record("TEAM-P2-delegator-woken-with-report");

      // stop_bot cancels queued work without waking the worker: delegate a
      // second task, then stop before any turn claims it.
      toolCalls.push({ name: "delegate_work", args: {
        to: "Reviewer", title: "Second review", brief: "A task that will be stopped.",
      } });
      await userTurn(chiefSessionId, "Hand Reviewer a second review.");
      assert.equal((await deliverable()).length, 1);
      toolCalls.push({ name: "stop_bot", args: { bot: "Reviewer" } });
      const stop = await userTurn(chiefSessionId, "Stop Reviewer.");
      const stopped = toolResults(stop).join("\n");
      assert.match(stopped, /"stopped":"Reviewer"/);
      assert.equal((await deliverable()).length, 0, "the queued task was cancelled");
      const afterStop = (await host.call("team.work.list", {})).work;
      assert.equal(afterStop.find((entry) => entry.title === "Second review").state, "cancelled");
      const stopPending = await host.call("session.collaboration.pending", {});
      const stoppedReceipt = stopPending.messages.filter((message) => message.targetSessionId === chiefSessionId);
      assert.equal(stoppedReceipt.length, 1, "the cancellation reports back exactly once");
      await deliveryTurn(chiefSessionId, stoppedReceipt[0].id);
      record("TEAM-P2-stop-cancels-queued-work");

      /** The next approval card host-core raised (a team pause or a tool ask). */
      const asked = new Set();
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
      /** A worker's full round: claim the queued task, run it, settle it, so
       * the delegator's report fires. */
      const workRound = async (sessionId, messageId) => {
        const claim = await host.call("session.beginTurn", { sessionId, sessionMessageId: messageId });
        const requestsRun = await runTurn(sessionId, async () => ({ turnId: claim.turnId, prompt: {
          content: claim.sessionMessage.content, sessionMessage: claim.sessionMessage.origin,
        } }));
        return { requests: requestsRun, settled: await host.call("session.collaboration.settle", { turnId: claim.turnId }) };
      };
      const pendingToward = async (sessionId) => (await host.call("session.collaboration.pending", {}))
        .messages.filter((message) => message.targetSessionId === sessionId);
      const workOf = async (title) => {
        const work = (await host.call("team.work.list", {})).work.find((entry) => entry.title === title);
        assert.ok(work, `work ${title} exists`);
        return work;
      };

      // A delegation whose brief reads like file work, to a bot without a
      // working folder, warns in the tool result at call time: the delegator
      // learns before the round trip, not from a blocked report minutes later.
      toolCalls.push({ name: "create_bot", args: { name: "Scout", role: "Reads files" } });
      await userTurn(chiefSessionId, "Create a scout.");
      const scout = (await bots()).find((bot) => bot.name === "Scout");
      assert.ok(scout, "Scout was created");
      assert.equal(scout.projectPath, workspaceFolder, "a bot created while the lead has a folder inherits it");
      await host.call("team.bot.update", { botId: scout.id, patch: { folder: "" } });
      toolCalls.push({ name: "delegate_work", args: {
        to: "Scout", title: "Read the parser", brief: "Read src/utils/parser.ts and summarize it.",
      } });
      const warned = await userTurn(chiefSessionId, "Ask Scout to read the parser.");
      assert.match(toolResults(warned).join("\n"), /no working folder/);
      toolCalls.push({ name: "delegate_work", args: {
        to: "Scout", title: "Think", brief: "Name three risks of this plan.",
      } });
      const calm = await userTurn(chiefSessionId, "Ask Scout to think.");
      // The turn's own tool result only; earlier turns' results also ride the
      // request history, so the last tool message is the one that matters.
      const calmResults = toolResults(calm);
      const thinkResult = JSON.parse(calmResults[calmResults.length - 1]);
      assert.ok(!thinkResult.warnings, "a brief that names no files does not nag");
      record("TEAM-P2-folderless-delegation-warns");
      for (const entry of (await host.call("team.work.list", {})).work.filter((item) => item.toBot === "Scout")) {
        await host.call("team.work.cancel", { workId: entry.id, reason: "scenario cleanup" });
      }
      assert.equal((await deliverable()).length, 0, "the scout tasks are cancelled");
      // The cancellations report back like any settle: drain the receipts
      // before the next scenario counts what the delegator heard.
      for (let receipt = await pendingToward(chiefSessionId); receipt.length;
           receipt = await pendingToward(chiefSessionId)) {
        await deliveryTurn(chiefSessionId, receipt[0].id);
      }

      // Busy queue (acceptance #4) and the parent that reports only after its
      // children settle (acceptance #3), in one tree.
      toolCalls.push({ name: "create_bot", args: { name: "Tailor", role: "Sub reviews" } });
      await userTurn(chiefSessionId, "Create Tailor.");
      const tailor = (await bots()).find((bot) => bot.name === "Tailor");
      assert.ok(tailor, "Tailor was created");

      toolCalls.push({ name: "delegate_work", args: {
        to: "Reviewer", title: "Long review", brief: "Review the whole parser slowly.",
      } });
      await userTurn(chiefSessionId, "Hand Reviewer a long review.");
      const longReview = await workOf("Long review");
      assert.equal(longReview.messageId, (await deliverable())[0].messageId, "the work carries the message the cards join by");
      const claimedParent = await host.call("session.beginTurn", {
        sessionId: reviewer.sessionId, sessionMessageId: longReview.messageId,
      });
      assert.equal((await deliverable()).length, 0, "the claimed task is no longer deliverable");

      // The busy target queues the second task behind the running turn.
      toolCalls.push({ name: "delegate_work", args: {
        to: "Reviewer", title: "Queued review", brief: "A review that must wait.",
      } });
      await userTurn(chiefSessionId, "Hand Reviewer another review.");
      const queuedReview = await workOf("Queued review");
      assert.equal(queuedReview.state, "queued");
      assert.equal((await deliverable()).length, 1);
      assert.equal((await deliverable())[0].messageId, queuedReview.messageId);
      record("TEAM-P2-busy-queue");

      // Working the long review, Reviewer sub-delegates to Tailor: a child
      // under the long review's work.
      toolCalls.push({ name: "delegate_work", args: {
        to: "Tailor", title: "Sub review", brief: "Check one function of the parser.",
      } });
      await runTurn(reviewer.sessionId, async () => ({ turnId: claimedParent.turnId, prompt: {
        content: claimedParent.sessionMessage.content, sessionMessage: claimedParent.sessionMessage.origin,
      } }));
      const subReview = await workOf("Sub review");
      assert.equal(subReview.parentWorkId, longReview.id, "the sub-review is the long review's child");
      assert.equal(subReview.fromBot, "Reviewer");

      // The parent's turn is done, but its report is held: the child is open.
      const heldSettle = await host.call("session.collaboration.settle", { turnId: claimedParent.turnId });
      assert.ok(!heldSettle.callback, "no report fires while the child is open");
      assert.equal((await workOf("Long review")).state, "running", "the parent holds running");
      assert.equal((await pendingToward(chiefSessionId)).length, 0, "the delegator heard nothing yet");

      // The child settles and releases exactly one deferred parent report.
      await workRound(tailor.sessionId, subReview.messageId);
      assert.equal((await workOf("Sub review")).state, "completed");
      const released = (await workOf("Long review"));
      assert.equal(released.state, "completed", "the parent settles with its child");
      const parentReport = await pendingToward(chiefSessionId);
      assert.equal(parentReport.length, 1, "the deferred report fired exactly once");
      assert.equal(parentReport[0].replyToMessageId, longReview.messageId);
      await deliveryTurn(chiefSessionId, parentReport[0].id);
      record("TEAM-P2-parent-waits-for-children");

      // The queued review runs after the busy turn, as today's queue does.
      await workRound(reviewer.sessionId, queuedReview.messageId);
      assert.equal((await workOf("Queued review")).state, "completed");
      assert.equal((await deliverable()).length, 0, "the queue drained");

      // A host restart mid-work settles the running work exactly once
      // (acceptance #1): the startup fence interrupts it and the delegator
      // gets one receipt, not zero and not two.
      toolCalls.push({ name: "delegate_work", args: {
        to: "Reviewer", title: "Restart review", brief: "A review that will be interrupted.",
      } });
      await userTurn(chiefSessionId, "Hand Reviewer a review to interrupt.");
      const restartReview = await workOf("Restart review");
      await host.call("session.beginTurn", {
        sessionId: reviewer.sessionId, sessionMessageId: restartReview.messageId,
      });
      await host.restart(PROTOCOL_VERSION);
      assert.equal((await workOf("Restart review")).state, "failed", "the fence interrupted the running work");
      const interruptedReport = await pendingToward(chiefSessionId);
      assert.equal(interruptedReport.length, 1, "the interrupted work reported once");
      assert.equal((await deliverable()).length, 0, "the interrupted task never becomes deliverable again");
      await deliveryTurn(chiefSessionId, interruptedReport[0].id);
      record("TEAM-P2-restart-settles-running-work-once");

      // Three identical rounds pause the fourth (acceptance #5): the card
      // names the repeat, Continue runs it, Cancel refuses it.
      const repeatBrief = "Summarize the fixture.";
      toolCalls.push({ name: "delegate_work", args: { to: "Tailor", title: "Repeat", brief: repeatBrief } });
      toolCalls.push({ name: "delegate_work", args: { to: "Tailor", title: "Repeat", brief: repeatBrief } });
      toolCalls.push({ name: "delegate_work", args: { to: "Tailor", title: "Repeat", brief: repeatBrief } });
      await userTurn(chiefSessionId, "Run the repeat three times.");
      for (let round = 0; round < 3; round += 1) {
        const pull = (await deliverable()).find((entry) => entry.sessionId === tailor.sessionId);
        assert.ok(pull, "the repeat task is queued");
        await workRound(tailor.sessionId, pull.messageId);
      }
      toolCalls.push({ name: "delegate_work", args: { to: "Tailor", title: "Repeat", brief: repeatBrief } });
      const cancelled = userTurn(chiefSessionId, "Run the repeat again.");
      let card = await nextCard();
      assert.equal(card.toolName, "delegate_work");
      assert.equal(card.argsPreview.rounds, 3);
      assert.match(String(card.argsPreview.repeat), /Fixture reply\./);
      await host.call("permissions.resolve", { requestId: card.requestId, decision: "deny" });
      assert.match(toolResults(await cancelled).join("\n"), /TEAM_PAUSED/);
      assert.equal((await deliverable()).length, 0, "a cancelled pause queues nothing");

      toolCalls.push({ name: "delegate_work", args: { to: "Tailor", title: "Repeat", brief: repeatBrief } });
      const continued = userTurn(chiefSessionId, "Run the repeat again.");
      card = await nextCard();
      assert.equal(card.argsPreview.rounds, 3);
      await host.call("permissions.resolve", { requestId: card.requestId, decision: "allow-once" });
      assert.match(toolResults(await continued).join("\n"), /"delegated":"Tailor"/);
      assert.equal((await deliverable()).length, 1, "the continued round queues its task");
      record("TEAM-P2-no-change-pause");

      // A work_dir from the delegator's access set (02 §7.3): the folder
      // rides the work row, the delivered task and the pull, and the
      // worker's turn runs there with the delegated-workspace guidance —
      // not the git-worktree rules of a session's own isolation.
      toolCalls.push({ name: "delegate_work", args: {
        to: "Tailor", title: "Read in the workspace", brief: "Summarize the parser.", work_dir: workspaceFolder,
      } });
      await userTurn(chiefSessionId, "Hand Tailor a folder task.");
      const folderTask = (await deliverable()).find(
        (entry) => entry.sessionId === tailor.sessionId && entry.workDir,
      );
      assert.ok(folderTask, "the folder task is queued");
      assert.equal(folderTask.workDir, workspaceFolder, "the pull carries the per-turn folder");
      const folderClaim = await host.call("session.beginTurn", {
        sessionId: tailor.sessionId, sessionMessageId: folderTask.messageId,
      });
      assert.ok(
        folderClaim.sessionMessage.content.includes(`Working folder for this task: ${workspaceFolder}`),
        "the delivered task names its folder",
      );
      const folderRequests = await runTurn(tailor.sessionId, async () => ({ turnId: folderClaim.turnId, prompt: {
        content: folderClaim.sessionMessage.content, sessionMessage: folderClaim.sessionMessage.origin,
      } }), { workspaceRoot: folderTask.workDir, workspaceRootKind: "delegated" });
      assert.match(systemText(folderRequests[0]), /Delegated workspace/, "the worker is told what its workspace is");
      assert.doesNotMatch(systemText(folderRequests[0]), /Isolated session/, "not the worktree rules");
      await host.call("session.collaboration.settle", { turnId: folderClaim.turnId });
      record("TEAM-P2-work-dir-turn-runs-in-the-delegators-folder", workspaceFolder);

      // A folder outside the access set is the user's call (02 §7.3): the
      // card names the folder and the set; Cancel refuses, Continue runs.
      await mkdir(join(root, "away"));
      const awayFolder = realpathSync(join(root, "away"));
      await host.call("projects.create", { path: join(root, "away") });
      toolCalls.push({ name: "delegate_work", args: {
        to: "Tailor", title: "Read away", brief: "Summarize the other project.", work_dir: awayFolder,
      } });
      const refused = userTurn(chiefSessionId, "Hand Tailor a task in the other project.");
      let folderCard = await nextCard();
      assert.equal(folderCard.toolName, "delegate_work");
      assert.equal(folderCard.argsPreview.workDir, awayFolder);
      assert.ok(Array.isArray(folderCard.argsPreview.accessSet) && folderCard.argsPreview.accessSet.length > 0,
        "the card shows what the access set does cover");
      await host.call("permissions.resolve", { requestId: folderCard.requestId, decision: "deny" });
      assert.match(toolResults(await refused).join("\n"), /outside your workspace/);
      assert.equal((await deliverable()).some((entry) => entry.workDir === awayFolder), false, "nothing queued in the refused folder");

      toolCalls.push({ name: "delegate_work", args: {
        to: "Tailor", title: "Read away", brief: "Summarize the other project.", work_dir: awayFolder,
      } });
      const allowed = userTurn(chiefSessionId, "Hand Tailor a task in the other project.");
      folderCard = await nextCard();
      await host.call("permissions.resolve", { requestId: folderCard.requestId, decision: "allow-once" });
      const allowedResult = toolResults(await allowed).join("\n");
      assert.match(allowedResult, /"delegated":"Tailor"/);
      assert.match(allowedResult, new RegExp(`"workDir":"${awayFolder.replaceAll("/", "\\/")}"`));
      record("TEAM-P2-work-dir-outside-needs-the-user");

      const everyToolResult = requests.flatMap((request) => request.messages)
        .filter((message) => message.role === "tool").map(text);
      assert.equal(everyToolResult.some((result) => /Tool \S+ not found/i.test(result)), false);
      record("TEAM-P2-no-missing-tool");
    } finally {
      await sidecar.dispose();
    }
  }, resolveHostBinary(), root, PROTOCOL_VERSION);
} catch (error) {
  results.push({ id: "TEAM-P2-harness", ok: false });
  console.log(`FAIL TEAM-P2 — ${error?.stack || String(error)}`);
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

const failed = results.filter((result) => !result.ok);
console.log(`\nteam P2 E2E: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
