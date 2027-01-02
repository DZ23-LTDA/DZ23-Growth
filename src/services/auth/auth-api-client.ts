import type { PasskeySummary } from "./passkey-api-client";
import { api, ApiError } from "@/lib/api";
import { runtime } from "@/config/runtime";
import { currentRefreshAttempt, refreshAttemptAnswered } from "./refresh-attempt";
import { TotpRequiredError, isTotpChallenge } from "./totp-api-client";

export interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
  error?: {
    code?: string;
    message?: string;
  } | null;
  requestId?: string;
  timestamp?: string;
}

export interface LoginRequest {
  email: string;
  password: string;
  tenantSlug?: string;
  companySlug?: string;
  /** Convite aberto por quem já tem conta: aceito ao entrar se a pessoa ainda não participa de nenhuma empresa. */
  invitationToken?: string;
}

export interface GoogleAuthConfig {
  enabled: boolean;
  clientId?: string;
}

export interface RefreshRequest {
  sessionId: string;
}

export interface LogoutRequest {
  sessionId: string;
  revokeAllDevices?: boolean;
}

export interface PasswordResetRequest {
  email: string;
}

export interface PasswordResetConfirmRequest {
  token: string;
  password: string;
  /** Código do segundo fator (aplicativo ou recuperação), quando a conta tem um. */
  code?: string;
}

/** Chave de API desligada pela troca ou pela redefinição da senha. Na redefinição, só o dono da empresa religa. */
export interface SuspendedApiKey {
  name: string;
  maskedToken: string;
}

/** Chave de API ligada que a própria pessoa criou; nunca traz o segredo. */
export interface OwnApiKey extends SuspendedApiKey {
  id: string;
  lastUsedAt?: string;
}

export interface PasswordChangeRequest {
  /** As chaves de API que continuam ligadas; ausente, nenhuma muda. */
  keepApiKeyIds?: string[];
  currentPassword: string;
  newPassword: string;
}

export interface DeviceSession {
  sessionId: string;
  current?: boolean;
  status?: string;
  createdAt?: string;
  lastUsedAt?: string | null;
  expiresAt?: string | null;
  deviceLabel?: string | null;
  ipHint?: string | null;
  userAgentHint?: string | null;
}

export interface SecurityEvent {
  id: string;
  action:
    | "session_created"
    | "session_revoked"
    | "session_device_renamed"
    | "session_revoke_all_requested"
    | "refresh_reused"
    | "refresh_failed"
    | "passkey_registered"
    | "passkey_authenticated"
    | "passkey_authentication_failed"
    | "passkey_removed"
    | "credential_removed"
    | "second_factor_request";
  status: "success" | "failed" | "denied";
  createdAt: string;
  reasonCode?: string | null;
  deviceHint?: string | null;
}

/** Revisão das chaves de acesso logo depois de redefinir a senha. O bilhete vale pouco, uma vez, e só fica na memória da página. */
export interface PasskeyReview {
  ticket: string;
  expiresAt: string;
  passkeys: PasskeySummary[];
}

export interface TokenPairResponse {
  accessToken: string;
  expiresAt: string;
  sessionId?: string;
  onboardingRequired: boolean;
  nextRoute: "/onboarding" | null;
}

export type AuthResponseData = Record<string, unknown>;

export interface CompleteOnboardingProfileResponse {
  completed: true;
  completedAt: string;
  onboardingRequired: false;
  nextRoute: null;
}

const refreshRequests = new Map<string, Promise<TokenPairResponse>>();

/** F2-FIX14: espera máxima antes da única nova tentativa de um refresh com 429. */
export const REFRESH_RETRY_AFTER_CAP_MS = 10_000;
const REFRESH_RETRY_DEFAULT_MS = 1_000;
/** Renovação sem resposta: esperas antes de mandar o mesmo pedido de novo (dentro da janela em que o servidor o repete). */
export const REFRESH_LOST_RETRY_MS = [500, 1_500] as const;

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

function isRateLimited(error: unknown): error is ApiError {
  return error instanceof ApiError && error.code === "rate_limited";
}

function refreshRetryDelayMs(error: ApiError): number {
  const seconds = Number(error.details?.retryAfterSeconds);
  const wanted = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : REFRESH_RETRY_DEFAULT_MS;
  return Math.min(wanted, REFRESH_RETRY_AFTER_CAP_MS);
}

