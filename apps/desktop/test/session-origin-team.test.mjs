import assert from "node:assert/strict";
import test from "node:test";

/**
 * `session-origin.ts` imports `@pi-desktop/shared` for a type only, so the
 * module loads plain under node; the filter logic itself is pure.
 */
const { isAutomationSession, isTeamSession, listableSessions } = await import(
  "../src/lib/session-origin.ts"
);

const ordinary = { id: "s1", title: "Ordinary" };
const scheduled = { id: "s2", scheduledRun: true };
const teamBot = { id: "s3", team: { botId: "bot_1", part: 1, state: "active" } };
const archivedTeamBot = { id: "s4", team: { botId: "bot_1", part: 1, state: "archived" } };

test("isTeamSession follows the host-derived team binding", () => {
  assert.equal(isTeamSession(null), false);
  assert.equal(isTeamSession({}), false);
  assert.equal(isTeamSession({ team: null }), false);
  assert.equal(isTeamSession(ordinary), false);
  assert.equal(isTeamSession(scheduled), false);
  assert.equal(isTeamSession(teamBot), true);
  assert.equal(isTeamSession(archivedTeamBot), true);
});

test("isAutomationSession keeps its existing semantics", () => {
  assert.equal(isAutomationSession(ordinary), false);
  assert.equal(isAutomationSession(scheduled), true);
  assert.equal(isAutomationSession(teamBot), false);
});

test("listableSessions drops team conversations alongside automation ones", () => {
  assert.deepEqual(listableSessions([]), []);
  assert.deepEqual(listableSessions([ordinary]), [ordinary]);
  assert.deepEqual(listableSessions([scheduled, ordinary]), [ordinary]);
  assert.deepEqual(listableSessions([teamBot, ordinary, archivedTeamBot]), [ordinary]);
  assert.deepEqual(listableSessions([ordinary, teamBot, scheduled]), [ordinary]);
});
