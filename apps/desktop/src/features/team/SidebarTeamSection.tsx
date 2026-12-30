/**
 * The sidebar's Team section: the team's bot roster, one row per bot. Each row
 * opens that bot's conversation via `team.conversation.open`; the toolbar "+"
 * and the row context menu are the main-surface management entries
 * (docs/design/bot-team/03-features.md §9) — they route to Team settings,
 * which owns the editor, and to the soft delete the host rules guard. The
 * section itself follows the SidebarRecentSessionsSection disclosure pattern
 * but is intentionally simpler (no pagination, no resizer).
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TeamBot } from "@pi-desktop/shared";
import { TooltipButton, cx } from "../../components/ui";
import {
  IconChevronDown,
  IconMore,
  IconPencil,
  IconPlus,
  IconTrash,
} from "../../components/icons";
import { SidebarMenuPanel, navigateSidebarMenuRows } from "../../components/SidebarMenuPanel";
import {
  SIDEBAR_FLOATING_MENU_MAX_HEIGHT,
  SIDEBAR_MENU_VIEWPORT_PADDING,
  placeSidebarFloatingMenuTop,
} from "../../lib/sidebar-floating-menu";
import { portalToBody } from "../../lib/portal-visibility";
import { sidebarMenuAction } from "../../lib/sidebar-menu";
import { useTeamStore } from "./team-store";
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
  const openTeamEditor = useTeamStore((state) => state.openTeamEditor);
  const deleteBot = useTeamStore((state) => state.deleteBot);
  const [menu, setMenu] = useState<{ bot: TeamBot; top: number; left: number } | null>(null);
  const [armedDelete, setArmedDelete] = useState<string | null>(null);

  // The menu closes the way the sidebar's own menus do: any pointer press
  // outside it, Escape, or a viewport change.
  useEffect(() => {
    if (!menu) return;
    const close = () => {
      setMenu(null);
      setArmedDelete(null);
    };
    const onPointer = (event: PointerEvent) => {
      if (event.button === 2) return;
      const target = event.target as Element | null;
      if (target?.closest?.(".sidebar-row-menu")) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  const openMenuAt = (bot: TeamBot, x: number, y: number) => {
    setArmedDelete(null);
    setMenu({
      bot,
      top: placeSidebarFloatingMenuTop(
        { top: y, bottom: y },
        SIDEBAR_FLOATING_MENU_MAX_HEIGHT,
        window.innerHeight,
      ),
      left: Math.max(SIDEBAR_MENU_VIEWPORT_PADDING, x + 4),
    });
  };

  const menuItems = menu
    ? [
        sidebarMenuAction({
          id: "open",
          label: t("team.menuOpen"),
          title: menu.bot.name,
          icon: <IconChevronDown size={14} className="rotate-[-90deg]" aria-hidden />,
          onSelect: () => {
            setMenu(null);
            onOpenBot(menu.bot.id);
          },
        }),
        sidebarMenuAction({
          id: "edit",
          label: t("team.edit"),
          title: menu.bot.name,
          icon: <IconPencil size={14} aria-hidden />,
          onSelect: () => {
            const bot = menu.bot;
            setMenu(null);
            openTeamEditor({ kind: "bot", botId: bot.id });
          },
        }),
        // The lead is the team's anchor: it is managed in Team settings, and
        // the host refuses its deletion anyway.
        ...(menu.bot.isLead
          ? []
          : [
              sidebarMenuAction({
                id: "delete",
                label:
                  armedDelete === menu.bot.id
                    ? t("team.deleteConfirm", { name: menu.bot.name })
                    : t("team.delete"),
                title: menu.bot.name,
                icon: <IconTrash size={14} aria-hidden />,
                danger: true,
                armed: armedDelete === menu.bot.id,
                onSelect: () => {
                  const bot = menu.bot;
                  if (armedDelete === bot.id) {
                    setMenu(null);
                    void deleteBot(bot.id);
                  } else {
                    setArmedDelete(bot.id);
                  }
                },
              }),
            ]),
      ]
    : [];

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
        <TooltipButton
          type="button"
          className="sidebar-toolbar-button"
          data-action="team-new-bot"
          tooltip={t("team.addBot")}
          ariaLabel={t("team.addBot")}
          onClick={() => openTeamEditor({ kind: "new" })}
        >
          <IconPlus size={14} aria-hidden />
        </TooltipButton>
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
                <div
                  key={bot.id}
                  className="sidebar-team-bot-row"
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    openMenuAt(bot, event.clientX, event.clientY);
                  }}
                >
                  <button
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
                  <TooltipButton
                    type="button"
                    className="sidebar-team-bot-more"
                    data-action="team-bot-menu"
                    data-bot-id={bot.id}
                    tooltip={t("team.moreActions")}
                    ariaLabel={t("team.moreActions")}
                    aria-haspopup="menu"
                    aria-expanded={menu?.bot.id === bot.id}
                    onClick={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      openMenuAt(bot, rect.left, rect.bottom);
                    }}
                  >
                    <IconMore size={14} aria-hidden />
                  </TooltipButton>
                </div>
              );
            })
          )}
          {/* Onboarding hints below the roster: model readiness and the
              one-time plugin import card (03-features §1.2, §1.4). */}
          <TeamOnboardingCards />
        </div>
      )}
      {menu
        ? portalToBody(
            <SidebarMenuPanel
              className="sidebar-row-menu"
              position={{ top: menu.top, left: menu.left }}
              onKeyDown={navigateSidebarMenuRows}
              content={{ label: t("team.moreActions"), items: menuItems }}
            />,
          )
        : null}
    </section>
  );
}
