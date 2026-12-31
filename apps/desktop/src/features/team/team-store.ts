/**
 * Renderer state for the bot team roster. The sidebar section and bot
 * conversation header read from here; `team-sync.ts` keeps it fresh.
 */
import { create } from "zustand";
import type { TeamBot, TeamWork } from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import { teamApi } from "./team-api";

let refreshSeq = 0;
let worksSeq = 0;
/** How many work items the transcript cards and lists keep in memory. */
const MAX_WORKS = 200;

/** What the Team settings page should open its editor on. */
export type TeamEditorTarget = { kind: "new" } | { kind: "bot"; botId: string };

type TeamStoreState = {
  bots: TeamBot[];
  /** True once `team.open` has answered at least once, even with no bots. */
  loaded: boolean;
  /**
   * The team's recent work, newest first: what the transcript work cards and
   * the work lists read. Refreshed on team changes and turn boundaries.
   */
  works: TeamWork[];
  /**
   * A one-shot editor request from another surface (the sidebar's "+" and
   * context menu, the New bot shortcut). The settings page consumes and
   * clears it when it opens its editor.
   */
  pendingEditor: TeamEditorTarget | null;

  refreshBots: () => Promise<void>;
  refreshWorks: () => Promise<void>;
  /** The work a session message belongs to, by the message it rides. */
  workByMessage: (messageId: string | undefined) => TeamWork | undefined;
  botById: (botId: string | null | undefined) => TeamBot | undefined;
  /** Open a bot's conversation: list it, then select it. Shared by the
   * sidebar rows and the Open team shortcut. */
  openBot: (botId: string) => Promise<void>;
  /** Open Team settings with the editor on a new bot or a given one. */
  openTeamEditor: (target: TeamEditorTarget) => void;
  /** The settings page took the request; it must not open twice. */
  clearPendingEditor: () => void;
  /** Soft-delete a bot, keeping the host's rules (the lead is refused). */
  deleteBot: (botId: string) => Promise<void>;
};

export const useTeamStore = create<TeamStoreState>((set, get) => ({
  bots: [],
  loaded: false,
  works: [],
  pendingEditor: null,

  refreshBots: async () => {
    const seq = ++refreshSeq;
    try {
      const bots = await teamApi.open();
      if (seq !== refreshSeq) return;
      set({ bots, loaded: true });
    } catch {
      // Preserve the existing roster on transient IPC failure; never wipe.
    }
  },

  refreshWorks: async () => {
    const seq = ++worksSeq;
    try {
      const works = await teamApi.listWork();
      if (seq !== worksSeq) return;
      set({ works: works.slice(0, MAX_WORKS) });
    } catch {
      // Cards keep the last known state on transient IPC failure.
    }
  },

  workByMessage: (messageId) => {
    if (!messageId) return undefined;
    return get().works.find((work) => work.messageId === messageId);
  },

  botById: (botId) => {
    if (!botId) return undefined;
    return get().bots.find((bot) => bot.id === botId);
  },

  openBot: async (botId) => {
    try {
      const sessionId = await teamApi.openConversation(botId);
      await useAppStore.getState().refreshSessions();
      useAppStore.getState().selectSession(sessionId);
    } catch (error) {
      useAppStore.getState().showToast(
        error instanceof Error ? error.message : String(error),
        { variant: "error" },
      );
    }
  },

  openTeamEditor: (target) => {
    set({ pendingEditor: target });
    useAppStore.getState().setSettingsTab("team");
  },

  clearPendingEditor: () => {
    set({ pendingEditor: null });
  },

  deleteBot: async (botId) => {
    try {
      await teamApi.deleteBot(botId);
      await get().refreshBots();
    } catch (error) {
      useAppStore.getState().showToast(
        error instanceof Error ? error.message : String(error),
        { variant: "error" },
      );
    }
  },
}));
