/* Confirmação extra por código ou senha e códigos de recuperação da conta. */
import { api } from "@/lib/api";
import type { StepUpMethod } from "@/lib/http/stepUp";
import { useAuthStore } from "@/stores/authStore";

type Envelope<T> = { data: T };
type Tokens = { accessToken: string; sessionId: string; expiresAt: string };
export type RecoveryCodesStatus = { remaining: number; generatedAt: string | null };

const dialogOptions = { skipGlobalErrorHandler: true, skipStepUp: true, retry: false } as const;

async function confirm(path: string, body: unknown): Promise<void> {
  useAuthStore.getState().setTokens((await api.post<Envelope<Tokens>>(path, body, dialogOptions)).data);
}

export const AccountSecurityApiClient = {
  /** Com o que esta pessoa consegue confirmar quem é. */
  async stepUpMethods(): Promise<{ methods: StepUpMethod[] }> {
    return (await api.get<Envelope<{ methods: StepUpMethod[] }>>("/api/auth/step-up", dialogOptions)).data;
  },
  stepUpWithCode: (code: string) => confirm("/api/auth/step-up/code", { code }),
  /** Serve só para cadastrar o primeiro método. */
  stepUpWithPassword: (currentPassword: string) => confirm("/api/auth/step-up/password", { currentPassword }),
  async recoveryCodesStatus(): Promise<RecoveryCodesStatus> {
    return (await api.get<Envelope<RecoveryCodesStatus>>("/api/auth/recovery-codes", { skipGlobalErrorHandler: true, retry: false })).data;
  },
  async generateRecoveryCodes(): Promise<string[]> {
    return (await api.post<Envelope<{ recoveryCodes: string[] }>>("/api/auth/recovery-codes", undefined, { skipGlobalErrorHandler: true, retry: false })).data.recoveryCodes;
  },
};
