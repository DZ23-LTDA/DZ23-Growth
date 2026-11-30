import { api } from "@/lib/api";

type Envelope<T> = { data: T };

export type RetentionCategory = { category: string; retentionDays: number };
export type RetentionPolicy = { version: string; reviewSlaDays: number; categories: RetentionCategory[] };
export type ErasureRequest = { id: string; status: "pending_review" | "cancelled" | "completed" | "rejected"; reason?: string | null; requestedAt: string; reviewDueAt: string; resolvedAt?: string | null };
export type PersonalDataExport = Record<string, unknown> & { exportedAt: string; privacy: { retentionPolicy: RetentionPolicy; erasureRequests: ErasureRequest[] } };

export const PrivacyApiClient = {
  async exportPersonalData(): Promise<PersonalDataExport> {
    return (await api.get<Envelope<PersonalDataExport>>("/api/privacy/export", { retry: false })).data;
  },
  async retentionPolicy(): Promise<RetentionPolicy> {
    return (await api.get<Envelope<RetentionPolicy>>("/api/privacy/retention-policy", { retry: false })).data;
  },
  async listErasureRequests(): Promise<ErasureRequest[]> {
    return (await api.get<Envelope<{ requests: ErasureRequest[] }>>("/api/privacy/erasure-requests", { retry: false })).data.requests;
  },
  async requestErasure(reason?: string): Promise<ErasureRequest> {
    return (await api.post<Envelope<{ request: ErasureRequest }>>("/api/privacy/erasure-requests", { confirm: true, ...(reason?.trim() ? { reason: reason.trim() } : {}) }, { retry: false, skipGlobalErrorHandler: true })).data.request;
  },
  async cancelErasure(id: string): Promise<void> {
    await api.delete(`/api/privacy/erasure-requests/${encodeURIComponent(id)}`, { retry: false, skipGlobalErrorHandler: true });
  },
};

