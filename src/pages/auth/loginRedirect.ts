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
