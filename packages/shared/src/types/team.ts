/** Team membership of a session (docs/design/bot-team/02-architecture.md §3.3). */
export type SessionTeamBinding = {
  botId: string;
  /** Set for a bot's session inside a group; absent for its private conversation. */
  groupId?: string;
  /** 1-based index of this part within the conversation. */
  part: number;
  state: "active" | "archived";
};

/** Team tools offered in a bot's conversation. host-core resolves the caller. */
export const TEAM_TOOL_NAMES = ["list_bots", "create_bot", "update_bot"] as const;
export type TeamToolName = (typeof TEAM_TOOL_NAMES)[number];

/**
 * What a bot is told about itself, assembled by host-core
 * (`team.context.forSession`). The runtime renders it as a system section.
 */
export type TeamContext = {
  bot: {
    id: string;
    name: string;
    role: string;
    isMain: boolean;
    instructions: string;
  };
  roster: Array<{ name: string; role: string; isMain: boolean }>;
};
