import { canViewAllOf, filterByAccess, requireAccess } from '../access-control/require-access.js';
import { auditedRecordWritesFor } from '../audit-trail/workspace-record-audit.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';

import { AccountChangeRejected } from '../auth/account-changes/account-change.service.js';
import { accountChangesFor } from '../auth/account-changes/account-change.runtime.js';
import { successResponse } from '../core/responses.js';
import { deliverDeveloperWebhook } from '../developer/index.js';
import { IntegrationCredentialCrypto } from '../integration-connections/integration-credential.crypto.js';
import { requireIdentityConfirmation } from '../routes/auth/index.js';
import { matchedRoutePath, requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import type { DeveloperApiKeyRecord, DeveloperApiKeyService } from '../developer/index.js';
import type { WorkspaceRecordData } from '../workspace-records/index.js';
import type { EncryptedCredentialEnvelope } from '../integration-connections/index.js';

type DeveloperEnvironment = 'sandbox' | 'production';

const resource = 'modules' as const;
const webhookRecordType = 'developer_webhook';
const deliveryRecordType = 'developer_webhook_delivery';
const auditRecordType = 'developer_audit_event';

const environments = ['sandbox', 'production'] as const;
const permissions = [
  'contacts:read',
  'contacts:write',
  'products:read',
  'products:write',
  'deals:read',
  'deals:write',
  'invoices:read',
  'invoices:write',
  'whatsapp:send',
  'webhooks:manage',
  'modules:read',
  'reports:read',
  'gym:checkin',
] as const;
const webhookEvents = [
  'contact.created',
  'contact.updated',
  'contact.deleted',
  'product.created',
  'product.updated',
  'product.deleted',
  'deal.created',
  'deal.updated',
  'deal.won',
  'deal.lost',
  'task.created',
  'task.completed',
  'invoice.created',
  'invoice.paid',
  'sale.created',
  'stock.low',
  'appointment.created',
  'whatsapp.message.received',
  'whatsapp.message.sent',
  'document.signed',
  'sofia.insight.created',
  'module.activated',
  'module.deactivated',
] as const;

const listQuerySchema = z.object({
  companyId: z.string().trim().min(1).optional(),
});

const idParamsSchema = z.object({
  id: z.string().trim().uuid(),
});

/** O estado pedido. Sem corpo, a rota inverte o atual, como sempre fez. */
const toggleSchema = z.object({ active: z.boolean().optional() }).strict();

const createApiKeySchema = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(500).optional(),
  environment: z.enum(environments),
  permissions: z.array(z.enum(permissions)).min(1).max(32),
  expiresAt: z.string().trim().datetime().optional().or(z.string().trim().date().optional()),
  ipAllowlist: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
}).strict();

const updateApiKeySchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  permissions: z.array(z.enum(permissions)).min(1).max(32).optional(),
  expiresAt: z.string().trim().datetime().optional().or(z.string().trim().date().optional()),
  ipAllowlist: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
}).strict();

const createWebhookSchema = z.object({
  name: z.string().trim().min(2).max(120),
  url: z.string().trim().url(),
  events: z.array(z.enum(webhookEvents)).min(1).max(50),
  active: z.boolean().default(true),
  environment: z.enum(environments),
  retryPolicy: z.enum(['none', 'linear', 'exponential']).default('exponential'),
  timeoutMs: z.number().int().min(1000).max(30000).default(8000),
  headers: z.record(z.string().trim().min(1).max(80), z.string().trim().max(500)).default({}),
}).strict();

const updateWebhookSchema = createWebhookSchema.partial().refine((value) => Object.keys(value).length > 0, {
  message: 'At least one webhook field is required.',
});

const testWebhookSchema = z.object({
  event: z.enum(webhookEvents).default('contact.created'),
}).strict();
const dispatchEventSchema = z.object({
  event: z.enum(webhookEvents),
  environment: z.enum(environments).default('sandbox'),
}).strict();

class DeveloperRouteError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'DeveloperRouteError';
  }
}

