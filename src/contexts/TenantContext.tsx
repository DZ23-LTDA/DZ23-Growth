import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { Tenant } from "@/types/tenant";
import {
  getActiveTenantId,
  switchTenantStores,
} from "@/lib/tenantStorage";
import { clearCompanyScopedCache } from "@/lib/query-client";
import { TenantContext } from "./tenant-context";
import { runtime } from "@/config/runtime";
import { useAuthStore } from "@/stores/authStore";
import { CompanySessionApiClient } from "@/services/auth/company-session-api-client";
import { normalizeAuthSession } from "@/services/auth/auth-mappers";
import { clearDrafts } from "@/features/drafts/draft-storage";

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

/** Tela de chegada depois de trocar de empresa (F1-E2). */
export const COMPANY_SWITCH_LANDING_PATH = "/dashboard";

/**
 * Sem navegação injetada (testes, raízes sem router), avisa o router do navegador como um
 * "voltar": `createBrowserRouter` escuta `popstate` e lê o endereço novo.
 */
function navigateWithHistory(path: string): void {
  if (typeof window === "undefined") return;
  window.history.replaceState(window.history.state, "", path);
  window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
}

type SwitchState =
  | { phase: "idle" }
  /** Esperando o servidor: a tela ainda é da empresa atual, coberta pelo aviso. */
  | { phase: "requesting"; targetName: string }
  /** Servidor confirmou: nada é renderizado até cache, stores e rota estarem na empresa nova. */
  | { phase: "resetting"; targetName: string };

function CompanySwitchStatus({ targetName }: { targetName: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-0 z-[100] grid place-items-center bg-background/95 p-6 text-center text-sm text-foreground"
    >
      <p>Trocando para {targetName}…</p>
    </div>
  );
}

export interface TenantProviderProps {
  children: ReactNode;
  /**
   * Para onde levar a pessoa depois da troca. O provider fica FORA do router, então quem monta
   * o app injeta `router.navigate` (ver `ApplicationRoot`).
   */
  navigateAfterSwitch?: (path: string) => unknown;
}

