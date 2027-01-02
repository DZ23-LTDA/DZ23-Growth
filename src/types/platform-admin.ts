/**
 * Contracts do painel Admin Master.
 *
 * NUNCA carregar valor real de secret aqui. Sempre `maskedValue`.
 */

export type PlatformEnv = "test" | "live";

// F0-B5b: os 9 provedores da v1 (mesmo registro do backend) e a infraestrutura da plataforma.
export const PLATFORM_V1_PROVIDER_IDS = [
  "meta_whatsapp",
  "evolution",
  "focus_nfe",
  "stripe",
  "resend",
  "smtp",
  "google_workspace",
  "deepseek",
  "ollama_cloud",
] as const;

export const PLATFORM_INFRA_IDS = ["minio", "qdrant", "posthog", "sentry", "grafana", "web_push"] as const;

export const PLATFORM_INTEGRATION_IDS = [...PLATFORM_V1_PROVIDER_IDS, ...PLATFORM_INFRA_IDS] as const;

export type PlatformIntegrationId = (typeof PLATFORM_INTEGRATION_IDS)[number];

export interface PlatformTenant {
  id: string;
  name: string;
  slug: string;
  plan: "free" | "starter" | "growth" | "enterprise";
  status: "active" | "trial" | "past_due" | "suspended";
  companies: number;
  users: number;
  activeModules: string[];
  billingStatus: "ok" | "warning" | "blocked";
  createdAt: string;
  usage: { sofiaTokens: number; storageMb: number; automationsRun: number };
}

export interface PlatformCompany {
  id: string;
  tenantId: string;
  name: string;
  cnpj?: string;
  status: "active" | "suspended";
  createdAt: string;
}

export type PlatformStoppedQueueName =
  | "avisos_da_stripe" | "notas_em_duvida" | "arquivos_fiscais" | "devolucoes_de_cota" | "relatorios" | "apagamentos"
  | "assinaturas_desconhecidas" | "avisos_de_pagamento" | "pacotes_fiscais" | "vendas_do_caixa" | "mensagens" | "cobrancas" | "emails" | "redefinicoes_de_senha";

export interface PlatformStoppedItem {
  queue: PlatformStoppedQueueName;
  id: string;
  companyId: string | null;
  reason: string | null;
  attempts: number | null;
  stoppedAt: string;
  /** Já está na vez de tentar de novo. */
  waiting: boolean;
  lastRetry: { at: string; outcome: string } | null;
}

export interface PlatformStoppedQueue {
  queue: PlatformStoppedQueueName;
  retryable: boolean;
  total: number;
  items: PlatformStoppedItem[];
}

export interface PlatformStoppedRetry {
  id: string;
  ok: boolean;
  retried: true;
  status: "requeued" | "processed" | "kept";
  reason: string | null;
}

export interface PlatformSecondFactorRequest {
  id: string;
  userId: string;
  name: string;
  email: string;
  phone: string;
  /** null: o servidor não conseguiu consultar as empresas agora. Ausente na lista do dono, que só mostra a própria equipe. */
  companies?: string[] | null;
  emailVerified: boolean;
  /** O que a pessoa provou ao pedir: só a senha (login), a conta Google ou o link do e-mail. */
  origin: "login" | "google" | "password_reset";
  createdAt: string;
  /** Depois desta hora a própria pessoa conclui: ela provou o e-mail e a senha atual. */
  waitUntil?: string;
  /** Quando alguém, sem provar o segundo fator, impediu que o pedido concluísse sozinho. */
  contestedAt?: string;
}

export type SecondFactorIdentityCheck = "phone_call" | "video_call" | "in_person";
export type SecondFactorRefusal = "not_confirmed" | "not_recognized";
/** Liberar exige dizer como quem pediu foi conferido; as duas decisões exigem motivo escrito. */
export type PlatformSecondFactorResolution =
  | { decision: "release"; reason: string; identityCheck: SecondFactorIdentityCheck }
  | { decision: "refuse"; reason: string; refusal: SecondFactorRefusal };

export interface PlatformUser {
  id: string;
  tenantId: string;
  name: string;
  email: string;
  role: string;
  status: "active" | "invited" | "blocked";
  lastActiveAt: string;
}

export interface PlatformSecret {
  /** Nunca contém valor real. */
  fingerprint: string;
  maskedValue: string;
  lastRotatedAt: string;
  createdBy: string;
}

export interface PlatformIntegration {
  id: PlatformIntegrationId;
  name: string;
  env: PlatformEnv;
  status: "connected" | "degraded" | "disconnected" | "not_configured";
  lastUpdatedAt: string;
  secret: PlatformSecret | null;
  requirements?: PlatformIntegrationRequirement[];
  docsUrl?: string;
}

export interface PlatformIntegrationRequirement {
  key: string;
  label: string;
  configured: boolean;
  required: boolean;
  secret: boolean;
  group?: string;
}

