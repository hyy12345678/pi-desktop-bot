/**
 * The Team settings destination (docs/design/bot-team/03-features.md §9):
 * the bot roster with its editor, the deleted bots a restore brings back, and
 * the team default model. host-core owns every rule; this page only reads,
 * shows, and forwards user choices.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PiBotStoreStatus, TeamBot, TeamSettings } from "@pi-desktop/shared";
import { IPC } from "@pi-desktop/shared";
import { useAppStore } from "../../../stores/app-store";
import { useTeamStore } from "../team-store";
import { teamApi } from "../team-api";
import {
  AgentCapabilityPage,
  CapabilityButton,
  CapabilityEmpty,
  CapabilityGroupHeader,
  CapabilityPanel,
  CapabilityRow,
  CapabilityRowMenu,
  CapabilityToolbar,
  matchesCapabilitySearch,
  useArmedDelete,
  type CapabilityMenuItem,
} from "../../../components/settings/AgentCapabilityLayout";
import { useAgentProjects } from "../../../components/settings/AgentCapabilityLayout";
import { SettingsMenuSelect } from "../../../components/settings/SettingsMenuSelect";
import { Badge, Button } from "../../../components/ui";
import { IconBot, IconPencil, IconPlus, IconRefresh, IconTrash } from "../../../components/icons";
import { BotEditorSheet, type BotDraft } from "./BotEditorSheet";
import { teamModelChoices, teamModelLabel } from "./team-models";

export function TeamSettingsPage() {
  const { t } = useTranslation();
  const bots = useTeamStore((state) => state.bots);
  const refreshBots = useTeamStore((state) => state.refreshBots);
  const pendingEditor = useTeamStore((state) => state.pendingEditor);
  const clearPendingEditor = useTeamStore((state) => state.clearPendingEditor);
  const providers = useAppStore((state) => state.providers);
  const showToast = useAppStore((state) => state.showToast);
  const { options: projectOptions } = useAgentProjects();

  const [search, setSearch] = useState("");
  const [deleted, setDeleted] = useState<TeamBot[] | null>(null);
  const [settings, setSettings] = useState<TeamSettings | null>(null);
  const [editor, setEditor] = useState<{ bot: TeamBot | null } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState<string | null>(null);
  const [importStatus, setImportStatus] = useState<PiBotStoreStatus | null>(null);
  const [importing, setImporting] = useState(false);
  const { armed, setArmed } = useArmedDelete();

  const reload = useCallback(() => {
    void teamApi.listDeletedBots().then(setDeleted).catch(() => setDeleted([]));
    void teamApi.getSettings().then(setSettings).catch(() => setSettings(null));
    // The settings entry is the persistent import path: unlike the one-time
    // onboarding card, it ignores the dismissed flag and shows whatever the
    // plugin stores still hold (03-features §1.4).
    void teamApi.piBotStoreStatus().then(setImportStatus).catch(() => setImportStatus(null));
  }, []);

  useEffect(() => {
    reload();
    const off = window.piDesktop?.on?.(IPC.event.teamChanged, reload);
    return () => off?.();
  }, [reload]);

  const choices = useMemo(() => teamModelChoices(providers), [providers]);
  const modelOptions = useMemo(
    () => [
      { id: "", label: t("team.appDefaultModel") },
      ...choices.map((choice) => ({ id: choice.key, label: teamModelLabel(choice) })),
    ],
    [choices, t],
  );

  const visible = useMemo(
    () =>
      bots.filter((bot) =>
        matchesCapabilitySearch(search, bot.name, bot.role, bot.instructions),
      ),
    [bots, search],
  );

  const openEditor = (bot: TeamBot | null) => {
    setSaveError(null);
    setEditor({ bot });
  };

  // Another surface asked for the editor — the sidebar "+" or row context
  // menu, or the New bot shortcut. Consumed once so it never opens twice;
  // a stale target (the bot is gone) simply does not open the sheet.
  useEffect(() => {
    if (!pendingEditor) return;
    clearPendingEditor();
    if (pendingEditor.kind === "new") {
      openEditor(null);
      return;
    }
    const bot = bots.find((candidate) => candidate.id === pendingEditor.botId);
    if (bot) openEditor(bot);
  }, [pendingEditor, bots, clearPendingEditor]);

  const saveDraft = async (draft: BotDraft) => {
    if (!editor) return;
    setSaving(true);
    setSaveError(null);
    try {
      const payload = {
        name: draft.name,
        role: draft.role,
        ...(draft.color.trim() ? { color: draft.color.trim() } : {}),
        ...(draft.instructions ? { instructions: draft.instructions } : {}),
        ...(draft.model ? { model: draft.model } : {}),
        ...(draft.folder ? { folder: draft.folder } : {}),
        permissionMode: draft.preset,
        isMain: draft.isMain,
      };
      if (editor.bot) {
        await teamApi.updateBot(editor.bot.id, payload);
      } else {
        await teamApi.createBot(payload);
      }
      await refreshBots();
      setEditor(null);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const deleteBot = async (bot: TeamBot) => {
    setArmed(null);
    try {
      await teamApi.deleteBot(bot.id);
      await refreshBots();
      reload();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    }
  };

  const restoreBot = async (bot: TeamBot) => {
    setMenuOpen(null);
    try {
      await teamApi.restoreBot(bot.id);
      await refreshBots();
      reload();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    }
  };

  const purgeBot = async (bot: TeamBot) => {
    try {
      await teamApi.purgeBot(bot.id);
      setArmed(null);
      await refreshBots();
      reload();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    }
  };

  const setDefaultModel = async (model: string) => {
    try {
      const next = await teamApi.setSettings(model ? { defaultModel: model } : {});
      setSettings(next);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    }
  };

  const importFromStore = async () => {
    setImporting(true);
    try {
      const report = await teamApi.importPiBotStore();
      showToast(
        t("team.importDone", {
          imported: report.imported.length,
          skipped: report.skipped.length,
        }),
      );
      await refreshBots();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setImporting(false);
      reload();
    }
  };

  const menuItems = (bot: TeamBot): CapabilityMenuItem[] => [
    {
      key: "edit",
      label: t("team.edit"),
      icon: <IconPencil size={14} />,
      onSelect: () => {
        setMenuOpen(null);
        openEditor(bot);
      },
    },
    ...(deleted?.some((gone) => gone.name === bot.name)
      ? []
      : [
          {
            key: "delete",
            label: armed === bot.id ? t("team.deleteConfirm", { name: bot.name }) : t("team.delete"),
            icon: <IconTrash size={14} />,
            danger: true,
            onSelect: () => {
              if (armed === bot.id) void deleteBot(bot);
              else {
                setArmed(bot.id);
                setMenuOpen(bot.id);
              }
            },
          } satisfies CapabilityMenuItem,
        ]),
  ];

  return (
    <AgentCapabilityPage
      toolbar={
        <CapabilityToolbar
          search={search}
          onSearchChange={setSearch}
          searchPlaceholder={t("team.searchPlaceholder")}
          actions={
            <CapabilityButton variant="primary" onClick={() => openEditor(null)}>
              <IconPlus size={14} aria-hidden />
              {t("team.addBot")}
            </CapabilityButton>
          }
        />
      }
    >
      <CapabilityPanel loading={false} refreshing={false} loadingLabel={t("common.loading")}>
        {visible.length === 0 ? (
          <CapabilityEmpty
            message={t("team.emptyRosterTitle")}
            hint={t("team.emptyRosterHint")}
            action={
                <CapabilityButton variant="primary" onClick={() => openEditor(null)}>
                  <IconPlus size={14} aria-hidden />
                  {t("team.addBot")}
                </CapabilityButton>
            }
          />
        ) : (
          visible.map((bot) => (
            <CapabilityRow
              key={bot.id}
              glyph={
                bot.color ? (
                  <span
                    className="team-bot-color-dot"
                    aria-hidden
                    style={{ backgroundColor: bot.color }}
                  />
                ) : (
                  <IconBot size={16} />
                )
              }
              name={bot.name}
              badges={
                bot.isMain ? <Badge className="badge-team-main">{t("team.mainBot")}</Badge> : null
              }
              description={bot.role}
              meta={
                <span className="team-bot-model">
                  {bot.providerId && bot.modelId
                    ? `${bot.providerId} / ${bot.modelId}`
                    : t("team.appDefaultModel")}
                </span>
              }
              actions={
                <>
                  <Button size="sm" onClick={() => openEditor(bot)}>
                    {t("team.edit")}
                  </Button>
                  <CapabilityRowMenu
                    label={t("team.moreActions")}
                    items={menuItems(bot)}
                    open={menuOpen === bot.id}
                    onOpenChange={(open) => setMenuOpen(open ? bot.id : null)}
                  />
                </>
              }
            />
          ))
        )}
      </CapabilityPanel>

      {deleted && deleted.length > 0 ? (
        <>
          <CapabilityGroupHeader
            label={t("team.deletedGroup", { count: deleted.length })}
            count={deleted.length}
          />
          <CapabilityPanel loading={false} refreshing={false} loadingLabel={t("common.loading")}>
            {deleted.map((bot) => (
              <CapabilityRow
                key={bot.id}
                glyph={<IconBot size={16} />}
                name={bot.name}
                description={bot.role}
                off
                actions={
                  <>
                    <Button size="sm" onClick={() => void restoreBot(bot)}>
                      <IconRefresh size={13} aria-hidden />
                      {t("team.restore")}
                    </Button>
                    {/* Irreversible: the armed state makes the second click
                        the confirming one, the same contract as the roster's
                        delete. */}
                    <Button
                      size="sm"
                      onClick={() => {
                        if (armed === bot.id) void purgeBot(bot);
                        else setArmed(bot.id);
                      }}
                    >
                      <IconTrash size={13} aria-hidden />
                      {armed === bot.id
                        ? t("team.purgeConfirm", { name: bot.name })
                        : t("team.purge")}
                    </Button>
                  </>
                }
              />
            ))}
          </CapabilityPanel>
        </>
      ) : null}

      <CapabilityGroupHeader label={t("team.defaultsGroup")} count={1} />
      <CapabilityPanel loading={false} refreshing={false} loadingLabel={t("common.loading")}>
        <CapabilityRow
          glyph={<IconBot size={16} />}
          name={t("team.defaultModelLabel")}
          description={t("team.defaultModelHint")}
          actions={
            <SettingsMenuSelect
              label={t("team.defaultModelLabel")}
              value={settings?.defaultModel ?? ""}
              options={modelOptions}
              disabled={!settings}
              onChange={(model) => void setDefaultModel(model)}
            />
          }
        />
      </CapabilityPanel>

      {/* The persistent import path: visible whenever the plugin stores still
          hold live records, even after the onboarding card was dismissed. */}
      {importStatus?.available && importStatus.importable > 0 ? (
        <>
          <CapabilityGroupHeader label={t("team.importGroup")} count={1} />
          <CapabilityPanel loading={false} refreshing={false} loadingLabel={t("common.loading")}>
            <CapabilityRow
              glyph={<IconBot size={16} />}
              name={t("team.importRowTitle", { count: importStatus.importable })}
              description={t("team.importBody")}
              actions={
                <Button size="sm" disabled={importing} onClick={() => void importFromStore()}>
                  {t("team.importAction")}
                </Button>
              }
            />
          </CapabilityPanel>
        </>
      ) : null}

      {editor ? (
        <BotEditorSheet
          editing={editor.bot}
          providers={providers}
          projectOptions={projectOptions}
          saving={saving}
          error={saveError}
          onClose={() => setEditor(null)}
          onSave={(draft) => void saveDraft(draft)}
        />
      ) : null}
    </AgentCapabilityPage>
  );
}
