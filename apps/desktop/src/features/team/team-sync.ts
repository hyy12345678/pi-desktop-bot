/**
 * Live synchronization for the bot team roster: initial `team.open` at startup,
 * a refresh on every `IPC.event.teamChanged` (host-core emits it after any
 * write, including writes made by bots through their team tools), and a reload
 * when the host comes back, so a failed first load does not stick.
 */
import { IPC } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useTeamStore } from "./team-store";

export function startTeamSync(): () => void {
  void useTeamStore.getState().refreshBots();
  const offTeam = window.piDesktop?.on
    ? window.piDesktop.on(IPC.event.teamChanged, () => {
        void useTeamStore.getState().refreshBots();
      })
    : () => undefined;
  // A sidecar coming back says nothing about the team; only the host owns it.
  const offHost = api.onHostStatus((status) => {
    if (status.ok && status.component !== "sidecar") {
      void useTeamStore.getState().refreshBots();
    }
  });

  return () => {
    offTeam();
    offHost();
  };
}
