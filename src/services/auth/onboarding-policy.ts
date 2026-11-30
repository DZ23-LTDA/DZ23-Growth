const TENANT_ONBOARDING_ROLES = new Set([
  "tenant_owner",
  "company_owner",
  "tenant_admin",
  "company_admin",
]);

export function requiresTenantOnboarding(input: {
  onboardingRequired: boolean;
  backendRole?: string;
}): boolean {
  return input.onboardingRequired
    && TENANT_ONBOARDING_ROLES.has(input.backendRole?.replaceAll(":", "_").toLowerCase() ?? "");
}
