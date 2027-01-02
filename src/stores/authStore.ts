/**
 * Enterprise-shaped auth store.
 *
 * SINGLE source of truth for tokens, active user, active tenant, memberships
 * and effective permissions. Compatible with the existing AuthContext /
 * TenantContext during migration — they call `authStore.setSession(...)` at
 * bootstrap so the HTTP layer (`authBridge`) and future guards read from
 * ONE place.
 *
 * Persisted with a bounded schema; no PII beyond what auth already exposes.
 * Refresh and logout are backed by the official backend auth/session endpoints when VITE_API_MODE=api.
 */

import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { EffectiveAccess } from "../../backend/shared/src/access-control";
import { clearDrafts, keepDraftsOf, lockDrafts } from "@/features/drafts/draft-storage";
import type { AppRole, PlatformPermission, SecondFactorState, User } from "@/types/auth";
import type { Company, Membership, Tenant } from "@/types/tenant";

export interface AuthSessionInput {
  accessToken: string | null;
  sessionId?: string | null;
  /** ISO expiration. */
  expiresAt?: string | null;
  user: User | null;
  tenant: Tenant | null;
  companies: Company[];
  memberships?: Membership[];
  /** Só permissões da plataforma DZ23 (Admin Master). O acesso na empresa é `access`. */
  permissions: PlatformPermission[];
  effectiveRole: AppRole | null;
  /**
   * F1-C5: acesso efetivo na empresa da sessão, como o servidor calculou no `/api/auth/me`.
   * Nenhuma matriz de permissão vive no navegador: isto é só o resultado para quem está logado.
   */
  access?: EffectiveAccess | null;
  /** Empresa a que `access` pertence: acesso de outra empresa nunca vale para a atual. */
  accessCompanyId?: string | null;
  onboardingRequired: boolean;
  nextRoute: string | null;
  /** Proteção da conta, como o servidor respondeu por último; null: ainda não se sabe. */
  secondFactor?: SecondFactorState | null;
}

interface AuthState extends AuthSessionInput {
  /** Quando o servidor respondeu sobre a proteção da conta pela última vez (ms). */
  secondFactorAt: number;
  selectedTenantId: string | null;
  selectedCompanyId: string | null;
  ready: boolean;

  setSession: (patch: Partial<AuthSessionInput>) => void;
  setTokens: (tokens: { accessToken: string | null; sessionId?: string | null; expiresAt?: string | null }) => void;
  setPermissions: (perms: PlatformPermission[], role?: AppRole | null) => void;
  setOnboardingState: (input: { onboardingRequired: boolean; nextRoute?: string | null }) => void;
  setSelectedCompany: (companyId: string | null) => void;
  markReady: () => void;
  clear: () => void;
  /** A sessão que o servidor recusou: tudo sai, menos os rascunhos da própria pessoa. Devolve quantos ficaram. */
  endedByServer: () => number;

  /** Selectors — kept as methods so consumers avoid re-render churn. */
  isAuthenticated: () => boolean;
  isExpired: () => boolean;
  hasPermission: (perm: PlatformPermission) => boolean;
  hasAnyPermission: (perms: PlatformPermission[]) => boolean;
}

/** O mínimo para reabrir a sessão: ids opacos, nenhum dado pessoal. */
type PersistedAuthState = Pick<AuthState, "sessionId" | "selectedTenantId" | "selectedCompanyId">;

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function pickPersistedSession(source: unknown): PersistedAuthState {
  const state = source && typeof source === "object" ? (source as Record<string, unknown>) : {};
  return {
    sessionId: stringOrNull(state.sessionId),
    selectedTenantId: stringOrNull(state.selectedTenantId),
    selectedCompanyId: stringOrNull(state.selectedCompanyId),
  };
}

const EMPTY: AuthSessionInput & { secondFactorAt: number; selectedTenantId: null; selectedCompanyId: null } = {
  accessToken: null,
  sessionId: null,
  expiresAt: null,
  user: null,
  tenant: null,
  companies: [],
  memberships: [],
  permissions: [],
  effectiveRole: null,
  access: null,
  accessCompanyId: null,
  onboardingRequired: false,
  nextRoute: null,
  secondFactor: null,
  secondFactorAt: 0,
  selectedTenantId: null,
  selectedCompanyId: null,
};

