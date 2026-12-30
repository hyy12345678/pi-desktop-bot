/** Team membership of a session (docs/design/bot-team/02-architecture.md §3.3). */
export type SessionTeamBinding = {
  botId: string;
  /** Set for a bot's session inside a group; absent for its private conversation. */
  groupId?: string;
  /** 1-based index of this part within the conversation. */
  part: number;
  state: "active" | "archived";
};

/**
 * A team bot as the renderer sees it. Mirrors host-core's serde `Bot` wire
 * shape (crates/host-core/src/team/bots.rs, camelCase). Optional fields are
 * absent when unset, matching `skip_serializing_if = "Option::is_none"`.
 */
export type TeamBot = {
  id: string;
  name: string;
  role: string;
  color?: string;
  instructions: string;
  isMain: boolean;
  /**
   * True only for the team's lead (the Chief the team was created with, or
   * the first Main Bot adopted for pre-lead profiles). The lead cannot be
   * deleted or demoted, so the team always has a working lead.
   */
  isLead: boolean;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: string;
  permissionMode: string;
  projectPath?: string;
  section?: string;
  revision: number;
  /** Id of the bot's current conversation session, when one exists. */
  sessionId?: string;
  /** Epoch milliseconds, as serialized by host-core. */
  createdAt: number;
  updatedAt: number;
};

/** Team tools offered in a bot's conversation. host-core resolves the caller. */
export const TEAM_TOOL_NAMES = ["list_bots", "create_bot", "update_bot"] as const;
export type TeamToolName = (typeof TEAM_TOOL_NAMES)[number];

/**
 * Team-wide settings (docs/design/bot-team/03-features.md §2.2). Mirrors
 * host-core's serde `TeamSettings` wire shape.
 */
export type TeamSettings = {
  /** `providerId/modelId` a new bot gets when its creator names none. */
  defaultModel?: string;
};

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

/**
 * What the onboarding's import card needs to know about the PI Bot plugin
 * prototype store (docs/design/bot-team/03-features.md §1.4). Mirrors
 * host-core's serde `PiBotStoreStatus` wire shape.
 */
export type PiBotStoreStatus = {
  /** A plugin store file exists at all. */
  available: boolean;
  /** Records whose session is live and not yet a bot's part. */
  importable: number;
  /** The user imported or dismissed the card; it never shows again. */
  dismissed: boolean;
};

/** One imported plugin bot. Mirrors host-core's serde `ImportedBot`. */
export type ImportedPiBot = {
  id: string;
  name: string;
};

/** One record that was not imported. `reason` is a stable machine value. */
export type SkippedPiBot = {
  name: string;
  reason:
    | "duplicate"
    | "already-imported"
    | "session-gone"
    | "name-taken"
    | "invalid"
    | "limit";
};

/** What `team.import.piBotStore` did. Mirrors host-core's serde report. */
export type PiBotImportReport = {
  imported: ImportedPiBot[];
  skipped: SkippedPiBot[];
};
