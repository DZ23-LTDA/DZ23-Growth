import type { IntegrationProvider } from "@/types/integrations";
import { isSelfServiceProvider } from "./integration-connections.service";
import { isOAuthProvider } from "./integration-oauth.service";

export type EffectiveIntegrationAvailability = "catalog" | "managed" | "operational";

export function resolveIntegrationAvailability(
  provider: IntegrationProvider,
): EffectiveIntegrationAvailability {
  if (provider.availability) return provider.availability;
  if (isSelfServiceProvider(provider.id) || isOAuthProvider(provider.id)) return "operational";
  return "catalog";
}