async function requestRefresh(input: RefreshRequest): Promise<TokenPairResponse> {
  const post = (body: RefreshRequest & { attemptId?: string }) => api.post<unknown>("/api/auth/refresh", body, {
    skipAuth: true,
    skipTenant: true,
    skipGlobalErrorHandler: true,
    retry: false,
    // A troca do cookie termina mesmo se a página sair no meio.
    keepalive: true,
  });
  const send = async () => {
    const attemptId = currentRefreshAttempt();
    try {
      const raw = await post({ ...input, attemptId }).catch((error: unknown) => {
        // Durante a atualização, uma API anterior recusa o campo que não conhece antes de tocar na sessão: vale o pedido de antes,
        // só desta vez. A que conhece o campo nunca responde assim.
        if (!(error instanceof ApiError) || error.httpStatus !== 400) throw error;
        return post(input);
      });
      refreshAttemptAnswered(attemptId);
      return unwrapEnvelope<TokenPairResponse>(raw);
    } catch (error) {
      if (error instanceof ApiError && (error.code === "unauthorized" || error.code === "forbidden")) refreshAttemptAnswered(attemptId);
      throw error;
    }
  };
  const once = async () => {
    for (const delayMs of REFRESH_LOST_RETRY_MS) {
      try {
        return await send();
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== "network") throw error;
        await wait(delayMs);
      }
    }
    return send();
  };
  // F2-FIX14: 429 no refresh (limite por sessão/IP) não é sessão vencida. Espera o Retry-After (até
  // 10 s) e tenta de novo UMA vez; se continuar 429, devolve o erro "rate_limited" — quem chama não
  // desloga por isso.
  const execute = async () => {
    try {
      return await once();
    } catch (error) {
      if (!isRateLimited(error)) throw error;
      await wait(refreshRetryDelayMs(error));
      return once();
    }
  };

  if (typeof navigator !== "undefined" && navigator.locks) {
    return navigator.locks.request("dz23-auth-refresh", execute);
  }
  return execute();
}

function unwrapEnvelope<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw) {
    const envelope = raw as ApiEnvelope<T>;
    if (envelope.success === false) {
      throw new ApiError({
        code: "server",
        message: envelope.error?.message ?? "Falha na autenticação.",
        requestId: envelope.requestId,
      });
    }
    return envelope.data as T;
  }
  if (raw && typeof raw === "object" && "data" in raw) {
    return (raw as { data: T }).data;
  }
  return raw as T;
}

/**
 * F1-E3: quem tem verificação em duas etapas recebe só o desafio (sem sessão). Vira
 * `TotpRequiredError`, que a tela de login trata pedindo o código.
 */
function requireSession(data: unknown): AuthResponseData {
  if (isTotpChallenge(data)) throw new TotpRequiredError(data);
  return data as AuthResponseData;
}

