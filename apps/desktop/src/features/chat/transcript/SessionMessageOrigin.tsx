import { useTranslation } from "react-i18next";
import type { SessionMessageOrigin as SessionMessageOriginData } from "@pi-desktop/shared";
import { useTeamStore } from "../../../features/team/team-store";
import { workOfMessage, workStateKey } from "../../../features/team/work-card";
import { IconBranch } from "../../../components/icons";
import { Button, cx } from "../../../components/ui";
import { useAppStore } from "../../../stores/app-store";

export function SessionMessageOrigin({ origin }: { origin: SessionMessageOriginData }) {
  const { t } = useTranslation();
  const selectSession = useAppStore((state) => state.selectSession);
  const showToast = useAppStore((state) => state.showToast);
  const works = useTeamStore((state) => state.works);
  const completion = origin.kind === "completion";
  const sources = completion && origin.completionSources?.length ? origin.completionSources : [origin];
  const kindKey = origin.kind === "task" ? "sessionCollaboration.taskMessage"
    : completion ? "sessionCollaboration.completionMessage" : "sessionCollaboration.agentMessage";
  // The work card (03 §4.2): the id and live state of the work this message
  // belongs to, in both the worker's and the delegator's conversation.
  const work = workOfMessage(origin, works);

  return (
    <div className="session-message-origin" data-session-message-kind={origin.kind}>
      <span className="session-message-kind">
        <IconBranch size={13} aria-hidden />{t(kindKey)}{sources.length > 1 && ` · ${sources.length}`}
      </span>
      {work ? (
        <span className={cx("session-message-work", `is-${work.state}`)}>
          <span className="session-message-work-id">{work.id}</span>
          <span className="session-message-work-state">{t(workStateKey(work.state))}</span>
        </span>
      ) : null}
      {sources.map((source) => {
        const name = source.sourceTitle?.trim() || (completion ? t("chat.untitledTask") : source.sourceSessionId);
        return (
          <Button
            key={source.messageId}
            type="button"
            variant="ghost"
            className="session-message-source"
            aria-label={t("sessionCollaboration.openSource", { name })}
            onClick={() => void selectSession(source.sourceSessionId).catch((error: unknown) => {
              showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
            })}
          >
            {t("sessionCollaboration.receivedFrom", { name })}
          </Button>
        );
      })}
      {!completion && <code className="session-message-session-id">{origin.sourceSessionId}</code>}
    </div>
  );
}
