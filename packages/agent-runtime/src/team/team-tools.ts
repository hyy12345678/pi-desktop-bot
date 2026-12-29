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
