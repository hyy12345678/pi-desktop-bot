/**
 * Live synchronization for the bot team roster: initial `team.open` at startup
 * and a refresh on every `IPC.event.teamChanged` (host-core emits it after any
 * write, including writes made by bots through their team tools).
 */
import { IPC } from "@pi-desktop/shared";
import { useTeamStore } from "./team-store";

export function startTeamSync(): () => void {
  void useTeamStore.getState().refreshBots();
  const offTeam = window.piDesktop?.on
    ? window.piDesktop.on(IPC.event.teamChanged, () => {
        void useTeamStore.getState().refreshBots();
      })
    : () => undefined;

  return () => {
    offTeam();
  };
}
