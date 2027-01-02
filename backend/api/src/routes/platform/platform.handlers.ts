import { statfs } from 'node:fs/promises';
import { cpus, freemem, loadavg, totalmem, uptime } from 'node:os';
import { sql } from 'drizzle-orm';

import { hasPendingAccessReview } from '../../auth/session-audit/email-proof-review.js';
import { listDuplicateSubscriptions, listPaidTimeLeft, listPendingBillingNotices, listUnreleasedPayments, readPaymentCheckDelay } from '../../billing/webhooks/pending-billing-notices.js';
import { listUnknownRefunds } from '../../payments/webhooks/unknown-refunds.js';
import { databaseRecovery } from '../../privacy/retention/recovery-state.js';
import { successResponse } from '../../core/responses.js';
import { createTenantContextFromRequest } from '../../composition/index.js';
import { AuthPluginError, requirePermission, requireRecentStrongAuthentication } from '../../security/index.js';
import { collectProviderEgressFor, collectProviderEgressHealth } from './provider-egress.health.js';
import { createSecretRotationPlan } from '../../../../scripts/secret-rotation-plan.js';
import { secretRotationScopeRules } from '../../../../scripts/secret-rotation-check.js';
import type { EmailHealth } from '../../auth/second-factor-policy/second-factor-policy.service.js';
import type { SecretRotationScope } from '../../../../scripts/secret-rotation-check.js';
import {
  DrizzleRotationAttestationRepository,
  RotationAttestationService,
  rotationActorIdSchema,
  rotationScopeSchema,
} from '../../security/rotation-attestations/index.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DuplicateSubscriptions, PaidTimeLeft, PaymentCheckDelay, PendingBillingNotice } from '../../billing/webhooks/pending-billing-notices.js';
import type { SuccessResponse } from '../../core/responses.js';
import type { AppEnv } from '../../config/env.js';
import type { Company } from '../../companies/index.js';
import type { CompanyMembership } from '../../membership/index.js';
import type { User } from '../../users/index.js';

type PlatformIntegrationStatus = 'connected' | 'degraded' | 'disconnected' | 'not_configured';
type PlatformServiceStatus = 'online' | 'degraded' | 'offline';
type PlatformEnv = 'test' | 'live';

type PlatformIntegration = {
  id: string;
  name: string;
  env: PlatformEnv;
  status: PlatformIntegrationStatus;
  lastUpdatedAt: string;
  secret: null;
  requirements: PlatformIntegrationRequirement[];
  docsUrl?: string;
};

type PlatformIntegrationRequirement = {
  key: string;
  label: string;
  configured: boolean;
  required: boolean;
  secret: boolean;
  group?: string;
};

type PlatformWebhook = {
  id: string;
  provider: 'stripe' | 'evolution' | 'meta';
  endpoint: string;
  env: PlatformEnv;
  status: 'healthy' | 'degraded' | 'failing';
  signatureVerified: boolean | null;
  successRate: number | null;
  lastEventAt: string | null;
  recentFailures: number | null;
};

type PlatformServiceHealth = {
  id: string;
  name: string;
  category: 'core' | 'storage' | 'queue' | 'ai' | 'observability' | 'external';
  status: PlatformServiceStatus;
  latencyMs: number | null;
  lastCheckedAt: string;
  version?: string;
  publicEndpoint?: string;
  externalPanelUrl?: string;
};

type PlatformSystemHealth = {
  collectedAt: string;
  uptimeSeconds: number;
  cpu: { cores: number; loadPercent: number; loadAverage: number[] };
  memory: { totalBytes: number; usedBytes: number; usedPercent: number };
  disk: { totalBytes: number; usedBytes: number; usedPercent: number; status: 'available' | 'unavailable' };
  process: { uptimeSeconds: number; residentMemoryBytes: number; heapUsedBytes: number; cpuPercent: number };
  containers: { status: 'unavailable'; reason: string };
  providerEgress: Awaited<ReturnType<typeof collectProviderEgressHealth>>;
  /** Só a situação, nunca o valor da configuração. unknown: o banco não respondeu. */
  email: EmailHealth | { status: 'unknown'; reasonCode: null };
};

export type PlatformAiMemoryStatus = {
  collectedAt: string;
  health: {
    memory: Awaited<ReturnType<FastifyInstance['aiMemory']['health']>>;
    audit: Awaited<ReturnType<FastifyInstance['aiMemoryAudit']['health']>>;
  };
  summary: { totalEvents: number; successful: number; denied: number; failed: number; indexedDocuments: number; completedSearches: number; returnedResults: number; uniqueTenants: number; lastEventAt: string | null };
  modules: Array<{ module: string; events: number; failed: number; lastEventAt: string }>;
  recentEvents: Array<{ id: string; tenantId: string; companyId: string | null; action: string; status: string; module: string; sensitivity: string; resultCount: number | null; errorCode: string | null; occurredAt: string }>;
};

type PlatformTenant = {
  id: string;
  name: string;
  slug: string;
  plan: 'free' | 'starter' | 'growth' | 'enterprise';
  status: 'active' | 'trial' | 'past_due' | 'suspended';
  companies: number;
  users: number;
  activeModules: string[];
  billingStatus: 'ok' | 'warning' | 'blocked';
  createdAt: string;
  usage: { sofiaTokens: number; storageMb: number; automationsRun: number };
};

type PlatformCompany = {
  id: string;
  tenantId: string;
  name: string;
  status: 'active' | 'suspended';
  createdAt: string;
};

type PlatformUser = {
  id: string;
  tenantId: string;
  name: string;
  email: string;
  role: string;
  status: 'active' | 'invited' | 'blocked';
  lastActiveAt: string;
};

export async function handlePlatformEvolutionInventory(
  request: FastifyRequest,
  app: FastifyInstance,
) {
  requirePlatformRead(request);
  const inventory = await app.evolutionTenantInstances.adminInventory(requirePlatformActorId(request));
  request.log.info({
    event: 'platform_audit',
    action: 'evolution.inventory.read',
    status: 'success',
    actorId: request.actor?.id,
    requestId: request.id,
    instanceCount: inventory.length,
    unclaimedCount: inventory.filter((item) => item.ownership === 'unclaimed').length,
  });
  return successResponse(inventory, request.id);
}

