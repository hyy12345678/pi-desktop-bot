import { useTranslation } from "react-i18next";
import type { PendingPermission } from "../../lib/pending-permissions";

export type PausedDelegationRequest = {
  to: string;
  title: string;
  rounds: number;
  /** The identical result or error text every round returned. */
  repeat: string;
};

/**
 * The Continue / Cancel card host-core raises when a delegation would replay
 * a brief that has settled three times with the same outcome
 * (docs/design/bot-team/03-features.md §4.2). Plugin tools are prefixed, so
 * `delegate_work` is always the team's.
 */
export function pausedDelegationRequest(
  permission: Pick<PendingPermission, "toolName" | "argsPreview">,
): PausedDelegationRequest | null {
  const args = permission.argsPreview as
    | Partial<PausedDelegationRequest>
    | null;
  if (
    permission.toolName !== "delegate_work" ||
    typeof args?.to !== "string" ||
    typeof args?.repeat !== "string" ||
    typeof args?.rounds !== "number"
  ) {
    return null;
  }
  return {
    to: args.to,
    title: typeof args.title === "string" ? args.title : "",
    rounds: args.rounds,
    repeat: args.repeat,
  };
}

/** What every identical round returned, so the user can see it is a loop. */
export function PausedDelegationDetails({ request }: { request: PausedDelegationRequest }) {
  const { t } = useTranslation();
  return (
    <div className="permission-card-args">
      <section>
        <div className="permission-card-agent">
          {t("permission.teamLoopDetail", { bot: request.to })}
        </div>
        <p className="permission-card-instructions">{request.repeat}</p>
      </section>
    </div>
  );
}
