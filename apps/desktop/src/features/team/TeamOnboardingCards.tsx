/**
 * The team's onboarding cards (docs/design/bot-team/03-features.md §1.2, §1.4),
 * rendered inside the sidebar's Team section. The model card shows while no
 * model is ready and links to Settings → Models; the import card shows once
 * for users with the PI Bot plugin prototype, and import never deletes the
 * plugin data. Both cards read their stores directly, so mounting them adds no
 * prop wiring to the sidebar.
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PiBotStoreStatus } from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import { teamApi } from "./team-api";
import { useTeamStore } from "./team-store";

export function TeamOnboardingCards() {
  const { t } = useTranslation();
  const loaded = useTeamStore((s) => s.loaded);
  const providers = useAppStore((s) => s.providers);
  const [status, setStatus] = useState<PiBotStoreStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    teamApi
      .piBotStoreStatus()
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch(() => {
        // The host may not be up yet; the card is not critical.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const refetchStatus = useCallback(async () => {
    try {
      setStatus(await teamApi.piBotStoreStatus());
    } catch {
      // Keep the last known status on a transient failure.
    }
  }, []);

  const importStore = useCallback(async () => {
    setBusy(true);
    try {
      const report = await teamApi.importPiBotStore();
      useAppStore.getState().showToast(
        t("team.importDone", {
          imported: report.imported.length,
          skipped: report.skipped.length,
        }),
      );
      await useTeamStore.getState().refreshBots();
    } catch (error) {
      useAppStore.getState().showToast(
        error instanceof Error ? error.message : String(error),
        { variant: "error" },
      );
    } finally {
      setBusy(false);
      await refetchStatus();
    }
  }, [refetchStatus, t]);

  const dismissImport = useCallback(async () => {
    setBusy(true);
    try {
      await teamApi.dismissPiBotStore();
      setStatus((current) =>
        current ? { ...current, dismissed: true } : current,
      );
    } catch (error) {
      useAppStore.getState().showToast(
        error instanceof Error ? error.message : String(error),
        { variant: "error" },
      );
    } finally {
      setBusy(false);
    }
  }, []);

  if (!loaded) return null;
  // A model is ready when an enabled provider holds credentials (§1.2). The
  // delegation opt-in is not required for team bots.
  const modelReady = providers.some(
    (provider) => provider.enabled && provider.hasSecret,
  );
  const showImportCard = status !== null && status.importable > 0 && !status.dismissed;
  if (modelReady && !showImportCard) return null;

  return (
    <div className="sidebar-team-cards" data-testid="team-onboarding-cards">
      {modelReady ? null : (
        <div className="sidebar-team-card" data-testid="team-model-card" role="note">
          <p className="sidebar-team-card-title">{t("team.onboardingNoModelTitle")}</p>
          <p className="sidebar-team-card-body">{t("team.onboardingNoModelBody")}</p>
          <button
            type="button"
            className="sidebar-team-card-action"
            data-action="open-model-settings"
            onClick={() => useAppStore.getState().openSettings("agent")}
          >
            {t("team.onboardingOpenModels")}
          </button>
        </div>
      )}
      {showImportCard ? (
        <div className="sidebar-team-card" data-testid="team-import-card" role="note">
          <p className="sidebar-team-card-title">{t("team.importTitle")}</p>
          <p className="sidebar-team-card-body">{t("team.importBody")}</p>
          <div className="sidebar-team-card-actions">
            <button
              type="button"
              className="sidebar-team-card-action"
              data-action="import-pi-bot-store"
              disabled={busy}
              onClick={() => void importStore()}
            >
              {t("team.importAction")}
            </button>
            <button
              type="button"
              className="sidebar-team-card-action sidebar-team-card-action-quiet"
              data-action="dismiss-pi-bot-store"
              disabled={busy}
              onClick={() => void dismissImport()}
            >
              {t("team.importLater")}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
