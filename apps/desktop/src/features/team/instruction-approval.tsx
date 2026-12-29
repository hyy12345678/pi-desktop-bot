import { useTranslation } from "react-i18next";
import type { PendingPermission } from "../../lib/pending-permissions";

export type InstructionChangeRequest = {
  bot: string;
  newInstructions: string;
  currentInstructions: string;
};

/**
 * The approval host-core raises when a bot wants to change standing
 * instructions. Plugin tools are prefixed, so `update_bot` is always the team's.
 */
export function instructionChangeRequest(
  permission: Pick<PendingPermission, "toolName" | "argsPreview">,
): InstructionChangeRequest | null {
  const args = permission.argsPreview as unknown as Partial<InstructionChangeRequest> | null;
  if (
    permission.toolName !== "update_bot" ||
    typeof args?.bot !== "string" ||
    typeof args.newInstructions !== "string" ||
    typeof args.currentInstructions !== "string"
  ) {
    return null;
  }
  return {
    bot: args.bot,
    newInstructions: args.newInstructions,
    currentInstructions: args.currentInstructions,
  };
}

/** Both texts in full, the proposed one first. */
export function InstructionChangeDetails({ change }: { change: InstructionChangeRequest }) {
  const { t } = useTranslation();
  const sections = [
    { label: t("permission.teamNewInstructions"), text: change.newInstructions },
    { label: t("permission.teamCurrentInstructions"), text: change.currentInstructions },
  ];
  return (
    <div className="permission-card-args">
      {sections.map((section) => (
        <section key={section.label}>
          <div className="permission-card-agent">{section.label}</div>
          <p className="permission-card-instructions">
            {section.text || t("permission.teamNoInstructions")}
          </p>
        </section>
      ))}
    </div>
  );
}
