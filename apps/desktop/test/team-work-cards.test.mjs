import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { workOfMessage, workStateKey } = await import("../src/features/team/work-card.ts");

/** Types are stripped, so the module runs without the shared package. */
const work = (id, messageId) => ({
  id,
  messageId,
  toBotId: "bot-2",
  toBot: "Reviewer",
  title: "Review the parser",
  brief: "Check it.",
  state: "running",
  createdAt: 1,
});
const works = [work("W1", "msg-a"), { ...work("W2", "msg-b"), state: "completed" }];

test("a task message joins its work by the message it rides", () => {
  const found = workOfMessage(
    { messageId: "msg-a", sourceSessionId: "s1", sourceTitle: "Chief", targetSessionId: "s2", kind: "task" },
    works,
  );
  assert.equal(found?.id, "W1");
  assert.equal(workOfMessage(
    { messageId: "msg-x", sourceSessionId: "s1", sourceTitle: "Chief", targetSessionId: "s2", kind: "task" },
    works,
  ), undefined);
});

test("a completion receipt joins by the task it reports on", () => {
  const singleton = workOfMessage(
    { messageId: "receipt-1", sourceSessionId: "s2", sourceTitle: "Reviewer", targetSessionId: "s1",
      kind: "completion", replyToMessageId: "msg-b" },
    works,
  );
  assert.equal(singleton?.id, "W2", "the receipt points back at the settled work");
  const batched = workOfMessage(
    { messageId: "receipt-2", sourceSessionId: "s2", sourceTitle: "Reviewer", targetSessionId: "s1",
      kind: "completion",
      completionSources: [{ messageId: "receipt-2", sourceSessionId: "s2", sourceTitle: "Reviewer", replyToMessageId: "msg-a" }] },
    works,
  );
  assert.equal(batched?.id, "W1", "a frozen batch carries the source in its first completion source");
  // A receipt without a source pointer cannot be joined.
  assert.equal(workOfMessage(
    { messageId: "receipt-3", sourceSessionId: "s2", sourceTitle: "Reviewer", targetSessionId: "s1", kind: "completion" },
    works,
  ), undefined);
});

test("every work state maps to a label key", () => {
  assert.equal(workStateKey("queued"), "sessionCollaboration.statusQueued");
  assert.equal(workStateKey("running"), "sessionCollaboration.statusRunning");
  assert.equal(workStateKey("waiting"), "sessionCollaboration.statusWaiting");
  assert.equal(workStateKey("completed"), "sessionCollaboration.statusCompleted");
  assert.equal(workStateKey("failed"), "sessionCollaboration.statusFailed");
  assert.equal(workStateKey("cancelled"), "sessionCollaboration.statusCancelled");
  assert.equal(workStateKey("surprise"), "sessionCollaboration.statusUnknown");
});
