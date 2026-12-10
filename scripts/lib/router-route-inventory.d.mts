export type RouteAuditScope = "marketing" | "public-app" | "authenticated" | "admin";

export interface RouterRouteInventoryItem {
  path: string;
  scope: RouteAuditScope;
  declaredBy: string;
  auditable: boolean;
  auditPath?: string;
  skipReason?: string;
}

export function readRouterRouteInventory(routerPath?: string): RouterRouteInventoryItem[];
export function deriveRouterRouteInventory(
  source: string,
  registrySource?: string,
  adminRootSource?: string,
): RouterRouteInventoryItem[];