export const AuthApiClient = {
  async login(input: LoginRequest): Promise<AuthResponseData> {
    const raw = await api.post<unknown>("/api/auth/login", input, {
      skipAuth: true,
      skipTenant: true,
      skipGlobalErrorHandler: true,
      retry: false,
    });
    return requireSession(unwrapEnvelope<unknown>(raw));
  },

  async googleConfig(): Promise<GoogleAuthConfig> {
    const raw = await api.get<unknown>("/api/auth/google/config", {
      skipAuth: true,
      skipTenant: true,
      skipGlobalErrorHandler: true,
      retry: false,
    });
    return unwrapEnvelope<GoogleAuthConfig>(raw);
  },

  async loginWithGoogle(credential: string, invitationToken?: string): Promise<AuthResponseData> {
    const raw = await api.post<unknown>("/api/auth/google", { credential, acceptTerms: true, ...(invitationToken ? { invitationToken } : {}) }, {
      skipAuth: true,
      skipTenant: true,
      skipGlobalErrorHandler: true,
      retry: false,
    });
    return requireSession(unwrapEnvelope<unknown>(raw));
  },

  async refresh(input: RefreshRequest): Promise<TokenPairResponse> {
    const current = refreshRequests.get(input.sessionId);
    if (current) return current;

    const request = requestRefresh(input);
    refreshRequests.set(input.sessionId, request);
    try {
      return await request;
    } finally {
      if (refreshRequests.get(input.sessionId) === request) {
        refreshRequests.delete(input.sessionId);
      }
    }
  },

  async logout(input: LogoutRequest): Promise<void> {
    await api.post<unknown>("/api/auth/logout", input, {
      skipGlobalErrorHandler: true,
      retry: false,
    });
  },

  async requestPasswordReset(input: PasswordResetRequest): Promise<void> {
    await api.post<unknown>("/api/auth/password/reset/request", input, {
      skipAuth: true,
      skipTenant: true,
      skipGlobalErrorHandler: true,
      retry: false,
    });
  },

  async confirmPasswordReset(input: PasswordResetConfirmRequest): Promise<{ suspendedApiKeys: SuspendedApiKey[]; passkeyReview?: PasskeyReview }> {
    const raw = await api.post<unknown>("/api/auth/password/reset/confirm", input, {
      skipAuth: true,
      skipTenant: true,
      skipGlobalErrorHandler: true,
      retry: false,
    });
    const { suspendedApiKeys = [], passkeyReview } = unwrapEnvelope<{ suspendedApiKeys?: SuspendedApiKey[]; passkeyReview?: PasskeyReview }>(raw);
    return { suspendedApiKeys, ...(passkeyReview ? { passkeyReview } : {}) };
  },

  async changePassword(input: PasswordChangeRequest): Promise<{ revokedOtherSessions: number; suspendedApiKeys: SuspendedApiKey[] }> {
    const raw = await api.post<unknown>("/api/auth/password/change", input, {
      skipGlobalErrorHandler: true,
      retry: false,
    });
    const { revokedOtherSessions, suspendedApiKeys = [] } = unwrapEnvelope<{ revokedOtherSessions: number; suspendedApiKeys?: SuspendedApiKey[] }>(raw);
    return { revokedOtherSessions, suspendedApiKeys };
  },

  async ownApiKeys(): Promise<OwnApiKey[]> {
    return unwrapEnvelope<OwnApiKey[]>(await api.get<unknown>("/api/auth/own-api-keys", { skipGlobalErrorHandler: true, retry: false }));
  },

  async me(accessToken?: string | null): Promise<AuthResponseData> {
    const raw = await api.get<unknown>("/api/auth/me", {
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
      skipGlobalErrorHandler: true,
      retry: false,
    });
    return unwrapEnvelope<AuthResponseData>(raw);
  },

  async completeOnboardingProfile(): Promise<CompleteOnboardingProfileResponse> {
    const raw = await api.post<unknown>("/api/onboarding/profile/complete", {}, {
      skipGlobalErrorHandler: true,
      retry: false,
    });
    return unwrapEnvelope<CompleteOnboardingProfileResponse>(raw);
  },

  async listSessions(): Promise<DeviceSession[]> {
    const raw = await api.get<unknown>("/api/auth/sessions", {
      skipGlobalErrorHandler: true,
      retry: false,
    });
    const data = unwrapEnvelope<unknown>(raw);
    if (Array.isArray(data)) return data as DeviceSession[];
    if (data && typeof data === "object" && Array.isArray((data as { sessions?: unknown[] }).sessions)) {
      return (data as { sessions: DeviceSession[] }).sessions;
    }
    return [];
  },

  async listSecurityEvents(): Promise<SecurityEvent[]> {
    const raw = await api.get<unknown>("/api/auth/security-events", {
      skipGlobalErrorHandler: true,
      retry: false,
    });
    const data = unwrapEnvelope<unknown>(raw);
    if (data && typeof data === "object" && Array.isArray((data as { events?: unknown[] }).events)) {
      return (data as { events: SecurityEvent[] }).events;
    }
    return [];
  },

  async renameSession(sessionId: string, deviceLabel: string): Promise<DeviceSession> {
    const raw = await api.patch<unknown>(
      `/api/auth/sessions/${encodeURIComponent(sessionId)}`,
      { deviceLabel },
      { skipGlobalErrorHandler: true, retry: false },
    );
    return unwrapEnvelope<DeviceSession>(raw);
  },

  async revokeSession(sessionId: string): Promise<void> {
    await api.delete<unknown>(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, {
      skipGlobalErrorHandler: true,
      retry: false,
    });
  },

  async revokeOtherSessions(): Promise<{ revokedCount: number; preservedSessionId: string }> {
    const raw = await api.post<unknown>("/api/auth/sessions/revoke-others", {}, {
      skipGlobalErrorHandler: true,
      retry: false,
    });
    return unwrapEnvelope<{ revokedCount: number; preservedSessionId: string }>(raw);
  },
};

export function assertApiModeConfigured(): void {
  if (runtime.USE_REST_API && !runtime.API_URL) {
    throw new Error("VITE_API_URL precisa estar configurado para autenticação real.");
  }
}
