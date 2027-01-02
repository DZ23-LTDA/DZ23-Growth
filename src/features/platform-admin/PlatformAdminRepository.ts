/**
 * Repository for the Admin Master panel.
 *
 * - LocalPlatformAdminRepository is explicit DEV-only local fixture mode.
 * - RestPlatformAdminRepository calls the official /api/platform/* contract.
 *
 * Production never falls back to local or empty data. Missing backend data
 * surfaces as an integration error instead of hiding an operational failure.
 */

import type {
  PlatformAuditEvent,
  PlatformAiMemoryStatus,
  PlatformBillingSummary,
  PlatformCompany,
  PlatformFeatureFlag,
  PlatformIntegration,
  PlatformIntegrationId,
  PlatformIntegrationVerification,
  PlatformSecretRotationPlan,
  PlatformSecretRotationAttestationInput,
  PlatformSecretRotationStatus,
  PlatformEvolutionInstance,
  PlatformLogEvent,
  PlatformOverview,
  PlatformPaymentClosure,
  PlatformSecurityAlert,
  PlatformServiceHealth,
  PlatformSystemHealth,
  PlatformSecondFactorRequest,
  PlatformSecondFactorResolution,
  PlatformStoppedQueue,
  PlatformStoppedQueueName,
  PlatformStoppedRetry,
  PlatformSettings,
  PlatformTenant,
  PlatformUnknownRefunds,
  PlatformUnreleasedPayments,
  PlatformUser,
  PlatformWebhook,
} from "@/types/platform-admin";
import { api } from "@/lib/api";
import { parsePlatformAggregate } from "./platform-aggregate";
import type { PlatformAggregate } from "./platform-aggregate";

export interface PlatformAdminRepository {
  getOverview(): Promise<PlatformOverview>;
  /** Organizações do Core, com origem obrigatória. */
  getAggregate(): Promise<PlatformAggregate>;
  getAiMemoryStatus(): Promise<PlatformAiMemoryStatus>;
  listTenants(): Promise<PlatformTenant[]>;
  listCompanies(): Promise<PlatformCompany[]>;
  listUsers(): Promise<PlatformUser[]>;
  /** Pedidos de quem não reconhece o segundo fator da própria conta. */
  listSecondFactorRequests(): Promise<PlatformSecondFactorRequest[]>;
  resolveSecondFactorRequest(id: string, resolution: PlatformSecondFactorResolution): Promise<{ resolved: true }>;
  listIntegrations(): Promise<PlatformIntegration[]>;
  listEvolutionInstances(): Promise<PlatformEvolutionInstance[]>;
  testIntegration(id: PlatformIntegrationId): Promise<PlatformIntegrationVerification>;
  rotateIntegrationSecret(id: PlatformIntegrationId): Promise<{ ok: boolean; manualRotationRequired?: boolean; reason?: string; plan?: PlatformSecretRotationPlan["scopes"][number] | null }>;
  getSecretRotationPlan(): Promise<PlatformSecretRotationPlan>;
  attestSecretRotation(scope: string, input: PlatformSecretRotationAttestationInput): Promise<PlatformSecretRotationStatus>;
  listWebhooks(): Promise<PlatformWebhook[]>;
  retryWebhook(id: string): Promise<{ ok: boolean; reason?: string }>;
  listUnreleasedPayments(page: number): Promise<PlatformUnreleasedPayments>;
  listUnknownRefunds(): Promise<PlatformUnknownRefunds>;
  closeUnknownRefund(id: string, reason: string): Promise<{ id: string }>;
  closeUnreleasedPayment(id: string, closure: PlatformPaymentClosure): Promise<{ id: string; outcome: PlatformPaymentClosure["outcome"] }>;
  listStoppedWork(query: { queue?: PlatformStoppedQueueName; page: number; pageSize: number }): Promise<PlatformStoppedQueue[]>;
  retryStoppedWork(queue: PlatformStoppedQueueName, id: string): Promise<PlatformStoppedRetry>;
  listServices(): Promise<PlatformServiceHealth[]>;
  getSystemHealth(): Promise<PlatformSystemHealth>;
  listAudit(filter?: { from?: string; module?: string }): Promise<PlatformAuditEvent[]>;
  listLogs(filter?: { level?: "info" | "warn" | "error"; query?: string }): Promise<PlatformLogEvent[]>;
  listFeatureFlags(): Promise<PlatformFeatureFlag[]>;
  getBilling(): Promise<PlatformBillingSummary>;
  listSecurityAlerts(): Promise<PlatformSecurityAlert[]>;
  getSettings(): Promise<PlatformSettings>;
  updateSettings(patch: Partial<PlatformSettings>): Promise<PlatformSettings>;
}

// ---------------------------------------------------------------------------
// REST (production)
// ---------------------------------------------------------------------------

export class RestPlatformAdminRepository implements PlatformAdminRepository {
  private base = "/api/platform";

  private unwrap<T>(payload: unknown): T {
    return unwrapPlatformAdminPayload<T>(payload, undefined, false);
  }

  private async get<T>(path: string): Promise<T> {
    const payload = await api.get<unknown>(`${this.base}${path}`, {
      skipGlobalErrorHandler: true,
    });
    return this.unwrap(payload);
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const payload = await api.post<unknown>(`${this.base}${path}`, body, {
      skipGlobalErrorHandler: true,
    });
    return this.unwrap(payload);
  }

