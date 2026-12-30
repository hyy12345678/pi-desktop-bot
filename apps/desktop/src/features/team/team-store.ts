/**
 * Renderer state for the bot team roster. The sidebar section and bot
 * conversation header read from here; `team-sync.ts` keeps it fresh.
 */
import { create } from "zustand";
import type { TeamBot } from "@pi-desktop/shared";
import { teamApi } from "./team-api";

let refreshSeq = 0;

type TeamStoreState = {
  bots: TeamBot[];
  /** True once `team.open` has answered at least once, even with no bots. */
  loaded: boolean;

  refreshBots: () => Promise<void>;
  botById: (botId: string | null | undefined) => TeamBot | undefined;
};

export const useTeamStore = create<TeamStoreState>((set, get) => ({
  bots: [],
  loaded: false,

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

  botById: (botId) => {
    if (!botId) return undefined;
    return get().bots.find((bot) => bot.id === botId);
  },
}));