/** Toda mudança de chave de API espera a sua vez na fila da pessoa e confere, lá dentro, a sessão e a permissão. */
async function changeApiKeys<T>(request: FastifyRequest, scope: { tenantId: string; companyId: string }, work: (apiKeys: DeveloperApiKeyService, byOwner: boolean) => Promise<T>): Promise<T> {
  const { id: actorId } = requireAuthentication(request);
  try {
    return await accountChangesFor(request.server).changeApiKeys({ ...scope, actorId, sessionId: request.authContext?.sessionId }, work);
  } catch (error) {
    if (!(error instanceof AccountChangeRejected)) throw error;
    throw new DeveloperRouteError('AUTH_SESSION_NOT_FOUND', 'Sua sessão terminou. Entre de novo para continuar.', 401);
  }
}

export async function registerPublicDeveloperRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  const rateLimit = rateLimitConfig(config);

  /**
   * A API pública é vendida a partir do Business, e nenhuma destas dez rotas
   * verificava o direito `api.public` — só RBAC. Qualquer plano com um operador
   * criava chave de API, registrava webhook e lia os logs de integração.
   *
   * Mesma classe do `/api/finance`: o direito existia na matriz e nenhuma rota
   * o consultava. Encontrado pelo teste negativo, desligando o direito e vendo
   * a rota responder 200 mesmo assim.
   *
   * A guarda fica no plugin inteiro, não rota a rota, para que uma rota nova
   * nasça protegida em vez de depender de alguém lembrar.
   */
  app.addHook('preHandler', async (request) => {
    // F1-FIX8 item 1: decide pela rota que casou. `request.url` é cru: `/api/%64eveloper/api-keys`
    // casava a rota e pulava esta guarda (o vendedor criava chave de API).
    if (!(matchedRoutePath(request) ?? '').startsWith('/api/developer/')) return;
    const scope = resolveWorkspaceRecordScope(
      request.membershipContext,
      listQuerySchema.parse(request.query).companyId,
    );
    // A licença é conferida em plugins/license-gate.ts; aqui, só se a API está ligada para a empresa.
    await app.billing.features.requireModuleFeature({
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      featureKey: 'api.public',
      requestId: request.id,
    });
    // F1-FIX7 item 5: chave de API, webhook, entrega e log são configuração da empresa. Toda
    // mutação exige settings.edit (dono e administrador); `workspace:data:write` sozinho deixava
    // vendedor, financeiro e contador criarem um webhook para fora e lerem registros por ele.
    // Fica no hook, antes do corpo ser lido, para que uma rota nova nasça protegida.
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS') {
      await requireAccess(request, { resource: 'settings', action: 'edit' });
      // CHAVE-1: mexer em chave de integração pede que a pessoa confirme quem é; rota nova deste caminho já nasce assim.
      if (matchedRoutePath(request)!.startsWith('/api/developer/api-keys')) await requireIdentityConfirmation(app, request);
    }
  });

  const credentialCrypto = new IntegrationCredentialCrypto({
    secret: config.get('JWT_SECRET'),
    keyId: 'developer-webhook-v1',
  });

  // F1-FIX3 item 7 (risco 2): chaves, webhooks e entregas são configuração da empresa
  // (registros `modules` → recurso `settings`). Quem não vê as configurações recebe lista vazia.
  app.get('/api/developer/api-keys', async (request) => {
    const scope = resolveScope(request, 'workspace:data:read');
    if (!(await canViewAllOf(request, 'settings'))) return successResponse([], request.id);
    const keys = await app.developerApiKeys.list(scope);
    // Quando cada chave para, se quem a criou não proteger a conta. Consultar não começa prazo nenhum.
    const stops = new Map(await Promise.all([...new Set(keys.map((key) => key.createdBy))].map(async (userId) => (
      [userId, await app.secondFactorPolicy.keyStopOf(userId, false)] as const
    ))));
    return successResponse(keys.map((key) => ({ ...serializeApiKey(key), creatorProtection: stops.get(key.createdBy) })), request.id);
  });

  app.post('/api/developer/api-keys', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const body = createApiKeySchema.parse(request.body);
    const created = await changeApiKeys(request, scope, (apiKeys) => apiKeys.create({
      ...scope,
      actorId: actor.id,
      requestId: request.id,
      name: body.name,
      ...(body.description ? { description: body.description } : {}),
      environment: body.environment,
      permissions: [...body.permissions],
      ipAllowlist: body.ipAllowlist,
      ...(body.expiresAt ? { expiresAt: new Date(normalizeDateString(body.expiresAt)) } : {}),
    }));
    return successResponse({
      apiKey: serializeApiKey(created.record),
      oneTimeToken: created.oneTimeToken,
    }, request.id);
  });

  app.patch('/api/developer/api-keys/:id', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const body = updateApiKeySchema.parse(request.body);
    const updated = await changeApiKeys(request, scope, (apiKeys) => apiKeys.update({
      ...scope,
      id,
      actorId: actor.id,
      requestId: request.id,
      patch: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.permissions !== undefined ? { permissions: [...body.permissions] } : {}),
        ...(body.ipAllowlist !== undefined ? { ipAllowlist: body.ipAllowlist } : {}),
        ...(body.expiresAt ? { expiresAt: new Date(normalizeDateString(body.expiresAt)) } : {}),
      },
    }));

    if (!updated) throw notFound('API key was not found.');
    return successResponse(serializeApiKey(updated), request.id);
  });

  app.post('/api/developer/api-keys/:id/toggle', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const { active } = toggleSchema.parse(request.body ?? {});
    const updated = await changeApiKeys(request, scope, (apiKeys, byOwner) => apiKeys.toggle({ ...scope, id, actorId: actor.id, requestId: request.id, active, byOwner }));

    if (!updated) throw notFound('API key was not found.');
    return successResponse(serializeApiKey(updated), request.id);
  });

  app.post('/api/developer/api-keys/:id/rotate', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const updated = await changeApiKeys(request, scope, (apiKeys, byOwner) => apiKeys.rotate({ ...scope, id, actorId: actor.id, requestId: request.id, byOwner }));

    if (!updated) throw notFound('API key was not found.');
    return successResponse({
      apiKey: serializeApiKey(updated.record),
      oneTimeToken: updated.oneTimeToken,
    }, request.id);
  });

  app.delete('/api/developer/api-keys/:id', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const deleted = await changeApiKeys(request, scope, (apiKeys) => apiKeys.revoke({ ...scope, id, actorId: actor.id, requestId: request.id }));

    return successResponse({ deleted, id }, request.id);
  });

  app.get('/api/developer/webhooks', async (request) => {
    const scope = resolveScope(request, 'workspace:data:read');
    const items = await filterByAccess(request, resource, await listRecords(app, scope, webhookRecordType));
    return successResponse(items.map(sanitizeWebhook), request.id);
  });

  app.get('/api/developer/logs', async (request) => {
    const scope = resolveScope(request, 'workspace:data:read');
    const deliveries = await filterByAccess(request, resource, await listRecords(app, scope, deliveryRecordType));
    return successResponse(deliveries.map((record) => ({
      id: record.id,
      type: 'webhook',
      method: 'POST',
      endpoint: `/api/developer/webhooks/${String(record.webhookId ?? 'unknown')}`,
      status: typeof record.status === 'number' ? record.status : 0,
      latencyMs: typeof record.durationMs === 'number' ? record.durationMs : 0,
      environment: record.environment === 'production' ? 'production' : 'sandbox',
      payloadSummary: `event ${String(record.event ?? 'unknown')}`,
      ...(!asBoolean(record.ok, false) ? { error: String(record.responseSnippet ?? 'delivery_failed') } : {}),
      createdAt: String(record.createdAt ?? ''),
    })), request.id);
  });

  app.delete('/api/developer/logs', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    let deleted = 0;
    for (let batch = 0; batch < 100; batch += 1) {
      const deliveries = await listRecords(app, scope, deliveryRecordType);
      if (deliveries.length === 0) break;
      for (const delivery of deliveries) {
        const id = requiredString(delivery.id, 'Delivery identifier is unavailable.');
        if (await auditedRecordWritesFor(request, app).delete({ ...scope, resource, id, actorId: actor.id })) deleted += 1;
      }
      if (deliveries.length < 100) break;
      if (batch === 99) throw new DeveloperRouteError('DEVELOPER_LOG_CLEAR_LIMIT', 'Log cleanup exceeded the safe batch limit.', 409);
    }
    await appendDeveloperAudit(request, app, { ...scope, actorId: actor.id, requestId: request.id, action: 'logs.cleared', targetId: scope.companyId, outcome: 'success', status: deleted });
    return successResponse({ deleted }, request.id);
  });

  app.post('/api/developer/webhooks', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const body = createWebhookSchema.parse(request.body);
    assertAllowedWebhookUrl(body.url, body.environment);
    const secret = makeWebhookSecret();
    const secretDigest = hashSecret(secret);
    const secretCredential = credentialCrypto.encrypt(secret, {
      ...scope,
      providerId: 'developer-webhook',
      connectionId: secretDigest,
    });
    const now = new Date().toISOString();
    const record = await auditedRecordWritesFor(request, app).create({
      ...scope,
      resource,
      actorId: actor.id,
      data: {
        recordType: webhookRecordType,
        ...body,
        secretDigest,
        secretCredential,
        secretMasked: maskWebhookSecret(secret),
        createdAt: now,
      },
    });
    await appendDeveloperAudit(request, app, {
      ...scope,
      actorId: actor.id,
      requestId: request.id,
      action: 'webhook.created',
      targetId: requiredString(record.id, 'Webhook identifier is unavailable.'),
      outcome: 'success',
    });

    return successResponse({
      webhook: sanitizeWebhook(record),
      oneTimeSecret: secret,
    }, request.id);
  });

  app.patch('/api/developer/webhooks/:id', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    await assertRecordType(app, scope, id, webhookRecordType);
    const body = updateWebhookSchema.parse(request.body);
    if (body.url) assertAllowedWebhookUrl(body.url, body.environment ?? 'production');
    const updated = await auditedRecordWritesFor(request, app).update({
      ...scope,
      resource,
      id,
      actorId: actor.id,
      data: {
        ...body,
        updatedAt: new Date().toISOString(),
      },
    });

    if (!updated) throw notFound('Webhook was not found.');
    return successResponse(sanitizeWebhook(updated), request.id);
  });

  app.post('/api/developer/webhooks/:id/toggle', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const { active } = toggleSchema.parse(request.body ?? {});
    const current = await assertRecordType(app, scope, id, webhookRecordType);
    const updated = await auditedRecordWritesFor(request, app).update({
      ...scope,
      resource,
      id,
      actorId: actor.id,
      data: {
        active: active ?? !asBoolean(current.active, true),
        updatedAt: new Date().toISOString(),
      },
    });

    if (!updated) throw notFound('Webhook was not found.');
    return successResponse(sanitizeWebhook(updated), request.id);
  });

  app.delete('/api/developer/webhooks/:id', { config: rateLimit }, async (request) => {
    requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    await assertRecordType(app, scope, id, webhookRecordType);
    const deleted = await auditedRecordWritesFor(request, app).delete({
      ...scope,
      resource,
      id,
      actorId: request.actor!.id,
    });

    return successResponse({ deleted, id }, request.id);
  });

  app.post('/api/developer/webhooks/:id/test', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const current = await assertRecordType(app, scope, id, webhookRecordType);
    const body = testWebhookSchema.parse(request.body ?? {});
    const now = new Date().toISOString();
    if (!asBoolean(current.active, true)) {
      throw new DeveloperRouteError('DEVELOPER_WEBHOOK_INACTIVE', 'Webhook is inactive.', 409);
    }
    const secretDigest = requiredString(current.secretDigest, 'Webhook signing digest is unavailable.');
    const secretCredential = encryptedCredential(current.secretCredential);
    const secret = credentialCrypto.decrypt(secretCredential, {
      ...scope,
      providerId: 'developer-webhook',
      connectionId: secretDigest,
    });
    const payload = {
      id: randomUUID(),
      event: body.event,
      createdAt: now,
      data: { test: true },
    };
    const result = await deliverDeveloperWebhook({
      url: requiredString(current.url, 'Webhook URL is unavailable.'),
      secret,
      event: body.event,
      payload,
      timeoutMs: boundedTimeout(current.timeoutMs),
    });
    const delivery = {
      recordType: deliveryRecordType,
      webhookId: id,
      event: body.event,
      ...result,
      payload,
      environment: current.environment === 'production' ? 'production' : 'sandbox',
      createdAt: now,
    };
    await auditedRecordWritesFor(request, app).create({
      ...scope,
      resource,
      actorId: actor.id,
      data: delivery,
    });
    await auditedRecordWritesFor(request, app).update({
      ...scope,
      resource,
      id,
      actorId: actor.id,
      data: { lastDeliveryAt: now },
    });
    await appendDeveloperAudit(request, app, {
      ...scope,
      actorId: actor.id,
      requestId: request.id,
      action: 'webhook.test_delivered',
      targetId: id,
      outcome: result.ok ? 'success' : 'failure',
      status: result.status,
    });

    return successResponse(delivery, request.id);
  });

  app.post('/api/developer/events/dispatch', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const body = dispatchEventSchema.parse(request.body);
    const now = new Date().toISOString();
    const payload = { id: randomUUID(), event: body.event, createdAt: now, data: { manualTest: true } };
    const candidates = (await listRecords(app, scope, webhookRecordType)).filter((record) =>
      asBoolean(record.active, true) && record.environment === body.environment &&
      Array.isArray(record.events) && record.events.includes(body.event),
    );
    const deliveries = [];
    for (const current of candidates) {
      const id = requiredString(current.id, 'Webhook identifier is unavailable.');
      const secretDigest = requiredString(current.secretDigest, 'Webhook signing digest is unavailable.');
      const secret = credentialCrypto.decrypt(encryptedCredential(current.secretCredential), {
        ...scope, providerId: 'developer-webhook', connectionId: secretDigest,
      });
      const result = await deliverWithRetry({
        url: requiredString(current.url, 'Webhook URL is unavailable.'), secret, event: body.event,
        payload, timeoutMs: boundedTimeout(current.timeoutMs), policy: retryPolicy(current.retryPolicy),
      });
      const delivery = { recordType: deliveryRecordType, webhookId: id, event: body.event, ...result, payload, environment: body.environment, createdAt: now };
      const saved = await auditedRecordWritesFor(request, app).create({ ...scope, resource, actorId: actor.id, data: delivery });
      await auditedRecordWritesFor(request, app).update({ ...scope, resource, id, actorId: actor.id, data: { lastDeliveryAt: now } });
      await appendDeveloperAudit(request, app, { ...scope, actorId: actor.id, requestId: request.id, action: 'webhook.event_dispatched', targetId: id, outcome: result.ok ? 'success' : 'failure', status: result.status });
      deliveries.push({ ...delivery, id: saved.id });
    }
    await appendDeveloperAudit(request, app, { ...scope, actorId: actor.id, requestId: request.id, action: 'event.dispatch_completed', targetId: payload.id, outcome: deliveries.every((item) => item.ok) ? 'success' : 'failure', status: deliveries.length });
    return successResponse({ eventId: payload.id, matched: candidates.length, deliveries }, request.id);
  });
}

