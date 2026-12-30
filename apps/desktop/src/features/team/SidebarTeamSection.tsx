/**
 * The sidebar's Team section: the team's bot roster, one row per bot. Each row
 * opens that bot's conversation via `team.conversation.open`; the section
 * itself follows the SidebarRecentSessionsSection disclosure pattern but is
 * intentionally simpler (no pagination, no resizer, no section menu).
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TeamBot } from "@pi-desktop/shared";
import { cx } from "../../components/ui";
import { IconChevronDown } from "../../components/icons";
import { TeamOnboardingCards } from "./TeamOnboardingCards";

export function SidebarTeamSection({
  bots,
  activeSessionId,
  runningSessions,
  onOpenBot,
  disabled = false,
}: {
  bots: TeamBot[];
  /** Highlights the row of the conversation currently displayed. */
  activeSessionId?: string;
  /** Per-session run state from the app store, keyed by session id. */
  runningSessions: Record<string, boolean>;
  onOpenBot: (botId: string) => void;
  /** True while an open request for a row is already in flight. */
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(false);

  return (
    <section
      className={cx("sidebar-team", collapsed && "is-collapsed")}
      aria-labelledby="sidebar-team-section-label"
      data-sidebar-section="team"
    >
      <div
        className="sidebar-list-toolbar sidebar-list-toolbar-secondary"
        data-sidebar-section="team"
      >
        <button
          type="button"
          className="sidebar-list-disclosure"
          data-action="toggle-team-collapse"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((value) => !value)}
        >
          <span id="sidebar-team-section-label" className="sidebar-list-label">
            {t("nav.team")}
          </span>
          <IconChevronDown
            size={12}
            aria-hidden
            className={`sidebar-disclosure-icon ${collapsed ? "collapsed" : ""}`}
          />
        </button>
      </div>
      {/*
        A folded section renders no body at all, so its rows are neither read
        out nor reachable by Tab — the same contract as Recent sessions.
      */}
      {collapsed ? null : (
        <div className="sidebar-session-group-body team" data-sidebar-section="team">
          {bots.length === 0 ? (
            <div className="sidebar-session-empty">{t("team.empty")}</div>
          ) : (
            bots.map((bot) => {
              const running = bot.sessionId ? runningSessions[bot.sessionId] === true : false;
              const active = activeSessionId !== undefined && bot.sessionId === activeSessionId;
              return (
                <button
                  key={bot.id}
                  type="button"
                  className={cx("sidebar-team-bot", active && "is-active")}
                  data-action="open-team-bot"
                  data-bot-id={bot.id}
                  data-state={running ? "working" : "idle"}
                  aria-current={active ? "true" : undefined}
                  disabled={disabled}
                  title={bot.role}
                  onClick={() => onOpenBot(bot.id)}
                >
                  {bot.color ? (
                    <span
                      className="sidebar-team-bot-color"
                      aria-hidden
                      style={{ backgroundColor: bot.color }}
                    />
                  ) : null}
                  <span className="sidebar-team-bot-name">{bot.name}</span>
                  <span
                    className={cx(
                      "sidebar-team-bot-state",
                      running ? "is-working" : "is-idle",
                    )}
                    aria-hidden
                  />
                  <span className="sidebar-team-bot-state-label">
                    {running ? t("team.statusWorking") : t("team.statusIdle")}
                  </span>
                </button>
              );
            })
          )}
          {/* Onboarding hints below the roster: model readiness and the
              one-time plugin import card (03-features §1.2, §1.4). */}
          <TeamOnboardingCards />
        </div>
      )}
    </section>
  );
}
