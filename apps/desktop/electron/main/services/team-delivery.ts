import type { TeamWorkDelivery } from "@pi-desktop/shared";

type Host = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };

export type TeamDeliveryDependencies = {
  getHost: () => Host | null;
  /** The collaboration dispatcher that starts the target bot's turn. */
  deliverTeam: (deliveries: TeamWorkDelivery[]) => Promise<void>;
  isQuitting: () => boolean;
  log: (message: string, meta?: Record<string, unknown>) => void;
};

/**
 * Delivery of bot-to-bot work (docs/design/bot-team/03-features.md §4.1).
 * Every team change re-pulls the queued tasks from the host and wakes their
 * target bots through the session-collaboration dispatcher; the host's claim
 * in `begin_delivery` is the exactly-once gate, so a late or duplicated pull
 * can only find already-claimed tasks and dispatch no-ops.
 */
export function createTeamDeliveryService(deps: TeamDeliveryDependencies) {
  let delivering: Promise<void> | undefined;
  let dirty = false;

  async function deliver(): Promise<void> {
    // Re-entrant and self-healing, like the collaboration drain: a team change
    // that lands mid-pass flags dirty and is picked up by the same pass, so a
    // task queued during delivery never waits for the next notification.
    for (;;) {
      if (delivering) {
        dirty = true;
        await delivering;
        if (!dirty) return;
        continue;
      }
      if (!deps.getHost() || deps.isQuitting()) return;
      delivering = (async () => {
        do {
          dirty = false;
          const host = deps.getHost();
          if (!host || deps.isQuitting()) return;
          const { deliveries } = await host.call<{ deliveries: TeamWorkDelivery[] }>(
            "team.work.deliverable",
            {},
          );
          if (deliveries.length) await deps.deliverTeam(deliveries);
        } while (dirty);
      })();
      try {
        await delivering;
      } catch (error) {
        // A pull failure keeps the queued tasks in the host; the next team
        // change, session settle or app start retries the wake-up.
        deps.log("Team work delivery failed", { error: String(error) });
        return;
      } finally {
        delivering = undefined;
      }
      if (dirty) continue;
      return;
    }
  }

  return { deliver };
}
