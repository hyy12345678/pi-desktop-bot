/**
 * Team tools. They are core tools in a bot's conversation, so the model never
 * has to search for them. host-core resolves the caller from the session and
 * checks every right; these definitions only describe the arguments.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { TEAM_TOOL_NAMES, type TeamToolName } from "@pi-desktop/shared";
import { Type } from "typebox";
import type { RuntimeHost } from "../host-client.js";

const names: ReadonlySet<string> = new Set(TEAM_TOOL_NAMES);

export function isTeamToolName(name: string): boolean {
  return names.has(name);
}

const model = Type.String({
  description:
    "Model key as providerId/modelId. Leave out to use the app default. An unknown key fails with the list of valid keys.",
});
const thinking = Type.String({ description: "Thinking level, for example off, low, medium or high." });
const folder = Type.String({
  description: "Path of a project the user has already opened. An unknown path fails with the list of valid ones.",
});
const section = Type.String({ description: "Sidebar group label for the bot." });
const instructions = Type.String({
  maxLength: 8_000,
  description: "Standing instructions: what the bot does and how it works.",
});

const definitions: Record<TeamToolName, Pick<AgentTool, "label" | "description" | "parameters">> = {
  list_bots: {
    label: "List Bots",
    description: "List the bots in the user's team with role, model, folder and whether they are working.",
    parameters: Type.Object({}, { additionalProperties: false }),
  },
  create_bot: {
    label: "Create Bot",
    description:
      "Create a bot with its own continuing conversation. Main Bots only. The new bot asks the user before every action.",
    parameters: Type.Object(
      {
        name: Type.String({ maxLength: 48, description: "Unique short name." }),
        role: Type.String({ maxLength: 80, description: "One line saying what the bot is for." }),
        instructions: Type.Optional(instructions),
        model: Type.Optional(model),
        thinking: Type.Optional(thinking),
        folder: Type.Optional(folder),
        section: Type.Optional(section),
      },
      { additionalProperties: false },
    ),
  },
  update_bot: {
    label: "Update Bot",
    description:
      "Change a bot's profile. Leave out `bot` to edit yourself; editing another bot or any folder needs a Main Bot. New instructions wait for the user's approval. Changes apply from the bot's next turn. An empty string clears model, folder or section.",
    parameters: Type.Object(
      {
        bot: Type.Optional(Type.String({ description: "Name of the bot to change. Leave out for yourself." })),
        name: Type.Optional(Type.String({ maxLength: 48 })),
        role: Type.Optional(Type.String({ maxLength: 80 })),
        instructions: Type.Optional(instructions),
        model: Type.Optional(model),
        thinking: Type.Optional(thinking),
        folder: Type.Optional(folder),
        section: Type.Optional(section),
      },
      { additionalProperties: false },
    ),
  },
  delegate_work: {
    label: "Delegate Work",
    description:
      "Create work for another bot: it is woken with the brief as its next turn, and the result returns to you exactly once when the work settles. Queues behind the target's current turn. A brief that has already returned the same outcome three times asks the user before it runs again.",
    parameters: Type.Object(
      {
        to: Type.String({ description: "Name of the bot that does the work." }),
        title: Type.String({ maxLength: 80, description: "One line naming the work." }),
        brief: Type.String({
          maxLength: 16_000,
          description: "Self-contained instructions for the working bot, including where its result should go.",
        }),
        work_dir: Type.Optional(
          Type.String({
            description:
              "A project folder from your access set that the worker's file tools run in for this one task. Omit to let it work in its own folder. A folder outside your access set asks the user.",
          }),
        ),
        request_id: Type.Optional(
          Type.String({
            maxLength: 120,
            description: "Your idempotency key: a retry with the same id returns the same work instead of creating a second one.",
          }),
        ),
        follow_up_to: Type.Optional(
          Type.String({ maxLength: 120, description: "Work id this continues, for tracing a chain." }),
        ),
        notify: Type.Optional(
          Type.Boolean({ description: "False means no completion turn comes back; check with list_work instead." }),
        ),
      },
      { additionalProperties: false },
    ),
  },
  ask_back: {
    label: "Ask Back",
    description:
      "Ask your delegator a question about work you hold. The work waits until they answer; the question wakes them once.",
    parameters: Type.Object(
      {
        work_id: Type.String({ description: "Id of the work you hold." }),
        question: Type.String({ maxLength: 16_000, description: "The question, self-contained." }),
      },
      { additionalProperties: false },
    ),
  },
  answer_work: {
    label: "Answer Work",
    description:
      "Answer a worker's ask_back on work you delegated. Their work leaves waiting and they are woken with your answer.",
    parameters: Type.Object(
      {
        work_id: Type.String({ description: "Id of the waiting work." }),
        answer: Type.String({ maxLength: 16_000, description: "The answer they need to continue." }),
      },
      { additionalProperties: false },
    ),
  },
  cancel_work: {
    label: "Cancel Work",
    description:
      "Cancel work you delegated (or, as a Main Bot, any work). Settles cancelled without waking a worker that has not started.",
    parameters: Type.Object(
      {
        work_id: Type.String({ description: "Id of the work to cancel." }),
        reason: Type.Optional(Type.String({ maxLength: 2_000, description: "Why it is cancelled." })),
      },
      { additionalProperties: false },
    ),
  },
  note_bot: {
    label: "Note Bot",
    description:
      "Send a silent note that rides the target's next turn input. It never wakes an idle bot and expects no reply.",
    parameters: Type.Object(
      {
        to: Type.String({ description: "Name of the bot to note." }),
        text: Type.String({ maxLength: 16_000, description: "The note, self-contained." }),
      },
      { additionalProperties: false },
    ),
  },
  list_work: {
    label: "List Work",
    description:
      "Open and recent work: what you delegated and what you hold. Scope team (Main Bots only) lists everyone's.",
    parameters: Type.Object(
      {
        scope: Type.Optional(Type.String({ description: "mine (default) or team." })),
      },
      { additionalProperties: false },
    ),
  },
  stop_bot: {
    label: "Stop Bot",
    description:
      "Stop a bot's current turn and cancel its queued team work. Leave out `bot` to stop yourself. Only the bot itself or a Main Bot can stop a bot.",
    parameters: Type.Object(
      {
        bot: Type.Optional(Type.String({ description: "Name of the bot to stop. Leave out for yourself." })),
      },
      { additionalProperties: false },
    ),
  },
};

export type TeamToolsOptions = {
  host: RuntimeHost;
  sessionId: string;
  turnId: () => string | undefined;
};

export function buildTeamTools(options: TeamToolsOptions): AgentTool[] {
  return TEAM_TOOL_NAMES.map((name) => ({
    name,
    ...definitions[name],
    executionMode: "sequential" as const,
    execute: async (toolCallId: string, args: unknown, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      const call = { sessionId: options.sessionId, toolCallId, toolName: name };
      // host-core may be waiting on an approval card; stopping withdraws it.
      const withdraw = () => void options.host.call("tools.abort", call).catch(() => undefined);
      signal?.addEventListener("abort", withdraw, { once: true });
      try {
        // A refusal rejects, which pi reports to the model as a tool error.
        const result = await options.host.call("team.tools.execute", {
          ...call,
          turnId: options.turnId(),
          args: args ?? {},
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
      } finally {
        signal?.removeEventListener("abort", withdraw);
      }
    },
  }));
}
