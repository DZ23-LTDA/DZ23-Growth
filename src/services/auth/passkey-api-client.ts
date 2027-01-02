import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";

import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import type { AuthResponseData } from "./auth-api-client";
import { PasskeySecondStepError } from "./passkey-errors";
import type { SavedOn } from "./passkey-names";

type Envelope<T> = { data: T };
export type PasskeySummary = { id: string; name: string; deviceType: string; backedUp: boolean; createdAt: string; lastUsedAt?: string; suspended?: boolean };
/** `recoveryCodes` só vem para quem ainda não tinha códigos, e só nesta resposta. */
export type RegisteredPasskey = PasskeySummary & { recoveryCodes?: string[] };
export type PasskeyStepUpResult = { accessToken: string; sessionId: string; expiresAt: string; authenticationMethods: string[]; authenticatedAt: string };

type EntryData = AuthResponseData | { status: "totp_required" | "password_required"; challengeId: string; methods?: string[] };

const publicOptions = { skipAuth: true, skipTenant: true, skipGlobalErrorHandler: true, retry: false } as const;
const privateOptions = { skipGlobalErrorHandler: true, retry: false } as const;

/** Uma das três respostas da entrada: entrou, falta o segundo fator ou falta a senha. */
function entered(data: EntryData): AuthResponseData {
  const step = data as { status?: unknown; challengeId?: unknown; methods?: unknown };
  if ((step.status === "totp_required" || step.status === "password_required") && typeof step.challengeId === "string") {
    const fallback = step.status === "password_required" ? ["password"] : ["totp"];
    throw new PasskeySecondStepError(step.challengeId, Array.isArray(step.methods) ? (step.methods as string[]) : fallback);
  }
  return data as AuthResponseData;
}

async function publicEntry(path: string, body: unknown): Promise<AuthResponseData> {
  return entered((await api.post<Envelope<EntryData>>(path, body, publicOptions)).data);
}

export const PasskeyApiClient = {
  async login(email: string): Promise<AuthResponseData> {
    const normalizedEmail = email.trim().toLowerCase();
    const options = (await api.post<Envelope<PublicKeyCredentialRequestOptionsJSON>>("/api/auth/passkeys/authentication/options", { email: normalizedEmail }, publicOptions)).data;
    const response = await startAuthentication({ optionsJSON: options });
    return publicEntry("/api/auth/passkeys/authentication/verify", { email: normalizedEmail, response });
  },
  /** A senha primeiro: só depois dela o servidor diz quais chaves a pessoa tem, e o navegador acha a que não aparece sozinha. */
  async loginAfterPassword({ email, password, tenantSlug }: { email: string; password: string; tenantSlug?: string }): Promise<AuthResponseData> {
    const path = "/api/auth/passkeys/authentication/password-first";
    const { challengeId, options } = (await api.post<Envelope<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }>>(
      `${path}/options`, { email: email.trim().toLowerCase(), password, ...(tenantSlug ? { tenantSlug } : {}) }, publicOptions,
    )).data;
    const response = await startAuthentication({ optionsJSON: options });
    return publicEntry(`${path}/verify`, { challengeId, response });
  },
  /** Segundo passo de quem tem mais de uma empresa: não pede a chave outra vez. */
  async chooseTenant(challengeId: string, tenantSlug: string): Promise<AuthResponseData> {
    return publicEntry("/api/auth/passkeys/authentication/tenant", { challengeId, tenantSlug });
  },
  async confirmPassword(challengeId: string, password: string): Promise<AuthResponseData> {
    return publicEntry("/api/auth/passkeys/authentication/password", { challengeId, password });
  },
  /** `emailProven` só informa a tela; quem protege é a recusa do servidor no cadastro. `canSendEmail` falso: o link de comprovação não sairia. */
  async list(): Promise<{ passkeys: PasskeySummary[]; emailProven: boolean; canSendEmail?: boolean }> {
    return (await api.get<Envelope<{ passkeys: PasskeySummary[]; emailProven: boolean; canSendEmail?: boolean }>>("/api/auth/passkeys", { retry: false })).data;
  },
  /** `skipStepUp` é só do próprio diálogo de confirmação, para ele não se abrir de dentro dele. */
  /** O nome pode depender de onde a chave foi salva, o que só se sabe depois da resposta do navegador. */
  async register(name: string | ((saved: SavedOn) => string), extra: { skipStepUp?: boolean } = {}): Promise<RegisteredPasskey> {
    const options = (await api.post<Envelope<PublicKeyCredentialCreationOptionsJSON>>("/api/auth/passkeys/registration/options", {}, { ...privateOptions, ...extra })).data;
    const response = await startRegistration({ optionsJSON: options });
    const chosen = typeof name === "string"
      ? name
      : name({ attachment: response.authenticatorAttachment, transports: response.response?.transports });
    return (await api.post<Envelope<RegisteredPasskey>>("/api/auth/passkeys/registration/verify", { name: chosen, response }, { ...privateOptions, ...extra })).data;
  },
  async stepUp(): Promise<PasskeyStepUpResult> {
    const options = (await api.post<Envelope<PublicKeyCredentialRequestOptionsJSON>>("/api/auth/passkeys/step-up/options", {}, { ...privateOptions, skipStepUp: true })).data;
    const response = await startAuthentication({ optionsJSON: options });
    const result = (await api.post<Envelope<PasskeyStepUpResult>>("/api/auth/passkeys/step-up/verify", { response }, { ...privateOptions, skipStepUp: true })).data;
    useAuthStore.getState().setTokens(result);
    return result;
  },
  /** Reativa uma chave suspensa: o navegador pede o próprio aparelho dela. */
  async reactivate(id: string): Promise<PasskeySummary> {
    const path = `/api/auth/passkeys/${encodeURIComponent(id)}/reactivation`;
    const options = (await api.post<Envelope<PublicKeyCredentialRequestOptionsJSON>>(`${path}/options`, {}, privateOptions)).data;
    const response = await startAuthentication({ optionsJSON: options });
    return (await api.post<Envelope<PasskeySummary>>(`${path}/verify`, { response }, privateOptions)).data;
  },
  /** O mesmo, sem sessão, com o bilhete que a redefinição de senha devolveu. */
  async reviewReactivate(ticket: string, id: string): Promise<PasskeySummary> {
    const options = (await api.post<Envelope<PublicKeyCredentialRequestOptionsJSON>>("/api/auth/passkeys/review/options", { ticket, passkeyId: id }, publicOptions)).data;
    const response = await startAuthentication({ optionsJSON: options });
    return (await api.post<Envelope<PasskeySummary>>("/api/auth/passkeys/review/verify", { ticket, passkeyId: id, response }, publicOptions)).data;
  },
  /** `kept`: continuam suspensas, porque eram a última proteção de quem precisa dela. */
  async reviewFinish(ticket: string): Promise<{ removed: number; kept: number }> {
    return (await api.post<Envelope<{ removed: number; kept: number }>>("/api/auth/passkeys/review/finish", { ticket }, publicOptions)).data;
  },
  async remove(id: string): Promise<{ revokedOtherSessions?: number }> {
    const result = await api.delete<Envelope<{ revokedOtherSessions?: number }> | undefined>(`/api/auth/passkeys/${encodeURIComponent(id)}`, privateOptions);
    return result?.data ?? {};
  },
};
