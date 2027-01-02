/**
 * useMe() — loads the authenticated identity, active tenant, companies and
 * effective permissions, then hydrates `authStore` for the rest of the app.
 *
 * Data source depends on VITE_API_MODE:
 *   - `api`      -> GET /auth/me (validated against MePayloadSchema)
 *   - `mock`     -> reads AuthContext + TenantContext local fixtures
 */

import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, ApiError } from "@/lib/api";
import { runtime } from "@/config/runtime";
import { MePayloadSchema, type MePayload } from "@/lib/contracts";
import { useAuthStore } from "@/stores/authStore";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/hooks/useTenant";
import { isPlatformPermission } from "@/types/auth";
import { normalizeMePayload } from "@/services/auth/auth-mappers";
import { mockOwnerAccess } from "@/features/access/mock-access";

function isSessionInvalidationError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.code === "unauthorized" || error.code === "forbidden";
}

async function fetchMeFromApi(): Promise<MePayload> {
  const raw = await api.get<unknown>("/api/auth/me");
  const payload =
    raw && typeof raw === "object" && "data" in raw
      ? (raw as { data: unknown }).data
      : raw;
  const normalized = normalizeMePayload(payload);
  // Direto para a sessão: uma resposta guardada em cache não pode trazer de volta uma situação que já mudou.
  useAuthStore.getState().setSession({ secondFactor: normalized.secondFactor });
  return MePayloadSchema.parse({
    user: normalized.user,
    tenant: normalized.tenant,
    companies: normalized.companies,
    memberships: normalized.memberships,
    permissions: normalized.permissions,
    effectiveRole: normalized.effectiveRole,
    access: normalized.access,
    accessCompanyId: normalized.accessCompanyId,
    accessToken: useAuthStore.getState().accessToken,
    expiresAt: useAuthStore.getState().expiresAt,
    onboardingRequired: normalized.onboardingRequired,
    nextRoute: normalized.nextRoute,
  });
}

function buildMockMe(
  auth: ReturnType<typeof useAuth>,
  tenant: ReturnType<typeof useTenant>,
): MePayload {
  const user = auth.user;
  if (!user) throw new Error("useMe/mock: no user in AuthContext");
  const platformPermissions = (user.permissions ?? []).filter(isPlatformPermission);
  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      avatarUrl: user.avatarUrl,
      role: user.role,
      permissions: platformPermissions,
      isPlatformAdmin: user.isPlatformAdmin,
    },
    tenant: tenant.tenant,
    companies: [tenant.tenant.company],
    memberships: [tenant.tenant.membership],
    permissions: platformPermissions,
    effectiveRole: user.role,
    access: mockOwnerAccess(),
    accessCompanyId: tenant.tenant.company.id,
    accessToken: `mock.${user.id}`,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    onboardingRequired: false,
    nextRoute: null,
  };
}

export function useMe() {
  const accessToken = useAuthStore((s) => s.accessToken);
  const authReady = useAuthStore((s) => s.ready);
  const selectedCompanyId = useAuthStore((s) => s.selectedCompanyId);
  const setSession = useAuthStore((s) => s.setSession);
  const markReady = useAuthStore((s) => s.markReady);
  const clear = useAuthStore((s) => s.clear);

  // Do not parse the cached session inside a Zustand selector. The parser
  // returns a new object on every snapshot read, which violates the
  // useSyncExternalStore contract and can make React 19 loop forever while
  // mounting the first authenticated route (React error #185).
  const cachedUser = useAuthStore((s) => s.user);
  const cachedTenant = useAuthStore((s) => s.tenant);
  const cachedCompanies = useAuthStore((s) => s.companies);
  const cachedMemberships = useAuthStore((s) => s.memberships);
  const cachedPermissions = useAuthStore((s) => s.permissions);
  const cachedEffectiveRole = useAuthStore((s) => s.effectiveRole);
  const cachedAccess = useAuthStore((s) => s.access ?? null);
  const cachedAccessCompanyId = useAuthStore((s) => s.accessCompanyId ?? null);
  const cachedExpiresAt = useAuthStore((s) => s.expiresAt);
  const cachedOnboardingRequired = useAuthStore((s) => s.onboardingRequired);
  const cachedNextRoute = useAuthStore((s) => s.nextRoute);

  const auth = useAuth();
  const tenant = useTenant();

  const cachedSession = useMemo(() => {
    if (!authReady || !cachedUser) return null;
    if (selectedCompanyId && cachedTenant?.company.id !== selectedCompanyId) return null;
    try {
      return MePayloadSchema.parse({
        user: cachedUser,
        tenant: cachedTenant,
        companies: cachedCompanies,
        memberships: cachedMemberships,
        permissions: cachedPermissions,
        effectiveRole: cachedEffectiveRole,
        access: cachedAccess,
        accessCompanyId: cachedAccessCompanyId,
        accessToken,
        expiresAt: cachedExpiresAt,
        onboardingRequired: cachedOnboardingRequired,
        nextRoute: cachedNextRoute,
      });
    } catch {
      return null;
    }
  }, [
    accessToken,
    authReady,
    cachedAccess,
    cachedAccessCompanyId,
    cachedCompanies,
    cachedEffectiveRole,
    cachedExpiresAt,
    cachedMemberships,
    cachedNextRoute,
    cachedOnboardingRequired,
    cachedPermissions,
    cachedTenant,
    cachedUser,
    selectedCompanyId,
  ]);

  const query = useQuery<MePayload>({
    queryKey: ["auth", "me", runtime.API_MODE, auth.user?.id ?? "anonymous", selectedCompanyId ?? "default"],
    queryFn: async () => {
      if (runtime.USE_REST_API) return fetchMeFromApi();
      return buildMockMe(auth, tenant);
    },
    enabled: runtime.USE_REST_API ? Boolean(accessToken) && authReady : Boolean(auth.user),
    initialData: runtime.USE_REST_API ? cachedSession ?? undefined : undefined,
    staleTime: 60_000,
    retry: false,
    refetchOnMount: false,
  });

  useEffect(() => {
    if (query.data) {
      const perms = query.data.permissions.filter(isPlatformPermission);
      setSession({
        accessToken: query.data.accessToken ?? null,
        expiresAt: query.data.expiresAt ?? null,
        user: {
          ...query.data.user,
          avatarUrl: query.data.user.avatarUrl,
          permissions: query.data.user.permissions.filter(isPlatformPermission),
        },
        tenant: query.data.tenant ?? null,
        companies: query.data.companies,
        memberships: query.data.memberships,
        permissions: perms,
        effectiveRole: query.data.effectiveRole ?? query.data.user.role,
        access: query.data.access,
        accessCompanyId: query.data.accessCompanyId,
        onboardingRequired: query.data.onboardingRequired,
        nextRoute: query.data.nextRoute,
      });
      markReady();
    }
    if (query.isError && runtime.USE_REST_API) {
      if (isSessionInvalidationError(query.error)) {
        clear();
      } else {
        markReady();
      }
    }
  }, [query.data, query.error, query.isError, setSession, markReady, clear]);

  return query;
}
