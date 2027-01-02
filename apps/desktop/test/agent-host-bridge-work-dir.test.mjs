import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createAgentHostBridge, DESKTOP_PRINCIPAL } = await import(
  "../electron/main/agent-host-bridge.ts"
);
const { IPC } = await import("@pi-desktop/shared");

/**
 * Delegated team work names a per-turn file root (02 §7.3). The bridge looks
 * the work item up by the session message the turn rides and forwards its
 * `work_dir` as `workspaceRoot` to the prompt handler, so the queue and a
 * restart lose nothing (the folder lives in the work row, not the queue
 * record). These tests pin that injection on the runtime port.
 */
function fixture({ workDir, failLookup = false }) {
  const prompts = [];
  const logs = [];
  const host = {
    async call(method, params) {
      if (method === "session.get") {
        return {
          session: {
            id: "s1",
            title: "S1",
            mode: "agent",
            permissionMode: "ask",
            createdAt: "2026-09-18T10:00:00.000Z",
            updatedAt: "2026-09-18T10:00:00.000Z",
          },
        };
      }
      if (method === "permissions.pending") return { requests: [] };
      if (method === "session.queueList") return { entries: [] };
      if (method === "session.queuePush") return {};
      if (method === "session.queueRemove") return { removed: true };
      if (method === "session.queuePrioritize") return {};
      if (method === "session.queueReorder") return { moved: true };
      if (method === "session.queueSteerAttempt") return { updated: true };
      if (method === "team.work.forMessage") {
        if (failLookup) throw new Error("TEAM_UNAVAILABLE: the team schema is newer");
        return { workDir: workDir ?? null };
      }
      throw new Error(`unexpected host call: ${method}`);
    },
  };
  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    isSessionBusy: () => false,
    log: (level, message) => logs.push({ level, message }),
    async invoke(channel, [request]) {
      prompts.push({ channel, request });
      return { accepted: true, turnId: `runtime-${prompts.length}` };
    },
  });
  return { bridge, prompts, logs };
}

const start = (bridge, input) =>
  bridge.agentHost.startTurn(DESKTOP_PRINCIPAL, {
    sessionId: "s1",
    input,
    context: { requestId: "req-1" },
  });

test("a delivery with a work_dir forwards it as the prompt's workspace root", async () => {
  const { bridge, prompts } = fixture({ workDir: "/work/repo" });
  await start(bridge, { text: "Read the parser.", sessionMessageId: "delivery-1" });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].request.workspaceRoot, "/work/repo");
  assert.equal(prompts[0].request.sessionMessageId, "delivery-1");
});

test("a delivery without a work item, or with none attached, keeps its own folder", async () => {
  const ordinary = fixture({ workDir: null });
  await start(ordinary.bridge, { text: "Read anything.", sessionMessageId: "delivery-2" });
  assert.equal(ordinary.prompts[0].request.workspaceRoot, undefined);

  // A prompt that rides no session message never asks the team at all.
  const plain = fixture({ workDir: "/should-not-be-asked" });
  await start(plain.bridge, { text: "Hello." });
  assert.equal(plain.prompts[0].request.workspaceRoot, undefined);
});

test("a team that reports itself unavailable never takes the delivery down", async () => {
  const { bridge, prompts, logs } = fixture({ failLookup: true });
  await start(bridge, { text: "Read the parser.", sessionMessageId: "delivery-3" });
  assert.equal(prompts.length, 1, "the turn started without the folder");
  assert.equal(prompts[0].request.workspaceRoot, undefined);
  assert.ok(logs.some((entry) => entry.level === "warn" && /work-dir lookup failed/.test(entry.message)));
});
