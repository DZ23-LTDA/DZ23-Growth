import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type { AppRole, Session, User } from "@/types/auth";
import { isPlatformPermission, normalizeAppRole } from "@/types/auth";
import { runtime } from "@/config/runtime";
import { ApiError } from "@/lib/api";
import { AuthContext, type AuthContextValue, type PasskeyStep } from "./auth-context";
import {
  AuthApiClient,
  assertApiModeConfigured,
  type AuthResponseData,
  type DeviceSession,
  type TokenPairResponse,
} from "@/services/auth/auth-api-client";
import {
  normalizeAuthSession,
  normalizeMePayload,
  type NormalizedAuthSession,
} from "@/services/auth/auth-mappers";
import { PasskeyApiClient } from "@/services/auth/passkey-api-client";
import { TotpApiClient } from "@/services/auth/totp-api-client";
import { useAuthStore, type AuthSessionInput } from "@/stores/authStore";

const LEGACY_STORAGE_KEY = "sofia_session_v1";

/**
 * F1-I4 (A07): refresh e `/api/auth/me` da sessão salva. Começam no primeiro render do
 * `AuthProvider`, sem esperar a árvore inteira montar até o efeito rodar, e o `/me` sai assim
 * que o refresh responde, antes de qualquer render causado pelo token novo. O efeito de bootstrap
 * consome estes pedidos (um por sessão salva) e os descarta no fim.
 */
interface SessionBootstrapRequest {
  sessionId: string;
  tokens: Promise<TokenPairResponse>;
  me: Promise<AuthResponseData>;
}

let sessionBootstrapRequest: SessionBootstrapRequest | null = null;

function startSessionBootstrap(sessionId: string): SessionBootstrapRequest {
  if (sessionBootstrapRequest?.sessionId === sessionId) return sessionBootstrapRequest;
  let tokens: Promise<TokenPairResponse>;
  try {
    assertApiModeConfigured();
    tokens = AuthApiClient.refresh({ sessionId });
  } catch (error) {
    tokens = Promise.reject(error);
  }
  const me = tokens.then((pair) => {
    // Um login manual trocou a sessão enquanto o refresh rodava: o `/me` da antiga não sai.
    if (useAuthStore.getState().sessionId !== sessionId) throw new Error("AUTH_OPERATION_SUPERSEDED");
    return AuthApiClient.me(pair.accessToken);
  });
  // Quem consome é o efeito; se ele for cancelado, a falha não pode virar rejeição sem dono.
  tokens.catch(() => undefined);
  me.catch(() => undefined);
  sessionBootstrapRequest = { sessionId, tokens, me };
  return sessionBootstrapRequest;
}

function finishSessionBootstrap(request: SessionBootstrapRequest): void {
  if (sessionBootstrapRequest === request) sessionBootstrapRequest = null;
}

const AUTH_STORAGE_KEY = "dz23.auth";

type BootstrapAuthState = AuthSessionInput & {
  selectedTenantId?: string | null;
  selectedCompanyId?: string | null;
};

