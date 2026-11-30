import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AppRole, Permission, Session, User } from "@/types/auth";
import { permissionsForRole } from "@/types/auth";
import { runtime } from "@/config/runtime";
import { ApiError } from "@/lib/api";
import { AuthContext, type AuthContextValue } from "./auth-context";
import {
  AuthApiClient,
  assertApiModeConfigured,
  type DeviceSession,
} from "@/services/auth/auth-api-client";
import {
  normalizeAuthSession,
  normalizeMePayload,
  type NormalizedAuthSession,
} from "@/services/auth/auth-mappers";
import { PasskeyApiClient } from "@/services/auth/passkey-api-client";
import { useAuthStore, type AuthSessionInput } from "@/stores/authStore";

const LEGACY_STORAGE_KEY = "sofia_session_v1";
const AUTH_STORAGE_KEY = "dz23.auth";

type BootstrapAuthState = AuthSessionInput & {
  selectedTenantId?: string | null;
  selectedCompanyId?: string | null;
};

function createDevelopmentUser(): User {
  // Em desenvolvimento local sem backend abrimos o painel para validação visual.
  const role: AppRole = "super_admin";
  const perms = [
    ...permissionsForRole(role),
    "platform.admin",
    "platform.read",
  ] as User["permissions"];
  return {
    id: "dev-user",
    name: "Usuário Dev",
    email: "dev@dz23.local",
    role,
    permissions: [...new Set(perms)],
    isPlatformAdmin: true,
    backendRole: "platform_owner",
  };
}

function buildSession(normalized: NormalizedAuthSession): Session {
  return {
    user: normalized.user,
    issuedAt: new Date().toISOString(),
    expiresAt: normalized.expiresAt ?? new Date(Date.now() + 3600_000).toISOString(),
    accessToken: normalized.accessToken ?? undefined,
    sessionId: normalized.sessionId,
  };
}

function persistNormalizedSession(normalized: NormalizedAuthSession): void {
  useAuthStore.getState().setSession({
    accessToken: normalized.accessToken,
    sessionId: normalized.sessionId,
    expiresAt: normalized.expiresAt,
    user: normalized.user,
    tenant: normalized.tenant,
    companies: normalized.companies,
    memberships: normalized.memberships,
    permissions: normalized.permissions,
    effectiveRole: normalized.effectiveRole,
    onboardingRequired: normalized.onboardingRequired,
    nextRoute: normalized.nextRoute,
  });
  useAuthStore.getState().markReady();
}

function readBootstrapAuthState(): BootstrapAuthState {
  const live = useAuthStore.getState();
  if (live.accessToken || live.user) return live;
  if (typeof window === "undefined") return live;

  try {
    const raw = window.localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return live;
    const parsed = JSON.parse(raw) as { state?: Partial<BootstrapAuthState> };
    if (!parsed.state || typeof parsed.state !== "object") return live;
    return { ...live, ...parsed.state };
  } catch {
    return live;
  }
}

function loadDevelopmentUser(): User | null {
  const fallback = createDevelopmentUser();
  try {
    const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<User>;
      const role = (parsed.role as AppRole) ?? "admin";
      return {
        id: parsed.id ?? fallback.id,
        name: parsed.name ?? fallback.name,
        email: parsed.email ?? fallback.email,
        avatarUrl: parsed.avatarUrl,
        role,
        permissions: parsed.permissions ?? permissionsForRole(role),
        isPlatformAdmin: parsed.isPlatformAdmin ?? fallback.isPlatformAdmin,
      };
    }
  } catch {
    // ignore malformed local legacy sessions
  }
  try {
    localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(fallback));
  } catch {
    // ignore
  }
  return fallback;
}

function isSessionInvalidationError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.code === "unauthorized" || error.code === "forbidden";
}