export function TenantProvider({ children, navigateAfterSwitch = navigateWithHistory }: TenantProviderProps) {
  const [tenant, setTenant] = useState<Tenant>(resolveInitialTenant);
  // Muda a cada troca: tudo abaixo do provider é desmontado e montado de novo, então nenhum
  // estado de tela da empresa anterior sobrevive (paleta, painéis, diálogos, busca, formulários).
  const [epoch, setEpoch] = useState(0);
  const [switchState, setSwitchState] = useState<SwitchState>({ phase: "idle" });
  const switchingRef = useRef(false);
  const tenantRef = useRef(tenant);
  const navigateRef = useRef(navigateAfterSwitch);
  useEffect(() => {
    tenantRef.current = tenant;
    navigateRef.current = navigateAfterSwitch;
  });
  const storeTenant = useAuthStore((s) => s.tenant);
  const storeCompanies = useAuthStore((s) => s.companies);
  const storeMembershipsValue = useAuthStore((s) => s.memberships);
  const storeMemberships = useMemo(() => storeMembershipsValue ?? [], [storeMembershipsValue]);

  // FECHO-W7: ajuste DURANTE o desenho, não em efeito. No efeito, a tela era desenhada uma vez com a sessão já aberta e a empresa
  // ainda vazia: as leituras saíam com a chave vazia e de novo com a empresa certa.
  const [appliedStoreTenant, setAppliedStoreTenant] = useState(storeTenant);
  if (runtime.USE_REST_API && storeTenant && storeTenant !== appliedStoreTenant) {
    setAppliedStoreTenant(storeTenant);
    setTenant(storeTenant);
  }

  // As stores por empresa acompanham a empresa da sessão: na montagem e, como o `dz23.auth` não
  // guarda mais a empresa (F02-FIX4 item 2), também quando o `/me` a confirma depois. Na troca
  // de empresa o `switchTenant` já trocou as stores antes, e aqui vira no-op.
  const tenantCompanyId = tenant.company.id;
  useEffect(() => {
    if (!tenantCompanyId) return;
    void switchTenantStores(tenantCompanyId);
  }, [tenantCompanyId]);

  /**
   * F1-E2 — troca sem resíduo. Ordem:
   *   1. o servidor reemite a sessão na empresa nova (F1-E1); se recusar, nada muda aqui;
   *   2. a árvore inteira é desmontada (fecha paleta, painéis e diálogos) ANTES de mexer no
   *      cache, para nenhuma tela da empresa anterior buscar de novo no meio da troca;
   *   3. sessão nova no `authStore`, cache do React Query vazio (com o que estava em voo
   *      cancelado), stores por empresa reidratadas da chave nova;
   *   4. vai para o Início e só então a árvore volta, já na empresa nova.
   */
  const switchTenant = useCallback(async (companyId: string) => {
    if (!companyId || companyId === tenantRef.current.company.id) return;
    if (switchingRef.current) return;
    switchingRef.current = true;
    try {
      let nextTenant: Tenant;
      if (runtime.USE_REST_API) {
        const knownName = storeCompanies.find((item) => item.id === companyId)?.name ?? "a outra empresa";
        setSwitchState({ phase: "requesting", targetName: knownName });
        let normalized: ReturnType<typeof normalizeAuthSession>;
        try {
          normalized = normalizeAuthSession(await CompanySessionApiClient.switchCompany(companyId));
        } catch (error) {
          setSwitchState({ phase: "idle" });
          throw error;
        }
        if (!normalized.tenant) {
          setSwitchState({ phase: "idle" });
          throw new Error("O servidor não confirmou a troca de empresa. Tente de novo.");
        }
        const confirmed = normalized.tenant;
        nextTenant = confirmed;

        flushSync(() => setSwitchState({ phase: "resetting", targetName: confirmed.company.name }));

        const auth = useAuthStore.getState();
        const sameUser = auth.user && auth.user.id === normalized.user.id ? auth.user : null;
        auth.setSession({
          accessToken: normalized.accessToken,
          sessionId: normalized.sessionId,
          expiresAt: normalized.expiresAt,
          // O /me não traz o e-mail; mantém o que o login já sabia da mesma pessoa.
          user: sameUser
            ? { ...normalized.user, email: sameUser.email, avatarUrl: normalized.user.avatarUrl ?? sameUser.avatarUrl }
            : normalized.user,
          tenant: confirmed,
          companies: normalized.companies,
          memberships: normalized.memberships,
          permissions: normalized.permissions,
          effectiveRole: normalized.effectiveRole,
          // F1-C5: o acesso da empresa nova chega junto; o da anterior nunca fica valendo.
          access: normalized.access,
          accessCompanyId: normalized.accessCompanyId,
          onboardingRequired: normalized.onboardingRequired,
          nextRoute: normalized.nextRoute,
        });
        useAuthStore.getState().setSelectedCompany(confirmed.company.id);
      } else {
        const next = getDevelopmentTenants().find((t) => t.company.id === companyId);
        if (!next) return;
        nextTenant = next;
        flushSync(() => setSwitchState({ phase: "resetting", targetName: next.company.name }));
      }

      // F1-H1: rascunhos da empresa anterior saem junto com o resto (a chave já separa por empresa;
      // isto é a limpeza explícita que o plano pede na troca).
      const previous = tenantRef.current;
      clearDrafts({ tenantId: previous.workspace.id, companyId: previous.company.id });

      try {
        await clearCompanyScopedCache();
        await switchTenantStores(nextTenant.company.id);
        await navigateRef.current(COMPANY_SWITCH_LANDING_PATH);
        // O que a navegação tenha buscado já usa a sessão nova; mesmo assim nada antigo fica.
        await clearCompanyScopedCache();
      } finally {
        setTenant(nextTenant);
        setEpoch((value) => value + 1);
        setSwitchState({ phase: "idle" });
      }
    } finally {
      switchingRef.current = false;
    }
  }, [storeCompanies]);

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

  return (
    <TenantContext.Provider value={value}>
      {switchState.phase === "resetting" ? null : <Fragment key={epoch}>{children}</Fragment>}
      {switchState.phase === "idle" ? null : <CompanySwitchStatus targetName={switchState.targetName} />}
    </TenantContext.Provider>
  );
}
