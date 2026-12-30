#!/usr/bin/env node
/**
 * Bot team in the real desktop app: Electron, preload, Main, host-core and the
 * agent sidecar, with an isolated profile and a local fixture model.
 *
 * It proves the path the user takes: Chief is in the sidebar; opening it shows
 * a bot conversation; asking it for a reviewer adds the bot to the sidebar; the
 * new bot answers as itself; its own instruction change waits for the user on
 * a card. Bot conversations never show up in Recent.
 *
 * Set PI_TEAM_EVIDENCE_DIR to keep screenshots.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { waitFor } from "./e2e/wait.mjs";

const root = mkdtempSync(join(tmpdir(), "pi-team-ui-e2e-"));
const dataDir = join(root, "data");
const profile = join(root, "profile");
const evidence = process.env.PI_TEAM_EVIDENCE_DIR;
mkdirSync(dataDir);
mkdirSync(profile);
if (evidence) mkdirSync(evidence, { recursive: true });

/** Tool calls the fixture makes before it answers in text. */
const toolCalls = [];
const requests = [];
const provider = createServer(async (req, res) => {
  // Model discovery probes the same origin with a bodiless GET.
  if (req.method !== "POST") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "fixture", object: "model" }] }));
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push(body);
  // Only agent turns carry the team tools; other requests just get text.
  const agentTurn = (body.tools ?? []).some((tool) => tool.function?.name === "create_bot");
  const call = agentTurn ? toolCalls.shift() : undefined;
  const delta = call
    ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${requests.length}`, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
    : { role: "assistant", content: "Fixture reply." };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [value, finish_reason] of [[delta, null], [{}, call ? "tool_calls" : "stop"]]) {
    res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1,
      model: body.model, choices: [{ index: 0, delta: value, finish_reason }] })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));

const host = new Host(resolveHostBinary(), dataDir);
await host.start();
try {
  const { provider: seeded } = await host.call("providers.create", {
    name: "Fixture",
    vendorKey: "custom",
    type: "openai_compatible",
    protocol: "openai_compatible",
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
    authKind: "api_key_and_base_url",
    defaultModelId: "fixture",
    secretValue: "local-fixture",
    apiStyle: "chat_completions",
  });
  await host.call("settings.set", {
    language: "en",
    defaultProviderId: seeded.id,
    defaultModelId: "fixture",
    ...(process.platform === "win32" ? { defaultCommandShell: "cmd" } : {}),
  });
} finally {
  await host.stop();
}

const { appDir, electronBinary } = resolveElectronBinary();
const probe = createServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const env = {
  ...process.env,
  PI_DESKTOP_DATA_DIR: dataDir,
  PI_DESKTOP_START_MAXIMIZED: "0",
  ELECTRON_RENDERER_URL: "",
};
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(
  electronBinary,
  [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "."],
  { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] },
);
let output = "";
for (const stream of [child.stdout, child.stderr]) {
  stream.on("data", (chunk) => {
    output = (output + chunk).slice(-8000);
  });
}

let ws;
let sequence = 0;
const pending = new Map();
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP ${method} timed out`));
    }, 15_000);
    timer.unref();
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
  return result.result.value;
};
const see = (expression, label, timeoutMs = 30_000) =>
  waitFor(async () => (await evaluate(`Boolean(${expression})`)) === true, timeoutMs, label, 100);
const click = async (selector) => {
  await see(`document.querySelector(${JSON.stringify(selector)})`, selector);
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
};
const botRow = (name) =>
  `[...document.querySelectorAll('[data-action="open-team-bot"]')].find((row) => row.querySelector('.sidebar-team-bot-name')?.textContent === ${JSON.stringify(name)})`;
const openBot = async (name) => {
  await see(botRow(name), `${name} in the sidebar`);
  await evaluate(`${botRow(name)}.click()`);
  await see(
    `document.querySelector('.conversation-topbar .ct-title')?.textContent === ${JSON.stringify(name)}`,
    `${name}'s conversation`,
  );
};
const say = async (text) => {
  await click(".composer-input");
  await evaluate(`document.querySelector('.composer-input').focus()`);
  await send("Input.insertText", { text });
  for (const type of ["keyDown", "keyUp"]) {
    await send("Input.dispatchKeyEvent", {
      type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      ...(type === "keyDown" ? { text: "\r" } : {}),
    });
  }
};
const replies = () => evaluate(`document.body.innerText.split('Fixture reply.').length - 1`);
const sayAndWait = async (text) => {
  const before = await replies();
  await say(text);
  await waitFor(async () => (await replies()) > before, 30_000, `a reply to "${text}"`, 100);
};
/** The app's first-run guide can open over a conversation; it is not under test. */
const closeStartupGuide = async () => {
  await evaluate(`[...document.querySelectorAll('.startup-guide-dialog button')]
    .find((button) => button.textContent.trim() === 'Skip')?.click()`);
  await see(`!document.querySelector('.startup-guide-dialog')`, "no startup guide");
};
const screenshot = async (name) => {
  if (!evidence) return;
  await closeStartupGuide();
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, "base64"));
};
const results = [];
const record = (id) => {
  results.push(id);
  console.log(`PASS ${id}`);
};

