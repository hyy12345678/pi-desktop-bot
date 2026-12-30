import type { SessionSummary, TeamBot } from "@pi-desktop/shared";
import { useTeamStore } from "./team-store";

/** The bot a session belongs to, once the team has loaded. */
export function useTeamBot(session: Pick<SessionSummary, "team"> | null | undefined): TeamBot | null {
  const botId = session?.team?.botId;
  return useTeamStore((state) => state.bots.find((bot) => bot.id === botId) ?? null);
}