async function deliverWithRetry(input: { url: string; secret: string; event: string; payload: unknown; timeoutMs: number; policy: 'none' | 'linear' | 'exponential' }) {
  const maxAttempts = input.policy === 'none' ? 1 : 3;
  let result = await deliverDeveloperWebhook(input);
  let attempts = 1;
  while (!result.ok && attempts < maxAttempts) {
    const delay = input.policy === 'exponential' ? 250 * (2 ** (attempts - 1)) : 250 * attempts;
    await new Promise((resolve) => setTimeout(resolve, delay));
    result = await deliverDeveloperWebhook(input);
    attempts += 1;
  }
  return { ...result, attempts };
}

function retryPolicy(value: unknown): 'none' | 'linear' | 'exponential' {
  return value === 'none' || value === 'linear' || value === 'exponential' ? value : 'exponential';
}

function resolveScope(
  request: FastifyRequest,
  permission: 'workspace:data:read' | 'workspace:data:write',
) {
  const query = listQuerySchema.parse(request.query);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, query.companyId);
  requirePermission(request, permission, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    scope: 'company',
  });
  return scope;
}

async function listRecords(
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
  recordType: string,
): Promise<WorkspaceRecordData[]> {
  const result = await app.workspaceRecords.list({
    ...scope,
    resource,
    page: 1,
    pageSize: 100,
    recordTypes: [recordType],
  });
  return result.items;
}

