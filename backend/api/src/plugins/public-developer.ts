import { canViewAllOf, filterByAccess, requireAccess } from '../access-control/require-access.js';
import { auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { auditedRecordWritesFor } from '../audit-trail/workspace-record-audit.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';

import { DEFAULT_LIMITS, chosenPairs, insertConnection } from '../connection-permissions/index.js';
import { successResponse } from '../core/responses.js';
import { DEVELOPER_API_KEY_PERMISSIONS, DEVELOPER_API_KEY_USAGE_KINDS, deliverDeveloperWebhook } from '../developer/index.js';
import { CATALOG_VERSION } from '../function-catalog/index.js';
import { IntegrationCredentialCrypto } from '../integration-connections/integration-credential.crypto.js';
import {
  InMemoryWebhookDeliveryRepository, PostgresWebhookDeliveryRepository, WEBHOOK_CREDENTIAL_KEY_ID, WEBHOOK_EVENT_AREAS, WEBHOOK_SUBSCRIBABLE_EVENTS, canonicalWebhookEvent, webhookAreasFor,
} from '../integration-events/index.js';
import { pausedWebhookAlerts } from '../integration-events/webhook-alerts.js';
import { InMemoryCompanySandbox, PostgresCompanySandbox } from '../public-api/v1/sandbox.js';
import { shareScreenHandlers } from '../public-api/v1/screen-handlers.js';
import { matchedRoutePath, requireAuthentication, requirePermission } from '../security/index.js';
import { requireHumanSession } from './delegated-auth.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import type { DeveloperApiKeyRecord, RecordResponsibleChange } from '../developer/index.js';
import type { WebhookDeliveryRepository } from '../integration-events/index.js';
import type { CompanySandbox } from '../public-api/v1/sandbox.js';
import type { WorkspaceRecordData } from '../workspace-records/index.js';
import type { EncryptedCredentialEnvelope } from '../integration-connections/index.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** F7-B5: entregas dos webhooks de saída (Postgres; memória no app de teste). */
    webhookDeliveries: WebhookDeliveryRepository;
    /** F7-C2: empresa de teste (Postgres; memória no app de teste). */
    companySandbox: CompanySandbox;
  }
}

type DeveloperEnvironment = 'sandbox' | 'production';

const resource = 'modules' as const;
const webhookRecordType = 'developer_webhook';
const deliveryRecordType = 'developer_webhook_delivery';
const auditRecordType = 'developer_audit_event';

const environments = ['sandbox', 'production'] as const;
const permissions = DEVELOPER_API_KEY_PERMISSIONS;
// F7-B5: os fatos reais (R-F7-39) e os nomes que o portal já aceitava.
const webhookEvents = WEBHOOK_SUBSCRIBABLE_EVENTS;

const listQuerySchema = z.object({
  companyId: z.string().trim().min(1).optional(),
});

const idParamsSchema = z.object({
  id: z.string().trim().uuid(),
});

const createApiKeySchema = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(500).optional(),
  environment: z.enum(environments),
  permissions: z.array(z.enum(permissions)).min(1).max(32),
  expiresAt: z.string().trim().datetime().optional().or(z.string().trim().date().optional()),
  ipAllowlist: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
  usageKind: z.enum(DEVELOPER_API_KEY_USAGE_KINDS).optional(),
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

