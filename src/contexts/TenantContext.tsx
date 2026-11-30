import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Tenant } from "@/types/tenant";
import {
  getActiveTenantId,
  switchTenantStores,
} from "@/lib/tenantStorage";
import { queryClient } from "@/lib/query-client";
import { TenantContext } from "./tenant-context";
import { runtime } from "@/config/runtime";
import { useAuthStore } from "@/stores/authStore";

const emptyApiTenant: Tenant = {
  company: {
    id: "",
    name: "Carregando",
    slug: "loading",
    plan: "free",
    branding: {
      brandName: "DZ23",
      accent: "#2563eb",
    },
    createdAt: "",
  },
  workspace: {
    id: "",
    companyId: "",
    name: "Carregando",
    slug: "loading",
  },
  membership: {
    id: "",
    userId: "",
    companyId: "",
    workspaceId: "",
    role: "viewer",
  },
};

function createDevelopmentTenant(companyId = "dev-company"): Tenant {
  return {
    company: {
      id: companyId,
      name: "DZ23 Dev",
      slug: "dz23-dev",
      plan: "free",
      branding: {
        brandName: "DZ23",
        accent: "#2563eb",
      },
      createdAt: new Date(0).toISOString(),
    },
    workspace: {
      id: `${companyId}-workspace`,
      companyId,
      name: "DZ23 Dev Workspace",
      slug: "dz23-dev-workspace",
    },
    membership: {
      id: `${companyId}-membership`,
      userId: "dev-user",
      companyId,
      workspaceId: `${companyId}-workspace`,
      role: "owner",
    },
  };
}

function getDevelopmentTenants(): Tenant[] {
  return [createDevelopmentTenant(getActiveTenantId() ?? "dev-company")];
}

function resolveInitialTenant(): Tenant {
  if (runtime.USE_REST_API) {
    const stored = useAuthStore.getState().tenant;
    if (stored) return stored;
    return emptyApiTenant;
  }
  const id = getActiveTenantId();
  const tenants = getDevelopmentTenants();
  return tenants.find((t) => t.company.id === id) ?? tenants[0];
}

export function TenantProvider({ children }: { children: ReactNode }) {
  const [tenant, setTenant] = useState<Tenant>(resolveInitialTenant);
  const storeTenant = useAuthStore((s) => s.tenant);
  const storeCompanies = useAuthStore((s) => s.companies);
  const storeMembershipsValue = useAuthStore((s) => s.memberships);
  const storeMemberships = useMemo(() => storeMembershipsValue ?? [], [storeMembershipsValue]);

  useEffect(() => {
    if (runtime.USE_REST_API && storeTenant) setTenant(storeTenant);
  }, [storeTenant]);

  // Ensure stores rehydrate against the active tenant on first mount —
  // covers the case where the persisted lastTenantId differs from the
  // default used at module-eval time.
  useEffect(() => {
    if (!tenant.company.id) return;
    void switchTenantStores(tenant.company.id);
    // run once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const switchTenant = useCallback(async (companyId: string) => {
    if (runtime.USE_REST_API) {
      const company = storeCompanies.find((item) => item.id === companyId);
      const membership = storeMemberships.find((item) => item.companyId === companyId);
      if (!company || !membership) return;
      await switchTenantStores(companyId);
      useAuthStore.getState().setSelectedCompany(companyId);
      queryClient.clear();
      setTenant({
        company,
        workspace: {
          id: membership.workspaceId,
          companyId: company.id,
          name: `${company.name} Workspace`,
          slug: `${company.slug}-workspace`,
        },
        membership,
      });
      return;
    }
    const next = getDevelopmentTenants().find((t) => t.company.id === companyId);
    if (!next) return;
    await switchTenantStores(companyId);
    // Drop any cached query data scoped to the previous tenant.
    queryClient.clear();
    setTenant(next);
  }, [storeCompanies, storeMemberships]);

  const value = useMemo(
    () => ({
      tenant,
      tenants: runtime.USE_REST_API
        ? storeCompanies.map((company) => {
            const membership =
              storeMemberships.find((item) => item.companyId === company.id) ??
              tenant.membership;
            return {
              company,
              workspace: {
                id: membership.workspaceId,
                companyId: company.id,
                name: `${company.name} Workspace`,
                slug: `${company.slug}-workspace`,
              },
              membership,
            };
          })
        : getDevelopmentTenants(),
      switchTenant,
    }),
    [tenant, switchTenant, storeCompanies, storeMemberships],
  );

  return <TenantContext.Provider value={value}>{children}</TenantContext.Provider>;
}
