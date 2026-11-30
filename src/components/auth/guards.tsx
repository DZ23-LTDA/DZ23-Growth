/**
 * Route guards — react-router Outlet-style, thin wrappers that delegate
 * to authStore. Legacy `ProtectedRoute` / `PermissionGuard` / `ModuleGuard`
 * remain untouched; these are the enterprise equivalents used by new routes
 * and by the migration path in `router.tsx`.
 */

import type { ReactNode } from "react";
import { Navigate, Outlet, useLocation } from "react-router";
import { useAuthStore } from "@/stores/authStore";
import type { Permission } from "@/types/auth";
import { ForbiddenState } from "@/components/common/states/ForbiddenState";
import { SessionExpiredState } from "@/components/common/states/SessionExpiredState";

interface WithChildren {
  children?: ReactNode;
}

function renderOutlet(children: ReactNode | undefined) {
  return children ?? <Outlet />;
}

// ---------------------------------------------------------------------------
// RequireAuth
// ---------------------------------------------------------------------------

export function RequireAuth({ children }: WithChildren) {
  const location = useLocation();
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated());
  const isExpired = useAuthStore((s) => s.isExpired());

  if (isExpired) return <SessionExpiredState />;
  if (!isAuthenticated) {
    return (
      <Navigate to={`/auth/login?from=${encodeURIComponent(location.pathname)}`} replace />
    );
  }
  return <>{renderOutlet(children)}</>;
}

// ---------------------------------------------------------------------------
// RequirePermission
// ---------------------------------------------------------------------------

interface RequirePermissionProps extends WithChildren {
  permission?: Permission;
  anyOf?: Permission[];
  fallback?: ReactNode;
}

export function RequirePermission({
  permission,
  anyOf,
  fallback,
  children,
}: RequirePermissionProps) {
  const perms = useAuthStore((s) => s.permissions);
  const list = anyOf ?? (permission ? [permission] : []);
  const ok = list.length === 0 || list.some((p) => perms.includes(p));
  if (!ok) return <>{fallback ?? <ForbiddenState />}</>;
  return <>{renderOutlet(children)}</>;
}

// ---------------------------------------------------------------------------
// RequireTenant / RequireCompany
// ---------------------------------------------------------------------------

export function RequireTenant({ children }: WithChildren) {
  const tenant = useAuthStore((s) => s.tenant);
  const selectedTenantId = useAuthStore((s) => s.selectedTenantId);
  if (!tenant && !selectedTenantId) {
    return <Navigate to="/select-company" replace />;
  }
  return <>{renderOutlet(children)}</>;
}

interface RequireCompanyProps extends WithChildren {
  /** Optional whitelist of company IDs allowed for this route. */
  allowed?: string[];
}

export function RequireCompany({ allowed, children }: RequireCompanyProps) {
  const companyId = useAuthStore((s) => s.selectedCompanyId);
  if (!companyId) return <Navigate to="/select-company" replace />;
  if (allowed && !allowed.includes(companyId)) return <ForbiddenState />;
  return <>{renderOutlet(children)}</>;
}
