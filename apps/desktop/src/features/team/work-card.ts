/**
 * The transcript work cards (docs/design/bot-team/03-features.md §4.2): a
 * team session message is joined to the work item it belongs to, so both
 * conversations show live state — "W12 · Working · From Chief" in the
 * worker's, "Completion report · W12 · From Coder" in the delegator's.
 */
import type { SessionMessageOrigin, TeamWork } from "@pi-desktop/shared";

/**
 * The work a session message belongs to. A task message rides the work's own
 * collaboration message; a completion receipt points back at the task it
 * reports on, either directly or through its first completion source.
 */
export function workOfMessage(
  origin: SessionMessageOrigin,
  works: readonly TeamWork[],
): TeamWork | undefined {
  const messageId = origin.kind === "completion"
    ? origin.replyToMessageId ?? origin.completionSources?.[0]?.replyToMessageId
    : origin.messageId;
  if (!messageId) return undefined;
  return works.find((work) => work.messageId === messageId);
}

/** The i18n key of one work state's label, reusing the collaboration set. */
export function workStateKey(state: string): string {
  switch (state) {
    case "queued":
      return "sessionCollaboration.statusQueued";
    case "running":
      return "sessionCollaboration.statusRunning";
    case "waiting":
      return "sessionCollaboration.statusWaiting";
    case "completed":
      return "sessionCollaboration.statusCompleted";
    case "failed":
      return "sessionCollaboration.statusFailed";
    case "cancelled":
      return "sessionCollaboration.statusCancelled";
    default:
      return "sessionCollaboration.statusUnknown";
  }
}