let failed = false;
try {
  let target;
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(output);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      // The main window only: plugin views and the plugin launcher also run
      // pages with "index.html" in their URL.
      target = targets.find((entry) =>
        entry.type === "page" &&
        entry.url.includes("renderer/index.html") &&
        !entry.url.includes("surface="));
      return Boolean(target);
    } catch {
      return false;
    }
  }, 30_000, "desktop CDP target", 200);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await once(ws, "open");
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  };
  await send("Page.enable");

  await see(botRow("Chief"), "Chief in the sidebar", 60_000);
  record("TEAM-UI-chief-in-sidebar");

  await openBot("Chief");
  await see(`document.querySelector('.composer-input')`, "the composer");
  assert.equal(await evaluate(`Boolean(document.querySelector('.composer-mode'))`), false, "a bot has no mode picker");
  assert.match(await evaluate(`document.querySelector('.conversation-topbar').innerText`), /Team lead/);
  const gap = await evaluate(`document.querySelector('.ct-bot-role').getBoundingClientRect().left
    - document.querySelector('.conversation-topbar .ct-title').getBoundingClientRect().right`);
  assert.ok(gap >= 0 && gap < 24, `the role sits beside the name (gap ${gap}px)`);
  assert.equal(await evaluate(`Boolean(document.querySelector('.ct-title-trigger'))`), false, "a bot is not renamed here");
  record("TEAM-UI-bot-conversation-header");

  toolCalls.push({ name: "create_bot", args: { name: "Reviewer", role: "Reviews diffs", instructions: "Name the file." } });
  await sayAndWait("Create a reviewer bot.");
  await see(botRow("Reviewer"), "Reviewer in the sidebar");
  await screenshot("01-chief-created-reviewer");
  record("TEAM-UI-new-bot-appears-without-reload");

  await openBot("Reviewer");
  await sayAndWait("What is your role?");
  const system = requests.at(-1).messages.filter((message) => message.role === "system")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
  assert.match(system, /You are Reviewer, Reviews diffs/);
  record("TEAM-UI-new-bot-answers-as-itself");

  toolCalls.push({ name: "update_bot", args: { instructions: "Name the file and the line." } });
  await say("From now on also give the line.");
  await see(`document.querySelector('.permission-card')`, "the approval card");
  const card = await evaluate(`document.querySelector('.permission-card').innerText`);
  assert.match(card, /Let Reviewer have new standing instructions\?/);
  assert.match(card, /Name the file and the line\./);
  assert.doesNotMatch(card, /this session|this chat/i);
  await screenshot("02-instruction-approval");
  const before = await replies();
  await evaluate(`[...document.querySelectorAll('.permission-card button')].at(-1).click()`);
  await waitFor(async () => (await replies()) > before, 30_000, "the reply after approving", 100);
  record("TEAM-UI-instruction-change-approved-on-the-card");

  await evaluate(`document.querySelector('[data-nav="new-task"]').click()`);
  await delay(500);
  const rows = await evaluate(`[...document.querySelectorAll('[data-sidebar-session-row] .thread-item-title')].map((node) => node.textContent)`);
  assert.equal(rows.includes("Chief") || rows.includes("Reviewer"), false, `bot conversations stay out of Recent: ${rows}`);
  assert.equal(await evaluate(`Boolean(document.querySelector('.composer-mode'))`), true, "an ordinary task keeps its mode picker");
  await screenshot("03-new-task-beside-the-team");
  record("TEAM-UI-recent-has-no-bot-conversations");

  console.log(`\nteam UI E2E: ${results.length}/6 passed`);
} catch (error) {
  failed = true;
  try {
    console.log("page:", await evaluate(`location.href + ' | ' + document.body.innerText.slice(0, 600)`));
    console.log("targets:", JSON.stringify((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
      .map((entry) => `${entry.type} ${entry.url.split('/').slice(-2).join('/')}`)));
    await screenshot("failure");
  } catch {
    // The window may already be gone.
  }
  console.log(`FAIL after ${results.at(-1) ?? "launch"} — ${error?.stack || error}\n${output.slice(-3000)}`);
} finally {
  ws?.close();
  if (child.exitCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await Promise.race([exited, delay(15_000)]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  provider.closeAllConnections();
  await new Promise((resolve) => provider.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(failed ? 1 : 0);
