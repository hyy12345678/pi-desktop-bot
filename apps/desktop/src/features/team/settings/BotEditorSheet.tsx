/**
 * The create/edit sheet for a team bot, opened from Team settings
 * (docs/design/bot-team/03-features.md §2.1). The fields the user owns; the
 * model and folder lists come from the app's configured providers and opened
 * projects, and host-core re-validates everything.
 */
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TeamBot } from "@pi-desktop/shared";
import { Button, Field, Input, SettingsToggle, Textarea, TooltipButton, cx, portalOverlay } from "../../../components/ui";
import { SettingsMenuSelect } from "../../../components/settings/SettingsMenuSelect";
import { IconX } from "../../../components/icons";
import { teamModelChoices, teamModelLabel, type TeamModelChoice } from "./team-models";
import type { AgentProjectOption } from "../../../components/settings/AgentCapabilityLayout";

export const BOT_PRESETS = ["inherit", "ask", "accept-edits", "auto"] as const;
export type BotPreset = (typeof BOT_PRESETS)[number];

export type BotDraft = {
  name: string;
  role: string;
  color: string;
  instructions: string;
  /** `providerId/modelId`, or "" for the app default model. */
  model: string;
  /** Project path, or "" for no working folder. */
  folder: string;
  preset: BotPreset;
  isMain: boolean;
};

export function emptyBotDraft(): BotDraft {
  return {
    name: "",
    role: "",
    color: "",
    instructions: "",
    model: "",
    folder: "",
    // 04-security §5: new bots ask, whatever the creator runs under (D5).
    preset: "ask",
    isMain: false,
  };
}

export function draftFromBot(bot: TeamBot): BotDraft {
  return {
    name: bot.name,
    role: bot.role,
    color: bot.color ?? "",
    instructions: bot.instructions,
    model: bot.providerId && bot.modelId ? `${bot.providerId}/${bot.modelId}` : "",
    folder: bot.projectPath ?? "",
    preset: (BOT_PRESETS as readonly string[]).includes(bot.permissionMode)
      ? (bot.permissionMode as BotPreset)
      : "inherit",
    isMain: bot.isMain,
  };
}

const NAME_MAX = 48;
const ROLE_MAX = 80;
const INSTRUCTIONS_MAX = 8_000;

export function BotEditorSheet({
  editing,
  providers,
  projectOptions,
  saving,
  error,
  onClose,
  onSave,
}: {
  /** The bot being edited; null creates a new one. */
  editing: TeamBot | null;
  providers: Parameters<typeof teamModelChoices>[0];
  projectOptions: readonly AgentProjectOption[];
  saving: boolean;
  /** The last save error, shown above the actions. */
  error: string | null;
  onClose: () => void;
  onSave: (draft: BotDraft) => void;
}) {
  const { t } = useTranslation();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const formId = useId();
  const [draft, setDraft] = useState<BotDraft>(() => (editing ? draftFromBot(editing) : emptyBotDraft()));

  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const choices: TeamModelChoice[] = teamModelChoices(providers);
  const modelOptions = [
    { id: "", label: t("team.appDefaultModel") },
    ...choices.map((choice) => ({ id: choice.key, label: teamModelLabel(choice) })),
  ];
  const folderOptions = [
    { id: "", label: t("team.noFolder") },
    ...projectOptions.map((project) => ({ id: project.path, label: project.name })),
  ];
  const set = (patch: Partial<BotDraft>) => setDraft((value) => ({ ...value, ...patch }));

  const nameError =
    draft.name.length === 0 || draft.name.trim().length > NAME_MAX
      ? t("team.editorNameHint", { max: NAME_MAX })
      : null;
  const roleError =
    draft.role.length === 0 || draft.role.trim().length > ROLE_MAX
      ? t("team.editorRoleHint", { max: ROLE_MAX })
      : null;
  const canSave = !saving && !nameError && !roleError;

  return portalOverlay(
    <div
      className="overlay ext-sheet-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div
        className="dialog ext-sheet ext-subagent-editor"
        role="dialog"
        aria-modal
        aria-labelledby={`${formId}-title`}
      >
        <div className="ext-sheet-head">
          <div>
            <h3 id={`${formId}-title`} className="ext-sheet-title" ref={titleRef} tabIndex={-1}>
              {editing ? t("team.editorEditTitle") : t("team.editorAddTitle")}
            </h3>
          </div>
          <TooltipButton
            type="button"
            className="ext-sheet-close"
            ariaLabel={t("common.close")}
            tooltip={t("common.close")}
            onClick={onClose}
          >
            <IconX size={14} />
          </TooltipButton>
        </div>

        <form
          className="ext-sheet-body"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave) onSave(draft);
          }}
        >
          <Field label={t("team.editorName")} hint={nameError ?? undefined}>
            <Input
              value={draft.name}
              maxLength={NAME_MAX}
              required
              data-testid="bot-editor-name"
              onChange={(event) => set({ name: event.target.value })}
            />
          </Field>
          <Field label={t("team.editorRole")} hint={roleError ?? undefined}>
            <Input
              value={draft.role}
              maxLength={ROLE_MAX}
              required
              data-testid="bot-editor-role"
              onChange={(event) => set({ role: event.target.value })}
            />
          </Field>
          <Field label={t("team.editorColor")}>
            <Input
              value={draft.color}
              placeholder="#6E8B3D"
              data-testid="bot-editor-color"
              onChange={(event) => set({ color: event.target.value })}
            />
          </Field>
          <Field
            label={t("team.editorInstructions")}
            hint={t("team.editorInstructionsHint", { max: INSTRUCTIONS_MAX })}
          >
            <Textarea
              rows={5}
              value={draft.instructions}
              maxLength={INSTRUCTIONS_MAX}
              data-testid="bot-editor-instructions"
              onChange={(event) => set({ instructions: event.target.value })}
            />
          </Field>
          <Field label={t("team.editorModel")}>
            <SettingsMenuSelect
              label={t("team.editorModel")}
              value={draft.model}
              options={modelOptions}
              onChange={(model) => set({ model })}
            />
          </Field>
          <Field label={t("team.editorFolder")} hint={t("team.editorFolderHint")}>
            <SettingsMenuSelect
              label={t("team.editorFolder")}
              value={draft.folder}
              options={folderOptions}
              onChange={(folder) => set({ folder })}
            />
          </Field>
          <Field label={t("team.editorPreset")} hint={t("team.editorPresetHint")}>
            <SettingsMenuSelect
              label={t("team.editorPreset")}
              value={draft.preset}
              options={BOT_PRESETS.map((preset) => ({ id: preset, label: t(`team.preset_${preset}`) }))}
              onChange={(preset) => set({ preset: preset as BotPreset })}
            />
          </Field>
          <div className={cx("settings-row", "team-editor-main-row")}>
            <SettingsToggle
              checked={draft.isMain}
              // The lead keeps its Main Bot status; host-core refuses the
              // demote anyway, so the control states the rule instead of
              // collecting a rejected patch.
              disabled={editing?.isLead === true}
              label={t("team.editorMain")}
              onChange={() => set({ isMain: !draft.isMain })}
            />
            <span className="settings-row-desc">
              {editing?.isLead === true
                ? t("team.editorMainLeadHint")
                : t("team.editorMainHint")}
            </span>
          </div>

          {error ? (
            <p className="text-sm text-text-danger" role="alert">
              {error}
            </p>
          ) : null}

          <div className="ext-sheet-actions">
            <Button type="button" variant="secondary" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={!canSave}>
              {t("common.save")}
            </Button>
          </div>
        </form>
      </div>
    </div>,
  );
}