async function assertRecordType(
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
  id: string,
  recordType: string,
): Promise<WorkspaceRecordData> {
  const record = await app.workspaceRecords.get({
    ...scope,
    resource,
    id,
  });

  if (!record || record.recordType !== recordType) {
    throw notFound('Webhook was not found.');
  }

  return record;
}

function serializeApiKey(record: DeveloperApiKeyRecord) {
  return {
    id: record.id,
    name: record.name,
    ...(record.description ? { description: record.description } : {}),
    environment: record.environment,
    prefix: record.prefix,
    maskedToken: record.maskedToken,
    permissions: [...record.permissions],
    ipAllowlist: [...record.ipAllowlist],
    active: record.active,
    waitingOwner: record.recoverySuspendedAt !== undefined,
    ...(record.expiresAt ? { expiresAt: record.expiresAt.toISOString() } : {}),
    ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt.toISOString() } : {}),
    createdAt: record.createdAt.toISOString(),
  };
}

function sanitizeWebhook(record: WorkspaceRecordData) {
  const {
    recordType: _recordType,
    tokenDigest: _tokenDigest,
    secretDigest: _secretDigest,
    secretCredential: _secretCredential,
    ...safe
  } = record;
  return {
    ...safe,
    events: Array.isArray(safe.events) ? safe.events : [],
    headers: isRecord(safe.headers) ? safe.headers : {},
    active: asBoolean(safe.active, true),
  };
}

