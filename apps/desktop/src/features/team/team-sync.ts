/**
 * Live synchronization for the bot team roster: initial `team.open` at startup,
 * a refresh on every `IPC.event.teamChanged` (host-core emits it after any
 * write, including writes made by bots through their team tools), and a reload
 * when the host comes back, so a failed first load does not stick.
 *
 * The work list rides the same triggers plus turn boundaries: work state is
 * derived from collaboration message status, which only changes when a turn
 * starts or settles somewhere.
 */
import { IPC } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { useTeamStore } from "./team-store";

export function startTeamSync(): () => void {
  void useTeamStore.getState().refreshBots();
  void useTeamStore.getState().refreshWorks();
  const offTeam = window.piDesktop?.on
    ? window.piDesktop.on(IPC.event.teamChanged, () => {
        void useTeamStore.getState().refreshBots();
        void useTeamStore.getState().refreshWorks();
      })
    : () => undefined;
  // A sidecar coming back says nothing about the team; only the host owns it.
  const offHost = api.onHostStatus((status) => {
    if (status.ok && status.component !== "sidecar") {
      void useTeamStore.getState().refreshBots();
      void useTeamStore.getState().refreshWorks();
    }
  });
  // Every work transition — queued to running to settled — happens at a turn
  // boundary of some session, so watching the running map keeps the cards
  // live without a poll.
  const offRuns = useAppStore.subscribe((state, previous) => {
    if (state.runningSessions !== previous.runningSessions) {
      void useTeamStore.getState().refreshWorks();
    }
  });

  return () => {
    offTeam();
    offHost();
    offRuns();
  };
}
