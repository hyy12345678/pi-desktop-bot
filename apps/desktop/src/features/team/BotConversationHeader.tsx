/**
 * Header for a team bot's conversation: color dot, name, role, model (the app
 * default when the bot carries none), and a run-state dot. Rendered by
 * ChatSurface when the active session carries a `team` binding; the bot
 * details come from the team store.
 */
import { useTranslation } from "react-i18next";
import { useAppStore } from "../../stores/app-store";
import { useTeamStore } from "./team-store";
import { cx, TooltipButton } from "../../components/ui";
import { IconInfo } from "../../components/icons";

export function BotConversationHeader({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const session = useAppStore((state) =>
    state.sessions.find((candidate) => candidate.id === sessionId),
  );
  const running = useAppStore((state) => state.runningSessions[sessionId] === true);
  const openTeamTab = useAppStore((state) => state.openTeamTab);
  const bot = useTeamStore((state) => state.botById(session?.team?.botId));

  const modelLabel = bot?.providerId
    ? `${bot.providerId}${bot.modelId ? ` / ${bot.modelId}` : ""}`
    : t("team.defaultModel");

  if (!session?.team) return null;

  return (
    <header
      className={cx("bot-conversation-header", running && "is-working")}
      data-testid="bot-conversation-header"
      data-bot-id={session.team.botId}
      data-state={running ? "working" : "idle"}
    >
      {bot?.color ? (
        <span
          className="bot-conversation-header-color"
          aria-hidden
          style={{ backgroundColor: bot.color }}
        />
      ) : null}
      <span className="bot-conversation-header-name">
        {bot?.name ?? t("team.unknownBot")}
      </span>
      <span className="bot-conversation-header-role">{bot?.role}</span>
      <span className="bot-conversation-header-model">{modelLabel}</span>
      <span
        className={cx("bot-conversation-header-state", running ? "is-working" : "is-idle")}
        aria-hidden
      />
      <span className="sr-only">
        {running ? t("team.statusWorking") : t("team.statusIdle")}
      </span>
      <TooltipButton
        type="button"
        className="bot-conversation-header-details"
        tooltip={t("team.detailsTitle")}
        ariaLabel={t("team.detailsTitle")}
        onClick={() => bot && openTeamTab(bot.id, bot.name)}
      >
        <IconInfo size={13} />
      </TooltipButton>
    </header>
  );
}
