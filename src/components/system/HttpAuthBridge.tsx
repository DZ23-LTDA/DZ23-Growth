import { useEffect } from "react";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/hooks/useTenant";
import { getActiveTenantId } from "@/lib/tenantStorage";
import {
  setAccessTokenProvider,
  setRefreshHandler,
  setTenantIdProvider,
} from "@/lib/http/authBridge";
import { useAuthStore } from "@/stores/authStore";
import { isPlatformPermission } from "@/types/auth";
import { runtime } from "@/config/runtime";
import { mockOwnerAccess } from "@/features/access/mock-access";

/**
 * Wires the auth context and tenant storage into the HTTP layer.
 * Mounted once (AppProviders) so src/lib/api.ts can inject
 * Authorization: Bearer and X-Tenant-Id without importing React/context.
 *
 * Also mirrors the legacy AuthContext/TenantContext into the enterprise
 * `authStore` so guards, useMe() and future API calls all read from a
 * single source of truth during the migration.
 */
export function HttpAuthBridge() {
  const auth = useAuth();
  const tenant = useTenant();

  // ---- HTTP header providers -------------------------------------------
  useEffect(() => {
    setAccessTokenProvider(() => {
      const stored = useAuthStore.getState().accessToken;
      if (stored) return stored;
      const session = (auth.session ?? null) as
        | { accessToken?: string; token?: string }
        | null;
      return session?.accessToken ?? session?.token ?? null;
    });
    setTenantIdProvider(() => {
      return useAuthStore.getState().selectedCompanyId ?? getActiveTenantId();
    });
    setRefreshHandler(() => auth.refreshSession());
  }, [auth]);

  // ---- Mirror AuthContext -> authStore ---------------------------------
  useEffect(() => {
    // F2-J2: com a API real, quem marca a sessão pronta é o AuthContext, depois do `/me` (ou logo,
    // quando não há sessão salva). Marcar aqui, antes do `/me`, fazia o AccessGate mostrar "Não foi
    // possível confirmar o seu acesso" a cada recarga, entre o refresh e o `/me`.
    if (runtime.USE_REST_API) return;
    const store = useAuthStore.getState();
    if (!auth.user) {
      if (store.user) store.clear();
      store.markReady();
      return;
    }
    const perms = (auth.user.permissions ?? []).filter(isPlatformPermission);
    store.setSession({
      user: auth.user,
      permissions: perms,
      effectiveRole: auth.user.role,
      // Modo mock: sem servidor para calcular o acesso, a pessoa é dona da empresa de exemplo.
      access: mockOwnerAccess(),
      accessCompanyId: tenant.tenant.company.id,
      onboardingRequired: store.onboardingRequired,
      nextRoute: store.nextRoute,
      companies: [tenant.tenant.company],
      memberships: [tenant.tenant.membership],
      tenant: tenant.tenant,
      accessToken: store.accessToken ?? `mock.${auth.user.id}`,
      expiresAt:
        auth.session?.expiresAt ??
        new Date(Date.now() + 3600_000).toISOString(),
    });
    store.markReady();
  }, [auth.user, auth.session, tenant.tenant]);

  return null;
}
