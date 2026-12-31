/**
 * Renderer API for the bot team. Thin wrappers over the `team:*` IPC surface
 * (apps/desktop/electron/main/ipc/team-ipc.ts); all rules live in host-core.
 */
import {
  IPC,
  type PiBotImportReport,
  type PiBotStoreStatus,
  type TeamBot,
  type TeamSettings,
  type TeamWork,
} from "@pi-desktop/shared";
import { invoke } from "../../lib/api";

export const teamApi = {
  open: () => invoke<{ bots: TeamBot[] }>(IPC.invoke.teamOpen).then((res) => res.bots ?? []),

  listBots: () => invoke<{ bots: TeamBot[] }>(IPC.invoke.teamBotList).then((res) => res.bots ?? []),

  getBot: (botId: string) =>
    invoke<{ bot: TeamBot }>(IPC.invoke.teamBotGet, { botId }).then((res) => res.bot),

  /** Create and update carry the user-only fields (preset, Main) with them. */
  createBot: (input: Record<string, unknown>) =>
    invoke<{ bot: TeamBot }>(IPC.invoke.teamBotCreate, input).then((res) => res.bot),

  updateBot: (botId: string, patch: Record<string, unknown>) =>
    invoke<{ bot: TeamBot }>(IPC.invoke.teamBotUpdate, { botId, patch }).then((res) => res.bot),

  deleteBot: (botId: string) =>
    invoke<{ ok: true }>(IPC.invoke.teamBotDelete, { botId }).then((res) => res.ok),

  openConversation: (botId: string) =>
    invoke<{ sessionId: string }>(IPC.invoke.teamConversationOpen, { botId }).then(
      (res) => res.sessionId,
    ),

  restoreBot: (botId: string) =>
    invoke<{ bot: TeamBot }>(IPC.invoke.teamBotRestore, { botId }).then((res) => res.bot),

  /** Irreversible: removes a deleted bot and all its conversations. */
  purgeBot: (botId: string) =>
    invoke<{ ok: true }>(IPC.invoke.teamBotPurge, { botId }).then((res) => res.ok),

  listDeletedBots: () =>
    invoke<{ bots: TeamBot[] }>(IPC.invoke.teamBotListDeleted).then((res) => res.bots ?? []),

  /** Work items for the conversation cards: one bot's, or the whole team's. */
  listWork: (botId?: string) =>
    invoke<{ work: TeamWork[] }>(IPC.invoke.teamWorkList, { botId }).then(
      (res) => res.work ?? [],
    ),

  /** The user cancels work the way a delegator does. */
  cancelWork: (workId: string, reason?: string) =>
    invoke<{ ok: true }>(IPC.invoke.teamWorkCancel, {
      workId,
      ...(reason ? { reason } : {}),
    }).then((res) => res.ok),

  getSettings: () =>
    invoke<{ settings: TeamSettings }>(IPC.invoke.teamSettingsGet).then((res) => res.settings),

  setSettings: (patch: { defaultModel?: string }) =>
    invoke<{ settings: TeamSettings }>(IPC.invoke.teamSettingsSet, patch).then(
      (res) => res.settings,
    ),

  /** What the onboarding import card shows: plugin records left to import. */
  piBotStoreStatus: () =>
    invoke<{ status: PiBotStoreStatus }>(IPC.invoke.teamImportPiBotStoreStatus).then(
      (res) => res.status,
    ),

  importPiBotStore: () =>
    invoke<{ report: PiBotImportReport }>(IPC.invoke.teamImportPiBotStore).then(
      (res) => res.report,
    ),

  dismissPiBotStore: () =>
    invoke<{ ok: true }>(IPC.invoke.teamImportPiBotStoreDismiss).then((res) => res.ok),
};