export interface PlatformIntegrationVerification {
  id: string;
  ok: boolean;
  latencyMs: number;
  status: PlatformIntegration["status"];
  configurationValid: boolean;
  connectivityVerified: boolean;
  egressReachable: boolean | null;
  credentialVerified: boolean;
  verificationLevel: "configuration" | "configuration_and_network" | "provider_authenticated";
  probes: Array<{ hostname: string; status: string; latencyMs: number }>;
  checkedAt: string;
}

export interface PlatformSecretRotationPlan {
  checkedAt: string;
  rotationGateOk: boolean;
  attestation: { attestedAt?: string; attestedScopes: string[]; missingScopes: string[] };
  summary: { requiredScopes: number; missingAttestationScopes: number; requiredMissingEnvKeys: number };
  scopes: Array<{
    scope: string;
    description: string;
    rotateIn: string;
    restart: string;
    validation: string;
    status: "attested" | "pending-attestation";
    env: Array<{ key: string; present: boolean; requiredForActiveRuntime: boolean }>;
  }>;
  attestations?: PlatformSecretRotationStatus[];
  providerVerification: {
    required: true;
    receiptValidationConfigured: boolean;
    verifiedScopes: number;
    operatorAttestedScopes: number;
  };
  nextSteps: string[];
}

export type PlatformSecretRotationValidationState = "operator_attested" | "provider_verified";

export type PlatformSecretRotationPublicState =
  | "missing"
  | "expired"
  | "version_changed"
  | "operator_attested"
  | "provider_verified"
  | "valid";

export interface PlatformSecretRotationAttestationInput {
  rotatedAt: string;
  expiresAt: string;
  evidenceRef: string;
  evidenceSha256: string;
  revocationEvidenceRef: string;
  revocationEvidenceSha256: string;
  validationState: "operator_attested";
  validationEvidenceRef: string;
  validationEvidenceSha256: string;
}

/** Sanitized ledger projection. It deliberately contains no secret or fingerprint. */
export interface PlatformSecretRotationStatus {
  scope: string;
  status: PlatformSecretRotationPublicState;
  rotatedAt: string | null;
  attestedAt: string | null;
  expiresAt: string | null;
  actorId: string | null;
  evidenceRef: string | null;
  revocationEvidenceRef: string | null;
  validationState: PlatformSecretRotationValidationState | null;
  validationEvidenceRef: string | null;
}

export interface PlatformEvolutionInstance {
  instanceName: string;
  providerState: "open" | "connecting" | "close" | "unknown" | "missing";
  ownership: "claimed" | "unclaimed";
  tenantId: string | null;
  companyId: string | null;
  lifecycleStatus: "creating" | "ready" | "disconnecting" | "disconnected" | "deleting" | "deleted" | "error" | null;
  updatedAt: string | null;
  observedAt: string;
}

export interface PlatformWebhook {
  id: string;
  provider: "stripe" | "evolution" | "meta";
  endpoint: string;
  env: PlatformEnv;
  status: "healthy" | "degraded" | "failing";
  /** null until delivery telemetry is collected from the provider. */
  signatureVerified: boolean | null;
  successRate: number | null;
  lastEventAt: string | null;
  recentFailures: number | null;
}

export interface PlatformAuditEvent {
  id: string;
  at: string;
  actor: { userId: string; name: string; email: string };
  tenantId: string | null;
  companyId: string | null;
  action: string;
  module: string;
  ip: string;
  requestId: string;
  status: "ok" | "failed";
  details?: Record<string, unknown>;
}

export interface PlatformLogEvent {
  id: string;
  at: string;
  level: "info" | "warn" | "error";
  service: string;
  requestId?: string;
  traceId?: string;
  message: string;
}

export interface PlatformServiceHealth {
  id: string;
  name: string;
  category: "core" | "storage" | "queue" | "ai" | "observability" | "external";
  status: "online" | "degraded" | "offline";
  /** null until an active health probe records latency. */
  latencyMs: number | null;
  lastCheckedAt: string;
  version?: string;
  internalEndpoint?: string;
  publicEndpoint?: string;
  externalPanelUrl?: string;
}

export interface PlatformSystemHealth {
  collectedAt: string;
  uptimeSeconds: number;
  cpu: { cores: number; loadPercent: number; loadAverage: number[] };
  memory: { totalBytes: number; usedBytes: number; usedPercent: number };
  disk: { totalBytes: number; usedBytes: number; usedPercent: number; status: "available" | "unavailable" };
  process: { uptimeSeconds: number; residentMemoryBytes: number; heapUsedBytes: number; cpuPercent: number };
  containers: { status: "unavailable"; reason: string };
  /** `error`: a verificação em duas etapas já é exigida e a API não consegue mandar e-mail. */
  email?: { status: "ok" | "error" | "not_configured" | "unknown"; reasonCode: "EMAIL_PROVIDER_NOT_CONFIGURED" | "EMAIL_SENDER_NOT_ALLOWED" | null };
  providerEgress: {
    status: "healthy" | "degraded" | "unavailable";
    checkedAt: string;
    probes: Array<{
      providerIds: string[];
      hostname: string;
      port: 443;
      status: "reachable" | "dns_error" | "timeout" | "tls_error" | "network_error";
      latencyMs: number;
    }>;
  };
}

