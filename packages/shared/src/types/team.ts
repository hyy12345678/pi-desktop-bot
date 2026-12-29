/** Team membership of a session (docs/design/bot-team/02-architecture.md §3.3). */
export type SessionTeamBinding = {
  botId: string;
  /** Set for a bot's session inside a group; absent for its private conversation. */
  groupId?: string;
  /** 1-based index of this part within the conversation. */
  part: number;
  state: "active" | "archived";
};
