import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createTeamDeliveryService } = await import("../electron/main/services/team-delivery.ts");
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test("wakes every deliverable task through the collaboration dispatcher", async () => {
  const host = { async call(method, params) {
    assert.equal(method, "team.work.deliverable");
    assert.deepEqual(params, {});
    return { deliveries: [
      { messageId: "task-1", sessionId: "reviewer-part", content: "Review the diff.", notes: 0 },
      { messageId: "task-2", sessionId: "coder-part", content: "Fix the leak.", notes: 2 },
    ] };
  } };
  const dispatched = [];
  await createTeamDeliveryService({
    getHost: () => host,
    deliverTeam: async list => { dispatched.push(...list); },
    isQuitting: () => false,
    log: assert.fail,
  }).deliver();
  assert.deepEqual(dispatched.map(d => d.messageId), ["task-1", "task-2"]);
});

test("a team change that lands mid-delivery is picked up by the same pass", async () => {
  const answers = [
    { deliveries: [{ messageId: "task-1", sessionId: "s1", content: "First.", notes: 0 }] },
    { deliveries: [{ messageId: "task-2", sessionId: "s2", content: "Second.", notes: 0 }] },
    { deliveries: [] },
  ];
  let pulls = 0;
  const host = { async call() {
    return answers[Math.min(pulls++, answers.length - 1)];
  } };
  const dispatched = [];
  let late;
  const delivery = createTeamDeliveryService({
    getHost: () => host,
    // The dispatcher starts turns, and those turns' tool calls emit
    // team.changed; the notification handler never awaits deliver(), so the
    // fake mirrors that with a floating promise.
    deliverTeam: async list => {
      dispatched.push(...list);
      if (dispatched.length === 1) late = delivery.deliver();
    },
    isQuitting: () => false,
    log: assert.fail,
  });
  await delivery.deliver();
  await late;
  assert.deepEqual(dispatched.map(d => d.messageId), ["task-1", "task-2"]);
  assert.equal(pulls >= 2, true, "the dirty flag forces a second pull");
});

test("a failing pull logs instead of throwing and the next one delivers", async () => {
  const host = { async call() { throw new Error("HOST_UNAVAILABLE: host is restarting"); } };
  const logged = [];
  const dispatched = [];
  const delivery = createTeamDeliveryService({
    getHost: () => host,
    deliverTeam: async list => { dispatched.push(...list); },
    isQuitting: () => false,
    log: (message, meta) => logged.push([message, meta]),
  });
  await delivery.deliver();
  assert.equal(dispatched.length, 0);
  assert.equal(logged.length, 1);
  assert.match(logged[0][0], /delivery failed/);

  host.call = async () => ({ deliveries: [{ messageId: "task-1", sessionId: "s1", content: "After restart.", notes: 0 }] });
  await delivery.deliver();
  assert.deepEqual(dispatched.map(d => d.messageId), ["task-1"]);
});

test("quits and missing hosts pull nothing", async () => {
  let pulls = 0;
  const host = { async call() { pulls += 1; return { deliveries: [] }; } };
  await createTeamDeliveryService({
    getHost: () => host, deliverTeam: async () => {}, isQuitting: () => true, log: assert.fail,
  }).deliver();
  await createTeamDeliveryService({
    getHost: () => null, deliverTeam: async () => {}, isQuitting: () => false, log: assert.fail,
  }).deliver();
  assert.equal(pulls, 0);
});

test("concurrent triggers share one in-flight pass", async () => {
  let pulls = 0, inFlight = 0, maxInFlight = 0;
  const host = { async call() {
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    await pause(20);
    inFlight -= 1; pulls += 1;
    return { deliveries: [] };
  } };
  const delivery = createTeamDeliveryService({
    getHost: () => host,
    deliverTeam: async () => { await pause(10); },
    isQuitting: () => false,
    log: assert.fail,
  });
  await Promise.all([delivery.deliver(), delivery.deliver(), delivery.deliver()]);
  await pause(80);
  assert.equal(maxInFlight, 1, "pulls never overlap");
  assert.ok(pulls <= 3, `three coalesced triggers caused at most a re-pull per change (${pulls})`);
});