export interface PlatformFeatureFlag {
  key: string;
  tenantId: string;
  enabled: boolean;
  source: "plan" | "manual" | "promotion";
  expiresAt: string | null;
  lastChangedAt: string;
}

export interface PlatformBillingSummary {
  /** False when no reconciled subscription source is connected. */
  metricsAvailable: boolean;
  /** Sanitized explanation of the currently configured source. */
  source: string;
  mrr: number;
  arr: number;
  activeSubscriptions: number;
  churnRate: number;
  planDistribution: Record<string, number>;
  invoicesOverdue: number;
}

export interface PlatformSecurityAlert {
  id: string;
  at: string;
  severity: "info" | "warning" | "critical";
  type:
    | "login_burst"
    | "refresh_token_reuse"
    | "user_blocked"
    | "suspicious_ip"
    | "policy_change";
  message: string;
  ip?: string;
  userId?: string;
}

/** Pagamentos cujo acesso não saiu. Ficam na lista até liberar ou encerrar. */
export interface PlatformUnreleasedPayments {
  items: Array<{ id: string; reason: string | null; receivedAt: string }>;
  total: number;
  page: number;
  pageSize: number;
}
export type PlatformPaymentClosure = { outcome: "refunded" | "closed"; reason: string };

/** Estornos avisados de cobranças que o DZ23 não conhece: os mais antigos e o total. */
export interface PlatformUnknownRefunds {
  items: Array<{ id: string; provider: string; providerChargeId: string; eventId: string; refundTotalCents: number | null; receivedAt: string }>;
  total: number;
}

export interface PlatformOverview {
  /** Banco restaurado de uma cópia: só "liberado" pode atender. null: não deu para consultar. */
  databaseRecovery?: "restaurado" | "conferindo" | "liberado" | null;
  /** Há conta da administração master sem conferência? null: não deu para consultar. */
  accessReviewPending?: boolean | null;
  /** Avisos da Stripe sem conclusão; null: não foi possível consultar. */
  pendingBillingNotices?: Array<{ id: string; type: string; reason: string | null; receivedAt: string }> | null;
  /** Quantos pagamentos da assinatura estão sem acesso e sem desfecho; null: não foi possível consultar. */
  unreleasedPayments?: number | null;
  /** Quantos estornos são de cobrança desconhecida e ninguém encerrou; null: não foi possível consultar. */
  unknownRefunds?: number | null;
  /** Empresas com mais de uma assinatura cobrando na Stripe; null: não foi possível consultar. */
  duplicateSubscriptions?: Array<{ companyId: string; companyName: string | null; stripeSubscriptionIds: string[] }> | null;
  /** Empresas sem conferência de pagamento terminada há mais de 2 dias, e desde quando está a mais antiga. null: não deu para ver. */
  paymentCheckDelay?: { companies: number; since: string | null } | null;
  /** Empresas com tempo pago e assinatura encerrada ou em atraso na Stripe; null: não foi possível consultar. */
  paidTimeLeft?: Array<{ companyId: string; companyName: string | null; stripeSubscriptionId: string | null; status: string; paidUntil: string }> | null;
  activeTenants: number;
  activeCompanies: number;
  activeUsers: number;
  monthlyRevenue: number;
  /** Prevents a zero fallback from being presented as real revenue. */
  monthlyRevenueAvailable: boolean;
  criticalErrors: number;
  webhooksFailing: number;
  servicesOffline: number;
  sofiaUsage: number;
  storageUsageMb: number;
  automationsRun: number;
  topPlan: string;
  recentAudit: PlatformAuditEvent[];
}

export interface PlatformSettings {
  domains: string[];
  publicUrls: Record<string, string>;
  internalUrls: Record<string, string>;
  officialEmails: string[];
  officialWhatsapp: string;
  pwaStatus: "enabled" | "disabled";
  webPushStatus: "enabled" | "disabled";
  systemVersion: string;
}

export interface PlatformAiMemoryStatus {
  collectedAt: string;
  health: {
    memory: { status: "connected" | "disconnected" | "degraded"; adapter: string; collectionPrefix: string; vectorSize: number; error?: string };
    audit: { status: "connected" | "degraded" | "disconnected"; repository: string; databaseStatus: string; error?: string };
  };
  summary: { totalEvents: number; successful: number; denied: number; failed: number; indexedDocuments: number; completedSearches: number; returnedResults: number; uniqueTenants: number; lastEventAt: string | null };
  modules: Array<{ module: string; events: number; failed: number; lastEventAt: string }>;
  recentEvents: Array<{ id: string; tenantId: string; companyId: string | null; action: string; status: string; module: string; sensitivity: string; resultCount: number | null; errorCode: string | null; occurredAt: string }>;
}
