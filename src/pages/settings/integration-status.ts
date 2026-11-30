import type { IntegrationStatus } from "@/types/integrations";

type ManagedConnectionStatus = "connected" | "pending_verification" | "error";
type OAuthConnectionStatus = "connected" | "expired" | "error";

export function resolveIntegrationDetailStatus(input: {
  selfService: boolean;
  oauthSelfService: boolean;
  managedStatus?: ManagedConnectionStatus;
  oauthStatus?: OAuthConnectionStatus;
  legacyStatus?: IntegrationStatus;
}): IntegrationStatus {
  if (input.selfService) {
    if (input.managedStatus === "connected") return "connected";
    if (input.managedStatus === "pending_verification") return "connecting";
    if (input.managedStatus === "error") return "error";
    return "not_connected";
  }

  if (input.oauthSelfService) return input.oauthStatus ?? "not_connected";
  return input.legacyStatus ?? "not_connected";
}
