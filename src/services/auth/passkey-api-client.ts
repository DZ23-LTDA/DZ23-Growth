import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";

import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import type { AuthResponseData } from "./auth-api-client";

type Envelope<T> = { data: T };
export type PasskeySummary = { id: string; name: string; deviceType: string; backedUp: boolean; createdAt: string; lastUsedAt?: string };
export type PasskeyStepUpResult = { accessToken: string; sessionId: string; expiresAt: string; authenticationMethods: string[]; authenticatedAt: string };

export const PasskeyApiClient = {
  async login(email: string): Promise<AuthResponseData> {
    const normalizedEmail = email.trim().toLowerCase();
    const options = (await api.post<Envelope<PublicKeyCredentialRequestOptionsJSON>>("/api/auth/passkeys/authentication/options", { email: normalizedEmail }, { skipAuth: true, skipTenant: true, skipGlobalErrorHandler: true, retry: false })).data;
    const response = await startAuthentication({ optionsJSON: options });
    return (await api.post<Envelope<AuthResponseData>>("/api/auth/passkeys/authentication/verify", { email: normalizedEmail, response }, { skipAuth: true, skipTenant: true, skipGlobalErrorHandler: true, retry: false })).data;
  },
  async list(): Promise<PasskeySummary[]> {
    return (await api.get<Envelope<{ passkeys: PasskeySummary[] }>>("/api/auth/passkeys", { retry: false })).data.passkeys;
  },
  async register(name: string): Promise<PasskeySummary> {
    const options = (await api.post<Envelope<PublicKeyCredentialCreationOptionsJSON>>("/api/auth/passkeys/registration/options", {}, { retry: false, skipGlobalErrorHandler: true })).data;
    const response = await startRegistration({ optionsJSON: options });
    return (await api.post<Envelope<PasskeySummary>>("/api/auth/passkeys/registration/verify", { name, response }, { retry: false, skipGlobalErrorHandler: true })).data;
  },
  async stepUp(): Promise<PasskeyStepUpResult> {
    const options = (await api.post<Envelope<PublicKeyCredentialRequestOptionsJSON>>("/api/auth/passkeys/step-up/options", {}, { retry: false, skipGlobalErrorHandler: true })).data;
    const response = await startAuthentication({ optionsJSON: options });
    const result = (await api.post<Envelope<PasskeyStepUpResult>>("/api/auth/passkeys/step-up/verify", { response }, { retry: false, skipGlobalErrorHandler: true })).data;
    useAuthStore.getState().setTokens(result);
    return result;
  },
  async remove(id: string): Promise<void> {
    await api.delete(`/api/auth/passkeys/${encodeURIComponent(id)}`, { retry: false, skipGlobalErrorHandler: true });
  },
};