function createDevelopmentUser(): User {
  // Em desenvolvimento local sem backend abrimos o painel para validação visual.
  const role: AppRole = "platform_owner";
  return {
    id: "dev-user",
    name: "Usuário Dev",
    email: "dev@dz23.local",
    role,
    permissions: ["platform.admin", "platform.read"],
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

/**
 * A resposta do login só traz os ids das empresas. Nome da empresa e perfil de acesso vêm do `/me`; sem
 * ele a pessoa entrava com "Empresa não identificada" e o menu vazio até recarregar a página. Se o `/me`
 * falhar, entra com o que o login trouxe: nada de acesso é inventado e a tela oferece tentar de novo.
 */
async function completeLoginSession(payload: AuthResponseData, email?: string): Promise<NormalizedAuthSession> {
  const login = normalizeAuthSession(payload, email);
  if (login.access || !login.accessToken) return login;
  try {
    const me = normalizeAuthSession(await AuthApiClient.me(login.accessToken), login.user.email);
    return { ...me, accessToken: login.accessToken, sessionId: login.sessionId ?? me.sessionId, expiresAt: login.expiresAt ?? me.expiresAt };
  } catch {
    return login;
  }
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
    access: normalized.access,
    accessCompanyId: normalized.accessCompanyId,
    onboardingRequired: normalized.onboardingRequired,
    nextRoute: normalized.nextRoute,
    secondFactor: normalized.secondFactor,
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
      // ADM-SEP: sessão local antiga com `super_admin` volta como `platform_owner`.
      const role = parsed.role ? normalizeAppRole(parsed.role) : "admin";
      return {
        id: parsed.id ?? fallback.id,
        name: parsed.name ?? fallback.name,
        email: parsed.email ?? fallback.email,
        avatarUrl: parsed.avatarUrl,
        role,
        permissions: (parsed.permissions ?? []).filter(isPlatformPermission),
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

/** O servidor encerrou a sessão (senha, papel ou permissão que mudou, ou prazo). O que a pessoa preenchia fica, e ela é avisada. */
function endSessionRefusedByServer(): void {
  if (useAuthStore.getState().endedByServer() === 0) return;
  toast.info("Guardamos o que você estava preenchendo", {
    id: "rascunho-guardado",
    description: "Está protegido neste navegador por até 7 dias e só abre quando você entrar de novo, na mesma empresa. Se outra pessoa entrar aqui antes, é apagado. Senhas não ficam guardadas.",
    duration: 30_000,
  });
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
  const [serverUnavailable, setServerUnavailable] = useState(false);
  // Uma vez por montagem: os pedidos da sessão salva saem já no primeiro render.
  useState(() => {
    if (runtime.USE_REST_API && persisted.sessionId) startSessionBootstrap(persisted.sessionId);
    return null;
  });

  useEffect(() => {
    if (runtime.USE_REST_API) return;
    try {
      if (user) localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(user));
      else localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // ignore
    }
  }, [user]);

  // A sessão salva só é renovada na montagem. Depois disso, login e troca de empresa gravam uma
  // sessão nova no store, e renovar aqui de novo seria um refresh que ninguém pediu (e com a
  // sessão já substituída). Por isso o efeito usa a sessão lida na primeira renderização.
  const [mountSessionId] = useState(() => persisted.sessionId);

  useEffect(() => {
    let cancelled = false;
    const persistedSessionId = mountSessionId;
    if (!runtime.USE_REST_API || !persistedSessionId) {
      useAuthStore.getState().markReady();
      return;
    }
    const bootstrapSessionId = persistedSessionId;
    const bootstrapOperation = authOperationRef.current;

    const request = startSessionBootstrap(bootstrapSessionId);

    async function bootstrap() {
      try {
        const tokens = await request.tokens;
        if (cancelled || bootstrapOperation !== authOperationRef.current) return;
        // O `/me` já saiu junto do refresh; gravar o token só depois não atrasa o pedido.
        useAuthStore.getState().setTokens(tokens);
        const normalized = normalizeMePayload(await request.me);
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
            endSessionRefusedByServer();
            setUser(null);
            setSession(null);
          } else {
            // A sessão não foi recusada, só não deu para conferir: nada de mandar a pessoa entrar de novo.
            setServerUnavailable(true);
            useAuthStore.getState().markReady();
          }
        }
      } finally {
        finishSessionBootstrap(request);
        if (!cancelled && bootstrapOperation === authOperationRef.current) setLoading(false);
      }
    }

    void bootstrap();
    return () => {
      cancelled = true;
      // Pedido de uma montagem que saiu não serve para a próxima (token de outra hora).
      finishSessionBootstrap(request);
    };
  }, [mountSessionId]);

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

  const signIn = useCallback(async (email: string, password: string, tenantSlug?: string, invitationToken?: string) => {
    const operation = beginInteractiveAuthOperation();
    try {
      if (!email || !password) throw new Error("E-mail e senha são obrigatórios");

      if (!runtime.USE_REST_API) {
        // Em desenvolvimento local, contas DZ23 entram como dono da plataforma.
        // Qualquer outra conta entra como usuário comum para refletir a experiência real.
        const normalizedEmail = email.trim().toLowerCase();
        const isPlatformOwner =
          /@dz23\.com\.br$/.test(normalizedEmail) && normalizedEmail.startsWith("adm");
        const role: AppRole = isPlatformOwner ? "platform_owner" : "employee";
        const next: User = {
          id: `user_${Date.now()}`,
          name: email.split("@")[0] || "Usuário",
          email,
          role,
          permissions: isPlatformOwner ? ["platform.admin", "platform.read"] : [],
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
        ...(invitationToken ? { invitationToken } : {}),
      });
      if (operation !== authOperationRef.current) return currentUserAfterSupersededOperation();

      const normalized = await completeLoginSession(authPayload, email);
      if (operation !== authOperationRef.current) return currentUserAfterSupersededOperation();
      persistNormalizedSession(normalized);
      setUser(normalized.user);
      setSession(buildSession(normalized));
      return normalized.user;
    } finally {
      finishInteractiveAuthOperation(operation);
    }
  }, []);

  const completePasskeyEntry = useCallback(async (enter: () => Promise<AuthResponseData>, email?: string) => {
    const operation = beginInteractiveAuthOperation();
    try {
      if (!runtime.USE_REST_API) throw new Error("A chave de acesso exige o servidor real.");
      assertApiModeConfigured();
      const authPayload = await enter();
      if (operation !== authOperationRef.current) return currentUserAfterSupersededOperation();
      const normalized = await completeLoginSession(authPayload, email);
      if (operation !== authOperationRef.current) return currentUserAfterSupersededOperation();
      persistNormalizedSession(normalized);
      setUser(normalized.user);
      setSession(buildSession(normalized));
      return normalized.user;
    } finally {
      finishInteractiveAuthOperation(operation);
    }
  }, []);

  const signInWithPasskey = useCallback(async (email: string) => {
    if (!email.trim()) throw new Error("Informe o e-mail da conta");
    return completePasskeyEntry(() => PasskeyApiClient.login(email), email);
  }, [completePasskeyEntry]);

  const signInWithPasskeyStep = useCallback(async (step: PasskeyStep) => completePasskeyEntry(() => {
    if (step.kind === "tenant") return PasskeyApiClient.chooseTenant(step.challengeId, step.tenantSlug);
    if (step.kind === "password") return PasskeyApiClient.confirmPassword(step.challengeId, step.password);
    return PasskeyApiClient.loginAfterPassword(step);
  }, step.kind === "password_first" ? step.email : undefined), [completePasskeyEntry]);

  const signInWithGoogleCredential = useCallback(async (credential: string, invitationToken?: string) => {
    const operation = beginInteractiveAuthOperation();
    try {
      if (!runtime.USE_REST_API) throw new Error("Entrar com Google exige o backend real.");
      assertApiModeConfigured();
      const authPayload = await AuthApiClient.loginWithGoogle(credential, ...(invitationToken ? [invitationToken] : []));
      if (operation !== authOperationRef.current) return currentUserAfterSupersededOperation();
      const normalized = await completeLoginSession(authPayload);
      if (operation !== authOperationRef.current) return currentUserAfterSupersededOperation();
      persistNormalizedSession(normalized);
      setUser(normalized.user);
      setSession(buildSession(normalized));
      return normalized.user;
    } finally {
      finishInteractiveAuthOperation(operation);
    }
  }, []);

  // F1-E3: segundo passo do login de quem tem verificação em duas etapas.
  const signInWithTotp = useCallback(async (challengeId: string, code: string) => {
    const operation = beginInteractiveAuthOperation();
    try {
      if (!runtime.USE_REST_API) throw new Error("A verificação em duas etapas exige o backend real.");
      assertApiModeConfigured();
      const authPayload = await TotpApiClient.login(challengeId, code);
      if (operation !== authOperationRef.current) return currentUserAfterSupersededOperation();
      const normalized = await completeLoginSession(authPayload);
      if (operation !== authOperationRef.current) return currentUserAfterSupersededOperation();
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
      permissions: [],
    };
    setUser(next);
    return next;
  }, []);

  const refreshSession = useCallback(async () => {
    if (!runtime.USE_REST_API) return session?.accessToken ?? null;
    if (interactiveAuthOperationRef.current !== null) return null;
    const operation = ++authOperationRef.current;
    // F1-E2: a troca de empresa reemite a sessão e grava o id novo no authStore; o id guardado
    // aqui no contexto passa a ser o da sessão revogada. O authStore vem primeiro.
    const currentSessionId = useAuthStore.getState().sessionId ?? session?.sessionId ?? null;
    if (!currentSessionId) return null;
    let next;
    try {
      next = await AuthApiClient.refresh({
        sessionId: currentSessionId,
      });
    } catch (error) {
      if (operation !== authOperationRef.current) return null;
      // Só a recusa de verdade (401 ou 403) encerra a sessão. Limite (429), servidor ou rede fora: o erro vai para a tela e a pessoa continua dentro.
      if (!isSessionInvalidationError(error)) throw error;
      endSessionRefusedByServer();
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
        // F1-E2: mesma regra da renovação — sair encerra a sessão em uso, que pode ser a reemitida.
        const currentSessionId = useAuthStore.getState().sessionId ?? session?.sessionId ?? null;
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

  // "Ver como" (só desenvolvimento): troca o papel exibido. O acesso na empresa continua vindo do
  // servidor (F1-C5); no modo mock, a pessoa é dona da empresa de exemplo.
  const setRole = useCallback((role: AppRole) => {
    if (runtime.USE_REST_API && !import.meta.env.DEV) return;
    setUser((current) => (current ? { ...current, role } : current));
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isAuthenticated: runtime.USE_REST_API ? Boolean(user && session?.accessToken) : !!user,
      session,
      loading,
      // Quem entrou depois da falha já foi atendido.
      serverUnavailable: serverUnavailable && !session,
      signIn,
      signInWithPasskey,
      signInWithPasskeyStep,
      signInWithGoogleCredential,
      signInWithTotp,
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
      serverUnavailable,
      signIn,
      signInWithPasskey,
      signInWithPasskeyStep,
      signInWithGoogleCredential,
      signInWithTotp,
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
