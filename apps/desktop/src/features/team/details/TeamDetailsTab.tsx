/**
 * Store-backed container for the bot details tab: resolves the bot from the
 * team roster, reads the conversation's run state, and forwards the user to
 * Team settings, where the profile is edited.
 */
import { useCallback } from "react";
import { useAppStore } from "../../../stores/app-store";
import { useTeamStore } from "../team-store";
import { BotDetailsPanel, type BotStatus } from "./BotDetailsPanel";

export function TeamDetailsTab({ botId }: { botId: string }) {
  const bot = useTeamStore((state) =>
    state.bots.find((candidate) => candidate.id === botId),
  );
  const running = useAppStore((state) =>
    bot?.sessionId ? state.runningSessions[bot.sessionId] === true : false,
  );
  const setSettingsTab = useAppStore((state) => state.setSettingsTab);

  const onEdit = useCallback(() => setSettingsTab("team"), [setSettingsTab]);

  return (
    <BotDetailsPanel
      bot={bot ?? null}
      status={(running ? "working" : "idle") satisfies BotStatus}
      onEdit={onEdit}
    />
  );
}
