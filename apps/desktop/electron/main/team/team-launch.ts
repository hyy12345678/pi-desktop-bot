/**
 * The team part of a session launch: a bot's conversation carries its identity,
 * assembled by host-core. Every other session is untouched.
 */
import type { SessionTeamBinding, TeamContext } from "@pi-desktop/shared";

export type TeamLaunchHost = {
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
};

/**
 * `undefined` for an ordinary session or a closed part. A failing host call
 * fails the launch: a bot must not answer without knowing who it is.
 */
export async function teamContextForLaunch(
  host: TeamLaunchHost,
  sessionId: string,
  binding: SessionTeamBinding | undefined,
): Promise<TeamContext | undefined> {
  if (!binding) return undefined;
  const response = await host.call<{ context?: TeamContext | null }>("team.context.forSession", {
    sessionId,
  });
  return response.context ?? undefined;
}
