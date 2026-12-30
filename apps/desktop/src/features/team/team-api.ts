/**
 * Renderer API for the bot team. Thin wrappers over the `team:*` IPC surface
 * (apps/desktop/electron/main/ipc/team-ipc.ts); all rules live in host-core.
 */
import { IPC, type TeamBot } from "@pi-desktop/shared";
import { invoke } from "../../lib/api";

export const teamApi = {
  open: () => invoke<{ bots: TeamBot[] }>(IPC.invoke.teamOpen).then((res) => res.bots ?? []),

  listBots: () => invoke<{ bots: TeamBot[] }>(IPC.invoke.teamBotList).then((res) => res.bots ?? []),

  getBot: (botId: string) =>
    invoke<{ bot: TeamBot }>(IPC.invoke.teamBotGet, { botId }).then((res) => res.bot),

  openConversation: (botId: string) =>
    invoke<{ sessionId: string }>(IPC.invoke.teamConversationOpen, { botId }).then(
      (res) => res.sessionId,
    ),
};