export async function handlePlatformAiMemory(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<PlatformAiMemoryStatus>> {
  requirePlatformRead(request);
  // Admin Master lê a auditoria de memória de todas as empresas só pelas funções SECURITY DEFINER
  // estreitas (agregados e eventos sem conteúdo), nunca por SELECT amplo do papel da aplicação (F0-C4),
  // e só no escopo de plataforma: as funções recusam transação sem dz23.platform_actor_id (F0-C4b).
  const [memoryHealth, auditHealth, [summaryResult, moduleResult, recentResult]] = await Promise.all([
    app.aiMemory.health(),
    app.aiMemoryAudit.health(),
    app.database.withPlatformScope(requirePlatformActorId(request), async (transaction) => [
      await transaction.execute(sql`SELECT * FROM dz23_api.platform_ai_memory_audit_summary()`),
      await transaction.execute(sql`SELECT * FROM dz23_api.platform_ai_memory_audit_modules(100)`),
      await transaction.execute(sql`SELECT * FROM dz23_api.platform_ai_memory_audit_recent(50)`),
    ] as const),
  ]);
  const toDate = (value: unknown): Date | null => (value === null || value === undefined ? null : value instanceof Date ? value : new Date(String(value)));
  const summaries = (summaryResult.rows as Array<Record<string, unknown>>).map((row) => ({
    totalEvents: row.total_events, successful: row.successful, denied: row.denied, failed: row.failed,
    indexedDocuments: row.indexed_documents, completedSearches: row.completed_searches, returnedResults: row.returned_results,
    uniqueTenants: row.unique_tenants, lastEventAt: toDate(row.last_event_at),
  }));
  const modules = (moduleResult.rows as Array<Record<string, unknown>>).map((row) => ({
    module: String(row.module), events: row.events, failed: row.failed, lastEventAt: toDate(row.last_event_at),
  }));
  const recent = (recentResult.rows as Array<Record<string, unknown>>).map((row) => ({
    id: String(row.id), tenantId: String(row.tenant_id), companyId: row.company_id === null ? null : String(row.company_id),
    action: String(row.action), status: String(row.status), module: String(row.module), sensitivity: String(row.sensitivity),
    resultCount: row.result_count === null ? null : Number(row.result_count), errorCode: row.error_code === null ? null : String(row.error_code),
    occurredAt: toDate(row.occurred_at) ?? new Date(0),
  }));
  const summary = summaries[0];
  const number = (value: unknown) => Number(value ?? 0);
  request.log.info({ event: 'platform_audit', action: 'ai-memory.status.read', status: 'success', actorId: request.actor?.id, requestId: request.id }, 'AI memory platform status read');
  return successResponse({
    collectedAt: new Date().toISOString(),
    health: { memory: memoryHealth, audit: auditHealth },
    summary: {
      totalEvents: number(summary?.totalEvents), successful: number(summary?.successful), denied: number(summary?.denied), failed: number(summary?.failed),
      indexedDocuments: number(summary?.indexedDocuments), completedSearches: number(summary?.completedSearches), returnedResults: number(summary?.returnedResults),
      uniqueTenants: number(summary?.uniqueTenants), lastEventAt: summary?.lastEventAt?.toISOString() ?? null,
    },
    modules: modules.flatMap((item) => item.lastEventAt ? [{ module: item.module, events: number(item.events), failed: number(item.failed), lastEventAt: item.lastEventAt.toISOString() }] : []),
    recentEvents: recent.map((item) => ({ ...item, occurredAt: item.occurredAt.toISOString() })),
  }, request.id);
}

/** Há conta da administração master sem conferência? null: a consulta falhou; o resto da visão geral aparece. */
async function pendingAccessReview(request: FastifyRequest, app: FastifyInstance): Promise<boolean | null> {
  try {
    return await hasPendingAccessReview(app.database, requirePlatformActorId(request));
  } catch (error) {
    request.log.error({ event: 'platform_access_review_check_failed', err: error }, 'conferência das contas master não consultada');
    return null;
  }
}

/** Avisos de cobrança sem conclusão. null: a consulta falhou; o resto da visão geral aparece. */
async function pendingBillingNotices(request: FastifyRequest, app: FastifyInstance): Promise<PendingBillingNotice[] | null> {
  try {
    return await listPendingBillingNotices(app.database, requirePlatformActorId(request));
  } catch (error) {
    request.log.error({ event: 'platform_billing_notices_check_failed', err: error }, 'avisos de cobrança pendentes não consultados');
    return null;
  }
}

/** Quantos pagamentos estão sem acesso e sem desfecho. null: a consulta falhou. */
async function unreleasedPayments(request: FastifyRequest, app: FastifyInstance): Promise<number | null> {
  try {
    return (await listUnreleasedPayments(app.database, requirePlatformActorId(request), { page: 1, pageSize: 1 })).total;
  } catch (error) {
    request.log.error({ event: 'platform_unreleased_payments_check_failed', err: error }, 'pagamentos sem acesso não consultados');
    return null;
  }
}

/** Quantos estornos são de cobrança que o DZ23 não conhece e ninguém encerrou. null: a consulta falhou. */
async function unknownRefunds(request: FastifyRequest, app: FastifyInstance): Promise<number | null> {
  try {
    return (await listUnknownRefunds(app.database, requirePlatformActorId(request), 1)).total;
  } catch (error) {
    request.log.error({ event: 'platform_unknown_refunds_check_failed', err: error }, 'estornos de cobrança desconhecida não consultados');
    return null;
  }
}

/** Empresas com mais de uma assinatura cobrando. null: a consulta falhou. */
async function duplicateSubscriptions(request: FastifyRequest, app: FastifyInstance): Promise<DuplicateSubscriptions[] | null> {
  try {
    return await listDuplicateSubscriptions(app.database, requirePlatformActorId(request));
  } catch (error) {
    request.log.error({ event: 'platform_duplicate_subscriptions_check_failed', err: error }, 'assinaturas em dobro não consultadas');
    return null;
  }
}

/** Empresas com tempo pago e assinatura encerrada ou em atraso. null: a consulta falhou. */
async function paidTimeLeft(request: FastifyRequest, app: FastifyInstance): Promise<PaidTimeLeft[] | null> {
  try {
    return await listPaidTimeLeft(app.database, requirePlatformActorId(request));
  } catch (error) {
    request.log.error({ event: 'platform_paid_time_left_check_failed', err: error }, 'tempo pago sem assinatura em dia não consultado');
    return null;
  }
}

/** Conferência diária da cobrança parada. null: a consulta falhou. */
async function paymentCheckDelay(request: FastifyRequest, app: FastifyInstance): Promise<PaymentCheckDelay | null> {
  try {
    return await readPaymentCheckDelay(app.database, requirePlatformActorId(request));
  } catch (error) {
    request.log.error({ event: 'platform_payment_check_delay_failed', err: error }, 'atraso da conferência da cobrança não consultado');
    return null;
  }
}

export async function handlePlatformOverview(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<Record<string, unknown>>> {
  requirePlatformRead(request);
  const [services, webhooks, billingSummary, companies, users, accessReviewPending, billingNotices, duplicates, paidTime, unreleased, refunds, checkDelay, recovery] = await Promise.all([
    platformServices(app),
    platformWebhooks(app),
    platformBillingSummary(app),
    listVisibleCompanies(request, app),
    listVisibleUsers(request, app),
    pendingAccessReview(request, app),
    pendingBillingNotices(request, app),
    duplicateSubscriptions(request, app),
    paidTimeLeft(request, app),
    unreleasedPayments(request, app),
    unknownRefunds(request, app),
    paymentCheckDelay(request, app),
    databaseRecovery(app.database),
  ]);

  return successResponse({
    databaseRecovery: recovery,
    accessReviewPending,
    pendingBillingNotices: billingNotices,
    duplicateSubscriptions: duplicates,
    paidTimeLeft: paidTime,
    unreleasedPayments: unreleased,
    unknownRefunds: refunds,
    paymentCheckDelay: checkDelay,
    activeTenants: request.membershipContext ? 1 : 0,
    activeCompanies: companies.length,
    activeUsers: users.length,
    monthlyRevenue: billingSummary.mrr,
    monthlyRevenueAvailable: billingSummary.metricsAvailable,
    criticalErrors: 0,
    webhooksFailing: webhooks.filter((webhook) => webhook.status === 'failing').length,
    servicesOffline: services.filter((service) => service.status === 'offline').length,
    sofiaUsage: 0,
    storageUsageMb: 0,
    automationsRun: 0,
    topPlan: topPlanFromBilling(billingSummary.planDistribution),
    recentAudit: [],
  }, request.id);
}

export async function handlePlatformTenants(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PlatformTenant[]>> {
  requirePlatformRead(request);
  const companies = await listVisibleCompanies(request, app);
  const users = await listVisibleUsers(request, app);
  const tenantId = request.membershipContext?.tenantId ?? request.actor?.tenantId ?? 'platform';
  const tenantName = tenantId === 'platform' ? 'DZ23 Platform' : tenantId;

  return successResponse([{
    id: tenantId,
    name: tenantName,
    slug: tenantId.toLowerCase().replace(/[^a-z0-9-]+/gu, '-'),
    plan: 'enterprise',
    status: 'active',
    companies: companies.length,
    users: users.length,
    activeModules: ['auth', 'billing', 'license', 'sofia', 'workspace'],
    billingStatus: 'ok',
    createdAt: companies.at(0)?.createdAt ?? new Date().toISOString(),
    usage: { sofiaTokens: 0, storageMb: 0, automationsRun: 0 },
  }], request.id);
}

export async function handlePlatformCompanies(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PlatformCompany[]>> {
  requirePlatformRead(request);
  const companies = await listVisibleCompanies(request, app);

  return successResponse(companies.map(toPlatformCompany), request.id);
}

export async function handlePlatformUsers(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PlatformUser[]>> {
  requirePlatformRead(request);
  const users = await listVisibleUsers(request, app);

  return successResponse(users.map(({ membership, user }) => toPlatformUser(user, membership)), request.id);
}

export async function handlePlatformIntegrations(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PlatformIntegration[]>> {
  requirePlatformRead(request);
  return successResponse(platformIntegrations(app), request.id);
}

export async function handlePlatformWebhooks(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PlatformWebhook[]>> {
  requirePlatformRead(request);
  return successResponse(await platformWebhooks(app), request.id);
}

export async function handlePlatformServices(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PlatformServiceHealth[]>> {
  requirePlatformRead(request);
  return successResponse(await platformServices(app), request.id);
}

export async function handlePlatformHealth(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PlatformSystemHealth>> {
  requirePlatformRead(request);
  const [health, email] = await Promise.all([
    collectSystemHealth(app.config.env.NODE_ENV !== 'test'),
    app.secondFactorPolicy.emailHealth().catch(() => ({ status: 'unknown' as const, reasonCode: null })),
  ]);
  return successResponse({ ...health, email }, request.id);
}

export function handlePlatformAudit(
  request: FastifyRequest,
): SuccessResponse<unknown[]> {
  requirePlatformRead(request);
  return successResponse([], request.id);
}

export function handlePlatformLogs(
  request: FastifyRequest,
  app: FastifyInstance,
): SuccessResponse<unknown[]> {
  requirePlatformRead(request);
  return successResponse([{
    id: `platform-log-${request.id}`,
    at: new Date().toISOString(),
    level: 'info',
    service: app.config.get('SERVICE_NAME'),
    requestId: request.id,
    message: 'Platform Admin API contract is healthy.',
  }], request.id);
}

export async function handlePlatformFeatureFlags(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<unknown[]>> {
  requirePlatformRead(request);
  const plans = await app.billing.listPlans();
  const now = new Date().toISOString();
  const flags = plans.flatMap((plan) => plan.permissions.map((feature) => ({
    key: feature,
    tenantId: request.membershipContext?.tenantId ?? request.actor?.tenantId ?? 'platform',
    enabled: true,
    source: 'plan',
    expiresAt: null,
    lastChangedAt: now,
  })));

  return successResponse(flags, request.id);
}

export async function handlePlatformBilling(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<Record<string, unknown>>> {
  requirePlatformRead(request);
  return successResponse(await platformBillingSummary(app), request.id);
}

export function handlePlatformSecurityAlerts(
  request: FastifyRequest,
): SuccessResponse<unknown[]> {
  requirePlatformRead(request);
  return successResponse([], request.id);
}

export function handlePlatformSettings(
  request: FastifyRequest,
  app: FastifyInstance,
): SuccessResponse<Record<string, unknown>> {
  requirePlatformRead(request);
  return successResponse(platformSettings(app), request.id);
}

export function handlePlatformSaveSettings(
  request: FastifyRequest,
  app: FastifyInstance,
): SuccessResponse<Record<string, unknown>> {
  requirePlatformAdmin(request);
  return successResponse({
    saved: false,
    reason: 'Platform settings are environment-managed in production.',
    settings: platformSettings(app),
  }, request.id);
}

export async function handlePlatformIntegrationTest(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<Record<string, unknown>>> {
  requirePlatformRead(request);
  const integrationId = paramId(request);
  const integration = platformIntegrations(app).find((item) => item.id === integrationId);
  const startedAt = performance.now();
  const configurationValid = integration?.status === 'connected' || integration?.status === 'degraded';
  const egress = await collectProviderEgressFor(integrationId, { timeoutMs: 2_500 });
  const egressReachable = egress.status === 'healthy';
  const credentialVerified = false;
  const connectivityVerified = configurationValid && (egress.status === 'unavailable' || egressReachable);
  const ok = connectivityVerified && credentialVerified;

  request.log.info({
    event: 'platform_audit', action: 'integration.verify', status: ok ? 'success' : 'failed',
    actorId: request.actor?.id, requestId: request.id, integrationId,
    configurationValid, connectivityVerified, credentialVerified, egressStatus: egress.status,
  }, 'Platform integration verification completed');

  return successResponse({
    id: integrationId,
    ok,
    latencyMs: Math.max(Math.round(performance.now() - startedAt), 0),
    status: integration?.status ?? 'not_configured',
    configurationValid,
    connectivityVerified,
    egressReachable: egress.status === 'unavailable' ? null : egressReachable,
    credentialVerified,
    verificationLevel: egress.status === 'unavailable' ? 'configuration' : 'configuration_and_network',
    probes: egress.probes.map(({ hostname, status, latencyMs }) => ({ hostname, status, latencyMs })),
    checkedAt: new Date().toISOString(),
  }, request.id);
}

export function handlePlatformIntegrationRotate(
  request: FastifyRequest,
): SuccessResponse<Record<string, unknown>> {
  requirePlatformAdmin(request);
  const integrationId = paramId(request);
  const scope = rotationScopeForIntegration(integrationId);
  const plan = createSecretRotationPlan();
  const scopePlan = scope ? plan.scopes.find((item) => item.scope === scope) ?? null : null;
  request.log.warn({
    event: 'platform_audit', action: 'integration.rotation.requested', status: 'manual_required',
    actorId: request.actor?.id, requestId: request.id, integrationId, scope,
  }, 'Provider-side secret rotation requested');
  return successResponse({
    id: integrationId,
    ok: false,
    rotationStarted: false,
    manualRotationRequired: true,
    reason: 'A nova chave deve ser criada e a antiga revogada no provedor; o DZ23 nunca exibe nem fabrica credenciais de terceiros.',
    scope,
    plan: scopePlan,
  }, request.id);
}

export async function handlePlatformSecretRotation(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<ReturnType<typeof createSecretRotationPlan> & {
  attestations: Awaited<ReturnType<RotationAttestationService['statuses']>>;
  providerVerification: { required: true; receiptValidationConfigured: boolean; verifiedScopes: number; operatorAttestedScopes: number };
}>> {
  requirePlatformAdmin(request);
  const runtimeEnv = rotationRuntimeEnv(app);
  const plan = createSecretRotationPlan(runtimeEnv);
  const service = rotationAttestationService(app);
  const scopes = plan.scopes.map((entry) => rotationScopeSchema.parse(entry.scope));
  const attestations = await service.statuses(scopes);
  const providerVerified = new Set(attestations.filter((entry) => entry.status === 'provider_verified').map((entry) => entry.scope));
  const operatorAttestedScopes = attestations.filter((entry) => entry.status === 'operator_attested').length;
  const missingScopes = scopes.filter((scope) => !providerVerified.has(scope));
  const receiptValidationConfigured = Boolean(app.config.env.ROTATION_VERIFIER_PUBLIC_KEYS_JSON?.trim());
  return successResponse({
    ...plan,
    rotationGateOk: receiptValidationConfigured && missingScopes.length === 0 && plan.summary.requiredMissingEnvKeys === 0,
    attestation: { ...plan.attestation, missingScopes, attestedScopes: scopes.filter((scope) => providerVerified.has(scope)) },
    summary: { ...plan.summary, missingAttestationScopes: missingScopes.length },
    scopes: plan.scopes.map((entry) => ({ ...entry, status: providerVerified.has(rotationScopeSchema.parse(entry.scope)) ? 'attested' as const : 'pending-attestation' as const })),
    attestations,
    providerVerification: {
      required: true,
      receiptValidationConfigured,
      verifiedScopes: providerVerified.size,
      operatorAttestedScopes,
    },
  }, request.id);
}

export async function handlePlatformSecretRotationAttest(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<Awaited<ReturnType<RotationAttestationService['attest']>>>> {
  requirePlatformAdmin(request);
  const scope = rotationScopeSchema.parse((request.params as { scope?: unknown }).scope);
  await requireRecentPlatformAuthentication(request, app);
  const actorId = rotationActorIdSchema.parse(request.actor?.id);
  const status = await rotationAttestationService(app).attest(scope, actorId, request.body);
  request.log.info({ event: 'platform_audit', action: 'secret_rotation.attested', actorId, scope, requestId: request.id }, 'Secret rotation evidence attested');
  return successResponse(status, request.id);
}

async function requireRecentPlatformAuthentication(request: FastifyRequest, app: FastifyInstance): Promise<void> {
  const sessionId = request.authContext?.sessionId;
  const session = sessionId ? await app.sessions.getSessionById(sessionId) : undefined;
  const authenticatedAt = session ? new Date(session.createdAt).getTime() : Number.NaN;
  const now = Date.now();
  if (!session || session.status !== 'active' || session.userId !== request.actor?.id
    || !Number.isFinite(authenticatedAt) || authenticatedAt > now || now - authenticatedAt > 15 * 60 * 1_000) {
    throw new AuthPluginError('AUTH_PERMISSION_DENIED', 'Recent authentication is required to attest secret rotation.', 403);
  }
}

function rotationAttestationService(app: FastifyInstance): RotationAttestationService {
  const hmacKey = app.config.env.SECRET_ROTATION_FINGERPRINT_KEY;
  if (!hmacKey) throw new Error('SECRET_ROTATION_FINGERPRINT_KEY_REQUIRED');
  return new RotationAttestationService(
    new DrizzleRotationAttestationRepository(app.database),
    hmacKey,
    secretRotationScopeRules,
    rotationRuntimeEnv(app),
    undefined,
    app.config.env.ROTATION_VERIFIER_PUBLIC_KEYS_JSON,
  );
}

function rotationRuntimeEnv(app: FastifyInstance): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of new Set(secretRotationScopeRules.flatMap((rule) => rule.envKeys))) {
    const value = app.config.env[key as keyof typeof app.config.env];
    if (typeof value === 'string' && value.trim()) result[key] = value;
  }
  return result;
}

function rotationScopeForIntegration(id: string): SecretRotationScope | null {
  const scopes: Record<string, SecretRotationScope> = {
    stripe: 'stripe', meta: 'meta-whatsapp', meta_whatsapp: 'meta-whatsapp',
    evolution: 'evolution', deepseek: 'ai-providers', google_workspace: 'oauth', resend: 'email', smtp: 'email', qdrant: 'qdrant',
    posthog: 'observability', sentry: 'observability', grafana: 'observability',
    web_push: 'web-push', minio: 'core',
  };
  return scopes[id] ?? null;
}

/** Aviso da Stripe (evt_…): libera de novo o checkout pago cujo acesso falhou. Os outros avisos são reenviados no provedor. */
export async function handlePlatformWebhookRetry(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<Record<string, unknown>>> {
  requirePlatformAdmin(request);
  const id = paramId(request);
  if (/^evt_[A-Za-z0-9_]{1,200}$/u.test(id)) {
    const { released, reasonCode } = await app.billing.webhooks.releaseCheckout(id, { requestId: request.id, actorId: requirePlatformActorId(request) });
    return successResponse({ id, ok: released, retried: true, ...(reasonCode ? { reason: reasonCode } : {}) }, request.id);
  }
  return successResponse({
    id,
    ok: false,
    retried: false,
    reason: 'Webhook replay requires persisted event selection.',
  }, request.id);
}

function requirePlatformRead(request: FastifyRequest): void {
  requirePermission(request, 'platform:read', platformPermissionContext(request));
  // O Admin Master é um plano de controle: uma sessão de senha comum não é
  // suficiente para ler inventário, saúde, faturamento ou dados de tenants.
  // A verificação fica no backend para não depender da rota/tela do frontend.
  requireRecentStrongAuthentication(request);
}

// F0-C4b item 11: o ator autenticado que passou por requirePlatformRead é quem abre o escopo de
// plataforma no banco (dz23.platform_actor_id); sem ator, nada de leitura entre inquilinos.
export function requirePlatformActorId(request: FastifyRequest): string {
  const actorId = request.actor?.id?.trim();
  if (!actorId) throw new AuthPluginError('AUTH_REQUIRED', 'Authentication required.', 401);
  return actorId;
}

export function requirePlatformAdmin(request: FastifyRequest): void {
  requirePlatformRead(request);
  requirePermission(request, 'platform:admin', platformPermissionContext(request));
}

function platformPermissionContext(request: FastifyRequest) {
  return {
    tenantId: request.membershipContext?.tenantId ?? request.actor?.tenantId ?? 'platform',
    scope: 'system' as const,
    systemOperation: true,
  };
}

async function listVisibleCompanies(request: FastifyRequest, app: FastifyInstance): Promise<Company[]> {
  const membershipContext = request.membershipContext;
  if (!membershipContext) return [];

  const tenantContext = createTenantContextFromRequest(request);
  const allowedCompanyIds = new Set(membershipContext.allowedCompanyIds);
  const companies = await app.companies.listCompaniesForTenant(tenantContext);

  return allowedCompanyIds.size > 0
    ? companies.filter((company) => allowedCompanyIds.has(company.id))
    : companies;
}

async function listVisibleUsers(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<Array<{ membership: CompanyMembership; user: User }>> {
  const tenantContext = createTenantContextFromRequest(request);
  const membershipContext = request.membershipContext;
  const companyIds = membershipContext?.allowedCompanyIds ?? [];
  const users = await Promise.all(companyIds.map(async (companyId) => {
    const memberships = await app.membership.listCompanyMembers(tenantContext, {
      tenantId: tenantContext.identity.tenantId,
      companyId,
    });

    return Promise.all(memberships.map(async (membership) => ({
      membership,
      user: await app.users.getUserById(membership.actorId),
    })));
  }));

  return users.flat().filter((entry): entry is { membership: CompanyMembership; user: User } => !!entry.user);
}

function toPlatformCompany(company: Company): PlatformCompany {
  return {
    id: company.id,
    tenantId: company.tenantId,
    name: company.name,
    status: company.status === 'suspended' ? 'suspended' : 'active',
    createdAt: company.createdAt,
  };
}

function toPlatformUser(user: User, membership: CompanyMembership): PlatformUser {
  return {
    id: user.id,
    tenantId: membership.tenantId,
    name: user.profile.displayName ?? user.email,
    email: user.email,
    role: membership.role,
    status: platformUserStatus(user.status, membership.status),
    lastActiveAt: user.lastLoginAt ?? user.updatedAt,
  };
}

function platformUserStatus(
  userStatus: User['status'],
  membershipStatus: CompanyMembership['status'],
): PlatformUser['status'] {
  if (userStatus === 'blocked' || userStatus === 'suspended' || membershipStatus === 'suspended') {
    return 'blocked';
  }
  if (userStatus === 'pending' || membershipStatus === 'invited') {
    return 'invited';
  }

  return 'active';
}

function platformIntegrations(app: FastifyInstance): PlatformIntegration[] {
  const env = app.config.env;
  const live = env.NODE_ENV === 'production' ? 'live' : 'test';
  const now = new Date().toISOString();

  return [
    integration('stripe', 'Stripe', live, now, requirements(env, [
      req('STRIPE_SECRET_KEY', 'Secret key', true),
      req('STRIPE_WEBHOOK_SECRET', 'Webhook signing secret', true),
      req('STRIPE_CONNECT_WEBHOOK_SECRET', 'Stripe Connect webhook signing secret', false, true, 'Stripe Connect'),
      req('STRIPE_PRODUCT_STARTER', 'Product Starter', false, false, 'Catalogo'),
      req('STRIPE_PRICE_STARTER_MONTHLY', 'Starter mensal', false, false, 'Catalogo'),
      req('STRIPE_PRICE_STARTER_SIX_MONTH', 'Starter semestral', false, false, 'Catalogo'),
      req('STRIPE_PRICE_STARTER_YEARLY', 'Starter anual', false, false, 'Catalogo'),
      req('STRIPE_PRODUCT_PROFESSIONAL', 'Product Professional', true, false, 'Catalogo'),
      req('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'Professional mensal', true, false, 'Catalogo'),
      req('STRIPE_PRICE_PROFESSIONAL_SIX_MONTH', 'Professional semestral', true, false, 'Catalogo'),
      req('STRIPE_PRICE_PROFESSIONAL_YEARLY', 'Professional anual', true, false, 'Catalogo'),
      req('STRIPE_PRODUCT_BUSINESS', 'Product Business', true, false, 'Catalogo'),
      req('STRIPE_PRICE_BUSINESS_MONTHLY', 'Business mensal', true, false, 'Catalogo'),
      req('STRIPE_PRICE_BUSINESS_SIX_MONTH', 'Business semestral', true, false, 'Catalogo'),
      req('STRIPE_PRICE_BUSINESS_YEARLY', 'Business anual', true, false, 'Catalogo'),
      req('STRIPE_PRODUCT_ENTERPRISE', 'Product Enterprise', false, false, 'Catalogo'),
      req('STRIPE_PRICE_ENTERPRISE_MONTHLY', 'Enterprise mensal', false, false, 'Catalogo'),
      req('STRIPE_PRICE_ENTERPRISE_SIX_MONTH', 'Enterprise semestral', false, false, 'Catalogo'),
      req('STRIPE_PRICE_ENTERPRISE_YEARLY', 'Enterprise anual', false, false, 'Catalogo'),
    ]), 'https://stripe.com/docs'),
    integration('meta_whatsapp', 'Meta WhatsApp', live, now, requirements(env, [
      req('WHATSAPP_ACCESS_TOKEN', 'Access token', true),
      req('WHATSAPP_PHONE_NUMBER_ID', 'Phone number ID', true, false),
      req('WHATSAPP_BUSINESS_ACCOUNT_ID', 'Business account ID', true, false),
      req('WHATSAPP_VERIFY_TOKEN', 'Verify token', true),
      req('WHATSAPP_APP_SECRET', 'App secret', true),
      req('WHATSAPP_API_VERSION', 'Graph API version', true, false),
      req('META_APP_SECRET', 'Meta app secret legado', false),
      req('META_API_VERSION', 'Meta API version legado', false, false),
    ]), 'https://developers.facebook.com/docs/whatsapp'),
    integration('deepseek', 'DeepSeek (IA da Sofia)', live, now, requirements(env, [
      req('DEEPSEEK_API_KEY', 'DeepSeek API key', false),
      req('SOFIA_LLM_MODEL', 'Modelo da Sofia', false, false),
    ]), 'https://api-docs.deepseek.com/', configured(env, ['DEEPSEEK_API_KEY']) ? 'connected' : 'not_configured'),
    integration('ollama_cloud', 'Ollama Cloud (IA alternativa da Sofia)', live, now, requirements(env, [
      req('OLLAMA_CLOUD_URL', 'Ollama Cloud URL', false, false),
      req('OLLAMA_CLOUD_MODEL', 'Modelo Ollama Cloud', false, false),
      req('OLLAMA_API_KEY', 'Ollama Cloud API key', false),
      req('OLLAMA_URL', 'Ollama próprio (embeddings da base de conhecimento)', false, false, 'Base de conhecimento'),
      req('OLLAMA_MODEL', 'Modelo do Ollama próprio', false, false, 'Base de conhecimento'),
      req('OLLAMA_EMBEDDING_MODEL', 'Modelo de embedding', false, false, 'Base de conhecimento'),
    ]), 'https://docs.ollama.com/cloud', ollamaIntegrationStatus(env)),
    integration('focus_nfe', 'Focus NFe', live, now, [], 'https://focusnfe.com.br/doc/', 'not_configured'),
    integration('google_workspace', 'Google Workspace (login e agenda)', live, now, requirements(env, [
      req('GOOGLE_AUTH_CLIENT_ID', 'Client ID do login Google', false, false),
      req('GOOGLE_CLIENT_ID', 'OAuth client ID', false, false),
      req('GOOGLE_CLIENT_SECRET', 'OAuth client secret', false),
      req('GOOGLE_REDIRECT_URI', 'OAuth redirect URI', false, false),
    ]), 'https://developers.google.com/workspace'),
    integration('evolution', 'Evolution API', live, now, requirements(env, [
      req('EVOLUTION_URL', 'URL publica', true, false),
      req('EVOLUTION_API_URL', 'URL API alternativa', false, false),
      req('EVOLUTION_API_KEY', 'API key', true),
      req('EVOLUTION_INSTANCE_DEFAULT', 'Instancia padrao', false, false),
      req('EVOLUTION_WEBHOOK_SECRET', 'Webhook secret', false),
    ])),
    integration('minio', 'MinIO', live, now, requirements(env, [
      req('MINIO_ENDPOINT', 'Endpoint publico/interno', true, false),
      req('MINIO_INTERNAL_ENDPOINT', 'Endpoint interno', true, false),
      req('MINIO_ACCESS_KEY', 'Access key', true),
      req('MINIO_SECRET_KEY', 'Secret key', true),
      req('MINIO_BUCKET_DZ23_STORAGE', 'Bucket DZ23', true, false),
    ])),
    integration('qdrant', 'Qdrant', live, now, requirements(env, [
      req('QDRANT_URL', 'URL publica/interna', true, false),
      req('QDRANT_INTERNAL_URL', 'URL interna', true, false),
      req('QDRANT_API_KEY', 'API key', false),
      req('QDRANT_COLLECTION_PREFIX', 'Prefixo de colecao', true, false),
      req('AI_MEMORY_ENABLED', 'AI Memory habilitada', true, false),
    ]), 'https://qdrant.tech/documentation/'),
    integration('resend', 'Resend', live, now, requirements(env, [
      req('EMAIL_PROVIDER', 'Provider', false, false),
      req('RESEND_API_KEY', 'Resend API key', false),
      req('SMTP_FROM', 'Remetente', true, false),
    ]), 'https://resend.com/docs'),
    integration('smtp', 'SMTP', live, now, requirements(env, [
      req('SMTP_HOST', 'SMTP host', false, false),
      req('SMTP_USER', 'SMTP user', false, false),
      req('SMTP_PASSWORD', 'SMTP password', false),
      req('SMTP_FROM', 'Remetente', true, false),
    ])),
    integration('posthog', 'PostHog', live, now, requirements(env, [
      req('POSTHOG_KEY', 'Project key', false),
      req('POSTHOG_PROJECT_ID', 'Project ID', false, false),
      req('POSTHOG_HOST', 'Host', false, false),
    ]), 'https://posthog.com/docs'),
    integration('sentry', 'Sentry', live, now, requirements(env, [
      req('SENTRY_DSN', 'DSN', false),
      req('SENTRY_AUTH_TOKEN', 'Auth token', false),
      req('SENTRY_ORG', 'Organizacao', false, false),
      req('SENTRY_PROJECT', 'Projeto', false, false),
    ]), 'https://docs.sentry.io/'),
    integration('grafana', 'Grafana', live, now, requirements(env, [
      req('GRAFANA_URL', 'URL do painel', false, false),
      req('GRAFANA_API_TOKEN', 'API token', false),
      req('GRAFANA_SERVICE_ACCOUNT_TOKEN', 'Service account token', false),
      req('GRAFANA_ALERT_WEBHOOK_URL', 'Webhook de alertas', false, false),
    ]), 'https://grafana.com/docs/'),
    integration('web_push', 'Web Push / VAPID', live, now, requirements(env, [
      req('VAPID_SUBJECT', 'Subject', true, false),
      req('VAPID_PUBLIC_KEY', 'Public key', true, false),
      req('VAPID_PRIVATE_KEY', 'Private key', true),
    ])),
  ];
}

function integration(
  id: string,
  name: string,
  env: PlatformEnv,
  now: string,
  requirements: PlatformIntegrationRequirement[],
  docsUrl?: string,
  statusOverride?: PlatformIntegrationStatus,
): PlatformIntegration {
  return {
    id,
    name,
    env,
    status: statusOverride ?? integrationStatus(requirements),
    lastUpdatedAt: now,
    secret: null,
    requirements,
    ...(docsUrl ? { docsUrl } : {}),
  };
}

function ollamaIntegrationStatus(env: AppEnv): PlatformIntegrationStatus {
  const ollamaCloudConfigured = configured(env, ['OLLAMA_CLOUD_URL', 'OLLAMA_CLOUD_MODEL', 'OLLAMA_API_KEY']);
  const ollamaConfigured = configured(env, ['OLLAMA_URL', 'OLLAMA_MODEL']);

  return ollamaCloudConfigured || ollamaConfigured ? 'connected' : 'not_configured';
}

function req(
  key: keyof AppEnv,
  label: string,
  required: boolean,
  secret = true,
  group?: string,
): Omit<PlatformIntegrationRequirement, 'configured'> {
  return { key, label, required, secret, ...(group ? { group } : {}) };
}

function requirements(
  env: AppEnv,
  items: Array<Omit<PlatformIntegrationRequirement, 'configured'>>,
): PlatformIntegrationRequirement[] {
  return items.map((item) => ({
    ...item,
    configured: configured(env, [item.key as keyof AppEnv]),
  }));
}

function integrationStatus(requirements: PlatformIntegrationRequirement[]): PlatformIntegrationStatus {
  const required = requirements.filter((item) => item.required);
  if (requirements.length === 0) return 'not_configured';
  if (required.length === 0) {
    return requirements.some((item) => item.configured) ? 'connected' : 'not_configured';
  }
  const configuredRequired = required.filter((item) => item.configured).length;
  if (configuredRequired === required.length) return 'connected';
  if (configuredRequired > 0) return 'degraded';
  return 'not_configured';
}

async function platformWebhooks(app: FastifyInstance): Promise<PlatformWebhook[]> {
  const env = app.config.env.NODE_ENV === 'production' ? 'live' : 'test';

  return [
    webhook('stripe', 'stripe', '/api/webhooks/stripe', env),
    webhook('meta-whatsapp', 'meta', '/api/webhooks/meta/whatsapp', env),
  ];
}

function webhook(
  id: string,
  provider: PlatformWebhook['provider'],
  endpoint: string,
  env: PlatformEnv,
): PlatformWebhook {
  return {
    id,
    provider,
    endpoint,
    env,
    // Presence of a secret only proves configuration. It is not delivery,
    // signature, or latency telemetry, so do not present it as a healthy 100%.
    status: 'degraded',
    signatureVerified: null,
    successRate: null,
    lastEventAt: null,
    recentFailures: null,
  };
}

async function platformServices(app: FastifyInstance): Promise<PlatformServiceHealth[]> {
  const checkedAt = new Date().toISOString();
  const [
    database,
    redis,
    storage,
    aiMemory,
    users,
    membership,
    companies,
    billing,
  ] = await Promise.all([
    app.database.health(),
    app.redis.health(),
    app.storage.health(),
    app.aiMemory.health(),
    app.users.health(),
    app.membership.health(),
    app.companies.health(),
    app.billing.health(),
  ]);

  return [
    service('database', 'PostgreSQL', 'core', database.status, checkedAt),
    service('redis', 'Redis', 'queue', redis.status, checkedAt),
    service('storage', 'Storage', 'storage', storage.status, checkedAt),
    service('aiMemory', 'AI Memory / Qdrant', 'ai', aiMemory.status, checkedAt),
    service('users', 'Users', 'core', users.status, checkedAt),
    service('membership', 'Membership', 'core', membership.status, checkedAt),
    service('companies', 'Companies', 'core', companies.status, checkedAt),
    service('billing', 'Billing', 'core', billing.status, checkedAt),
  ];
}

async function collectSystemHealth(probeProviderEgress: boolean): Promise<Omit<PlatformSystemHealth, 'email'>> {
  const cpuCount = Math.max(cpus().length, 1);
  const loadAverage = loadavg().map((value) => round(value));
  const memoryTotal = totalmem();
  const memoryUsed = Math.max(memoryTotal - freemem(), 0);
  const processMemory = process.memoryUsage();
  const cpuStart = process.cpuUsage();
  const wallStart = process.hrtime.bigint();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const cpuDelta = process.cpuUsage(cpuStart);
  const wallMicros = Number(process.hrtime.bigint() - wallStart) / 1_000;
  const processCpuPercent = wallMicros > 0
    ? round(Math.min(((cpuDelta.user + cpuDelta.system) / wallMicros / cpuCount) * 100, 100))
    : 0;
  const [disk, providerEgress] = await Promise.all([
    diskUsage(),
    probeProviderEgress
      ? collectProviderEgressHealth()
      : Promise.resolve({ status: 'unavailable' as const, checkedAt: new Date().toISOString(), probes: [] }),
  ]);

  return {
    collectedAt: new Date().toISOString(),
    uptimeSeconds: Math.floor(uptime()),
    cpu: {
      cores: cpuCount,
      loadPercent: round(Math.min((loadAverage[0]! / cpuCount) * 100, 100)),
      loadAverage,
    },
    memory: {
      totalBytes: memoryTotal,
      usedBytes: memoryUsed,
      usedPercent: percentage(memoryUsed, memoryTotal),
    },
    disk,
    process: {
      uptimeSeconds: Math.floor(process.uptime()),
      residentMemoryBytes: processMemory.rss,
      heapUsedBytes: processMemory.heapUsed,
      cpuPercent: processCpuPercent,
    },
    containers: {
      status: 'unavailable',
      reason: 'Container metrics collector is not configured.',
    },
    providerEgress,
  };
}

async function diskUsage(): Promise<PlatformSystemHealth['disk']> {
  try {
    const stats = await statfs(process.cwd());
    const totalBytes = Number(stats.blocks * stats.bsize);
    const freeBytes = Number(stats.bavail * stats.bsize);
    const usedBytes = Math.max(totalBytes - freeBytes, 0);
    return { totalBytes, usedBytes, usedPercent: percentage(usedBytes, totalBytes), status: 'available' };
  } catch {
    return { totalBytes: 0, usedBytes: 0, usedPercent: 0, status: 'unavailable' };
  }
}

function percentage(value: number, total: number): number {
  return total > 0 ? round(Math.min((value / total) * 100, 100)) : 0;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function service(
  id: string,
  name: string,
  category: PlatformServiceHealth['category'],
  status: string,
  lastCheckedAt: string,
): PlatformServiceHealth {
  return {
    id,
    name,
    category,
    status: serviceStatus(status),
    latencyMs: null,
    lastCheckedAt,
  };
}

async function platformBillingSummary(app: FastifyInstance) {
  const plans = await app.billing.listPlans();
  return {
    metricsAvailable: false,
    source: 'billing-plans-without-subscription-aggregation',
    mrr: 0,
    arr: 0,
    activeSubscriptions: 0,
    churnRate: 0,
    planDistribution: Object.fromEntries(plans.map((plan) => [plan.code, 0])),
    invoicesOverdue: 0,
  };
}

function platformSettings(app: FastifyInstance) {
  const env = app.config.env;
  return {
    domains: domainsFromUrls(env.APP_PUBLIC_URL, env.API_PUBLIC_URL),
    publicUrls: {
      app: env.APP_PUBLIC_URL,
      api: env.API_PUBLIC_URL,
    },
    internalUrls: {},
    officialEmails: env.SMTP_FROM ? [env.SMTP_FROM.replace(/<[^>]+>/u, '<configured>')] : [],
    officialWhatsapp: configured(env, ['WHATSAPP_PHONE_NUMBER_ID']) ? 'configured' : '',
    pwaStatus: 'enabled',
    webPushStatus: 'disabled',
    systemVersion: env.SERVICE_VERSION,
  };
}

function domainsFromUrls(...urls: string[]): string[] {
  return Array.from(new Set(urls.map((url) => new URL(url).hostname)));
}

function topPlanFromBilling(planDistribution: Record<string, number>): string {
  return Object.entries(planDistribution)
    .sort(([, left], [, right]) => right - left)
    .at(0)?.[0] ?? 'none';
}

function configured(env: AppEnv, keys: Array<keyof AppEnv>): boolean {
  return keys.every((key) => {
    const value = env[key];
    return typeof value === 'string' ? isConfiguredValue(value) : Boolean(value);
  });
}

function isConfiguredValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) {
    return false;
  }

  if (
    normalized === 'changeme' ||
    normalized === 'change-me' ||
    normalized === 'todo' ||
    normalized === 'tbd' ||
    normalized === 'none' ||
    normalized === 'null' ||
    normalized === 'undefined' ||
    normalized === 'your_api_key' ||
    normalized === 'your-api-key' ||
    normalized === 'replace_me' ||
    normalized === 'replace-me'
  ) {
    return false;
  }

  return !/(^|[-_:./@])(?:placeholder|example|dummy|fake|test-only|not-a-real|future|xxx|\.\.\.)(?:$|[-_:./@])/u.test(normalized);
}

function serviceStatus(status: string): PlatformServiceStatus {
  if (status === 'connected' || status === 'ready' || status === 'ok') {
    return 'online';
  }

  if (status === 'disconnected' || status === 'failed' || status === 'error') {
    return 'offline';
  }

  return 'degraded';
}

function paramId(request: FastifyRequest): string {
  const params = request.params;
  if (params && typeof params === 'object' && 'id' in params && typeof params.id === 'string') {
    return params.id;
  }

  return 'unknown';
}
