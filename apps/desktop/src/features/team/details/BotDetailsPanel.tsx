/**
 * The bot details panel (docs/design/bot-team/03-features.md §9): one work
 * panel tab showing what a bot is — identity, model, folder, preset, Main
 * flag and live status — with the way into Team settings, where every
 * user-only edit lives. Pure display: the container in WorkPanel reads the
 * stores, so this stays renderable as static markup.
 */
import { useTranslation } from "react-i18next";
import type { TeamBot } from "@pi-desktop/shared";
import { Badge, Button, cx } from "../../../components/ui";
import { IconPencil } from "../../../components/icons";

export const BOT_STATUS = ["idle", "working"] as const;
export type BotStatus = (typeof BOT_STATUS)[number];

export function BotDetailsPanel({
  bot,
  status,
  contextLabel,
  onEdit,
}: {
  /** The bot whose profile is shown; null renders the unknown state. */
  bot: TeamBot | null;
  /** The conversation's run state from the app store. */
  status: BotStatus;
  /** Optional context line, for example the part's context use. */
  contextLabel?: string | null;
  /** Opens Team settings to edit this bot. */
  onEdit: () => void;
}) {
  const { t } = useTranslation();

  if (!bot) {
    return (
      <div className="team-details-panel" data-testid="team-details-empty">
        <p className="team-details-empty">{t("team.detailsMissing")}</p>
      </div>
    );
  }

  const model = bot.providerId && bot.modelId ? `${bot.providerId} / ${bot.modelId}` : t("team.appDefaultModel");
  const preset = t(`team.preset_${bot.permissionMode.replace(/-/g, "_")}`);

  return (
    <div className="team-details-panel" data-testid="team-details-panel" data-bot-id={bot.id}>
      <header className="team-details-head">
        {bot.color ? (
          <span className="team-bot-color-dot" aria-hidden style={{ backgroundColor: bot.color }} />
        ) : null}
        <h3 className="team-details-name">{bot.name}</h3>
        {bot.isMain ? <Badge className="badge-team-main">{t("team.mainBot")}</Badge> : null}
        <span
          className={cx("sidebar-team-bot-state", status === "working" ? "is-working" : "is-idle")}
          aria-hidden
        />
        <span className="sr-only">
          {status === "working" ? t("team.statusWorking") : t("team.statusIdle")}
        </span>
      </header>

      <p className="team-details-role">{bot.role}</p>

      <dl className="team-details-fields">
        <div className="team-details-field">
          <dt>{t("team.editorModel")}</dt>
          <dd data-testid="team-details-model">{model}</dd>
        </div>
        <div className="team-details-field">
          <dt>{t("team.editorFolder")}</dt>
          <dd data-testid="team-details-folder">{bot.projectPath || t("team.noFolder")}</dd>
        </div>
        <div className="team-details-field">
          <dt>{t("team.editorPreset")}</dt>
          <dd data-testid="team-details-preset">{preset}</dd>
        </div>
        {contextLabel ? (
          <div className="team-details-field">
            <dt>{t("team.detailsContext")}</dt>
            <dd data-testid="team-details-context">{contextLabel}</dd>
          </div>
        ) : null}
      </dl>

      {bot.instructions ? (
        <section className="team-details-instructions">
          <h4>{t("team.editorInstructions")}</h4>
          <p data-testid="team-details-instructions">{bot.instructions}</p>
        </section>
      ) : null}

      <footer className="team-details-actions">
        <Button onClick={onEdit}>
          <IconPencil size={13} aria-hidden />
          {t("team.detailsEdit")}
        </Button>
      </footer>
    </div>
  );
}