const deliveriesQuerySchema = listQuerySchema.extend({
  state: z.enum(['pendente', 'enviando', 'entregue', 'nao_entregue', 'cancelada']).optional(),
  webhookId: z.string().trim().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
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

export async function registerPublicDeveloperRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  const rateLimit = rateLimitConfig(config);
  const deliveries: WebhookDeliveryRepository = config.get('NODE_ENV') === 'test'
    ? new InMemoryWebhookDeliveryRepository()
    : new PostgresWebhookDeliveryRepository({ database: app.database, audit: auditSinkOf(app), auditRequest: { id: 'portal:webhooks', ip: undefined, authenticated: false } });
  app.decorate('webhookDeliveries', deliveries);
  const sandbox: CompanySandbox = config.get('NODE_ENV') === 'test' ? new InMemoryCompanySandbox() : new PostgresCompanySandbox(app.database);
  app.decorate('companySandbox', sandbox);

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
    await app.billing.features.requireFeature({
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
    }
  });

  const credentialCrypto = new IntegrationCredentialCrypto({
    secret: config.get('JWT_SECRET'),
    keyId: WEBHOOK_CREDENTIAL_KEY_ID,
  });

  // F1-FIX3 item 7 (risco 2): chaves, webhooks e entregas são configuração da empresa
  // (registros `modules` → recurso `settings`). Quem não vê as configurações recebe lista vazia.
  app.get('/api/developer/api-keys', async (request) => {
    const scope = resolveScope(request, 'workspace:data:read');
    if (!(await canViewAllOf(request, 'settings'))) return successResponse([], request.id);
    return successResponse((await app.developerApiKeys.list(scope)).map(serializeApiKey), request.id);
  });

  app.post('/api/developer/api-keys', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const body = createApiKeySchema.parse(request.body);
    // Lido antes: dentro da transação da chave, pediria uma segunda conexão ao banco.
    const access = await app.access.forRequest(request);
    const created = await app.developerApiKeys.create({
      ...scope,
      actorId: actor.id,
      requestId: request.id,
      name: body.name,
      ...(body.description ? { description: body.description } : {}),
      environment: body.environment,
      permissions: [...body.permissions],
      ipAllowlist: body.ipAllowlist,
      ...(body.usageKind ? { usageKind: body.usageKind } : {}),
      ...(body.expiresAt ? { expiresAt: new Date(normalizeDateString(body.expiresAt)) } : {}),
      // F7-K2: a chave nova nasce "Só consultar", até onde vai o perfil de quem criou. Sem banco (memória), não há onde gravar.
      connection: async (record, transaction) => {
        if (!transaction) return;
        await insertConnection(transaction, {
          tenantId: record.tenantId, companyId: record.companyId, id: record.id, kind: 'chave', ownerId: record.createdBy,
          allowed: chosenPairs(undefined, app.getFunctionCatalog().cards, record.createdBy, access), catalogVersion: CATALOG_VERSION, limits: { ...DEFAULT_LIMITS },
        }, record.createdBy);
      },
    });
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
    const responsible = responsibleChange(request, app);
    const updated = await app.developerApiKeys.update({
      ...scope,
      recordResponsible: responsible.record,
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
    });

    if (!updated) throw notFound('API key was not found.');
    return successResponse({ ...serializeApiKey(updated), ...responsible.answer() }, request.id);
  });

  app.post('/api/developer/api-keys/:id/toggle', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const updated = await app.developerApiKeys.toggle({ ...scope, id, actorId: actor.id, requestId: request.id });

    if (!updated) throw notFound('API key was not found.');
    return successResponse(serializeApiKey(updated), request.id);
  });

  app.post('/api/developer/api-keys/:id/rotate', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const responsible = responsibleChange(request, app);
    const updated = await app.developerApiKeys.rotate({ ...scope, id, actorId: actor.id, requestId: request.id, recordResponsible: responsible.record });

    if (!updated) throw notFound('API key was not found.');
    return successResponse({
      apiKey: serializeApiKey(updated.record),
      oneTimeToken: updated.oneTimeToken,
      ...responsible.answer(),
    }, request.id);
  });

  app.delete('/api/developer/api-keys/:id', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const deleted = await app.developerApiKeys.revoke({ ...scope, id, actorId: actor.id, requestId: request.id });

    return successResponse({ deleted, id }, request.id);
  });

  // F7-C2 (REQ-F7-038): a chave `dz23_test_` só alcança empresa de teste. A tela que chama estas rotas é da F7-D6.
  app.get('/api/developer/test-company', async (request) => {
    requireHumanSession(request);
    const scope = resolveScope(request, 'workspace:data:read');
    await requireAccess(request, { resource: 'settings', action: 'view' });
    return successResponse({ isTest: await app.companySandbox.isTest(scope) }, request.id);
  });

  app.post('/api/developer/test-company', { config: rateLimit }, async (request) => {
    requireHumanSession(request);
    const scope = resolveScope(request, 'workspace:data:write');
    // A marca não volta atrás: quem chama precisa dizer isso por escrito.
    z.object({ confirm: z.literal('empresa de teste') }).strict().parse(request.body);
    const record = auditHook(request, auditSinkOf(app));
    const { changed } = await app.companySandbox.mark(scope, (transaction) => record([{
      action: 'company.test_mark', resource: 'companies', recordId: scope.companyId, summary: 'Empresa marcada como empresa de teste', before: { isTest: false }, after: { isTest: true },
    }], transaction));
    return successResponse({ isTest: true, changed }, request.id);
  });

  const listWebhooks = async (request: FastifyRequest) => {
    const scope = resolveScope(request, 'workspace:data:read');
    const items = await filterByAccess(request, resource, await listRecords(app, scope, webhookRecordType));
    const states = new Map((items.length === 0 ? [] : await deliveries.endpoints(scope)).map((state) => [state.id, state]));
    return successResponse(items.map((item) => {
      const state = states.get(String(item.id));
      return {
        ...sanitizeWebhook(item),
        delivery: state ? { status: state.status, consecutiveFailures: state.consecutiveFailures, failingSince: state.failingSince, lastSuccessAt: state.lastSuccessAt, pausedAt: state.pausedAt, pauseCode: state.pauseCode } : null,
      };
    }), request.id);
  };
  app.get('/api/developer/webhooks', listWebhooks);
  shareScreenHandlers(app, { webhooks: { list: listWebhooks } });

  // F7-B7 (R-F7-52): fonte do sino. Só para quem pode retomar o destino; um item por pausa.
  app.get('/api/developer/webhooks/alerts', async (request) => {
    const scope = resolveScope(request, 'workspace:data:read');
    await requireAccess(request, { resource: 'settings', action: 'edit' });
    const names = new Map((await listRecords(app, scope, webhookRecordType)).map((item) => [String(item.id), typeof item.name === 'string' ? item.name : '']));
    const items = pausedWebhookAlerts(await deliveries.endpoints(scope)).filter((item) => names.has(item.webhookId));
    return successResponse({ items: items.map((item) => ({ ...item, name: names.get(item.webhookId) || null })) }, request.id);
  });

  app.get('/api/developer/logs', async (request) => {
    const scope = resolveScope(request, 'workspace:data:read');
    const records = await filterByAccess(request, resource, await listRecords(app, scope, deliveryRecordType));
    return successResponse(records.map((record) => ({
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
      const records = await listRecords(app, scope, deliveryRecordType);
      if (records.length === 0) break;
      for (const delivery of records) {
        const id = requiredString(delivery.id, 'Delivery identifier is unavailable.');
        if (await auditedRecordWritesFor(request, app).delete({ ...scope, resource, id, actorId: actor.id })) deleted += 1;
      }
      if (records.length < 100) break;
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
    await assertCanReceive(request, body.events);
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
        subscribedAt: Object.fromEntries(body.events.map((name) => [name, now])),
        responsibleId: actor.id,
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
    const current = await assertRecordType(app, scope, id, webhookRecordType);
    const body = updateWebhookSchema.parse(request.body);
    if (body.url) assertAllowedWebhookUrl(body.url, body.environment ?? 'production');
    const subscription = await changedSubscription(request, current, body);
    const updated = await auditedRecordWritesFor(request, app).update({
      ...scope,
      resource,
      id,
      actorId: actor.id,
      data: {
        ...body,
        ...subscription,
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
    const current = await assertRecordType(app, scope, id, webhookRecordType);
    const active = !asBoolean(current.active, true);
    const subscription = await changedSubscription(request, current, { active });
    const updated = await auditedRecordWritesFor(request, app).update({
      ...scope,
      resource,
      id,
      actorId: actor.id,
      data: {
        active,
        ...subscription,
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

  // F7-B5: o destino pausado por só falhar (ou por quem respondia por ele ter saído) volta por aqui; quem retoma passa a responder por ele.
  app.post('/api/developer/webhooks/:id/resume', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const current = await assertRecordType(app, scope, id, webhookRecordType);
    await assertCanReceive(request, stringList(current.events));
    const paused = (await deliveries.endpoints(scope)).some((state) => state.id === id && state.status === 'pausado');
    if (!paused) throw new DeveloperRouteError('WEBHOOK_NOT_PAUSED', 'Este destino não está pausado.', 409);
    // Antes de retomar: senão o processo o pausaria de novo por causa do responsável antigo.
    await auditedRecordWritesFor(request, app).update({ ...scope, resource, id, actorId: actor.id, data: { responsibleId: actor.id } });
    await deliveries.resume(scope, id, new Date());
    await appendDeveloperAudit(request, app, { ...scope, actorId: actor.id, requestId: request.id, action: 'webhook.resumed', targetId: id, outcome: 'success' });
    return successResponse({ resumed: true, id }, request.id);
  });

  app.get('/api/developer/webhooks/deliveries', async (request) => {
    const query = deliveriesQuerySchema.parse(request.query);
    const scope = resolveScope(request, 'workspace:data:read');
    if (!(await canViewAllOf(request, 'settings'))) return successResponse([], request.id);
    const items = await deliveries.list(scope, { limit: query.limit, ...(query.state ? { state: query.state } : {}), ...(query.webhookId ? { endpointId: query.webhookId } : {}) });
    return successResponse(items.map(({ endpointId, eventName, ...item }) => ({ ...item, webhookId: endpointId, event: eventName })), request.id);
  });

  // Reenvio manual do que esgotou as tentativas: a mesma entrega, com os mesmos ids, volta para a fila.
  app.post('/api/developer/webhooks/deliveries/:id/resend', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const result = await deliveries.resend(scope, id, new Date());
    if (result === 'nao_encontrada') throw new DeveloperRouteError('WEBHOOK_DELIVERY_NOT_FOUND', 'Entrega não encontrada.', 404);
    if (result === 'estado') throw new DeveloperRouteError('WEBHOOK_DELIVERY_NOT_RESENDABLE', 'Só dá para reenviar a entrega que esgotou as tentativas.', 409);
    await appendDeveloperAudit(request, app, { ...scope, actorId: actor.id, requestId: request.id, action: 'webhook.delivery_resent', targetId: id, outcome: 'success' });
    return successResponse({ queued: true, id }, request.id);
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
    const sent = [];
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
      sent.push({ ...delivery, id: saved.id });
    }
    await appendDeveloperAudit(request, app, { ...scope, actorId: actor.id, requestId: request.id, action: 'event.dispatch_completed', targetId: payload.id, outcome: sent.every((item) => item.ok) ? 'success' : 'failure', status: sent.length });
    return successResponse({ eventId: payload.id, matched: candidates.length, deliveries: sent }, request.id);
  });
}

const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

/** O destino só pode receber o que quem o cadastra vê inteiro. O título vale se a pessoa vê um dos lados; o outro lado não é enviado. */
async function assertCanReceive(request: FastifyRequest, events: readonly string[]): Promise<void> {
  const areas = webhookAreasFor(request.actor?.id ?? '', await requireAccess(request, { resource: 'settings', action: 'edit' }));
  const denied = events.filter((name) => {
    const type = canonicalWebhookEvent(name);
    return type !== null && !WEBHOOK_EVENT_AREAS[type].some((area) => areas.has(area));
  });
  if (denied.length > 0) throw new DeveloperRouteError('WEBHOOK_EVENT_ACCESS_DENIED', `Seu perfil não vê a área destes eventos: ${denied.join(', ')}.`, 403);
}

type SubscriptionChange = { url?: string | undefined; events?: readonly string[] | undefined; active?: boolean | undefined; environment?: DeveloperEnvironment | undefined };

/** Mudou para onde, o quê ou voltou a valer: confere o acesso de quem mudou, que passa a responder pelo destino, e marca desde quando cada tipo vale. */
async function changedSubscription(request: FastifyRequest, current: WorkspaceRecordData, change: SubscriptionChange): Promise<Record<string, unknown>> {
  const restarts = (change.active === true && !asBoolean(current.active, true)) || (change.environment !== undefined && change.environment !== current.environment);
  if (!restarts && change.url === undefined && change.events === undefined) return {};
  const events = change.events ?? stringList(current.events);
  await assertCanReceive(request, events);
  const known = isRecord(current.subscribedAt) ? current.subscribedAt : {};
  const before = stringList(current.events);
  const now = new Date().toISOString();
  // Destino antigo, sem data: o tipo que já estava escolhido continua sem data (vale desde a importação).
  const subscribedAt = Object.fromEntries(events.flatMap((name) => (restarts || !before.includes(name) ? [[name, now]] : known[name] ? [[name, known[name]]] : [])));
  return { subscribedAt, responsibleId: request.actor?.id };
}

async function deliverWithRetry(input: { url: string; secret: string; event: string; payload: unknown; timeoutMs: number; policy: 'none' | 'linear' | 'exponential' }) {
  const maxAttempts = input.policy === 'none' ? 1 : 3;
  const deliveryId = randomUUID();
  let result = await deliverDeveloperWebhook({ ...input, deliveryId });
  let attempts = 1;
  while (!result.ok && attempts < maxAttempts) {
    const delay = input.policy === 'exponential' ? 250 * (2 ** (attempts - 1)) : 250 * attempts;
    await new Promise((resolve) => setTimeout(resolve, delay));
    result = await deliverDeveloperWebhook({ ...input, deliveryId });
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

/** R-F7-67: a troca de responsável vai para a trilha geral, com quem respondia antes, e a resposta avisa. */
function responsibleChange(request: FastifyRequest, app: FastifyInstance) {
  const trail = auditHook(request, auditSinkOf(app));
  let changed = false;
  const record: RecordResponsibleChange = async ({ before, after }, transaction) => {
    await trail([{
      action: 'api_key.responsible_changed', resource: 'developer_api_keys', recordId: after.id, summary: 'Responsável pela chave de API trocado',
      before: { createdBy: before.createdBy }, after: { createdBy: after.createdBy },
    }], transaction);
    changed = true;
  };
  const notice = 'Você passou a ser responsável por esta chave. Ela agora vale pelo seu acesso, não mais pelo da pessoa anterior: o que você não pode fazer, a chave também não faz.';
  return { record, answer: () => ({ responsibleChanged: changed, ...(changed ? { notice } : {}) }) };
}

function serializeApiKey(record: DeveloperApiKeyRecord) {
  return {
    id: record.id,
    name: record.name,
    ...(record.description ? { description: record.description } : {}),
    environment: record.environment,
    usageKind: record.usageKind,
    prefix: record.prefix,
    maskedToken: record.maskedToken,
    permissions: [...record.permissions],
    ipAllowlist: [...record.ipAllowlist],
    active: record.active,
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
    subscribedAt: _subscribedAt,
    responsibleId: _responsibleId,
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
