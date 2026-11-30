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
import type { AppRole, Permission, User } from "@/types/auth";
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
  permissions: Permission[];
  effectiveRole: AppRole | null;
  onboardingRequired: boolean;
  nextRoute: string | null;
}

interface AuthState extends AuthSessionInput {
  selectedTenantId: string | null;
  selectedCompanyId: string | null;
  ready: boolean;

  setSession: (patch: Partial<AuthSessionInput>) => void;
  setTokens: (tokens: { accessToken: string | null; sessionId?: string | null; expiresAt?: string | null }) => void;
  setPermissions: (perms: Permission[], role?: AppRole | null) => void;
  setOnboardingState: (input: { onboardingRequired: boolean; nextRoute?: string | null }) => void;
  setSelectedCompany: (companyId: string | null) => void;
  markReady: () => void;
  clear: () => void;

  /** Selectors — kept as methods so consumers avoid re-render churn. */
  isAuthenticated: () => boolean;
  isExpired: () => boolean;
  hasPermission: (perm: Permission) => boolean;
  hasAnyPermission: (perms: Permission[]) => boolean;
}

const EMPTY: AuthSessionInput & { selectedTenantId: null; selectedCompanyId: null } = {
  accessToken: null,
  sessionId: null,
  expiresAt: null,
  user: null,
  tenant: null,
  companies: [],
  memberships: [],
  permissions: [],
  effectiveRole: null,
  onboardingRequired: false,
  nextRoute: null,
  selectedTenantId: null,
  selectedCompanyId: null,
};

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
      version: 2,
      migrate: (persisted) => {
        if (!persisted || typeof persisted !== "object") return persisted as AuthState;
        const legacy = persisted as Record<string, unknown>;
        const { accessToken: _accessToken, refreshToken: _refreshToken, ...safe } = legacy;
        void _accessToken;
        void _refreshToken;
        return { ...safe, accessToken: null } as unknown as AuthState;
      },
      partialize: (s) => ({
        sessionId: s.sessionId,
        expiresAt: s.expiresAt,
        user: s.user,
        tenant: s.tenant,
        companies: s.companies,
        memberships: s.memberships,
        permissions: s.permissions,
        effectiveRole: s.effectiveRole,
        onboardingRequired: s.onboardingRequired,
        nextRoute: s.nextRoute,
        selectedTenantId: s.selectedTenantId,
        selectedCompanyId: s.selectedCompanyId,
      }),
    },
  ),
);

/** Non-hook accessor for modules that cannot use React (HTTP client). */
export const authStore = {
  getState: () => useAuthStore.getState(),
  subscribe: useAuthStore.subscribe,
};
