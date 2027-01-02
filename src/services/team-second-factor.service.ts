import { api } from "@/lib/api";
import type { PlatformSecondFactorRequest, PlatformSecondFactorResolution } from "@/types/platform-admin";

type Envelope<T> = { data: T };
/** Quem da empresa precisa da proteção e ainda não ativou. */
export type PendingProtection = {
  enforced: boolean;
  canSendEmail: boolean;
  people: Array<{ userId: string; name: string; email: string; emailProven: boolean; dueAt: string | null }>;
};
const options = { retry: false, skipGlobalErrorHandler: true } as const;

/** Proteção da equipe: a empresa pode pedir de todos, e o dono ajuda quem perdeu o aparelho. O servidor decide quem pode. */
export const TeamSecondFactorApiClient = {
  async policy(): Promise<{ requiredForAll: boolean }> {
    return (await api.get<Envelope<{ requiredForAll: boolean }>>("/api/access/second-factor-policy", options)).data;
  },
  async savePolicy(requiredForAll: boolean): Promise<{ requiredForAll: boolean }> {
    return (await api.put<Envelope<{ requiredForAll: boolean }>>("/api/access/second-factor-policy", { requiredForAll }, options)).data;
  },
  async people(): Promise<PendingProtection> {
    return (await api.get<Envelope<PendingProtection>>("/api/access/second-factor-people", options)).data;
  },
  async sendEmailProof(userId: string): Promise<void> {
    await api.post(`/api/access/second-factor-people/${encodeURIComponent(userId)}/email-proof`, {}, options);
  },
  async requests(): Promise<PlatformSecondFactorRequest[]> {
    return (await api.get<Envelope<PlatformSecondFactorRequest[]>>("/api/access/second-factor-requests", options)).data;
  },
  async resolve(id: string, resolution: PlatformSecondFactorResolution): Promise<void> {
    await api.post(`/api/access/second-factor-requests/${encodeURIComponent(id)}/resolve`, resolution, options);
  },
};