function currentUserAfterSupersededOperation(): User {
  const currentUser = useAuthStore.getState().user;
  if (currentUser) return currentUser;
  throw new Error("AUTH_OPERATION_SUPERSEDED");
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const persisted = readBootstrapAuthState();
  const hasPersistedApiSession = Boolean(persisted.sessionId);
  const authOperationRef = useRef(0);
  const interactiveAuthOperationRef = useRef<number | null>(null);
  const [user, setUser] = useState<User | null>(() =>
    runtime.USE_REST_API ? null : loadDevelopmentUser(),
  );
  const [session, setSession] = useState<Session | null>(() => {
    return null;
  });
  const [loading, setLoading] = useState(runtime.USE_REST_API && hasPersistedApiSession);

  useEffect(() => {
    if (runtime.USE_REST_API) return;
    try {
      if (user) localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(user));
      else localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // ignore
    }
  }, [user]);

  useEffect(() => {
    let cancelled = false;
    const persistedSessionId = persisted.sessionId;
    if (!runtime.USE_REST_API || !persistedSessionId) {
      useAuthStore.getState().markReady();
      return;
    }
    const bootstrapSessionId = persistedSessionId;
    const bootstrapOperation = authOperationRef.current;

    async function bootstrap() {
      try {
        assertApiModeConfigured();
        const tokens = await AuthApiClient.refresh({ sessionId: bootstrapSessionId });
        if (cancelled || bootstrapOperation !== authOperationRef.current) return;
        useAuthStore.getState().setTokens(tokens);
        const normalized = normalizeMePayload(await AuthApiClient.me(tokens.accessToken));
        if (cancelled || bootstrapOperation !== authOperationRef.current) return;
        const latest = useAuthStore.getState();
        const hydrated: NormalizedAuthSession = {
          ...normalized,
          accessToken: tokens.accessToken,
          sessionId: normalized.sessionId ?? latest.sessionId ?? bootstrapSessionId,
          expiresAt: tokens.expiresAt ?? latest.expiresAt ?? normalized.expiresAt,
          onboardingRequired: normalized.onboardingRequired,
          nextRoute: normalized.nextRoute,
        };
        persistNormalizedSession(hydrated);
        setUser(hydrated.user);
        setSession(buildSession(hydrated));
      } catch (error) {
        if (!cancelled && bootstrapOperation === authOperationRef.current) {
          if (isSessionInvalidationError(error)) {
            useAuthStore.getState().clear();
            setUser(null);
            setSession(null);
          } else {
            useAuthStore.getState().markReady();
          }
        }
      } finally {
        if (!cancelled && bootstrapOperation === authOperationRef.current) setLoading(false);
      }
    }

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [persisted.sessionId]);

  const beginInteractiveAuthOperation = () => {
    const operation = ++authOperationRef.current;
    interactiveAuthOperationRef.current = operation;
    return operation;
  };

  const finishInteractiveAuthOperation = (operation: number) => {
    if (interactiveAuthOperationRef.current === operation) {
      interactiveAuthOperationRef.current = null;
    }
  };

  const signIn = useCallback(async (email: string, password: string, tenantSlug?: string) => {
    const operation = beginInteractiveAuthOperation();
    try {
      if (!email || !password) throw new Error("E-mail e senha são obrigatórios");

      if (!runtime.USE_REST_API) {
        // Em desenvolvimento local, contas DZ23 entram como dono da plataforma.
        // Qualquer outra conta entra como usuário comum para refletir a experiência real.
        const normalizedEmail = email.trim().toLowerCase();
        const isPlatformOwner =
          /@dz23\.com\.br$/.test(normalizedEmail) && normalizedEmail.startsWith("adm");
        const role: AppRole = isPlatformOwner ? "super_admin" : "employee";
        const basePerms = permissionsForRole(role);
        const perms = isPlatformOwner
          ? ([...basePerms, "platform.admin", "platform.read"] as User["permissions"])
          : (basePerms as User["permissions"]);
        const next: User = {
          id: `user_${Date.now()}`,
          name: email.split("@")[0] || "Usuário",
          email,
          role,
          permissions: [...new Set(perms)],
          isPlatformAdmin: isPlatformOwner,
          backendRole: isPlatformOwner ? "platform_owner" : "member",
        };
        setUser(next);
        setSession({
          user: next,
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
        try {
          localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(next));
        } catch {
          /* ignore */
        }
        return next;
      }

      assertApiModeConfigured();
      // Identity discovery must remain tenant-neutral. Supplying the deployment's
      // default slugs here prevents valid users from other tenants from signing in.
      // tenantSlug is only sent after the API asked which company to sign in to.
      const authPayload = await AuthApiClient.login({
        email,
        password,
        ...(tenantSlug ? { tenantSlug } : {}),
      });
      if (operation !== authOperationRef.current) return currentUserAfterSupersededOperation();

      const normalized = normalizeAuthSession(authPayload, email);
      persistNormalizedSession(normalized);
      setUser(normalized.user);
      setSession(buildSession(normalized));
      return normalized.user;
    } finally {
      finishInteractiveAuthOperation(operation);
    }
  }, []);

  const signInWithPasskey = useCallback(async (email: string) => {
    const operation = beginInteractiveAuthOperation();
    try {
      if (!email.trim()) throw new Error("Informe o e-mail da conta");
      if (!runtime.USE_REST_API) throw new Error("Passkeys exigem o backend real.");
      assertApiModeConfigured();
      const authPayload = await PasskeyApiClient.login(email);
      if (operation !== authOperationRef.current) return currentUserAfterSupersededOperation();
      const normalized = normalizeAuthSession(authPayload, email);
      persistNormalizedSession(normalized);
      setUser(normalized.user);
      setSession(buildSession(normalized));
      return normalized.user;
    } finally {
      finishInteractiveAuthOperation(operation);
    }
  }, []);

  const signInWithGoogleCredential = useCallback(async (credential: string) => {
    const operation = beginInteractiveAuthOperation();
    try {
      if (!runtime.USE_REST_API) throw new Error("Entrar com Google exige o backend real.");
      assertApiModeConfigured();
      const authPayload = await AuthApiClient.loginWithGoogle(credential);
      if (operation !== authOperationRef.current) return currentUserAfterSupersededOperation();
      const normalized = normalizeAuthSession(authPayload);
      persistNormalizedSession(normalized);
      setUser(normalized.user);
      setSession(buildSession(normalized));
      return normalized.user;
    } finally {
      finishInteractiveAuthOperation(operation);
    }
  }, []);

  const signUp = useCallback(async (input: { name: string; email: string; password: string }) => {
    if (runtime.USE_REST_API) {
      throw new Error(
        "Para criar uma conta, escolha um plano e conclua o checkout seguro em /checkout.",
      );
    }
    if (!input.name || !input.email || !input.password) throw new Error("Campos obrigatórios");
    const role: AppRole = "admin";
    const next: User = {
      id: `user_${Date.now()}`,
      name: input.name,
      email: input.email,
      role,
      permissions: permissionsForRole(role),
    };
    setUser(next);
    return next;
  }, []);

  const refreshSession = useCallback(async () => {
    if (!runtime.USE_REST_API) return session?.accessToken ?? null;
    if (interactiveAuthOperationRef.current !== null) return null;
    const operation = ++authOperationRef.current;
    const currentSessionId = session?.sessionId ?? useAuthStore.getState().sessionId ?? null;
    if (!currentSessionId) return null;
    let next;
    try {
      next = await AuthApiClient.refresh({
        sessionId: currentSessionId,
      });
    } catch (error) {
      if (operation !== authOperationRef.current) return null;
      useAuthStore.getState().clear();
      setUser(null);
      setSession(null);
      throw error;
    }
    if (operation !== authOperationRef.current) return null;
    useAuthStore.getState().setTokens(next);
    useAuthStore.getState().setOnboardingState({
      onboardingRequired: next.onboardingRequired,
      nextRoute: next.nextRoute,
    });
    setSession((current) =>
      current
        ? {
            ...current,
            accessToken: next.accessToken,
            expiresAt: next.expiresAt,
            sessionId: next.sessionId ?? current.sessionId,
          }
        : current,
    );
    return next.accessToken;
  }, [session]);

  const signOut = useCallback(async () => {
    const operation = beginInteractiveAuthOperation();
    try {
      if (runtime.USE_REST_API) {
        const currentSessionId = session?.sessionId ?? null;
        if (currentSessionId) {
          await AuthApiClient.logout({ sessionId: currentSessionId }).catch(() => undefined);
        }
        if (operation !== authOperationRef.current) return;
        useAuthStore.getState().clear();
      }
      setUser(null);
      setSession(null);
    } finally {
      finishInteractiveAuthOperation(operation);
    }
  }, [session?.sessionId]);

  const listSessions = useCallback(async (): Promise<DeviceSession[]> => {
    if (!runtime.USE_REST_API) return [];
    return AuthApiClient.listSessions();
  }, []);

  const renameSession = useCallback(async (sessionId: string, deviceLabel: string) => {
    if (!runtime.USE_REST_API) throw new Error("Sessões reais exigem VITE_API_MODE=api.");
    return AuthApiClient.renameSession(sessionId, deviceLabel);
  }, []);

  const revokeSession = useCallback(
    async (sessionId: string) => {
      if (!runtime.USE_REST_API) return;
      await AuthApiClient.revokeSession(sessionId);
      if (session?.sessionId === sessionId) {
        useAuthStore.getState().clear();
        setUser(null);
        setSession(null);
      }
    },
    [session?.sessionId],
  );

  const revokeOtherSessions = useCallback(async () => {
    assertApiModeConfigured();
    return (await AuthApiClient.revokeOtherSessions()).revokedCount;
  }, []);

  const setRole = useCallback((role: AppRole, permissionsOverride?: Permission[]) => {
    if (runtime.USE_REST_API && !import.meta.env.DEV) return;
    setUser((current) =>
      current
        ? {
            ...current,
            role,
            permissions: permissionsOverride ?? permissionsForRole(role),
          }
        : current,
    );
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isAuthenticated: runtime.USE_REST_API ? Boolean(user && session?.accessToken) : !!user,
      session,
      loading,
      signIn,
      signInWithPasskey,
      signInWithGoogleCredential,
      signUp,
      signOut,
      refreshSession,
      listSessions,
      renameSession,
      revokeSession,
      revokeOtherSessions,
      setRole,
    }),
    [
      user,
      session,
      loading,
      signIn,
      signInWithPasskey,
      signInWithGoogleCredential,
      signUp,
      signOut,
      refreshSession,
      listSessions,
      renameSession,
      revokeSession,
      revokeOtherSessions,
      setRole,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