/** Muda e some: só o aviso do navegador às outras abas interessa (`session-cache-guard`). */
export const SIGNED_OUT_KEY = "dz23.saida";
function announceSignOut(): void {
  try {
    localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()));
    localStorage.removeItem(SIGNED_OUT_KEY);
  } catch {
    // Storage bloqueado: também não há rascunho gravado.
  }
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      ...EMPTY,
      ready: false,

      setSession: (patch) =>
        set((s) => {
          const availableCompanies = patch.companies ?? s.companies;
          const selectedCompanyStillAvailable = Boolean(
            s.selectedCompanyId && availableCompanies.some((company) => company.id === s.selectedCompanyId),
          );
          const selectedCompanyId = selectedCompanyStillAvailable
            ? s.selectedCompanyId
            : patch.tenant?.company.id ?? s.selectedCompanyId;

          return {
            ...s,
            ...patch,
            ...(patch.secondFactor === undefined ? {} : { secondFactorAt: Date.now() }),
            selectedTenantId: selectedCompanyStillAvailable
              ? s.selectedTenantId
              : patch.tenant?.workspace.id ?? s.selectedTenantId,
            selectedCompanyId,
          };
        }),
      setTokens: ({ accessToken, sessionId, expiresAt }) =>
        set((state) => ({
          accessToken,
          sessionId: sessionId ?? state.sessionId ?? null,
          expiresAt: expiresAt ?? null,
        })),
      setPermissions: (permissions, role) =>
        set({ permissions, effectiveRole: role ?? get().effectiveRole }),
      setOnboardingState: ({ onboardingRequired, nextRoute }) =>
        set({
          onboardingRequired,
          nextRoute: onboardingRequired ? (nextRoute ?? "/onboarding") : (nextRoute ?? null),
        }),
      setSelectedCompany: (companyId) =>
        set((state) => ({
          selectedCompanyId: companyId,
          selectedTenantId: state.memberships?.find((membership) => membership.companyId === companyId)?.workspaceId ?? state.selectedTenantId,
        })),
      markReady: () => set({ ready: true }),
      clear: () => {
        set({ ...EMPTY, ready: true });
        // F02-FIX4 item 2: sem sessão, nada de autenticação fica no navegador (nem a chave vazia).
        useAuthStore.persist.clearStorage();
        // F1-FIX3 item 11: quem sai por conta própria não deixa rascunho de formulário no navegador.
        clearDrafts();
        lockDrafts();
        announceSignOut();
      },

      endedByServer: () => {
        const userId = get().user?.id;
        // Sem saber de quem é a sessão (aberta já recusada), os rascunhos esperam: quem entrar apaga os que não forem dela.
        const kept = userId ? keepDraftsOf(userId) : 0;
        lockDrafts();
        set({ ...EMPTY, ready: true });
        useAuthStore.persist.clearStorage();
        return kept;
      },

      isAuthenticated: () => !!get().accessToken && !get().isExpired(),
      isExpired: () => {
        const exp = get().expiresAt;
        if (!exp) return false;
        const t = Date.parse(exp);
        return Number.isFinite(t) ? t <= Date.now() : false;
      },
      hasPermission: (perm) => get().permissions.includes(perm),
      hasAnyPermission: (perms) => {
        const list = get().permissions;
        return perms.some((p) => list.includes(p));
      },
    }),
    {
      name: "dz23.auth",
      storage: createJSONStorage(() => localStorage),
      // v4 (F02-FIX4 item 2): só o que reabre a sessão fica no navegador — o id da sessão e a
      // empresa escolhida. Nome, e-mail, empresas, vínculos, permissões e acesso voltam pelo
      // `/me` a cada abertura (o AuthProvider já espera o `/me` antes de liberar as rotas).
      // O salvo por versões antigas (v0–v3) perde todo o resto na migração.
      version: 4,
      migrate: (persisted) => pickPersistedSession(persisted) as unknown as AuthState,
      partialize: (s) => pickPersistedSession(s),
    },
  ),
);

/** Non-hook accessor for modules that cannot use React (HTTP client). */
export const authStore = {
  getState: () => useAuthStore.getState(),
  subscribe: useAuthStore.subscribe,
};
