export function safeRedirectTarget(value: string | null): string {
  if (!value) return "/dashboard";
  const decoded = decodeURIComponent(value);
  return decoded.startsWith("/") && !decoded.startsWith("//") ? decoded : "/dashboard";
}

export function postLoginTarget(input: {
  requestedRoute: string | null;
  onboardingRequired: boolean;
  nextRoute: string | null;
  backendRole?: string;
}): string {
  if (requiresTenantOnboarding(input)) return "/onboarding";
  return safeRedirectTarget(input.requestedRoute);
}
import { requiresTenantOnboarding } from "@/services/auth/onboarding-policy";

/** Convite que a pessoa estava abrindo quando foi para o login (`?from=/auth/accept-invite?token=...`). */
export function invitationTokenFromRoute(route: string | null): string | undefined {
  try {
    const target = new URL(safeRedirectTarget(route), "http://local");
    if (target.pathname !== "/auth/accept-invite") return undefined;
    return target.searchParams.get("token")?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Abre a rota recarregando a página: a sessão relê do servidor as empresas da pessoa. */
export function openWithFreshSession(route: string): void {
  window.location.assign(route);
}