function encryptedCredential(value: unknown): EncryptedCredentialEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DeveloperRouteError('DEVELOPER_WEBHOOK_CREDENTIAL_UNAVAILABLE', 'Webhook credential is unavailable.', 503);
  }
  const candidate = value as Partial<EncryptedCredentialEnvelope>;
  if (candidate.version !== 1 || candidate.algorithm !== 'AES-256-GCM' ||
    !candidate.keyId || !candidate.salt || !candidate.iv || !candidate.ciphertext || !candidate.authTag) {
    throw new DeveloperRouteError('DEVELOPER_WEBHOOK_CREDENTIAL_UNAVAILABLE', 'Webhook credential is unavailable.', 503);
  }
  return candidate as EncryptedCredentialEnvelope;
}

function requiredString(value: unknown, message: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DeveloperRouteError('DEVELOPER_WEBHOOK_INVALID_RECORD', message, 503);
  }
  return value;
}

function boundedTimeout(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1_000 && value <= 30_000 ? value : 8_000;
}

async function appendDeveloperAudit(
  request: FastifyRequest,
  app: FastifyInstance,
  input: {
    tenantId: string;
    companyId: string;
    actorId: string;
    requestId: string;
    action: string;
    targetId: string;
    outcome: 'success' | 'failure';
    status?: number;
  },
): Promise<void> {
  await auditedRecordWritesFor(request, app).create({
    tenantId: input.tenantId,
    companyId: input.companyId,
    resource,
    actorId: input.actorId,
    data: {
      recordType: auditRecordType,
      action: input.action,
      targetId: input.targetId,
      outcome: input.outcome,
      requestId: input.requestId,
      ...(input.status === undefined ? {} : { status: input.status }),
      occurredAt: new Date().toISOString(),
    },
  });
}

function makeWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

function maskWebhookSecret(secret: string): string {
  return `whsec_${'•'.repeat(16)}${secret.slice(-4)}`;
}

function hashSecret(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function normalizeDateString(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return new Date(`${value}T23:59:59.000Z`).toISOString();
  }
  return new Date(value).toISOString();
}

function assertAllowedWebhookUrl(urlValue: string, environment: DeveloperEnvironment): void {
  const parsed = new URL(urlValue);
  const isLocalhost = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(environment === 'sandbox' && isLocalhost)) {
    throw new DeveloperRouteError(
      'DEVELOPER_WEBHOOK_URL_INVALID',
      'Webhook URL must use HTTPS. Sandbox may use localhost only.',
    );
  }
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function isRecord(value: unknown): value is Record<string, string> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function notFound(message: string): DeveloperRouteError {
  return new DeveloperRouteError('DEVELOPER_RECORD_NOT_FOUND', message, 404);
}

function rateLimitConfig(config: ConfigService) {
  return {
    rateLimit: {
      max: config.env.RATE_LIMIT_MAX,
      timeWindow: config.env.RATE_LIMIT_WINDOW,
    },
  };
}