  async getOverview() {
    return this.get<PlatformOverview>("/overview");
  }
  async getAggregate() {
    return parsePlatformAggregate(await this.get<unknown>("/aggregate"));
  }
  async getAiMemoryStatus() { return this.get<PlatformAiMemoryStatus>("/ai-memory"); }
  async listTenants() { return this.get<PlatformTenant[]>("/tenants"); }
  async listCompanies() { return this.get<PlatformCompany[]>("/companies"); }
  async listUsers() { return this.get<PlatformUser[]>("/users"); }
  async listSecondFactorRequests() { return this.get<PlatformSecondFactorRequest[]>("/second-factor-requests"); }
  async resolveSecondFactorRequest(id: string, resolution: PlatformSecondFactorResolution) {
    return this.post<{ resolved: true }>(`/second-factor-requests/${encodeURIComponent(id)}/resolve`, resolution);
  }
  async listIntegrations() { return this.get<PlatformIntegration[]>("/integrations"); }
  async listEvolutionInstances() { return this.get<PlatformEvolutionInstance[]>("/integrations/evolution/instances"); }
  async testIntegration(id: PlatformIntegrationId) {
    return this.post<PlatformIntegrationVerification>(`/integrations/${id}/test`, {});
  }
  async getSecretRotationPlan() { return this.get<PlatformSecretRotationPlan>("/security/secret-rotation"); }
  async attestSecretRotation(scope: string, input: PlatformSecretRotationAttestationInput) {
    const payload = await this.post<unknown>(`/security/secret-rotation/${encodeURIComponent(scope)}/attest`, input);
    return assertOperatorRotationStatus(payload, scope);
  }
  async rotateIntegrationSecret(id: PlatformIntegrationId) {
    return this.post<{ ok: boolean }>(`/integrations/${id}/rotate`, {});
  }
  async listWebhooks() { return this.get<PlatformWebhook[]>("/webhooks"); }
  async retryWebhook(id: string) { return this.post<{ ok: boolean; reason?: string }>(`/webhooks/${id}/retry`, {}); }
  async listUnknownRefunds() { return this.get<PlatformUnknownRefunds>("/unknown-refunds"); }
  async closeUnknownRefund(id: string, reason: string) { return this.post<{ id: string }>(`/unknown-refunds/${encodeURIComponent(id)}/close`, { reason }); }
  async listUnreleasedPayments(page: number) { return this.get<PlatformUnreleasedPayments>(`/unreleased-payments?page=${page}`); }
  async closeUnreleasedPayment(id: string, closure: PlatformPaymentClosure) {
    return this.post<{ id: string; outcome: PlatformPaymentClosure["outcome"] }>(`/unreleased-payments/${encodeURIComponent(id)}/close`, closure);
  }
  async listStoppedWork(query: { queue?: PlatformStoppedQueueName; page: number; pageSize: number }) {
    const params = new URLSearchParams({ ...(query.queue ? { queue: query.queue } : {}), page: String(query.page), pageSize: String(query.pageSize) });
    return this.get<PlatformStoppedQueue[]>(`/stopped?${params.toString()}`);
  }
  async retryStoppedWork(queue: PlatformStoppedQueueName, id: string) {
    return this.post<PlatformStoppedRetry>(`/stopped/${queue}/${encodeURIComponent(id)}/retry`, {});
  }
  async listServices() { return this.get<PlatformServiceHealth[]>("/services"); }
  async getSystemHealth() { return this.get<PlatformSystemHealth>("/health"); }
  async listAudit() { return this.get<PlatformAuditEvent[]>("/audit"); }
  async listLogs() { return this.get<PlatformLogEvent[]>("/logs"); }
  async listFeatureFlags() { return this.get<PlatformFeatureFlag[]>("/feature-flags"); }
  async getBilling() {
    return this.get<PlatformBillingSummary>("/billing");
  }
  async listSecurityAlerts() { return this.get<PlatformSecurityAlert[]>("/security-alerts"); }
  async getSettings() {
    return this.get<PlatformSettings>("/settings");
  }
  async updateSettings(patch: Partial<PlatformSettings>) {
    return this.post<PlatformSettings>("/settings", patch);
  }
}

function assertOperatorRotationStatus(payload: unknown, scope: string): PlatformSecretRotationStatus {
  if (!payload || typeof payload !== 'object') throw new Error('PLATFORM_SECRET_ROTATION_ATTESTATION_INVALID_RESPONSE');
  const value = payload as Record<string, unknown>;
  if (value.scope !== scope || value.status !== 'operator_attested' || value.validationState !== 'operator_attested'
    || typeof value.actorId !== 'string' || typeof value.rotatedAt !== 'string' || typeof value.attestedAt !== 'string'
    || typeof value.expiresAt !== 'string' || typeof value.evidenceRef !== 'string'
    || typeof value.revocationEvidenceRef !== 'string' || typeof value.validationEvidenceRef !== 'string') {
    throw new Error('PLATFORM_SECRET_ROTATION_ATTESTATION_INVALID_RESPONSE');
  }
  return payload as PlatformSecretRotationStatus;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

let cached: PlatformAdminRepository | null = null;

export function getPlatformAdminRepository(): PlatformAdminRepository {
  if (cached) return cached;
  // F0-B6: os dados de demonstração saíram; o Admin Master sempre lê a API real.
  cached = new RestPlatformAdminRepository();
  return cached;
}

export function unwrapPlatformAdminPayload<T>(
  payload: unknown,
  fallback: T | undefined,
  allowFallback: boolean,
): T {
  if (payload && typeof payload === "object" && "data" in payload) {
    const data = (payload as { data?: unknown }).data;
    if (data !== undefined && data !== null) return data as T;
    if (allowFallback) return fallback as T;
    throw new Error("PLATFORM_ADMIN_EMPTY_RESPONSE");
  }
  if (payload !== undefined && payload !== null) return payload as T;
  if (allowFallback) return fallback as T;
  throw new Error("PLATFORM_ADMIN_EMPTY_RESPONSE");
}
