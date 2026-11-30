export { useTenant } from "@/hooks/useTenant";
export { TenantProvider } from "@/contexts/TenantContext";
export { TenantContext } from "@/contexts/tenant-context";
export type { Tenant, Company, Workspace, Membership } from "@/types/tenant";

/** Resolve o slug de tenant presente em uma rota tenant-scoped. */
export function resolveTenantFromUrl(pathname: string): string | null {
  const match = pathname.match(/^\/t\/([^/]+)/);
  return match?.[1] ?? null;
}
