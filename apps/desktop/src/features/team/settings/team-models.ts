/**
 * Model choices a team bot or the team default may pin
 * (docs/design/bot-team/03-features.md §2.2).
 *
 * The same configured, runnable models the Composer offers. A bot stores the
 * raw `providerId/modelId` key host-core resolves (`team::models::resolve`),
 * so the value here is that key, never a vendor alias.
 */
import type { ProviderPublic } from "@pi-desktop/shared";
import { defaultModelOptions } from "../../../components/settings/default-model";

export type TeamModelChoice = {
  /** `providerId/modelId`, the key host-core stores and resolves. */
  key: string;
  modelId: string;
  providerId: string;
  providerName: string;
};

/** True when host-core's ready-model check (`team::models::ready`) would keep it. */
export function isTeamModelProvider(provider: ProviderPublic): boolean {
  return provider.enabled && (provider.hasSecret || Boolean(provider.hasOauth) || provider.authKind === "none");
}

export function teamModelChoices(
  providers: readonly ProviderPublic[],
): TeamModelChoice[] {
  return defaultModelOptions(providers.filter(isTeamModelProvider)).map(({ provider, modelId }) => ({
    key: `${provider.id}/${modelId}`,
    modelId,
    providerId: provider.id,
    providerName: provider.name,
  }));
}

/** Label with the pairing the user configured; never asserts a cross-provider one. */
export function teamModelLabel(choice: TeamModelChoice): string {
  return `${choice.providerName} / ${choice.modelId}`;
}
